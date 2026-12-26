import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { App, launch, serve } from './harness.js'

let server, browser, context, app
before(async () => {
  server = await serve({ isolated: true })
  ;({ browser, context } = await launch({ serviceWorkers: 'block' }))
  app = new App(await context.newPage())
  await app.open(server.url)
})
after(async () => {
  await browser?.close()
  server?.close()
})

test('runs the welcome file', async () => {
  await app.page.click('#run')
  await app.waitFor('[finished in')
  assert.match(await app.output(), /Python 3\.14/)
  assert.match(await app.output(), /Hello there, I am a wooden spoon/)
})

test('console evaluates expressions, blocks and top-level await', async () => {
  assert.equal(await app.repl('2 ** 100'), String(2n ** 100n))
  assert.equal(await app.repl('_ + 1'), String(2n ** 100n + 1n))
  assert.equal(await app.repl('x = 1\nfor i in range(3):\n    x += i\nx'), '4')
  assert.equal(await app.repl('import asyncio\nawait asyncio.sleep(0.01, "slept")'), "'slept'")
  assert.equal(await app.repl('"é漢😀"'), "'é漢😀'")
})

test('Enter continues an unfinished block and an empty line ends it', async () => {
  await app.page.click('#clear')
  await app.page.click('#input')
  await app.page.keyboard.type('def f(n):')
  await app.page.keyboard.press('Enter')
  await app.page.waitForFunction(() => document.querySelector('#input').value.endsWith('\n    '))
  await app.page.keyboard.type('return n * 2')
  await app.page.keyboard.press('Enter')
  await app.page.waitForFunction(() => document.querySelector('#input').value.endsWith('2\n    '))
  await app.page.keyboard.press('Enter')
  await app.page.waitForFunction(() => document.querySelector('#input').value === '')
  await app.idle()
  assert.equal(await app.repl('f(21)'), '42')
})

test('modern syntax and the standard library work', async () => {
  const out = await app.script(`
import json, re, decimal, itertools, functools, datetime, sqlite3, hashlib, csv, io, zoneinfo
type Pair[T] = tuple[T, T]
def kind(x):
    match x:
        case {"k": [a, *rest]}: return f"{a=} {rest=}"
        case _: return "other"
print(kind({"k": [1, 2, 3]}))
def gen():
    got = yield 1
    print("got", got)
g = gen(); next(g)
try: g.send("hi")
except StopIteration: pass
try:
    raise ExceptionGroup("eg", [ValueError(1), TypeError(2)])
except* ValueError as e: print("VE", e.exceptions)
except* TypeError as e: print("TE", e.exceptions)
name = "t"; print(type(t"{name}").__name__)
print(hashlib.sha256(b"x").hexdigest()[:8], decimal.Decimal("0.1") + decimal.Decimal("0.2"))
print(sqlite3.connect(":memory:").execute("select 6*7").fetchone())
`)
  assert.match(out, /a=1 rest=\[2, 3\]/)
  assert.match(out, /got hi/)
  assert.match(out, /VE \(ValueError\(1\),\)/)
  assert.match(out, /TE/)
  assert.match(out, /Template/)
  assert.match(out, /2d711642 0\.3/)
  assert.match(out, /\(42,\)/)
})

test('tracebacks show the real source, hide the runtime and link to the file', async () => {
  const out = await app.script('def f():\n    return 1 / 0\n\nf()\n')
  assert.match(out, /Traceback[\s\S]*File "\/home\/user\/test\.py", line 4, in <module>\s+f\(\)[\s\S]*line 2, in f[\s\S]*ZeroDivisionError/)
  assert.doesNotMatch(out, /spoon\.py|_pyodide/)
  assert.match(out, /exit code 1/)
  await app.page.locator('.line.source', { hasText: 'line 2' }).click()
  assert.equal(await app.page.locator('.cm-activeLine').innerText(), '    return 1 / 0')
  assert.match(await app.script('print("a"\n'), /SyntaxError: '\(' was never closed/)
  assert.match(await app.repl('undefined_name'), /File "<python-input-\d+>", line 1[\s\S]*undefined_name[\s\S]*NameError/)
})

test('sys.exit sets the exit code', async () => {
  assert.match(await app.script('import sys\nsys.exit(3)'), /exit code 3/)
  assert.match(await app.script('import sys\nsys.exit("bad news")'), /bad news[\s\S]*exit code 1/)
})

test('input() reads replies, and Ctrl+D ends stdin', async () => {
  await app.script('import sys\nname = input("Name? ")\nprint(f"Hi {name}!")\nprint(len(sys.stdin.read().split()), "words")', { wait: false })
  await app.waitFor('Name?')
  await app.page.keyboard.type('Zoë')
  await app.page.keyboard.press('Enter')
  await app.waitFor('Hi Zoë!')
  await app.page.keyboard.type('one two three')
  await app.page.keyboard.press('Enter')
  await app.page.keyboard.press('Control+d')
  await app.waitFor('3 words')
  await app.idle()
  assert.match(await app.output(), /Name\? Zoë/)
})

for (const [name, source] of Object.entries({
  'a busy loop': 'print("go")\nwhile True: pass',
  'a printing loop': 'print("go")\nwhile True: print("spam" * 10)',
  'time.sleep': 'import time\nprint("go", flush=True)\ntime.sleep(60)',
  'input()': 'input("go")',
  'a top-level await': 'import asyncio\nprint("go")\nawait asyncio.sleep(60)',
  'asyncio.run': 'import asyncio\nprint("go")\nasyncio.run(asyncio.sleep(60))',
})) {
  test(`Stop interrupts ${name}`, async () => {
    await app.script(source, { wait: false })
    await app.waitFor(name === 'a printing loop' ? 'spam' : 'go')
    await app.page.click('#run')
    await app.waitFor('exit code 130', 5000)
    assert.match(await app.output(), /KeyboardInterrupt/)
    assert.equal(await app.repl('1 + 1'), '2')
  })
}

test('Stop pressed right after Run is not lost', async () => {
  await app.repl("_ = open('/home/user/test.py', 'w').write('while True: pass')")
  await app.page.click('#files .open[title="test.py"]')
  for (const delay of [0, 5, 40]) {
    await app.page.click('#clear')
    await app.page.evaluate(async (ms) => {
      const wait = (t) => new Promise((resolve) => setTimeout(resolve, t))
      const run = document.querySelector('#run')
      run.click()
      while (run.textContent !== 'Stop') await wait(0)
      await wait(ms)
      run.click()
    }, delay)
    await app.waitFor('exit code 130', 5000)
    await app.idle()
  }
})

test('a program that swallows interrupts can be stopped by restarting', async () => {
  await app.script('while True:\n    try:\n        while True: pass\n    except KeyboardInterrupt: print("no")', { wait: false })
  await app.page.waitForTimeout(500)
  await app.page.click('#run')
  await app.waitFor('no')
  await app.page.click('#run')
  await app.waitFor('[Python restarted]')
  await app.idle()
  assert.equal(await app.repl('"back"'), "'back'")
})

test('edits to an imported module take effect on the next run', async () => {
  await app.script('VALUE = 1', { name: 'mod.py' })
  assert.match(await app.script('import mod\nprint("value", mod.VALUE)'), /value 1/)
  await app.script('VALUE = 2', { name: 'mod.py' })
  assert.match(await app.script('import mod\nprint("value", mod.VALUE)'), /value 2/)
})

test('large output is capped but complete at the end', async () => {
  const out = await app.script('for i in range(100_000): print(i)\nprint("end")')
  assert.match(out, /99999\nend\n/)
  assert.ok((await app.page.locator('#output .line').count()) <= 6001)
})

test('carriage returns and ANSI codes behave like a terminal', async () => {
  const out = await app.repl(String.raw`print("10%\r100%"); print("a\nb\x1b[1A\rX"); print(); print("\x1b[31mred\x1b[0m plain")`)
  assert.equal(out, '100%\nX\nb\nred plain')
  assert.match(await app.page.locator('.line span', { hasText: /^red$/ }).getAttribute('style'), /ansi-red/)
})

test('the shell commands work', async () => {
  assert.equal(await app.repl('!mkdir -p d/e && ls'), "shell: '&&' is not supported by this shell")
  await app.repl('!mkdir -p d/e')
  await app.repl('!echo hello "big  world" > d/a.txt')
  assert.equal(await app.repl('!cat d/*.txt'), 'hello big  world')
  await app.repl('!cp -r d d2')
  assert.equal(await app.repl('!grep -rn big d2'), '1:hello big  world')
  assert.match(await app.repl('!tree d2'), /├── a\.txt\s+└── e/)
  await app.repl('!rm -r d d2')
  assert.match(await app.repl('!ls d'), /No such file/)
  assert.match(await app.repl('!frobnicate'), /command not found/)
  await app.script('import sys; print(sys.argv[1:])')
  assert.equal(await app.repl('!python test.py a "b c"'), "['a', 'b c']")
  assert.match(await app.repl('!python nope.py'), /No such file/)
  assert.match(await app.repl('!rm -rf ~'), /refusing/)
})

test('Tab completes names', async () => {
  await app.repl('import math')
  await app.page.fill('#input', 'math.fact')
  await app.page.press('#input', 'Tab')
  await app.page.waitForFunction(() => document.querySelector('#input').value.startsWith('math.factorial('))
  await app.page.fill('#input', '')
})

test('files can be created, renamed and deleted; edits are saved', async () => {
  const { page } = app
  await page.click('#new-file')
  await page.fill('#ask-input', 'pkg/notes.txt')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.file-tab.active:has-text("notes.txt")')
  await page.click('.cm-content')
  await page.keyboard.type('remember me')
  await page.waitForTimeout(700)
  assert.equal(await app.repl("open('/home/user/pkg/notes.txt').read()"), "'remember me'")
  await page.selectOption('[aria-label="Actions for pkg/notes.txt"]', 'Rename')
  await page.fill('#ask-input', 'pkg/kept.txt')
  await page.keyboard.press('Enter')
  await page.waitForSelector('#files .open[title="pkg/kept.txt"]')
  assert.equal(await page.locator('.cm-content').innerText(), 'remember me')

  await page.reload()
  await app.idle()
  await page.waitForSelector('.file-tab.active:has-text("kept.txt")')
  assert.equal(await page.locator('.cm-content').innerText(), 'remember me')

  page.once('dialog', (d) => d.accept())
  await page.selectOption('[aria-label="Actions for pkg"]', 'Delete')
  await page.waitForSelector('#files .open[title="pkg"]', { state: 'detached' })
})

test('a second tab does not touch saved files', async () => {
  const second = new App(await context.newPage())
  await second.open(server.url)
  assert.match(await second.page.locator('#notice').innerText(), /already open in another tab/)
  await second.page.close()
})

test('HTML output is sandboxed', async () => {
  await app.repl('from spoon import HTML\ndisplay(HTML("<p id=p>hi</p><script>try{parent.document.title=1}catch(e){p.textContent=\'blocked\'}</script>"))')
  await app.page.frameLocator('.block iframe').getByText('blocked').waitFor()
})

test('variables are listed', async () => {
  await app.repl('answer = 42')
  await app.page.click('#tab-variables')
  assert.match(await app.page.locator('#variables').innerText(), /answer\s*int\s*42/)
  await app.page.click('#tab-files')
})

test('threads fail with a clear error', async () => {
  assert.match(await app.repl('import threading; threading.Thread(target=print).start()'), /RuntimeError/)
})

test('no uncaught page errors', () => {
  // Playwright's own service worker blocking throws inside sandboxed frames
  assert.deepEqual(app.errors.filter((e) => !e.includes('Service worker is disabled')), [])
})
