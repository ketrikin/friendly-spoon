// These download packages. See PYODIDE_DIST in harness.js.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { App, launch, serve } from './harness.js'

let server, browser, app
const example = async (name) => {
  await app.page.click('#clear')
  await app.page.selectOption('#examples', name)
  await app.page.waitForSelector(`.file-tab.active:has-text("${name}")`)
  await app.page.click('#run')
  await app.waitFor('[', 90_000)
  await app.idle(90_000)
  assert.match(await app.output(), /\[finished in/)
}

before(async () => {
  server = await serve({ isolated: true })
  const launched = await launch({ serviceWorkers: 'block' })
  browser = launched.browser
  app = new App(await launched.context.newPage())
  await app.open(server.url)
})
after(async () => {
  await browser?.close()
  server?.close()
})

test('matplotlib and numpy load on import and draw a figure', async () => {
  await example('plot.py')
  const width = await app.page.locator('.block img').evaluate((img) => img.decode().then(() => img.naturalWidth))
  assert.equal(width, 1800)
})

test('pandas tables render and SQLite files appear', async () => {
  await example('tables.py')
  await app.page.frameLocator('.block iframe').getByText('West').waitFor()
  await app.page.waitForSelector('#files .open[title="sales.db"]')
})

test('asyncio.run works', async () => {
  await example('tasks.py')
  assert.match(await app.output(), /tea: done[\s\S]*porridge: done[\s\S]*soup: done[\s\S]*1\.2s together/)
})

test('requests can reach a CORS-enabled API', async () => {
  await example('fetch.py')
  assert.match(await app.output(), /requests \d/)
})

test('urllib goes through the browser', async () => {
  const source = 'from urllib.request import urlopen; import json; json.load(urlopen("https://pypi.org/pypi/six/json"))["info"]["name"]'
  assert.equal(await app.repl(source), "'six'")
})

test('tqdm draws one clean progress bar', async () => {
  const out = await app.repl('from tqdm import tqdm\nfor _ in tqdm(range(20)): pass')
  assert.match(out, /^100%\|█+\| 20\/20 [^\n]*$/)
})

test('PyPI packages install, survive a reload, and uninstall', async () => {
  assert.match(await app.repl('%pip install cowsay'), /Successfully installed cowsay/)
  assert.match(await app.repl('import cowsay; cowsay.cow("moo")'), /\| moo \|/)
  await app.page.reload()
  await app.idle()
  assert.match(await app.repl('import cowsay; cowsay.cow("moo")'), /\| moo \|/)
  assert.match(await app.repl('%pip uninstall -y cowsay'), /Uninstalled cowsay/)
  assert.match(await app.repl('%pip install no-such-package-zzz-123'), /pip: /)
  assert.match(await app.repl('import cowsay_nope'), /ModuleNotFoundError[\s\S]*%pip install cowsay_nope/)
})

test('pytest runs', async () => {
  await app.script('def test_ok(): assert 1 + 1 == 2\ndef test_bad(): assert 1 == 2', { name: 'test_sample.py' })
  assert.match(await app.repl('!python -m pytest -q test_sample.py'), /1 failed, 1 passed/)
})
