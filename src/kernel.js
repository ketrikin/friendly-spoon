import { CTL, STDIN, STDIN_CAPACITY } from './shared.js'

const SIGINT = 2

/** Owns the Python worker: starting, stopping, stdin, and request/reply calls. */
export class Kernel extends EventTarget {
  constructor(bootArgs) {
    super()
    this.bootArgs = bootArgs // () => args for the worker's boot command
    this.running = false
    this.waitingForInput = false
  }

  start() {
    this.pending = new Map()
    this.nextId = 1
    this.stdinQueue = []
    this.shared = self.crossOriginIsolated
      ? {
          ctl: new SharedArrayBuffer(CTL.SIZE * 4),
          stdin: new SharedArrayBuffer(STDIN_CAPACITY),
          interrupts: new SharedArrayBuffer(4),
        }
      : null
    this.ctl = this.shared && new Int32Array(this.shared.ctl)
    this.setColumns(this.columns)
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
    this.worker = worker
    worker.onmessage = (e) => worker === this.worker && this.#receive(e.data)
    worker.onerror = (e) => console.error('Python worker:', e.message)
    this.ready = this.#send('boot', { ...this.bootArgs(), shared: this.shared })
    this.ready.catch(() => {})
    return this.ready
  }

  /** Kill the interpreter, whatever it is doing, and start a new one. */
  restart() {
    this.worker.terminate()
    this.#setState({ running: false, waitingForInput: false })
    for (const { reject } of this.pending.values()) reject(new Error('Python was restarted'))
    return this.start()
  }

  async call(type, args) {
    await this.ready
    return this.#send(type, args)
  }

  /** Run a file or a REPL input. Resolves to { code, ms }. */
  async run(type, args) {
    if (this.running) throw new Error('Python is already running')
    if (this.shared) {
      // Cleared here and not in the worker, so an early Stop is never lost.
      new Int32Array(this.shared.interrupts)[0] = 0
      Atomics.store(this.ctl, CTL.WAKE, 0)
    }
    this.#setState({ running: true })
    const { worker } = this
    try {
      return await this.call(type, args)
    } finally {
      if (worker === this.worker) {
        this.stdinQueue = []
        this.#setState({ running: false, waitingForInput: false })
      }
    }
  }

  /** Raise KeyboardInterrupt. Returns false if only a restart can stop it. */
  interrupt() {
    if (!this.running) return true
    if (this.shared) {
      new Int32Array(this.shared.interrupts)[0] = SIGINT
      Atomics.store(this.ctl, CTL.WAKE, 1)
      Atomics.notify(this.ctl, CTL.WAKE)
      if (this.waitingForInput) this.#answer(STDIN.INTERRUPTED)
    }
    this.worker.postMessage({ type: 'interrupt' })
    return !!this.shared
  }

  /** Queue text for the program's stdin; null means end of file. */
  sendInput(text) {
    if (text === null) this.stdinQueue.push(null)
    else {
      const bytes = new TextEncoder().encode(text)
      for (let i = 0; i < bytes.length; i += STDIN_CAPACITY)
        this.stdinQueue.push(bytes.subarray(i, i + STDIN_CAPACITY))
    }
    if (this.waitingForInput) this.#feed()
  }

  setColumns(n) {
    this.columns = n
    if (this.ctl && n) Atomics.store(this.ctl, CTL.COLUMNS, n)
  }

  #feed() {
    const chunk = this.stdinQueue.shift()
    if (chunk === null) return this.#answer(STDIN.EOF)
    new Uint8Array(this.shared.stdin).set(chunk)
    Atomics.store(this.ctl, CTL.STDIN_LENGTH, chunk.length)
    this.#answer(STDIN.READY)
  }

  #answer(state) {
    this.#setState({ waitingForInput: false })
    Atomics.store(this.ctl, CTL.STDIN, state)
    Atomics.notify(this.ctl, CTL.STDIN)
  }

  #send(type, args) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ id, type, args })
    })
  }

  #receive(msg) {
    if (msg.type === 'reply') {
      const { resolve, reject } = this.pending.get(msg.id)
      this.pending.delete(msg.id)
      return msg.error === undefined ? resolve(msg.result) : reject(new Error(msg.error))
    }
    if (msg.type === 'output' && this.ctl) {
      Atomics.sub(this.ctl, CTL.PENDING, msg.bytes.length)
      Atomics.notify(this.ctl, CTL.PENDING)
    }
    if (msg.type === 'stdin-request') {
      this.#setState({ waitingForInput: true })
      // Stop may have been pressed just before the request arrived.
      if (new Int32Array(this.shared.interrupts)[0]) this.#answer(STDIN.INTERRUPTED)
      else if (this.stdinQueue.length) this.#feed()
      return
    }
    this.dispatchEvent(new CustomEvent(msg.type, { detail: msg }))
  }

  #setState(state) {
    Object.assign(this, state)
    this.dispatchEvent(new Event('state'))
  }
}
