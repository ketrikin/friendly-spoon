// Model of a scrolling terminal: enough ANSI for tracebacks, progress bars and
// `rich`, plus blocks (images, HTML) between lines. Text is only turned into
// DOM once per frame, so fast printing never outruns the page.

const MAX_ENTRIES = 5000
const ANSI = /\x1b\[([?\d;]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78]/y
const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']

const color256 = (n) => {
  if (n < 16) return `var(--ansi-${NAMES[n % 8]})`
  if (n >= 232) return `rgb(${Array(3).fill((n - 232) * 10 + 8)})`
  const level = (v) => (v ? v * 40 + 55 : 0)
  n -= 16
  return `rgb(${level(Math.floor(n / 36))},${level(Math.floor(n / 6) % 6)},${level(n % 6)})`
}

export class Terminal {
  constructor(container) {
    this.container = container
    this.decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() }
    this.clear()
  }

  clear() {
    this.entries = [] // { chars, styles, el, dirty } or { block }
    this.row = -1
    this.col = 0
    this.style = {}
    this.styleKey = null
    this.partial = ''
    this.container.replaceChildren()
    this.#newLine()
  }

  writeBytes(bytes, stream) {
    this.write(this.decoders[stream].decode(bytes, { stream: true }), stream === 'stderr' ? 'err' : '')
  }

  write(text, cls = '') {
    text = this.partial + text
    this.partial = ''
    this.cls = cls
    this.styleKey = null
    let i = 0
    while (i < text.length) {
      const c = text[i]
      if (c === '\x1b') {
        ANSI.lastIndex = i
        const m = ANSI.exec(text)
        if (m) {
          if (m[2]) this.#control(m[2], m[1])
          i = ANSI.lastIndex
        } else if (text.length - i < 32) {
          this.partial = text.slice(i) // sequence split across writes
          break
        } else i++
      } else if (c === '\n') {
        this.row++
        this.col = 0
        if (this.row >= this.entries.length) this.#newLine()
        i++
      } else if (c === '\r') {
        this.col = 0
        i++
      } else if (c === '\b') {
        this.col = Math.max(0, this.col - 1)
        i++
      } else if (c === '\t') {
        const n = 8 - (this.col % 8)
        for (let k = 0; k < n; k++) this.#put(' ')
        i++
      } else if (c < ' ') i++
      else {
        const ch = String.fromCodePoint(text.codePointAt(i))
        this.#put(ch)
        i += ch.length
      }
    }
    this.#schedule()
  }

  /** Start on a fresh line unless the cursor is already on one. */
  freshLine() {
    this.style = {}
    const last = this.entries.at(-1)
    this.row = this.entries.length - 1
    if (last.block || last.chars.length) this.write('\n')
    this.col = 0
  }

  block(el) {
    this.freshLine()
    const last = this.entries.at(-1)
    this.entries[this.entries.length - 1] = { block: el, el }
    if (last.el) last.el.replaceWith(el)
    this.#newLine()
    this.#schedule()
  }

  #newLine() {
    this.entries.push({ chars: [], styles: [], el: null, dirty: true })
    this.row = this.entries.length - 1
    if (this.entries.length > MAX_ENTRIES * 1.2) {
      const removed = this.entries.splice(0, this.entries.length - MAX_ENTRIES)
      for (const e of removed) e.el?.remove()
      this.row = this.entries.length - 1
    }
  }

  #line() {
    // a cursor-up can land on a block, which has no text to change
    while (this.entries[this.row].block) this.row++
    return this.entries[this.row]
  }

  #put(ch) {
    const line = this.#line()
    if (this.styleKey === null) this.styleKey = this.#css()
    while (line.chars.length < this.col) {
      line.chars.push(' ')
      line.styles.push('')
    }
    line.chars[this.col] = ch
    line.styles[this.col++] = this.styleKey
    line.dirty = true
  }

  #control(cmd, params) {
    const n = parseInt(params, 10) || 0
    const line = this.#line()
    if (cmd === 'm') this.#sgr(params)
    else if (cmd === 'K') {
      line.dirty = true
      if (n === 1) for (let i = 0; i < this.col; i++) line.chars[i] = ' '
      else line.chars.length = line.styles.length = Math.min(line.chars.length, n === 2 ? 0 : this.col)
    } else if (cmd === 'A') this.row = Math.max(0, this.row - (n || 1))
    else if (cmd === 'B') this.row = Math.min(this.entries.length - 1, this.row + (n || 1))
    else if (cmd === 'C') this.col += Math.min(n || 1, 500)
    else if (cmd === 'D') this.col = Math.max(0, this.col - (n || 1))
    else if (cmd === 'G') this.col = Math.min(Math.max(0, n - 1), 500)
    else if (cmd === 'J' && n >= 2) this.clear()
  }

  #sgr(params) {
    this.styleKey = null
    const p = params.split(';').map(Number)
    for (let i = 0; i < p.length; i++) {
      const n = p[i]
      const s = this.style
      if (n === 0) this.style = {}
      else if (n === 1) s.bold = true
      else if (n === 2) s.dim = true
      else if (n === 3) s.italic = true
      else if (n === 4) s.underline = true
      else if (n === 7) s.inverse = true
      else if (n === 22) s.bold = s.dim = false
      else if (n === 23) s.italic = false
      else if (n === 24) s.underline = false
      else if (n === 27) s.inverse = false
      else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) s.fg = color256(n % 10)
      else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) s.bg = color256(n % 10)
      else if (n === 39) s.fg = null
      else if (n === 49) s.bg = null
      else if (n === 38 || n === 48) {
        const key = n === 38 ? 'fg' : 'bg'
        if (p[i + 1] === 5) {
          s[key] = color256(p[i + 2] & 255)
          i += 2
        } else if (p[i + 1] === 2) {
          s[key] = `rgb(${p.slice(i + 2, i + 5).map((v) => v & 255)})`
          i += 4
        }
      }
    }
  }

  // Styles are kept per character as "class|css" strings.
  #css() {
    const s = this.style
    let [fg, bg] = [s.fg, s.bg]
    if (s.inverse) [fg, bg] = [bg ?? 'var(--console-bg)', fg ?? 'var(--text)']
    let css = ''
    if (fg) css += `color:${fg};`
    if (bg) css += `background:${bg};`
    if (s.bold) css += 'font-weight:600;'
    if (s.dim) css += 'opacity:.65;'
    if (s.italic) css += 'font-style:italic;'
    if (s.underline) css += 'text-decoration:underline;'
    return this.cls || css ? `${this.cls}|${css}` : ''
  }

  #schedule() {
    if (this.scheduled) return
    this.scheduled = true
    requestAnimationFrame(() => {
      this.scheduled = false
      this.#render()
    })
  }

  #render() {
    const box = this.container.parentElement
    const pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 40
    const added = document.createDocumentFragment()
    for (const e of this.entries) {
      if (e.block) {
        if (!e.el.isConnected) added.append(e.el)
        continue
      }
      if (!e.el) {
        e.el = document.createElement('div')
        added.append(e.el)
      }
      if (e.dirty) this.#renderLine(e)
    }
    this.container.append(added)
    if (pinned) box.scrollTop = box.scrollHeight
  }

  #renderLine(e) {
    e.dirty = false
    const spans = []
    for (let i = 0; i < e.chars.length; ) {
      let j = i
      let text = ''
      while (j < e.chars.length && e.styles[j] === e.styles[i]) text += e.chars[j++]
      if (e.styles[i]) {
        const [cls, css] = e.styles[i].split('|')
        const span = document.createElement('span')
        span.className = cls
        span.style.cssText = css
        span.textContent = text
        spans.push(span)
      } else spans.push(text)
      i = j
    }
    e.el.className = 'line'
    e.el.replaceChildren(...spans)
    if (locate(e.el.textContent)) e.el.classList.add('source')
  }
}

/** Find the project file a traceback line points at. */
export function locate(text) {
  const m = /File "\/home\/user\/([^"]+)", line (\d+)/.exec(text)
  return m && { path: m[1], line: Number(m[2]) }
}
