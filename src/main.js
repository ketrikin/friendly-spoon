import { createEditor } from './editor.js'
import { Kernel } from './kernel.js'
import { locate, Terminal } from './terminal.js'

const $ = (id) => document.getElementById(id)
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}
const stored = (key, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback
  } catch {
    return fallback
  }
}
const remember = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // private mode or full: the setting just won't survive a reload
  }
}

const EXAMPLES = Object.fromEntries(
  Object.entries(import.meta.glob('./examples/*.py', { query: '?raw', import: 'default', eager: true })).map(
    ([path, text]) => [path.split('/').at(-1), text],
  ),
)
const EXAMPLE_NAMES = {
  'main.py': 'Welcome',
  'guess.py': 'Guessing game (input)',
  'plot.py': 'Plots (matplotlib)',
  'tables.py': 'Tables (pandas, SQLite)',
  'tasks.py': 'Async tasks',
  'fetch.py': 'Web request',
}

// ---------------------------------------------------------------- isolation

/** Stop and input() need shared memory. If the host doesn't send the headers
 *  for it, the service worker adds them, which takes one reload. */
async function setUpServiceWorker() {
  if (import.meta.env.DEV || !('serviceWorker' in navigator)) return
  try {
    await navigator.serviceWorker.register(`./sw.js?v=${__BUILD_ID__}`)
    if (self.crossOriginIsolated) return
    const ready = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ])
    if (ready && !sessionStorage.getItem('isolating')) {
      sessionStorage.setItem('isolating', '1')
      location.reload()
      await new Promise(() => {}) // wait for the reload
    }
  } catch (e) {
    console.warn('Service worker unavailable:', e)
  }
}

/** Two tabs writing the same files would delete each other's work, so only
 *  the first one saves. The lock is released when the tab closes. */
const claimStorage = () =>
  new Promise((resolve) => {
    if (!navigator.locks) return resolve(true)
    navigator.locks
      .request('friendly-spoon-files', { ifAvailable: true }, (lock) => {
        resolve(!!lock)
        return lock && new Promise(() => {})
      })
      .catch(() => resolve(true))
  })

function notice(text) {
  $('notice').querySelector('span').textContent = text
  $('notice').hidden = false
}
$('notice').querySelector('button').onclick = () => ($('notice').hidden = true)

await setUpServiceWorker()
sessionStorage.removeItem('isolating')
const persist = await claimStorage()
if (!persist) notice('Friendly Spoon is already open in another tab, so files changed here will not be saved.')
else if (!self.crossOriginIsolated)
  notice('This browser or address blocks shared memory: input() will not work, and Stop restarts Python.')

// ---------------------------------------------------------------- kernel

const terminal = new Terminal($('output'))
const packages = new Set(stored('packages', []))
let versionText = ''
let statusText = ''
let stopTimer // set from the first press of Stop until the run ends

const kernel = new Kernel(() => ({
  indexURL: new URL(`./pyodide/v${__PYODIDE_VERSION__}/`, document.baseURI).href,
  packageBaseUrl: `https://cdn.jsdelivr.net/pyodide/v${__PYODIDE_VERSION__}/full/`,
  persist,
  fresh: { 'main.py': EXAMPLES['main.py'] },
  packages: [...packages],
}))

const showStatus = () => {
  $('status').textContent =
    statusText ||
    (kernel.waitingForInput ? 'Waiting for your input' : kernel.running && versionText ? 'Running…' : versionText || 'Starting Python…')
}

kernel.addEventListener('output', ({ detail }) => terminal.writeBytes(detail.bytes, detail.stream))
kernel.addEventListener('status', ({ detail }) => {
  statusText = detail.text
  showStatus()
})
kernel.addEventListener('warning', ({ detail }) => notice(detail.text))
kernel.addEventListener('packages', ({ detail }) => {
  const base = (req) => req.split(/[<>=!~[ ;@]/)[0].toLowerCase().replaceAll('_', '-')
  for (const req of [...(detail.add ?? []), ...(detail.remove ?? [])])
    for (const old of packages) if (base(old) === base(req)) packages.delete(old)
  for (const req of detail.add ?? []) packages.add(req)
  remember('packages', [...packages])
})
kernel.addEventListener('rich', ({ detail }) => terminal.block(richBlock(detail)))
kernel.addEventListener('state', () => {
  $('run').textContent = kernel.running ? 'Stop' : 'Run'
  $('run').title = kernel.running ? 'Stop the program (Ctrl+C in the console)' : 'Run the open file (Ctrl+Enter)'
  $('run').classList.toggle('stop', kernel.running)
  $('prompt').textContent = kernel.running ? '' : '>>>'
  $('input').placeholder = kernel.waitingForInput ? 'Type a reply and press Enter' : ''
  if (kernel.waitingForInput) $('input').focus()
  if (!kernel.running && stopTimer) {
    clearTimeout(stopTimer)
    stopTimer = statusText = ''
  }
  updateRunButton()
  showStatus()
})

/** HTML from Python runs in a sandboxed frame with no access to this page. */
function richBlock({ kind, data, scale }) {
  const box = el('div', { className: 'block' })
  if (kind === 'image') {
    const img = el('img', { alt: 'Image produced by the program' })
    img.onload = () => {
      img.width = img.naturalWidth / scale
      if (pinned) scrollToEnd()
    }
    const pinned = isAtEnd()
    img.src = data
    box.append(img)
    return box
  }
  const frame = el('iframe', { title: 'Output produced by the program' })
  frame.setAttribute('sandbox', 'allow-scripts allow-popups')
  frame.srcdoc = `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;padding:8px;font:13px/1.45 system-ui,sans-serif;color:#1b2733}
    table{border-collapse:collapse;border:0}
    th,td{padding:4px 10px;text-align:right;border:0;border-bottom:1px solid #d5dbe1}
    </style><body>${data}<script>
    const send=()=>parent.postMessage({frameHeight:document.documentElement.offsetHeight},'*');
    new ResizeObserver(send).observe(document.documentElement);send()</` + `script>`
  box.append(frame)
  return box
}
addEventListener('message', (e) => {
  const height = e.data?.frameHeight
  if (typeof height !== 'number') return
  for (const frame of $('output').querySelectorAll('iframe'))
    if (frame.contentWindow === e.source) {
      const pinned = isAtEnd()
      frame.style.height = `${Math.min(height + 2, 640)}px`
      if (pinned) scrollToEnd()
    }
})
const isAtEnd = () => $('console').scrollHeight - $('console').scrollTop - $('console').clientHeight < 60
const scrollToEnd = () => ($('console').scrollTop = $('console').scrollHeight)

// ---------------------------------------------------------------- files

let tree = []
let active = null
const open = new Map() // path -> { state, dirty, version, mtime }
const collapsed = new Set()
let saveTimer

const editor = createEditor($('editor'), {
  onChange(path) {
    const file = open.get(path)
    file.dirty = true
    file.version++
    clearTimeout(saveTimer)
    saveTimer = setTimeout(saveAll, 400)
  },
  onRun: () => runActive(),
  completeNames: async (text) => (kernel.running ? null : (await kernel.call('complete', { source: text }))[0]),
})

const textOf = (path) => (path === active ? editor.view.state : open.get(path).state).doc.toString()

async function saveAll() {
  clearTimeout(saveTimer)
  for (const [path, file] of open) {
    if (!file.dirty) continue
    const { version } = file
    try {
      file.mtime = await kernel.call('write', { path, data: textOf(path) })
      if (file.version === version) file.dirty = false
    } catch {
      return // Python was restarted; saved again once it is back
    }
  }
}
addEventListener('beforeunload', (e) => {
  if ([...open.values()].some((f) => f.dirty)) e.preventDefault()
})

async function refreshFiles() {
  tree = await kernel.call('list')
  for (const [path, file] of open) {
    const onDisk = tree.find((f) => f.path === path)
    if (!onDisk) {
      if (!file.dirty) closeFile(path)
    } else if (!file.dirty && onDisk.mtime !== file.mtime) {
      const text = await readText(path)
      file.mtime = onDisk.mtime
      if (text !== null && !file.dirty && text !== textOf(path)) {
        file.state = editor.createState(path, text)
        if (path === active) editor.view.setState(file.state)
      }
    }
  }
  renderFiles()
}

function renderFiles() {
  const hidden = (path) => [...collapsed].some((d) => path.startsWith(`${d}/`))
  $('files').replaceChildren(
    ...tree
      .filter((f) => !hidden(f.path))
      .map((f) => {
        const name = f.path.split('/').at(-1)
        const label = f.dir ? `${collapsed.has(f.path) ? '▸' : '▾'} ${name}` : name
        const button = el('button', { className: f.dir ? 'open dir' : 'open', textContent: label, title: f.path })
        button.style.setProperty('--depth', f.path.split('/').length - 1)
        button.onclick = () => {
          if (!f.dir) return openFile(f.path)
          collapsed.has(f.path) ? collapsed.delete(f.path) : collapsed.add(f.path)
          renderFiles()
        }
        const menu = el('select', { title: 'File actions' }, el('option', { value: '', textContent: '⋯', hidden: true }))
        menu.setAttribute('aria-label', `Actions for ${f.path}`)
        const actions = f.dir ? ['New file here', 'Rename', 'Delete'] : ['Download', 'Rename', 'Delete']
        menu.append(...actions.map((a) => el('option', { textContent: a })))
        menu.onchange = () => {
          const action = menu.value
          menu.value = ''
          fileAction(action, f).catch((e) => notice(e.message))
        }
        return el('li', { className: f.path === active ? 'active' : '' }, button, menu)
      }),
  )
}

async function fileAction(action, { path, dir }) {
  if (action === 'New file here') return newFile(`${path}/`)
  if (action === 'Download') return download(path.split('/').at(-1), await kernel.call('read', { path }))
  if (action === 'Rename') {
    const to = await ask('New name', path, 'Rename')
    if (!to || to === path) return
    await saveAll()
    await kernel.call('rename', { from: path, to })
    for (const [p, file] of [...open]) {
      if (p !== path && !p.startsWith(`${path}/`)) continue
      const renamed = to + p.slice(path.length)
      const text = textOf(p)
      open.delete(p)
      open.set(renamed, { ...file, state: editor.createState(renamed, text) })
      if (active === p) show(renamed)
    }
  }
  if (action === 'Delete') {
    if (!confirm(`Delete ${path}${dir ? ' and everything in it' : ''}? This cannot be undone.`)) return
    for (const p of [...open.keys()]) if (p === path || p.startsWith(`${path}/`)) closeFile(p)
    await kernel.call('remove', { path })
  }
  await refreshFiles()
}

async function readText(path) {
  const bytes = await kernel.call('read', { path })
  if (bytes.subarray(0, 8000).includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

async function openFile(path, line) {
  try {
    if (!open.has(path)) {
      const entry = tree.find((f) => f.path === path)
      if (entry?.size > 2_000_000) return notice(`${path} is too large to edit here. You can still use it from Python.`)
      const image = /\.(png|jpe?g|gif|webp|bmp|svg)$/i.exec(path)
      if (image && image[1].toLowerCase() !== 'svg') {
        const url = URL.createObjectURL(new Blob([await kernel.call('read', { path })]))
        terminal.block(richBlock({ kind: 'image', data: url, scale: 1 }))
        return
      }
      const text = await readText(path)
      if (text === null) return notice(`${path} is not a text file. You can still use it from Python.`)
      if (!open.has(path))
        open.set(path, { state: editor.createState(path, text), dirty: false, version: 0, mtime: entry?.mtime })
    }
    show(path)
    if (line) editor.goToLine(line)
  } catch (e) {
    notice(e.message)
  }
}

function show(path) {
  if (active && open.has(active) && active !== path) open.get(active).state = editor.view.state
  active = path
  if (path) editor.view.setState(open.get(path).state)
  $('editor').hidden = !path
  $('no-file').hidden = !!path
  remember('open', { paths: [...open.keys()], active })
  renderTabs()
  renderFiles()
  updateRunButton()
}

function closeFile(path) {
  const paths = [...open.keys()]
  const i = paths.indexOf(path)
  open.delete(path)
  if (active === path) {
    active = null
    show(paths[i + 1] ?? paths[i - 1] ?? null)
  } else show(active)
}

function renderTabs() {
  $('open-files').replaceChildren(
    ...[...open.keys()].map((path) => {
      const tab = el('button', { textContent: path.split('/').at(-1), title: path, onclick: () => show(path) })
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-selected', path === active)
      const close = el('button', { className: 'quiet close', textContent: '✕' })
      close.setAttribute('aria-label', `Close ${path}`)
      close.onclick = async () => {
        if (open.get(path).dirty) await saveAll()
        closeFile(path)
      }
      return el('div', { className: path === active ? 'file-tab active' : 'file-tab' }, tab, close)
    }),
  )
}

const updateRunButton = () => {
  $('run').disabled = !kernel.running && !active?.endsWith('.py')
}

/** A small prompt dialog. Resolves to null when cancelled. */
function ask(label, value, action) {
  const dialog = $('ask')
  dialog.querySelector('label').textContent = label
  dialog.querySelector('.primary').textContent = action
  dialog.querySelector('[value=cancel]').onclick = () => dialog.close('cancel')
  dialog.returnValue = 'cancel'
  $('ask-input').value = value
  dialog.showModal()
  const stem = value.lastIndexOf('.')
  $('ask-input').setSelectionRange(value.lastIndexOf('/') + 1, stem > 0 ? stem : value.length)
  return new Promise((resolve) => {
    dialog.onclose = () => resolve(dialog.returnValue === 'ok' ? $('ask-input').value.trim() : null)
  })
}

async function newFile(prefix = '') {
  let path = await ask('File name', `${prefix}untitled.py`, 'Create')
  if (!path) return
  if (path.endsWith('/')) await kernel.call('mkdir', { path })
  else if (tree.some((f) => f.path === path)) return openFile(path)
  else await kernel.call('write', { path, data: '' })
  await refreshFiles()
  if (!path.endsWith('/')) await openFile(path)
}

async function upload(files) {
  try {
    const clash = [...files].filter((f) => tree.some((t) => t.path === f.name)).map((f) => f.name)
    if (clash.length && !confirm(`Replace ${clash.join(', ')}?`)) return
    await saveAll()
    for (const f of files) await kernel.call('write', { path: f.name, data: new Uint8Array(await f.arrayBuffer()) })
    await refreshFiles()
  } catch (e) {
    notice(e.message)
  }
}

function download(name, bytes) {
  const url = URL.createObjectURL(new Blob([bytes]))
  el('a', { href: url, download: name }).click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

$('new-file').onclick = () => newFile().catch((e) => notice(e.message))
$('upload').onclick = () => $('upload-input').click()
$('upload-input').onchange = async (e) => {
  await upload(e.target.files)
  e.target.value = ''
}
$('download-all').onclick = async () => {
  try {
    await saveAll()
    download('friendly-spoon.zip', await kernel.call('zip'))
  } catch (e) {
    notice(e.message)
  }
}
for (const type of ['dragover', 'dragleave', 'drop'])
  $('side').addEventListener(type, (e) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    $('side').classList.toggle('dropping', type === 'dragover')
    if (type === 'drop') upload(e.dataTransfer.files)
  })

for (const [file, label] of Object.entries(EXAMPLE_NAMES))
  $('examples').append(el('option', { value: file, textContent: label }))
$('examples').onchange = async (e) => {
  const name = e.target.value
  e.target.value = ''
  try {
    // never overwrite the user's own version of an example
    if (!tree.some((f) => f.path === name)) {
      await kernel.call('write', { path: name, data: EXAMPLES[name] })
      await refreshFiles()
    }
    await openFile(name)
  } catch (err) {
    notice(err.message)
  }
}

// ---------------------------------------------------------------- running


async function execute(type, args) {
  terminal.freshLine()
  try {
    const { code, ms } = await kernel.run(type, args)
    terminal.freshLine()
    if (type === 'runFile') {
      const time = ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`
      terminal.write(code ? `[exit code ${code}, ${time}]\n` : `[finished in ${time}]\n`, 'in')
    }
  } catch (e) {
    terminal.freshLine()
    terminal.write(`[${e.message}]\n`, 'in')
  }
  await refreshPanels().catch(() => {}) // fails only if Python was restarted
}

async function refreshPanels() {
  await refreshFiles()
  const [vars, installed] = [await kernel.call('variables'), await kernel.call('installed')]
  $('no-variables').hidden = vars.length > 0
  $('variables').replaceChildren(
    ...vars.map(([name, type, text]) =>
      el('li', {}, el('span', { textContent: name }), el('span', { className: 'meta', textContent: type }), el('code', { textContent: text })),
    ),
  )
  $('packages').replaceChildren(
    ...installed.map(([name, version]) =>
      el('li', {}, el('span', { textContent: name }), el('span', { className: 'meta', textContent: version })),
    ),
  )
}

async function runActive() {
  if (kernel.running || !active?.endsWith('.py')) return
  const path = active
  await saveAll()
  if (kernel.running) return
  terminal.freshLine()
  terminal.write(`$ python ${path}\n`, 'in')
  await execute('runFile', { path })
}

async function stop() {
  // The second press, or any press without shared memory, restarts Python.
  if (!kernel.interrupt() || stopTimer) return restart()
  stopTimer = setTimeout(() => {
    statusText = 'Still running. Press Stop again to restart Python.'
    showStatus()
  }, 1500)
}

async function boot(starting, greet = false) {
  versionText = ''
  statusText = ''
  showStatus()
  try {
    const info = await starting
    versionText = `Python ${info.version}`
    if (greet) terminal.write(`${versionText} in your browser. Try %pip install, !ls or !help.\n`, 'in')
    showStatus()
    await saveAll()
    await refreshPanels()
    return info
  } catch (e) {
    if (e.message === 'Python was restarted') return null
    statusText = 'Python could not start'
    showStatus()
    notice(`Python could not start: ${e.message}`)
    return null
  }
}

async function restart() {
  const starting = kernel.restart()
  terminal.freshLine()
  terminal.write('[Python restarted]\n', 'in')
  await boot(starting)
}

$('run').onclick = () => (kernel.running ? stop() : runActive())
$('restart').onclick = restart
addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.defaultPrevented && e.target !== $('input')) {
    e.preventDefault()
    runActive()
  }
})

$('install').onsubmit = (e) => {
  e.preventDefault()
  if (kernel.running) return notice('Wait for the program to finish, or stop it, before installing packages.')
  const name = $('package-name').value.trim()
  $('package-name').value = ''
  submit(`%pip install ${name}`)
}

// ---------------------------------------------------------------- console input

const input = $('input')
const history = stored('history', [])
let historyIndex = history.length
let draft = ''

function setInput(text, caret = text.length) {
  input.value = text
  input.setSelectionRange(caret, caret)
  resizeInput()
}
function resizeInput() {
  if (CSS.supports('field-sizing', 'content')) return
  input.style.height = 'auto'
  input.style.height = `${input.scrollHeight}px`
}

async function submit(source) {
  setInput('')
  if (!source.trim()) return
  if (history.at(-1) !== source) history.push(source)
  history.splice(0, history.length - 500)
  historyIndex = history.length
  remember('history', history)
  terminal.freshLine()
  terminal.write(`>>> ${source.trimEnd().replaceAll('\n', '\n... ')}\n`, 'in')
  scrollToEnd()
  await saveAll()
  await execute('runRepl', { source })
  scrollToEnd()
}

async function onEnter(e) {
  if (kernel.running) {
    e.preventDefault()
    terminal.write(`${input.value}\n`, 'in')
    kernel.sendInput(`${input.value}\n`)
    return setInput('')
  }
  if (e.shiftKey) return // plain newline
  e.preventDefault()
  const source = input.value
  const atEnd = !source.slice(input.selectionEnd).trim()
  if (e.ctrlKey || e.metaKey || (atEnd && (await kernel.call('isComplete', { source })))) {
    if (input.value === source && !kernel.running) submit(source)
    return
  }
  const before = source.slice(0, input.selectionStart)
  const line = before.split('\n').at(-1)
  const indent = /^\s*/.exec(line)[0] + (/:\s*(#.*)?$/.test(line) ? '    ' : '')
  setInput(`${before}\n${indent}${source.slice(input.selectionEnd)}`, before.length + 1 + indent.length)
}

async function onTab(e) {
  const before = input.value.slice(0, input.selectionStart)
  if (!input.value || kernel.running) return // let focus move on
  e.preventDefault()
  const after = input.value.slice(input.selectionEnd)
  if (!before.split('\n').at(-1).trim()) return setInput(`${before}    ${after}`, before.length + 4)
  const [found, start] = await kernel.call('complete', { source: before })
  if (!found.length || input.value !== before + after) return
  let common = found[0]
  for (const f of found) while (!f.startsWith(common)) common = common.slice(0, -1)
  const word = before.slice(start)
  if (common.length > word.length) setInput(before.slice(0, start) + common + after, start + common.length)
  if (found.length > 1) {
    $('completions').replaceChildren(...found.slice(0, 120).map((f) => el('div', { textContent: f.split('.').at(-1) })))
    $('completions').hidden = false
    scrollToEnd()
  }
}

function onHistory(e, step) {
  const { value, selectionStart } = input
  const edge = step < 0 ? !value.slice(0, selectionStart).includes('\n') : !value.slice(selectionStart).includes('\n')
  const next = historyIndex + step
  if (kernel.running || !edge || next < 0 || next > history.length) return
  e.preventDefault()
  if (historyIndex === history.length) draft = value
  historyIndex = next
  setInput(next === history.length ? draft : history[next])
}

input.addEventListener('input', resizeInput)
input.addEventListener('keydown', (e) => {
  if (e.isComposing) return
  $('completions').hidden = true
  const ctrl = e.ctrlKey && !e.altKey && !e.shiftKey
  if (e.key === 'Enter') onEnter(e).catch((err) => notice(err.message))
  else if (e.key === 'Tab' && !e.shiftKey) onTab(e).catch(() => {})
  else if (e.key === 'ArrowUp') onHistory(e, -1)
  else if (e.key === 'ArrowDown') onHistory(e, 1)
  else if (ctrl && e.key === 'c' && input.selectionStart === input.selectionEnd && !String(getSelection())) {
    e.preventDefault()
    if (kernel.running) stop()
    else setInput('')
  } else if (ctrl && e.key === 'd' && kernel.running && !input.value) {
    e.preventDefault()
    kernel.sendInput(null)
  } else if (ctrl && e.key === 'l') {
    e.preventDefault()
    terminal.clear()
  }
})
$('clear').onclick = () => terminal.clear()
$('console').addEventListener('click', (e) => {
  if (String(getSelection())) return
  const line = e.target.closest('.line.source')
  const place = line && locate(line.textContent)
  if (place) openFile(place.path, place.line)
  else input.focus()
})

// ---------------------------------------------------------------- layout

const sideTabs = [...document.querySelectorAll('#side [role=tab]')]
for (const [i, tab] of sideTabs.entries()) {
  tab.onclick = () => {
    for (const other of sideTabs) {
      other.setAttribute('aria-selected', other === tab)
      $(other.getAttribute('aria-controls')).hidden = other !== tab
    }
  }
  tab.onkeydown = (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key]
    if (!step) return
    const next = sideTabs[(i + step + sideTabs.length) % sideTabs.length]
    next.focus()
    next.click()
  }
}
const narrow = matchMedia('(max-width: 860px)')
const showSide = (visible) => {
  $('side').hidden = !visible
  $('toggle-side').setAttribute('aria-expanded', visible)
}
$('toggle-side').onclick = () => showSide($('side').hidden)
narrow.onchange = () => showSide(!narrow.matches)
showSide(!narrow.matches)
$('files').addEventListener('click', (e) => {
  if (narrow.matches && e.target.matches('.open:not(.dir)')) showSide(false)
})

const splitter = $('splitter')
const setSplit = (percent) => {
  const size = Math.min(85, Math.max(15, percent))
  $('work').style.setProperty('--console-size', `${size}%`)
  remember('split', size)
}
setSplit(stored('split', 46))
splitter.onpointerdown = (e) => splitter.setPointerCapture(e.pointerId)
splitter.onpointermove = (e) => {
  if (!splitter.hasPointerCapture(e.pointerId)) return
  const box = $('work').getBoundingClientRect()
  setSplit(narrow.matches ? ((box.bottom - e.clientY) / box.height) * 100 : ((box.right - e.clientX) / box.width) * 100)
}
splitter.onkeydown = (e) => {
  const step = { ArrowLeft: 4, ArrowUp: 4, ArrowRight: -4, ArrowDown: -4 }[e.key]
  if (!step) return
  e.preventDefault()
  setSplit(stored('split', 46) + step)
}

// Tell Python how wide the console is, in characters.
new ResizeObserver(() => {
  const probe = el('span', { textContent: '0'.repeat(50) })
  $('console').append(probe)
  const width = probe.getBoundingClientRect().width / 50
  probe.remove()
  if (width) kernel.setColumns(Math.max(20, Math.floor(($('console').clientWidth - 24) / width)))
}).observe($('console'))

// ---------------------------------------------------------------- start

const last = stored('open', { paths: ['main.py'], active: 'main.py' })
show(null)
const info = await boot(kernel.start(), true)
if (info) {
  for (const path of last.paths) if (tree.some((f) => f.path === path && !f.dir)) await openFile(path)
  if (open.has(last.active)) show(last.active)
}
