import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

const PYODIDE_DIR = new URL('./node_modules/pyodide/', import.meta.url)
const PYODIDE_FILES = {
  'pyodide.mjs': 'text/javascript',
  'pyodide.asm.mjs': 'text/javascript',
  'pyodide.asm.wasm': 'application/wasm',
  'python_stdlib.zip': 'application/zip',
  'pyodide-lock.json': 'application/json',
}
const { version } = JSON.parse(readFileSync(new URL('package.json', PYODIDE_DIR)))
const base = `pyodide/v${version}/`

// Shared memory (Stop, input) needs a cross-origin isolated page.
const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

/** Serve the interpreter from node_modules, unbundled, in dev and build. */
const pyodide = {
  name: 'pyodide-files',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const { pathname } = new URL(req.url, 'http://localhost')
      const file = pathname.startsWith(`/${base}`) && pathname.slice(base.length + 1)
      if (!file || !PYODIDE_FILES[file]) return next()
      res.setHeader('Content-Type', PYODIDE_FILES[file])
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
      res.end(readFileSync(new URL(file, PYODIDE_DIR)))
    })
  },
  generateBundle() {
    for (const file of Object.keys(PYODIDE_FILES))
      this.emitFile({ type: 'asset', fileName: base + file, source: readFileSync(new URL(file, PYODIDE_DIR)) })
  },
}

export default defineConfig({
  base: './', // works from any subdirectory
  plugins: [pyodide],
  define: {
    __PYODIDE_VERSION__: JSON.stringify(version),
    __BUILD_ID__: JSON.stringify(Date.now().toString(36)),
  },
  worker: { format: 'es' },
  server: { headers },
  preview: { headers },
  build: { target: 'es2022' },
})
