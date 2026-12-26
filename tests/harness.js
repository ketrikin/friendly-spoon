import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const DIST = fileURLToPath(new URL('../dist/', import.meta.url))
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.json': 'application/json',
}

/** Serve dist/ from a subdirectory, with or without the isolation headers. */
export async function serve({ isolated }) {
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/app/, '')
    let file = join(DIST, path)
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html')
    if (!existsSync(file)) return res.writeHead(404).end()
    res.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream')
    if (isolated) {
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    }
    res.end(readFileSync(file))
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  return {
    url: `http://127.0.0.1:${server.address().port}/app/`,
    close: () => (server.closeAllConnections(), server.close()),
  }
}

/** Set PYODIDE_DIST to an unpacked Pyodide release to test without the CDN. */
export async function launch({ args = [], ...contextOptions } = {}) {
  const proxy = process.env.HTTPS_PROXY && { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1' }
  const browser = await chromium.launch({ proxy: proxy || undefined, args })
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...contextOptions })
  const local = process.env.PYODIDE_DIST
  if (local)
    await context.route('https://cdn.jsdelivr.net/pyodide/**', (route) =>
      route.fulfill({
        path: join(local, new URL(route.request().url()).pathname.split('/').at(-1)),
        headers: { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' },
      }),
    )
  return { browser, context }
}

export class App {
  constructor(page) {
    this.page = page
    this.errors = []
    page.on('pageerror', (e) => this.errors.push(e.message))
  }
  async open(url) {
    await this.page.goto(url)
    await this.idle()
  }
  idle(timeout = 60_000) {
    return this.page.waitForFunction(
      () => /^Python \d/.test(document.querySelector('#status').textContent) && document.querySelector('#run').textContent === 'Run',
      null,
      { timeout },
    )
  }
  output() {
    return this.page.locator('#output').innerText()
  }
  async waitFor(text, timeout = 30_000) {
    try {
      await this.page.waitForFunction((t) => document.querySelector('#output').innerText.includes(t), text, { timeout })
    } catch {
      throw new Error(`Never saw ${JSON.stringify(text)} in:\n${await this.output()}`)
    }
  }
  /** Type into the console and return what it printed. */
  async repl(source, { wait = true } = {}) {
    await this.page.click('#clear')
    await this.page.fill('#input', source)
    await this.page.press('#input', 'Control+Enter')
    if (!wait) return
    await this.page.waitForFunction(() => document.querySelector('#output').innerText.includes('>>>'))
    await this.idle()
    await this.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    // drop the echoed input
    return (await this.output()).split('\n').filter((l) => !/^(>>>|\.\.\.) /.test(l)).join('\n').trim()
  }
  /** Write a file, open it, press Run, and return the console text. */
  async script(source, { name = 'test.py', wait = true } = {}) {
    await this.repl(`_ = open('/home/user/${name}', 'w').write(${JSON.stringify(source)})`)
    await this.page.click(`#files .open[title="${name}"]`)
    await this.page.click('#clear')
    await this.page.click('#run')
    if (!wait) return
    await this.page.waitForFunction(() => /\[(finished|exit code|Python)/.test(document.querySelector('#output').innerText))
    await this.idle()
    return this.output()
  }
}
