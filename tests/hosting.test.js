import assert from 'node:assert/strict'
import { test } from 'node:test'
import { App, launch, serve } from './harness.js'

test('on a plain static host the service worker enables input() and offline use', async () => {
  const server = await serve({ isolated: false })
  const { browser, context } = await launch()
  try {
    const app = new App(await context.newPage())
    await app.open(server.url)
    assert.equal(await app.page.evaluate(() => crossOriginIsolated), true)
    await app.repl('input("? ")', { wait: false })
    await app.waitFor('?')
    await app.page.keyboard.type('yes')
    await app.page.keyboard.press('Enter')
    await app.waitFor("'yes'")

    server.close()
    await app.page.reload()
    await app.idle()
    assert.equal(await app.repl('6 * 7'), '42')
  } finally {
    await browser.close()
    server.close()
  }
})

test('without shared memory or JSPI, code still runs and Stop restarts', async () => {
  const server = await serve({ isolated: false })
  const { browser, context } = await launch({ serviceWorkers: 'block' })
  try {
    // as in browsers without JS Promise Integration
    await context.route('**/assets/worker-*.js', async (route) => {
      const response = await route.fetch()
      const body = `delete WebAssembly.Suspending; delete WebAssembly.promising;\n${await response.text()}`
      await route.fulfill({ response, body })
    })
    const app = new App(await context.newPage())
    await app.open(server.url)
    const out = await app.script(
      'import asyncio, time\nasync def main():\n    await asyncio.sleep(0.05)\n    return "async ok"\ntime.sleep(0.05)\nif __name__ == "__main__":\n    print(asyncio.run(main()))',
    )
    assert.match(out, /async ok[\s\S]*finished/)
    await app.script('print("go")\nwhile True: pass', { wait: false })
    await app.waitFor('go')
    await app.page.click('#run')
    await app.waitFor('[Python restarted]')
    await app.idle()
    assert.equal(await app.repl('1 + 1'), '2')
  } finally {
    await browser.close()
    server.close()
  }
})
