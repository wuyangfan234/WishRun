// @tier render @area ops
// #395 Chromium binds its DevTools port itself. A port that a test picked for it was free only at the time of asking:
// another process could take it first, and then one test talked to the browser or to the server of another.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  findChromium, freePorts, killOnAbort, launchChromium, openPage, readDevToolsPort, renderTest, stop,
} from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const ROOT = fileURLToPath(new URL('../', import.meta.url))

/** A server of somebody else, which answers like a Chromium with one open page. */
async function stranger(t, port = 0) {
  const requests = []
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.end(JSON.stringify([{ type: 'page', id: 'not yours' }]))
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
  return { requests, port: server.address().port }
}

test('#395 a port from freePorts() can be gone before its owner binds it, a port bound with listen(0) cannot', async t => {
  const [picked] = await freePorts(1)
  const thief = await stranger(t, picked)
  assert.equal(thief.port, picked, 'nothing holds the port between the two steps')
  await assert.rejects(stranger(t, picked), { code: 'EADDRINUSE' }, 'the owner comes too late')
  await fetch(`http://127.0.0.1:${picked}/json/list`)
  assert.deepEqual(thief.requests, ['GET /json/list'], 'and what is meant for the owner goes to the thief')

  const own = await stranger(t)
  await assert.rejects(stranger(t, own.port), { code: 'EADDRINUSE' })
})

test('#395 the DevTools port counts once Chromium has written it completely', t => {
  const { root } = tempDir(t, 'ic-k395-port-')
  assert.equal(readDevToolsPort(join(root, 'no-profile')), 0)
  for (const [text, port] of [
    ['', 0], ['610', 0], ['61003', 0], ['61003\n', 0], ['61003\n/devtools/browser/', 0],
    ['61003\n/devtools/browser/8710cd1c-b7a1-47be-954a-c0af03353ea0', 61003], ['1\n/devtools/browser/x\n', 1], ['65535\n/devtools/browser/x', 65535],
    ['0\n/devtools/browser/x', 0], ['65536\n/devtools/browser/x', 0], ['-1\n/devtools/browser/x', 0], ['x\n/devtools/browser/x', 0],
  ]) {
    writeFileSync(join(root, 'DevToolsActivePort'), text)
    assert.equal(readDevToolsPort(root), port, JSON.stringify(text))
  }
})

renderTest('#395 real Chromium: no process can take its DevTools port first, and neither a thief nor the owner of an old port hears from us', {
  skip: (!binary && 'Chromium unavailable') || (process.platform === 'win32' && 'POSIX shell'),
  timeout: 90_000,
}, async (signal, t) => {
  const { root } = tempDir(t, 'ic-k395-chrome-')
  const log = join(root, 'thief.log')
  // Starts Chromium. If the port was picked beforehand, somebody else has it a moment earlier and notes who calls.
  const launcher = join(root, 'chromium')
  writeFileSync(join(root, 'thief.cjs'), `const [port, log] = process.argv.slice(2)
const note = text => require('node:fs').appendFileSync(log, text + '\\n')
require('node:http').createServer((req, res) => { note(req.method + ' ' + req.url); res.writeHead(404).end() })
  .listen(Number(port), '127.0.0.1', () => note('took port ' + port))
`)
  writeFileSync(launcher, `#!/bin/sh
for arg in "$@"; do case "$arg" in --remote-debugging-port=*) port="\${arg#*=}";; esac; done
if [ "$port" != 0 ]; then
  '${process.execPath}' '${join(root, 'thief.cjs')}' "$port" '${log}' </dev/null >/dev/null 2>&1 &
  until [ -s '${log}' ]; do sleep 0.02; done
fi
exec '${binary}' "$@"
`, { mode: 0o755 })
  // Chromium leaves DevToolsActivePort behind when it ends. The port in it may belong to anybody by now.
  const other = await stranger(t)
  const userDataDir = join(root, 'used-before')
  mkdirSync(userDataDir)
  writeFileSync(join(userDataDir, 'DevToolsActivePort'), `${other.port}\n/devtools/browser/of-the-last-run`)

  await assert.rejects(launchChromium({ binary: launcher, userDataDir, debugPort: other.port }), /takes no debugPort/)
  let browser
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    for (const isolatedBrowser of [true, false]) {
      const failed = await launchChromium({ binary: launcher, userDataDir, isolatedBrowser }).then(value => { browser = value }, err => err)
      assert.equal(existsSync(log) ? readFileSync(log, 'utf8') : '', '', 'somebody took the DevTools port before Chromium and got these requests')
      assert.deepEqual(other.requests, [], 'these went to the port of an earlier Chromium')
      assert.ifError(failed)
      assert.equal(browser.shared, !isolatedBrowser)
      assert.equal(browser.proc.debugPort, browser.debugPort)
      await assert.rejects(stranger(t, browser.debugPort), { code: 'EADDRINUSE' }, 'whoever can know the port finds it taken')
      const page = await openPage(browser.debugPort)
      assert.equal(await page.evaluate('6 * 7'), 42)
      page.close()
      await stop(browser.proc)
    }
  } finally {
    unwatch()
    await stop(browser?.proc)
  }
})

test('#395 nothing in the repository picks the DevTools port of a Chromium beforehand', () => {
  // The helper refuses one. This is about scripts that start a browser themselves.
  const picked = [/--remote-debugging-port=(?:\$\{|[1-9])/, /\[[^\]]*(?:debug|devtools|cdp)[^\]]*\]\s*=\s*await\s+(?:\w+\.)?freePorts\(/i]
  const samples = ['test/browser-launch-mute-audio.test.mjs', 'test/k395-devtools-port.test.mjs']
  const found = ['test', 'scripts', '.agents'].filter(dir => existsSync(join(ROOT, dir)))
    .flatMap(dir => readdirSync(join(ROOT, dir), { recursive: true }).map(name => `${dir}/${name.replaceAll('\\', '/')}`))
    .filter(file => /\.(?:[cm]?js|sh|py)$|\/[^./]+$/.test(file) && !samples.includes(file))
    .filter(file => {
      let source
      try { source = readFileSync(join(ROOT, file), 'utf8') } catch { return false } // a directory
      return picked.some(pattern => pattern.test(source))
    })
  assert.deepEqual(found, [])
  for (const bad of ['`--remote-debugging-port=${port}`', "'--remote-debugging-port=9222'", 'const [port, mcpPort, debugPort] = await freePorts(3)', 'const [cdpPort] = await H.freePorts(1)']) {
    assert.ok(picked.some(pattern => pattern.test(bad)), bad)
  }
})
