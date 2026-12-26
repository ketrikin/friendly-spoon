# Friendly Spoon

A Python environment that runs entirely in a browser tab. It is CPython 3.14
compiled to WebAssembly ([Pyodide](https://pyodide.org)), running in a Web
Worker with its own filesystem. There is no server: code and files stay in the
browser.

```bash
npm install
```

```bash
npm run dev
```

## What it does

- **Scripts**: edit, Run, Stop, coloured tracebacks (click one to jump to the
  line), exit codes, `input()`, multi-file projects.
- **Console**: a REPL with history, Tab completion and top-level `await`. It
  shares variables with the last script, like `python -i`.
- **Packages**: numpy, pandas, matplotlib, scikit-learn and about 300 others
  load when imported. `%pip install name` gets pure Python wheels from PyPI and
  reinstalls them on the next visit.
- **Rich output**: `plt.show()`, and `display(obj)` for tables, images, HTML and SVG.
- **Files**: saved in the browser (IndexedDB) under `/home/user`. Upload,
  download, or download everything as a zip.
- **Shell**: `!ls`, `!cat`, `!grep`, `!python file.py args`, `!python -m pytest`...
  See `!help`.
- **Offline**: after the first visit, the app and any packages already
  downloaded work without a network.

## What it cannot do

These are limits of Python in a browser:

- No threads, subprocesses or raw sockets. Libraries that need a thread fail
  too, such as `rich`'s live progress bars (`tqdm` works).
- HTTP works (`requests`, `urllib.request`, `pyodide.http.pyfetch`), but only to sites that allow
  cross-origin requests (CORS).
- Packages with C extensions work only if Pyodide has built them.
- No `tkinter`, `turtle` or `pygame` windows.

## Isolation

Python runs apart from the page, and HTML it displays goes in a sandboxed
frame. It cannot reach your computer's files. It *can* use the browser's own
APIs through Pyodide's `js` module, including this site's stored data and the
network. So host it on its own origin, not next to an app with user sessions.

## Hosting

```bash
npm run build
```

Put `dist/` on any static HTTPS host, in any folder. `input()` and Stop need
these two headers. If the host cannot send them, the bundled service worker
adds them, at the cost of one automatic reload on the first visit.

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

The interpreter is served from `dist/`. Packages come from cdn.jsdelivr.net
and PyPI.

## Tests

```bash
npm test
```

The tests drive the built app in Chromium (`npx playwright install chromium`).
Package tests need the network. To avoid the CDN, set `PYODIDE_DIST` to an
unpacked [Pyodide release](https://github.com/pyodide/pyodide/releases).

## Code map

| Path | Role |
| --- | --- |
| `src/python/spoon.py` | Runs scripts and console input inside CPython |
| `src/python/spoon_shell.py` | `!commands` and `%pip` |
| `src/python/spoon_mpl.py` | matplotlib backend |
| `src/worker.js` | Loads CPython; stdin/stdout, files, packages |
| `src/kernel.js` | Page side of the worker: run, stop, restart, stdin |
| `src/terminal.js` | Console output, including ANSI codes |
| `src/main.js`, `src/editor.js` | User interface |
| `public/sw.js` | Isolation headers and offline cache |
