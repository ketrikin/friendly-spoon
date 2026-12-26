// Runs CPython (Pyodide) off the main thread. This worker is the "container":
// it has its own filesystem and no access to the page.
import spoonPy from './python/spoon.py?raw'
import spoonShellPy from './python/spoon_shell.py?raw'
import spoonMplPy from './python/spoon_mpl.py?raw'
import { CTL, STDIN } from './shared.js'

const HOME = '/home/user'
const LIB = '/lib/spoon'
// Stop printing until the page catches up once this many bytes are in flight.
const MAX_PENDING = 512 * 1024

let py, rt, shell, FS
let ctl, stdinData, interrupts // shared memory; undefined without isolation
let persistent = false
let runActive = false
let stdinLeftover = null

const post = (type, data) => self.postMessage({ type, ...data })

// ---------------------------------------------------------------- stdio

function writer(stream) {
  return {
    write(buffer) {
      const bytes = buffer.slice()
      if (ctl) {
        while (Atomics.load(ctl, CTL.PENDING) > MAX_PENDING) {
          Atomics.wait(ctl, CTL.PENDING, Atomics.load(ctl, CTL.PENDING), 200)
          if (interrupts[0]) py.checkInterrupt()
        }
        Atomics.add(ctl, CTL.PENDING, bytes.length)
      }
      post('output', { stream, bytes })
      return bytes.length
    },
    isatty: true,
    getTerminalSize: () => ({ rows: 24, columns: (ctl && Atomics.load(ctl, CTL.COLUMNS)) || 80 }),
  }
}

function readStdin(buffer) {
  if (!ctl) {
    post('output', {
      stream: 'stderr',
      bytes: new TextEncoder().encode('input() needs a cross-origin isolated page (see README).\n'),
    })
    return 0
  }
  if (!stdinLeftover) {
    Atomics.store(ctl, CTL.STDIN, STDIN.WAITING)
    post('stdin-request')
    Atomics.wait(ctl, CTL.STDIN, STDIN.WAITING)
    const state = Atomics.load(ctl, CTL.STDIN)
    Atomics.store(ctl, CTL.STDIN, STDIN.IDLE)
    if (state === STDIN.INTERRUPTED) {
      py.checkInterrupt() // throws KeyboardInterrupt
      return 0
    }
    if (state === STDIN.EOF) return 0
    stdinLeftover = stdinData.slice(0, Atomics.load(ctl, CTL.STDIN_LENGTH))
  }
  const n = Math.min(buffer.length, stdinLeftover.length)
  buffer.set(stdinLeftover.subarray(0, n))
  stdinLeftover = n < stdinLeftover.length ? stdinLeftover.subarray(n) : null
  return n
}

function sleep(ms) {
  const end = performance.now() + ms
  for (;;) {
    if (interrupts?.[0]) py.checkInterrupt()
    const left = end - performance.now()
    if (left <= 0) return
    // Stop changes and notifies this cell, which ends the wait at once.
    // Without shared memory all we can do is spin.
    if (ctl) Atomics.wait(ctl, CTL.WAKE, 0, left)
  }
}

// ---------------------------------------------------------------- filesystem

let syncing = Promise.resolve()
function syncFS(populate) {
  if (!persistent) return Promise.resolve()
  const next = syncing.then(
    () => new Promise((ok, fail) => FS.syncfs(populate, (e) => (e ? fail(e) : ok()))),
  )
  syncing = next.catch(() => {})
  return next
}
const save = () =>
  syncFS(false).catch((e) => post('warning', { text: `Could not save files: ${e.message ?? e}` }))

const abs = (path) => {
  const parts = []
  for (const p of path.split('/')) {
    if (p === '..') throw new Error('Invalid path')
    if (p && p !== '.') parts.push(p)
  }
  return [HOME, ...parts].join('/')
}

/** Everything under dir, folders first, each followed by its contents. */
function walk(dir, prefix = '') {
  const folders = []
  const files = []
  for (const name of FS.readdir(dir).sort((a, b) => a.localeCompare(b))) {
    if (name === '.' || name === '..' || name === '__pycache__') continue
    const full = `${dir}/${name}`
    const path = prefix + name
    let stat
    try {
      stat = FS.stat(full)
    } catch {
      continue // dangling symlink
    }
    if (FS.isDir(stat.mode)) folders.push({ path, dir: true }, ...walk(full, `${path}/`))
    else files.push({ path, dir: false, size: stat.size, mtime: +stat.mtime })
  }
  return [...folders, ...files]
}

function removeTree(path) {
  if (FS.isDir(FS.lstat(path).mode)) {
    for (const n of FS.readdir(path)) if (n !== '.' && n !== '..') removeTree(`${path}/${n}`)
    FS.rmdir(path)
  } else FS.unlink(path)
}

// ---------------------------------------------------------------- packages

async function loadWithStatus(load) {
  const errors = []
  await load({
    messageCallback: (m) => /^Loading /.test(m) && post('status', { text: m }),
    errorCallback: (m) => errors.push(m),
  })
  post('status', { text: '' })
  if (errors.length) throw new Error(errors.join('\n'))
}

const bridge = {
  rich: (kind, data) => post('rich', { kind, data }),
  image: (src, scale) => post('rich', { kind: 'image', data: src, scale }),
  sleep,
  loadImports: (code) => loadWithStatus((o) => py.loadPackagesFromImports(code, o)),
  loadPackage: (name) => loadWithStatus((o) => py.loadPackage(name, o)),
  remember: (reqs) => post('packages', { add: reqs.split('\n') }),
  forget: (names) => post('packages', { remove: names.split('\n') }),
}

// ---------------------------------------------------------------- commands

const toJs = (proxy) => {
  const value = proxy.toJs()
  proxy.destroy()
  return value
}

async function execute(fn, arg) {
  if (runActive) throw new Error('Python is already running')
  runActive = true
  stdinLeftover = null
  const start = performance.now()
  try {
    const code = await fn(arg)
    return { code, ms: performance.now() - start }
  } finally {
    runActive = false
    if (interrupts) interrupts[0] = 0
    save()
  }
}

const commands = {
  async boot({ indexURL, packageBaseUrl, shared, persist, fresh, packages }) {
    if (shared) {
      ctl = new Int32Array(shared.ctl)
      stdinData = new Uint8Array(shared.stdin)
      interrupts = new Int32Array(shared.interrupts)
    }
    const { loadPyodide } = await import(/* @vite-ignore */ `${indexURL}pyodide.mjs`)
    py = await loadPyodide({ indexURL, packageBaseUrl, enableRunUntilComplete: true })
    FS = py.FS
    py.setStdout(writer('stdout'))
    py.setStderr(writer('stderr'))
    py.setStdin({ read: readStdin, isatty: false })
    if (interrupts) py.setInterruptBuffer(interrupts)

    FS.mkdirTree(HOME)
    if (persist) {
      try {
        FS.mount(FS.filesystems.IDBFS, {}, HOME)
        persistent = true
        await syncFS(true)
      } catch (e) {
        persistent = false
        post('warning', { text: `Files will not be saved: ${e.message ?? e}` })
      }
    }
    if (fresh && walk(HOME).length === 0) {
      for (const [name, text] of Object.entries(fresh)) FS.writeFile(`${HOME}/${name}`, text)
      await save()
    }

    FS.mkdirTree(LIB)
    FS.writeFile(`${LIB}/spoon.py`, spoonPy)
    FS.writeFile(`${LIB}/spoon_shell.py`, spoonShellPy)
    FS.writeFile(`${LIB}/spoon_mpl.py`, spoonMplPy)
    py.runPython(`import sys; sys.path.append(${JSON.stringify(LIB)})`)
    rt = py.pyimport('spoon')
    rt.setup(bridge, 'Suspending' in WebAssembly)

    if (packages?.length) {
      post('status', { text: `Reinstalling ${packages.join(', ')}` })
      try {
        shell = py.pyimport('spoon_shell')
        ;(await shell.install(packages)).destroy()
      } catch (e) {
        post('warning', { text: `Could not reinstall ${packages.join(', ')}: ${lastLine(e)}` })
      }
      post('status', { text: '' })
    }
    return { version: py.runPython('import sys; sys.version.split()[0]'), pyodide: py.version, persistent }
  },

  runFile: ({ path }) => execute(rt.run_file, abs(path)),
  runRepl: ({ source }) => execute(rt.run_repl, source),
  isComplete: ({ source }) => rt.is_complete(source),
  complete: ({ source }) => toJs(rt.complete(source)),
  variables: () => toJs(rt.variables()),
  installed: () => toJs(rt.installed_packages()),

  list: () => walk(HOME),
  read: ({ path }) => FS.readFile(abs(path)),
  async write({ path, data }) {
    const full = abs(path)
    FS.mkdirTree(full.slice(0, full.lastIndexOf('/')))
    FS.writeFile(full, data)
    await save()
    return +FS.stat(full).mtime
  },
  async mkdir({ path }) {
    FS.mkdirTree(abs(path))
    await save()
  },
  async rename({ from, to }) {
    const dest = abs(to)
    if (FS.analyzePath(dest).exists) throw new Error(`${to} already exists`)
    FS.mkdirTree(dest.slice(0, dest.lastIndexOf('/')))
    FS.rename(abs(from), dest)
    await save()
  },
  async remove({ path }) {
    if (abs(path) === HOME) throw new Error('Invalid path')
    removeTree(abs(path))
    await save()
  },
  zip: () => toJs(rt.zip_home()),
}

const lastLine = (e) => String(e.message ?? e).trim().split('\n').at(-1)

self.onmessage = async ({ data: { id, type, args } }) => {
  if (type === 'interrupt') {
    // If this message gets through, Python is not executing bytecode. It is
    // either idle or suspended in an await, where the flag is never checked.
    if (runActive && (!interrupts || interrupts[0])) {
      if (interrupts) interrupts[0] = 0
      rt.interrupt_waiting()
    }
    return
  }
  try {
    self.postMessage({ type: 'reply', id, result: await commands[type](args ?? {}) })
  } catch (e) {
    self.postMessage({ type: 'reply', id, error: lastLine(e) })
  }
}
