"""A small shell for ``!command`` and ``%pip`` lines in the console.

There are no processes in the browser, so each command is a Python function.
"""

import glob
import os
import re
import runpy
import shlex
import shutil
import sys

import spoon

COMMANDS = {}


def command(fn):
    COMMANDS[fn.__name__.removeprefix("cmd_")] = fn
    return fn


class UsageError(Exception):
    pass


def _flags(args, allowed):
    """Split ['-rf', 'x'] into ({'r', 'f'}, ['x'])."""
    flags, rest = set(), []
    for i, a in enumerate(args):
        if a == "--":
            rest += args[i + 1 :]
            break
        if len(a) > 1 and a[0] == "-":
            for c in a[1:]:
                if c not in allowed:
                    raise UsageError(f"unsupported option -{c}")
                flags.add(c)
        else:
            rest.append(a)
    return flags, rest


def _expand(token):
    token = os.path.expandvars(os.path.expanduser(token))
    if any(c in token for c in "*?["):
        return sorted(glob.glob(token)) or [token]
    return [token]


def _parse(line):
    """Return (words, redirect_path, redirect_mode)."""
    lex = shlex.shlex(line, posix=False, punctuation_chars="|&;<>")
    lex.whitespace_split = True
    lex.commenters = ""
    words, target, mode = [], None, None
    tokens = list(lex)
    i = 0
    while i < len(tokens):
        t = tokens[i]
        if t in (">", ">>"):
            if i + 1 == len(tokens):
                raise UsageError("expected a file name after " + t)
            target = shlex.split(tokens[i + 1])[0]
            mode = "w" if t == ">" else "a"
            i += 1
        elif re.fullmatch(r"[|&;<>]+", t):
            raise UsageError(f"'{t}' is not supported by this shell")
        elif "'" in t or '"' in t:
            words += shlex.split(t)
        else:
            words += _expand(t)
        i += 1
    return words, target, mode


async def run(line):
    try:
        words, target, mode = _parse(line)
    except (UsageError, ValueError) as e:
        print(f"shell: {e}", file=sys.stderr)
        return 2
    if not words:
        return 0
    name, *args = words
    name = {"python3": "python", "pip3": "pip"}.get(name, name)
    fn = COMMANDS.get(name)
    if fn is None:
        print(f"{name}: command not found (try !help)", file=sys.stderr)
        return 127
    stdout = sys.stdout
    try:
        if target:
            sys.stdout = open(os.path.expanduser(target), mode)
        result = fn(args)
        if hasattr(result, "__await__"):
            result = await result
        return result or 0
    except UsageError as e:
        print(f"{name}: {e}", file=sys.stderr)
        return 2
    except (OSError, shutil.Error) as e:
        if name == "python" and e.__traceback__.tb_next.tb_next:
            raise  # came from the user's program
        detail = f"{e.filename}: {e.strerror}" if getattr(e, "filename", None) else e
        print(f"{name}: {detail}", file=sys.stderr)
        return 1
    finally:
        if sys.stdout is not stdout:
            if target:
                sys.stdout.close()
            sys.stdout = stdout


@command
def cmd_help(args):
    print("Commands:", ", ".join(sorted(COMMANDS)))
    print("Globs, ~, $VARS, > and >> work. Pipes and background jobs do not.")


@command
def cmd_pwd(args):
    print(os.getcwd())


@command
def cmd_cd(args):
    os.chdir(args[0] if args else spoon.HOME)


@command
def cmd_echo(args):
    print(*args)


@command
def cmd_ls(args):
    flags, paths = _flags(args, "la1h")
    paths = paths or ["."]
    for p in paths:
        if os.path.isdir(p):
            if len(paths) > 1:
                print(f"{p}:")
            names = sorted(os.listdir(p))
            if "a" not in flags:
                names = [n for n in names if not n.startswith(".")]
            full = [os.path.join(p, n) for n in names]
        else:
            os.stat(p)
            names, full = [p], [p]
        shown = [n + "/" if os.path.isdir(f) else n for n, f in zip(names, full)]
        if "l" in flags:
            import time

            for n, f in zip(shown, full):
                st = os.stat(f)
                when = time.strftime("%Y-%m-%d %H:%M", time.localtime(st.st_mtime))
                print(f"{st.st_size:>10}  {when}  {n}")
        elif shown:
            print(("\n" if "1" in flags else "  ").join(shown))


@command
def cmd_tree(args):
    def walk(d, prefix):
        names = sorted(n for n in os.listdir(d) if not n.startswith("."))
        for i, n in enumerate(names):
            last = i == len(names) - 1
            print(prefix + ("└── " if last else "├── ") + n)
            if os.path.isdir(os.path.join(d, n)):
                walk(os.path.join(d, n), prefix + ("    " if last else "│   "))

    root = args[0] if args else "."
    print(root)
    walk(root, "")


@command
def cmd_cat(args):
    for p in args:
        with open(p, errors="replace") as f:
            shutil.copyfileobj(f, sys.stdout)


def _slice(args, pick):
    n = 10
    if args and args[0] == "-n":
        if len(args) < 2:
            raise UsageError("-n needs a number")
        n, args = args[1], args[2:]
    elif args and re.fullmatch(r"-\d+", args[0]):
        n, args = args[0][1:], args[1:]
    try:
        n = int(n)
    except ValueError:
        raise UsageError(f"not a number: {n}") from None
    for p in args:
        with open(p, errors="replace") as f:
            sys.stdout.writelines(pick(f.readlines(), n))


@command
def cmd_head(args):
    _slice(args, lambda lines, n: lines[:n])


@command
def cmd_tail(args):
    _slice(args, lambda lines, n: lines[-n:] if n else [])


@command
def cmd_wc(args):
    for p in args:
        with open(p, "rb") as f:
            data = f.read()
        print(f"{data.count(b'\n'):>7} {len(data.split()):>7} {len(data):>7} {p}")


@command
def cmd_grep(args):
    flags, rest = _flags(args, "inr")
    if len(rest) < 2 and not ("r" in flags and rest):
        raise UsageError("usage: grep [-inr] PATTERN FILE...")
    try:
        pattern = re.compile(rest[0], re.I if "i" in flags else 0)
    except re.error as e:
        raise UsageError(f"bad pattern: {e}") from None
    files = []
    for p in rest[1:] or ["."]:
        if os.path.isdir(p):
            if "r" not in flags:
                raise UsageError(f"{p} is a directory (use -r)")
            files += [os.path.join(d, f) for d, _, fs in os.walk(p) for f in fs]
        else:
            files.append(p)
    hits = 0
    for p in files:
        with open(p, errors="replace") as f:
            for i, line in enumerate(f, 1):
                if pattern.search(line):
                    hits += 1
                    head = f"{p}:" if len(files) > 1 else ""
                    head += f"{i}:" if "n" in flags else ""
                    print(head + line.rstrip("\n"))
    return 0 if hits else 1


@command
def cmd_mkdir(args):
    flags, paths = _flags(args, "p")
    for p in paths:
        os.makedirs(p, exist_ok=True) if "p" in flags else os.mkdir(p)


@command
def cmd_touch(args):
    for p in args:
        with open(p, "a"):
            os.utime(p)


@command
def cmd_rm(args):
    flags, paths = _flags(args, "rf")
    for p in paths:
        if not os.path.lexists(p) and "f" in flags:
            continue
        if os.path.isdir(p) and not os.path.islink(p):
            if "r" not in flags:
                raise UsageError(f"{p} is a directory (use -r)")
            if os.path.realpath(p) in ("/", "/home", os.path.realpath(spoon.HOME)):
                raise UsageError(f"refusing to remove {p}")
            shutil.rmtree(p)
        else:
            os.remove(p)


@command
def cmd_mv(args):
    *sources, dest = args if len(args) > 1 else _need_two()
    for s in sources:
        shutil.move(s, dest)


@command
def cmd_cp(args):
    flags, paths = _flags(args, "r")
    *sources, dest = paths if len(paths) > 1 else _need_two()
    for s in sources:
        if os.path.isdir(s):
            if "r" not in flags:
                raise UsageError(f"{s} is a directory (use -r)")
            into = os.path.join(dest, os.path.basename(s.rstrip("/")))
            shutil.copytree(s, into if os.path.isdir(dest) else dest)
        else:
            shutil.copy(s, dest)


def _need_two():
    raise UsageError("needs a source and a destination")


@command
def cmd_unzip(args):
    for p in args:
        shutil.unpack_archive(p, ".", None if "." in os.path.basename(p) else "zip")


@command
def cmd_env(args):
    for k, v in sorted(os.environ.items()):
        print(f"{k}={v}")


@command
def cmd_export(args):
    for a in args:
        key, _, value = a.partition("=")
        os.environ[key] = value


@command
def cmd_clear(args):
    print("\x1b[2J\x1b[H", end="")


@command
async def cmd_python(args):
    if not args:
        raise UsageError("you are already in Python; give a file, -c or -m")
    if args[0] in ("-V", "--version"):
        print("Python", sys.version.split()[0])
    elif args[0] == "-c" and len(args) > 1:
        sys.argv = ["-c", *args[2:]]
        await spoon._repl(args[1])
    elif args[0] == "-m" and len(args) > 1:
        if args[1] == "pip":
            return await cmd_pip(args[2:])
        await spoon._bridge.loadImports(f"import {args[1]}")
        spoon._forget_user_modules()
        saved = sys.argv, sys.modules["__main__"]
        sys.argv = args[1:]
        cwd = os.getcwd()
        if cwd not in sys.path:
            sys.path.insert(0, cwd)
        try:
            runpy.run_module(args[1], run_name="__main__", alter_sys=True)
        finally:
            sys.argv, sys.modules["__main__"] = saved
    elif args[0].startswith("-"):
        raise UsageError(f"unsupported option {args[0]}")
    else:
        await spoon.exec_script(args[0], args[1:])


def _requirements(args):
    reqs, it = [], iter(args)
    for a in it:
        if a in ("-r", "--requirement"):
            path = next(it, None)
            if path is None:
                raise UsageError("-r needs a file name")
            with open(path) as f:
                lines = (line.split(" #")[0].strip() for line in f)
                reqs += [s for s in lines if s and not s.startswith("#")]
        elif a in ("-U", "--upgrade", "-q", "--quiet", "--user"):
            pass
        elif a.startswith("-"):
            raise UsageError(f"unsupported option {a}")
        else:
            reqs.append(a)
    if not reqs:
        raise UsageError("name at least one package")
    return reqs


async def _micropip():
    await spoon._bridge.loadPackage("micropip")
    import micropip

    return micropip


async def install(reqs):
    """Install requirements; used by %pip, the Packages panel and at startup."""
    before = dict(spoon.installed_packages())
    await (await _micropip()).install(list(reqs))
    after = dict(spoon.installed_packages())
    return [f"{n}-{v}" for n, v in after.items() if before.get(n) != v]


@command
async def cmd_pip(args):
    sub, *rest = args or ["help"]
    if sub == "install":
        reqs = _requirements(rest)
        try:
            added = await install(reqs)
        except Exception as e:
            print(f"pip: {e}", file=sys.stderr)
            return 1
        spoon._bridge.remember("\n".join(reqs))
        if added:
            print("Successfully installed", " ".join(added))
        else:
            print("Requirement already satisfied:", " ".join(reqs))
    elif sub == "uninstall":
        names = [a for a in rest if a not in ("-y", "--yes")]
        if not names:
            raise UsageError("name at least one package")
        (await _micropip()).uninstall(names)
        spoon._bridge.forget("\n".join(names))
        print("Uninstalled", " ".join(names))
    elif sub in ("list", "freeze"):
        for n, v in spoon.installed_packages():
            print(f"{n}=={v}" if sub == "freeze" else f"{n:<28} {v}")
    elif sub == "show":
        from importlib.metadata import PackageNotFoundError, metadata

        for n in rest:
            try:
                m = metadata(n)
            except PackageNotFoundError:
                print(f"pip: {n} is not installed", file=sys.stderr)
                return 1
            for key in ("Name", "Version", "Summary", "Home-page", "License"):
                print(f"{key}: {m.get(key, '')}")
    else:
        raise UsageError("use install, uninstall, list, freeze or show")
