// @tier integration @area ops
// #93 unit: flushAndExit waits for queued writes, never exits early, never hangs on a dead stream, and keeps the code.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { Writable } from 'node:stream'
import { flushAndExit, flushStream } from '../src/cli/exit.mjs'

const EXIT_MJS = new URL('../src/cli/exit.mjs', import.meta.url).href

function slowSink() {
  const done = []
  const pending = []
  const w = new Writable({
    write(chunk, _enc, cb) { pending.push(() => { done.push(chunk.length); cb() }) },
  })
  return { w, done, release: () => { while (pending.length) pending.shift()() } }
}

test('#93 flushStream resolves only after every earlier write completed', async () => {
  const { w, done, release } = slowSink()
  w.write('a'.repeat(100))
  w.write('b'.repeat(200))
  let flushed = false
  const p = flushStream(w).then(() => { flushed = true })
  await new Promise(r => setImmediate(r))
  assert.equal(flushed, false, 'must not resolve while writes are still queued')
  release() // completes the first write; the stream then hands over the next ones
  for (let i = 0; i < 5 && !flushed; i++) { await new Promise(r => setImmediate(r)); release() }
  await p
  assert.deepEqual(done.slice(0, 2), [100, 200])
})

test('#93 flushStream resolves at once for missing, destroyed or ended streams', async () => {
  await flushStream(null)
  const d = new Writable({ write(_c, _e, cb) { cb() } }); d.destroy()
  await flushStream(d)
  const e = new Writable({ write(_c, _e, cb) { cb() } }); e.end()
  await flushStream(e)
})

test('#93 flushAndExit passes the exit code through unchanged (0, 1, 2)', async () => {
  for (const code of [0, 1, 2]) {
    let seen = null
    const { w, release } = slowSink()
    w.write('x')
    const p = flushAndExit(code, { streams: [w], exit: c => { seen = c } })
    assert.equal(seen, null, 'exit must wait for the flush')
    release()
    await p
    assert.equal(seen, code)
  }
})

test('#93 real process: 1 MiB to a pipe then flushAndExit(3) arrives whole with exit 3', async () => {
  const n = 1024 * 1024
  const code = `import(${JSON.stringify(EXIT_MJS)}).then(async ({ flushAndExit }) => { process.stdout.write('z'.repeat(${n})); await flushAndExit(3) })`
  const { bytes, status } = await new Promise(res => {
    let b = 0
    const c = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] })
    c.stdout.on('data', d => { b += d.length })
    c.on('close', s => res({ bytes: b, status: s }))
  })
  assert.equal(status, 3)
  assert.equal(bytes, n)
})
