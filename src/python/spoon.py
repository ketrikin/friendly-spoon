"""Runtime that sits between the browser UI and CPython (Pyodide).

The worker calls the public functions here; everything the UI shows comes back
through ``_bridge`` (rich output, package loading) or plain stdout/stderr.
Scripts and the REPL share one ``__main__`` namespace, like ``python -i``.
"""

import ast
import asyncio
import base64
import builtins
import codeop
import importlib
import io
import linecache
import os
import reprlib
import rlcompleter
import sys
import time
import tokenize
import traceback
import types
import warnings

HOME = "/home/user"
_TLA = ast.PyCF_ALLOW_TOP_LEVEL_AWAIT
_CO_COROUTINE = 0x80

_bridge = None  # set by setup()
_has_jspi = False
_interrupted = False
_running = None  # the asyncio.Task executing user code
_input_count = 0
_main = types.ModuleType("__main__")
_startup_modules = frozenset()


# ---------------------------------------------------------------- setup


def setup(bridge, has_jspi):
    global _bridge, _has_jspi, _startup_modules
    _bridge = bridge
    _has_jspi = has_jspi
    os.environ.update(
        HOME=HOME,
        USER="user",
        TERM="xterm-256color",
        COLORTERM="truecolor",
        MPLBACKEND="module://spoon_mpl",
        MPLCONFIGDIR="/tmp/matplotlib",
        PYTHONUNBUFFERED="1",
    )
    os.chdir(HOME)
    sys.dont_write_bytecode = True
    sys.stdout.reconfigure(write_through=True)
    sys.modules["__main__"] = _main
    _reset_main()
    sys.path.insert(0, HOME)
    sys.argv = [""]
    sys.displayhook = _displayhook
    builtins.display = display
    time.sleep = _sleep
    warnings.filterwarnings("ignore", message="tqdm:disabling monitor support")
    loop = asyncio.get_event_loop()
    # The exception is already stored on the task, so don't let it also escape
    # into the JavaScript event loop.
    loop._system_exit_handler = lambda code: None
    loop._keyboard_interrupt_handler = lambda: None
    _startup_modules = frozenset(sys.modules)


def _reset_main():
    _main.__dict__.clear()
    _main.__dict__.update(
        __name__="__main__",
        __doc__=None,
        __package__=None,
        __loader__=None,
        __spec__=None,
        __builtins__=builtins,
    )


def _sleep(secs):
    """time.sleep that blocks like CPython's but still reacts to Stop."""
    if secs < 0:
        raise ValueError("sleep length must be non-negative")
    _bridge.sleep(float(secs) * 1000)


# ---------------------------------------------------------------- rich output


def _call_repr(obj, name):
    if isinstance(obj, type):
        return None
    method = getattr(obj, name, None)
    if not callable(method):
        return None
    try:
        data = method()
    except Exception:
        return None
    # IPython allows (data, metadata) tuples
    return data[0] if isinstance(data, tuple) else data


def _emit_rich(obj):
    """Send obj to the UI as HTML or an image. False if it has no rich form."""
    fig = sys.modules.get("matplotlib.figure")
    if fig and isinstance(obj, fig.Figure):
        from spoon_mpl import emit_figure

        emit_figure(obj)
        return True
    if data := _call_repr(obj, "_repr_html_"):
        _bridge.rich("html", data)
        return True
    if data := _call_repr(obj, "_repr_svg_"):
        _bridge.rich("html", data)
        return True
    for name, mime in (("_repr_png_", "image/png"), ("_repr_jpeg_", "image/jpeg")):
        if data := _call_repr(obj, name):
            emit_image(data, mime)
            return True
    return False


def emit_image(data, mime="image/png", scale=1):
    if isinstance(data, bytes):
        data = base64.b64encode(data).decode()
    _bridge.image(f"data:{mime};base64,{data}", scale)


def display(*objs):
    """Show objects as images, tables or HTML when they support it."""
    for obj in objs:
        if not _emit_rich(obj):
            print(repr(obj))


class HTML:
    """Wrap a string so that display() renders it as HTML."""

    def __init__(self, data):
        self.data = data

    def _repr_html_(self):
        return self.data


def _displayhook(value):
    if value is None:
        return
    builtins._ = value
    if not _emit_rich(value):
        print(repr(value))


# ---------------------------------------------------------------- imports


def _imports_in(tree):
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield alias.name
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            yield node.module


def _local_source(name, dirs):
    for d in dirs:
        base = os.path.join(d, *name.split("."))
        for path in (base + ".py", os.path.join(base, "__init__.py")):
            if os.path.isfile(path):
                return path
    return None


def find_external_imports(tree, script_dir):
    """Top-level names imported by a script and by its local modules."""
    dirs = [script_dir, HOME]
    seen, external, queue = set(), set(), [tree]
    while queue:
        for name in _imports_in(queue.pop()):
            path = _local_source(name, dirs) or _local_source(name.split(".")[0], dirs)
            if path is None:
                external.add(name)
            elif path not in seen:
                seen.add(path)
                try:
                    with tokenize.open(path) as f:
                        queue.append(ast.parse(f.read()))
                except (SyntaxError, UnicodeDecodeError, OSError):
                    pass  # the real import will report it
    return {
        n
        for n in external
        if n.split(".")[0] not in sys.modules or n == "urllib.request"
    }


async def _load_imports(tree, script_dir):
    names = find_external_imports(tree, script_dir)
    if "urllib.request" in names:
        # sockets can't do TLS here, so send urllib through the browser instead
        await _bridge.loadPackage("pyodide-http")
        import pyodide_http

        pyodide_http.patch_urllib()
    if names:
        await _bridge.loadImports("\n".join(f"import {n}" for n in sorted(names)))
        importlib.invalidate_caches()


def _forget_user_modules():
    """Drop modules imported from the project so edits take effect on re-run."""
    for name, mod in list(sys.modules.items()):
        path = getattr(mod, "__file__", None) or next(
            iter(getattr(mod, "__path__", None) or ()), ""
        )
        if mod is not _main and str(path).startswith(HOME + "/"):
            del sys.modules[name]
    importlib.invalidate_caches()
    linecache.clearcache()


class _AwaitAsyncioRun(ast.NodeTransformer):
    """Without JS Promise Integration asyncio.run() cannot block, so a
    module-level ``asyncio.run(x)`` is rewritten to ``await x``."""

    def _skip(self, node):
        return node

    visit_FunctionDef = visit_AsyncFunctionDef = visit_ClassDef = visit_Lambda = _skip

    def visit_Call(self, node):
        self.generic_visit(node)
        f = node.func
        if (
            isinstance(f, ast.Attribute)
            and f.attr == "run"
            and isinstance(f.value, ast.Name)
            and f.value.id == "asyncio"
            and node.args
        ):
            return ast.copy_location(ast.Await(node.args[0]), node)
        return node


# ---------------------------------------------------------------- execution


def _user_traceback(tb):
    """Skip the leading frames that belong to this runtime."""
    while tb and (
        tb.tb_frame.f_code.co_filename == __file__
        or "/pyodide/" in tb.tb_frame.f_code.co_filename
        or "/asyncio/" in tb.tb_frame.f_code.co_filename
    ):
        tb = tb.tb_next
    return tb


_PIP_NAMES = {
    "cv2": "opencv-python", "sklearn": "scikit-learn", "skimage": "scikit-image",
    "PIL": "Pillow", "yaml": "pyyaml", "bs4": "beautifulsoup4",
    "dateutil": "python-dateutil", "dotenv": "python-dotenv",
}  # fmt: skip


def _report(exc):
    tb = _user_traceback(exc.__traceback__)
    exc.__traceback__ = tb
    sys.last_exc, sys.last_type, sys.last_value = exc, type(exc), exc
    sys.last_traceback = tb
    te = traceback.TracebackException(type(exc), exc, tb, compact=True)
    sys.stdout.flush()
    sys.stderr.write("".join(te.format(colorize=True)))
    if isinstance(exc, ModuleNotFoundError) and exc.name:
        top = exc.name.split(".")[0]
        if top not in sys.stdlib_module_names:
            pkg = _PIP_NAMES.get(top, top)
            sys.stderr.write(f"\x1b[2mTry: %pip install {pkg}\x1b[0m\n")
    sys.stderr.flush()


async def _guard(coro):
    """Run user code, turning whatever happens into an exit code."""
    global _running, _interrupted
    _interrupted = False
    _running = asyncio.current_task()
    try:
        await coro
        return 0
    except SystemExit as e:
        if e.code is None or isinstance(e.code, int):
            return e.code or 0
        print(e.code, file=sys.stderr)
        return 1
    except asyncio.CancelledError as e:
        if not _interrupted:
            _report(e)
            return 1
        _running.uncancel()
        _report(KeyboardInterrupt().with_traceback(e.__traceback__))
        return 130
    except KeyboardInterrupt as e:
        _report(e)
        return 130
    except BaseException as e:
        _report(e)
        return 1
    finally:
        _running = None
        for stream in (sys.stdout, sys.stderr):
            try:
                stream.flush()
            except Exception:
                pass


def interrupt_waiting():
    """Stop code that is suspended in an ``await`` (nothing is executing, so
    CPython never gets to look at the interrupt flag)."""
    global _interrupted
    if _running is None:
        return
    _interrupted = True
    for task in asyncio.all_tasks():
        task.cancel()


async def _exec(code, ns):
    if code.co_flags & _CO_COROUTINE:
        await eval(code, ns)
    else:
        exec(code, ns)


def _compile_script(tree, path):
    if not _has_jspi:
        tree = ast.fix_missing_locations(_AwaitAsyncioRun().visit(tree))
    return compile(tree, path, "exec", flags=_TLA, dont_inherit=True)


async def exec_script(path, argv=()):
    """Equivalent of ``python path *argv``; raises whatever the script raises."""
    path = os.path.abspath(path)
    with tokenize.open(path) as f:
        source = f.read()
    tree = compile(source, path, "exec", ast.PyCF_ONLY_AST | _TLA, dont_inherit=True)
    _forget_user_modules()
    script_dir = os.path.dirname(path)
    await _load_imports(tree, script_dir)
    code = _compile_script(tree, path)
    _reset_main()
    _main.__file__ = path
    sys.argv = [path, *argv]
    if script_dir in sys.path:
        sys.path.remove(script_dir)
    sys.path.insert(0, script_dir)
    await _exec(code, _main.__dict__)


async def run_file(path):
    os.chdir(os.path.dirname(os.path.abspath(path)))
    return await _guard(exec_script(path))


_compiler = codeop.CommandCompiler()
_compiler.compiler.flags |= _TLA


def is_complete(source):
    """Should Enter run this REPL input (True) or start a new line (False)?"""
    stripped = source.strip()
    if not stripped or stripped[0] in "!%":
        return True
    try:
        if _compiler(source, "<input>", "exec") is None:
            return False
        tree = ast.parse(source)
    except (SyntaxError, ValueError, OverflowError):
        return True  # let running it report the problem
    # like the standard REPL, a block is finished by an empty line
    is_block = tree.body and hasattr(tree.body[-1], "body")
    *before, last_line = source.split("\n")
    return not is_block or (bool(before) and not last_line.strip())


async def _repl(source):
    global _input_count
    stripped = source.strip()
    if stripped[:1] in ("!", "%"):
        import spoon_shell

        code = await spoon_shell.run(stripped[1:])
        if code:
            raise SystemExit(code)
        return
    filename = f"<python-input-{_input_count}>"
    _input_count += 1
    source = source.rstrip() + "\n"
    linecache.cache[filename] = (
        len(source), None, source.splitlines(keepends=True), filename,
    )  # fmt: skip
    # a compiler object remembers `from __future__` between inputs
    flags = _compiler.compiler.flags & ~(
        codeop.PyCF_DONT_IMPLY_DEDENT | codeop.PyCF_ALLOW_INCOMPLETE_INPUT
    )
    tree = compile(source, filename, "exec", flags | ast.PyCF_ONLY_AST, True)
    if not _has_jspi:
        tree = ast.fix_missing_locations(_AwaitAsyncioRun().visit(tree))
    await _load_imports(tree, os.getcwd())
    *first, last = tree.body or [None]
    steps = []
    if first:
        steps.append((ast.Module(first, []), "exec"))
    if last:
        steps.append((ast.Interactive([last]), "single"))
    for node, mode in steps:
        await _exec(compile(node, filename, mode, flags, True), _main.__dict__)


async def run_repl(source):
    return await _guard(_repl(source))


# ---------------------------------------------------------------- introspection

_WORD_BREAKS = " \t\n`~!@#$%^&*()-=+[{]}\\|;:'\",<>/?"


def complete(source):
    start = max(map(source.rfind, _WORD_BREAKS)) + 1
    word = source[start:]
    if not word:
        return [], start
    line = source[source.rfind("\n") + 1 :].lstrip()
    if line.startswith(("import ", "from ")) and " import " not in line:
        import pkgutil

        if "." in word:
            return [], start
        names = {m.name for m in pkgutil.iter_modules()} | set(sys.builtin_module_names)
        return sorted(n for n in names if n.startswith(word)), start
    completer = rlcompleter.Completer(_main.__dict__)
    try:
        if "." in word:
            found = completer.attr_matches(word)
        else:
            found = completer.global_matches(word)
    except Exception:
        found = []
    return sorted({f.rstrip() for f in found}), start


_short = reprlib.Repr(maxstring=80, maxother=80, maxlist=8, maxdict=6, maxlevel=3)


def variables():
    rows = []
    for name, value in list(_main.__dict__.items()):
        if name.startswith("_") or isinstance(value, types.ModuleType):
            continue
        kind = type(value).__name__
        try:
            shape = getattr(value, "shape", None)
            if isinstance(shape, tuple):
                text = " × ".join(map(str, shape))
            elif isinstance(value, (types.FunctionType, type)):
                text = getattr(value, "__qualname__", name)
            else:
                text = _short.repr(value)
        except Exception as e:
            text = f"<repr failed: {type(e).__name__}>"
        rows.append([name, kind, text[:200]])
    return rows


def installed_packages():
    from importlib.metadata import distributions

    found = {}
    for d in distributions():
        if name := d.metadata["Name"]:
            found[name] = d.version
    return sorted(([n, v] for n, v in found.items()), key=lambda r: r[0].lower())


def zip_home():
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for root, _, files in os.walk(HOME):
            for f in files:
                p = os.path.join(root, f)
                z.write(p, os.path.relpath(p, HOME))
    return buf.getvalue()
