// @tier render
// #253 OPT-3 slice 2: configurable multi-slot render semaphore (IC_RENDER_SLOTS), per-slot shared
// Chromium concurrency, FIFO fairness, non-zero slot crash recovery, multi-slot sweep/teardown,
// multi-worktree isolation and render-lock-trace observability.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { createFileGate, waitUntil } from './helpers/deterministic.mjs'
import {
  launchesOf,
  removeProbe,
  runCrossWorktreeQuotaProbe,
  runMultiSlotConcurrentProbe,
  runMultiSlotSigtermProbe,
  runMultiWorktreeMultiSlotProbe,
  runPerSlotCrashIsolationProbe,
  runSaturatedMachineProbe,
  runKilledWorkerQuotaProbe,
  spawnCollect,
  standInChromium,
} from './helpers/k253-slots-probe.mjs'
import {
  PROBE_QUOTA_WAIT_MS, acquireRenderLock, defaultRenderSlots, findChromium, renderLockDir, requestRetirement, resolveRenderSlots,
  shouldRetryEnqueueError, shutdownSharedBrowser, slotLockDir, sweepRenderLocks,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const helperUrl = new URL('./helpers/real-render.mjs', import.meta.url).href
const binary = findChromium()
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid
const pidGone = pid => {
  try { process.kill(pid, 0); return false } catch (err) { return err?.code === 'ESRCH' }
}

const tickets = dir => {
  try { return readdirSync(`${dir}.queue`).sort() } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
}

function lockRoot(t, prefix = 'ic-lock-test-') {
  const root = makeTempRoot(prefix)
  t.after(() => removeTempRoot(root))
  return root
}

// ── 1. Pure unit & semaphore contract tests (no Chromium required) ───────────────────────────────────────────

test('#253 defaultRenderSlots and resolveRenderSlots pick safe local/CI defaults and reject invalid values', () => {
  // Local conservative scaling by CPU count (default 2 on >=3 cores avoids parallel-worktree CPU saturation;
  // IC_RENDER_SLOTS=3 remains explicitly configurable for single-worktree runs).
  assert.equal(defaultRenderSlots({ env: {}, cpus: 1 }), 1)
  assert.equal(defaultRenderSlots({ env: {}, cpus: 2 }), 1)
  assert.equal(defaultRenderSlots({ env: {}, cpus: 3 }), 2)
  assert.equal(defaultRenderSlots({ env: {}, cpus: 4 }), 2)
  assert.equal(defaultRenderSlots({ env: {}, cpus: 7 }), 2)
  assert.equal(defaultRenderSlots({ env: {}, cpus: 8 }), 2)
  assert.equal(defaultRenderSlots({ env: {}, cpus: 10 }), 2)
  // Degenerate CPU values fall back conservatively to 1
  assert.equal(defaultRenderSlots({ env: {}, cpus: 0 }), 1)
  assert.equal(defaultRenderSlots({ env: {}, cpus: -4 }), 1)
  assert.equal(defaultRenderSlots({ env: {}, cpus: Number.NaN }), 1)
  // CI scaling: 1 on <=3 cores, 2 on >=4 cores
  assert.equal(defaultRenderSlots({ env: { CI: 'true' }, cpus: 2 }), 1)
  assert.equal(defaultRenderSlots({ env: { CI: '1' }, cpus: 3 }), 1)
  assert.equal(defaultRenderSlots({ env: { CI: 'true' }, cpus: 4 }), 2)
  assert.equal(defaultRenderSlots({ env: { CI: '1' }, cpus: 16 }), 2)
  assert.equal(defaultRenderSlots({ env: { CI: 'false' }, cpus: 8 }), 2)
  assert.equal(defaultRenderSlots({ env: { CI: '0' }, cpus: 4 }), 2)

  // Enqueue transient race retry policy (including macOS APFS rmdir-vs-open EINVAL)
  assert.equal(shouldRetryEnqueueError({ code: 'ENOENT' }, { platform: 'linux', attempt: 1 }), true)
  assert.equal(shouldRetryEnqueueError({ code: 'EEXIST' }, { platform: 'linux', attempt: 1 }), true)
  assert.equal(shouldRetryEnqueueError({ code: 'EINVAL' }, { platform: 'darwin', attempt: 1 }), true)
  assert.equal(shouldRetryEnqueueError({ code: 'EINVAL' }, { platform: 'darwin', attempt: 50 }), false)
  assert.equal(shouldRetryEnqueueError({ code: 'EINVAL' }, { platform: 'linux', attempt: 1 }), false)
  assert.equal(shouldRetryEnqueueError({ code: 'EPERM' }, { platform: 'win32', attempt: 1 }), true)
  assert.equal(shouldRetryEnqueueError({ code: 'EPERM' }, { platform: 'win32', attempt: 50 }), false)
  assert.equal(shouldRetryEnqueueError({ code: 'EACCES' }, { platform: 'darwin', attempt: 1 }), false)

  // Explicit IC_RENDER_SLOTS env & override validation
  assert.equal(resolveRenderSlots({ env: { IC_RENDER_SLOTS: '1' } }), 1)
  assert.equal(resolveRenderSlots({ env: { IC_RENDER_SLOTS: '2' } }), 2)
  assert.equal(resolveRenderSlots({ env: { IC_RENDER_SLOTS: ' 3 ' } }), 3)
  assert.equal(resolveRenderSlots({ env: { IC_RENDER_SLOTS: '16' } }), 16)
  assert.equal(resolveRenderSlots({ slots: 2, env: { IC_RENDER_SLOTS: 'bad' } }), 2)

  for (const bad of ['', '   ', '0', '-1', '1.5', 'NaN', '17', '2px', 'Infinity', '+2', '0x2', '2e0']) {
    assert.throws(() => resolveRenderSlots({ env: { IC_RENDER_SLOTS: bad } }), /IC_RENDER_SLOTS/, `rejects ${JSON.stringify(bad)}`)
  }
  for (const bad of [0, -1, 1.5, 17, '2', Number.NaN]) {
    assert.throws(() => resolveRenderSlots({ slots: bad }), /render slots/, `rejects explicit ${JSON.stringify(bad)}`)
  }
  assert.throws(() => slotLockDir('/tmp/x.lock', -1), /render slot/)
  assert.throws(() => slotLockDir('/tmp/x.lock', 1.5), /render slot/)
})

test('#253 multi-slot semaphore grants up to N concurrent slots, blocks N+1 with multi-owner diagnostics, and prefers lowest free slot', async t => {
  const root = lockRoot(t)
  const dir = join(root, 'render.lock')

  const r0 = await acquireRenderLock({ dir, slots: 3, timeoutMs: 3000 })
  const r1 = await acquireRenderLock({ dir, slots: 3, timeoutMs: 3000 })
  const r2 = await acquireRenderLock({ dir, slots: 3, timeoutMs: 3000 })
  assert.equal(r0.slot, 0)
  assert.equal(r1.slot, 1)
  assert.equal(r2.slot, 2)
  assert.equal(r0.slotDir, dir)
  assert.equal(r1.slotDir, `${dir}.slot-1`)
  assert.equal(r2.slotDir, `${dir}.slot-2`)
  assert.equal(existsSync(dir), true)
  assert.equal(existsSync(`${dir}.slot-1`), true)
  assert.equal(existsSync(`${dir}.slot-2`), true)

  await assert.rejects(acquireRenderLock({ dir, slots: 3, timeoutMs: 40 }), err => {
    return err.message.includes('40ms')
      && err.message.includes('owners(slots=3)=')
      && err.message.includes(`slot0:${r0.owner}`)
      && err.message.includes(`slot1:${r1.owner}`)
      && err.message.includes(`slot2:${r2.owner}`)
  })

  // Release slot 0: next waiter prefers lowest free slot (slot 0) without disturbing slots 1 and 2.
  r0()
  assert.equal(existsSync(dir), false)
  assert.equal(existsSync(`${dir}.slot-1`), true)
  const r0Next = await acquireRenderLock({ dir, slots: 3 })
  assert.equal(r0Next.slot, 0)
  // Stale late release of r0 must not touch r0Next!
  r0()
  assert.deepEqual(readdirSync(dir), [r0Next.owner])

  r0Next()
  r1()
  r2()
  assert.deepEqual(readdirSync(root), [])
})

test('#253 multi-slot FIFO fairness: cross-process handoff preserves arrival order with zero overtaking even on simultaneous dual-slot release', async t => {
  const root = lockRoot(t)
  const dir = join(root, 'render.lock')
  const orderLog = join(root, 'order.log')
  const r0 = await acquireRenderLock({ dir, slots: 2, timeoutMs: 3000 })
  const r1 = await acquireRenderLock({ dir, slots: 2, timeoutMs: 3000 })

  const childCode = `
    import { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs'
    const o = JSON.parse(process.argv[1])
    const { acquireRenderLock } = await import(o.helperUrl)
    const release = await acquireRenderLock({ dir: o.dir, slots: 2, timeoutMs: 25_000 })
    appendFileSync(o.orderLog, JSON.stringify({ name: o.name, slot: release.slot }) + '\\n')
    writeFileSync(o.readyPath + '.tmp', String(release.slot))
    renameSync(o.readyPath + '.tmp', o.readyPath)
    while (!existsSync(o.releasePath)) await new Promise(r => setTimeout(r, 15))
    release()
  `
  const env = { ...process.env, TMPDIR: root }
  if (process.platform === 'win32') env.TEMP = env.TMP = root
  delete env.NODE_TEST_CONTEXT
  delete env.IC_RENDER_SLOTS

  const gates = {}
  const kids = []
  for (const name of ['c1', 'c2', 'c3', 'c4']) {
    gates[name] = createFileGate(root, `fifo-${name}`)
    const proc = spawn(process.execPath, ['--input-type=module', '-e', childCode, JSON.stringify({
      helperUrl, dir, orderLog, name, readyPath: gates[name].readyPath, releasePath: gates[name].releasePath,
    })], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    proc.stderr.on('data', d => { stderr += String(d) })
    const exit = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })))
    t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL') })
    kids.push({ name, proc, exit, stderr: () => stderr })
    await waitUntil(() => tickets(dir).length === kids.length, { timeoutMs: 15_000, label: `${name} queued` })
  }

  // Release BOTH slots at once AND enqueue a same-tick late arrival. Only c1 and c2 may enter first.
  r0()
  r1()
  const late = acquireRenderLock({ dir, slots: 2, timeoutMs: 25_000, signal: t.signal }).then(rel => {
    appendFileSync(orderLog, JSON.stringify({ name: 'late', slot: rel.slot }) + '\n')
    return rel
  })

  await Promise.all([
    gates.c1.waitReady({ timeoutMs: 15_000, label: 'c1 acquired' }),
    gates.c2.waitReady({ timeoutMs: 15_000, label: 'c2 acquired' }),
  ])
  const firstTwo = readFileSync(orderLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(firstTwo.map(x => x.name), ['c1', 'c2'], 'c1 and c2 acquire strictly in FIFO order')
  assert.deepEqual(firstTwo.map(x => x.slot).sort(), [0, 1], 'c1 and c2 concurrently hold distinct slots')
  assert.equal(gates.c3.isReady(), false, 'c3 remains queued while both slots are held')

  gates.c1.release('go')
  await gates.c3.waitReady({ timeoutMs: 15_000, label: 'c3 acquired after c1' })
  assert.equal(gates.c4.isReady(), false, 'c4 waits behind c3')

  gates.c2.release('go')
  await gates.c4.waitReady({ timeoutMs: 15_000, label: 'c4 acquired after c2' })

  gates.c3.release('go')
  gates.c4.release('go')
  const relLate = await late
  relLate()
  for (const kid of kids) assert.equal((await kid.exit).code, 0, `${kid.name} failed: ${kid.stderr()}`)

  const all = readFileSync(orderLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(all.map(x => x.name), ['c1', 'c2', 'c3', 'c4', 'late'])
  assert.equal(existsSync(dir), false)
  assert.equal(existsSync(`${dir}.slot-1`), false)
  assert.equal(existsSync(`${dir}.queue`), false)
})

test('#253 non-zero slot crash recovery: process.exit, SIGKILL and expired owner on slot-1 reclaim cleanly without disturbing live slot-0', async t => {
  const root = lockRoot(t)
  const dir = join(root, 'render.lock')
  const slot1Dir = slotLockDir(dir, 1)
  const r0 = await acquireRenderLock({ dir, slots: 2 })
  assert.equal(r0.slot, 0)
  const slot0Owner = r0.owner

  const runSlot1Child = code => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { acquireRenderLock } from ${JSON.stringify(helperUrl)}
    const rel = await acquireRenderLock({ dir: process.argv[1], slots: 2, timeoutMs: 3000 })
    if (rel.slot !== 1) process.exit(99)
    ${code}
  `, dir], { timeout: 5000 })

  // 1) process.exit releases slot-1 cleanly while slot-0 stays intact.
  const exited = runSlot1Child('process.exit(19)')
  assert.equal(exited.status, 19)
  assert.equal(existsSync(slot1Dir), false, 'slot-1 removed on process.exit')
  assert.deepEqual(readdirSync(dir), [slot0Owner], 'slot-0 untouched')

  // 2) SIGKILL leaves dead PID marker on slot-1; next waiter reclaims slot-1 cleanly.
  const killed = runSlot1Child("process.kill(process.pid, 'SIGKILL')")
  if (process.platform === 'win32') assert.notEqual(killed.status, 0)
  else assert.equal(killed.signal, 'SIGKILL')
  assert.ok(readdirSync(slot1Dir)[0].startsWith(`${killed.pid}-`), 'dead PID marker on slot-1')
  const r1 = await acquireRenderLock({ dir, slots: 2, timeoutMs: 2000 })
  assert.equal(r1.slot, 1)
  assert.deepEqual(readdirSync(dir), [slot0Owner], 'slot-0 still untouched after slot-1 dead-PID reclaim')
  r1()
  assert.equal(existsSync(slot1Dir), false)

  // 3) Expired marker with live PID on slot-1 is reclaimed cleanly without touching slot-0.
  mkdirSync(join(slot1Dir, `${process.pid}-${Date.now() - 180_000}-expired`), { recursive: true })
  const r1Exp = await acquireRenderLock({ dir, slots: 2, timeoutMs: 2000 })
  assert.equal(r1Exp.slot, 1)
  assert.deepEqual(readdirSync(dir), [slot0Owner], 'slot-0 still untouched after slot-1 expired reclaim')
  r1Exp()
  r0()
  assert.deepEqual(readdirSync(root), [])
})

test('#253 sweepRenderLocks removes dead multi-slot locks, staging dirs and per-slot .browser.json while keeping live slots intact', t => {
  const root = lockRoot(t, 'ic-k253-sweep-')
  const prefix = basename(renderLockDir({ identity: 'sweep-k253', root })).replace(/[0-9a-f]{12}\.lock$/, '')
  const dead = deadPid()
  const now = Date.now()
  const mkDirEntry = (name, inner) => {
    mkdirSync(join(root, name), { recursive: true })
    if (inner) mkdirSync(join(root, name, inner))
    return name
  }
  const mkFile = (name, content, ageMs = 0) => {
    const p = join(root, name)
    writeFileSync(p, content)
    if (ageMs > 0) {
      const past = new Date(now - ageMs)
      utimesSync(p, past, past)
    }
    return name
  }

  // Dead / stale / corrupt entries that MUST be swept
  mkDirEntry(`${prefix}111111111111.lock.slot-1`, `${dead}-${now}-a`)
  mkDirEntry(`${prefix}111111111111.lock.slot-2`)
  mkDirEntry(`${prefix}111111111111.lock.slot-1-Ab12Cd`, `${dead}-${now}-Ab12Cd`)
  mkFile(`${prefix}111111111111.lock.slot-1.browser.json`, JSON.stringify({ v: 1, slot: 1, brokerPid: dead, browserPid: dead, ownerPid: dead }))
  mkFile(`${prefix}111111111111.lock.slot-2.browser.json`, '{corrupt', 30_000)
  mkFile(`${prefix}111111111111.lock.slot-1.browser.json.${dead}.tmp`, '{}')
  mkFile(`${prefix}111111111111.lock.slot-2.browser.json.${dead}-abcd1234.init`, '{}')

  // Live & unrelated entries that MUST be preserved
  const keep = [
    mkDirEntry(`${prefix}222222222222.lock`, `${process.pid}-${now}-s0`),
    mkDirEntry(`${prefix}222222222222.lock.slot-1`, `${process.pid}-${now}-s1`),
    mkFile(`${prefix}222222222222.lock.slot-1.browser.json`, JSON.stringify({ v: 1, slot: 1, brokerPid: process.pid, browserPid: process.pid, ownerPid: process.pid })),
    mkFile(`${prefix}222222222222.lock.slot-2.browser.json.${process.pid}.tmp`, '{}'),
    mkDirEntry(`${prefix}333333333333.lock.slot-0`, `${dead}-${now}-invalid0`),
    mkDirEntry(`${prefix}333333333333.lock.bak`, `${dead}-${now}-bak`),
  ]

  sweepRenderLocks(root)
  assert.deepEqual(readdirSync(root).sort(), keep.sort())
})

test('#253 shutdownSharedBrowser targets single slot or stops all owner-matching slots in parallel without disturbing other owners', async t => {
  const root = lockRoot(t, 'ic-k253-sd-')
  const lockDir = renderLockDir({ identity: 'k253-sd', root })
  const dummies = Array.from({ length: 3 }, () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }))
  t.after(() => {
    for (const p of dummies) { try { p.kill('SIGKILL') } catch {} }
  })

  const meta0 = `${lockDir}.browser.json`
  const meta1 = `${lockDir}.slot-1.browser.json`
  const meta2 = `${lockDir}.slot-2.browser.json`
  writeFileSync(meta0, JSON.stringify({ v: 1, slot: 0, brokerPid: dummies[0].pid, browserPid: dummies[0].pid, ownerPid: process.pid }) + '\n')
  writeFileSync(meta1, JSON.stringify({ v: 1, slot: 1, brokerPid: dummies[1].pid, browserPid: dummies[1].pid, ownerPid: process.pid }) + '\n')
  writeFileSync(meta2, JSON.stringify({ v: 1, slot: 2, brokerPid: dummies[2].pid, browserPid: dummies[2].pid, ownerPid: 999999 }) + '\n')

  // Targeted single-slot shutdown stops ONLY slot 1.
  const one = await shutdownSharedBrowser({ lockDir, slot: 1, ownerPid: process.pid })
  assert.equal(one.stopped, true)
  assert.equal(one.slot, 1)
  assert.equal(existsSync(meta1), false)
  assert.equal(pidGone(dummies[1].pid), true)
  assert.equal(existsSync(meta0), true, 'slot 0 untouched by targeted slot 1 shutdown')
  assert.equal(pidGone(dummies[0].pid), false)
  assert.equal(existsSync(meta2), true, 'slot 2 untouched')

  // All-slot shutdown stops remaining matching slot 0 while refusing owner-mismatched slot 2.
  const all = await shutdownSharedBrowser({ lockDir, ownerPid: process.pid })
  assert.equal(all.stopped, true)
  assert.equal(all.count, 1)
  assert.equal(existsSync(meta0), false)
  assert.equal(pidGone(dummies[0].pid), true)
  assert.equal(existsSync(meta2), true, 'foreign-owner slot 2 metadata preserved')
  assert.equal(pidGone(dummies[2].pid), false, 'foreign-owner slot 2 process preserved')
})

test('#253 high-frequency multi-process enqueue/release hammering on 2 slots completes with zero EINVAL/ENOENT errors and zero leftovers', async t => {
  const root = lockRoot(t)
  const dir = join(root, 'render.lock')
  const childCode = `
    const { helperUrl, dir, rounds } = JSON.parse(process.argv[1])
    const { acquireRenderLock } = await import(helperUrl)
    for (let i = 0; i < rounds; i++) {
      const release = await acquireRenderLock({ dir, slots: 2, timeoutMs: 25_000 })
      if (release.slot !== 0 && release.slot !== 1) throw new Error('unexpected slot ' + release.slot)
      release()
    }
  `
  const env = { ...process.env, TMPDIR: root }
  if (process.platform === 'win32') env.TEMP = env.TMP = root
  delete env.NODE_TEST_CONTEXT
  const kids = Array.from({ length: 6 }, () => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', childCode, JSON.stringify({
      helperUrl, dir, rounds: 20,
    })], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    proc.stderr.on('data', d => { stderr += String(d) })
    const exit = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })))
    t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL') })
    return { proc, exit, stderr: () => stderr }
  })
  const results = await Promise.all(kids.map(k => k.exit))
  for (let i = 0; i < results.length; i++) {
    assert.equal(results[i].code, 0, `hammer worker ${i} failed: ${kids[i].stderr()}`)
  }
  assert.deepEqual(readdirSync(root), [], 'zero lock/queue/staging leftovers after 120 concurrent handoffs')
})

test('#328 requestRetirement treats EINVAL as an exited host only on macOS and only once the marker is gone', t => {
  const root = lockRoot(t)
  // Each call gets its own marker. `gone` removes it before the write fails, like a host exiting mid-request.
  const attempt = (platform, code, { gone }) => {
    const marker = join(root, `${platform}-${code}-${gone}`)
    mkdirSync(marker)
    let writes = 0
    requestRetirement({ retire: join(marker, 'retire') }, {
      platform,
      write() {
        writes++
        if (gone) rmSync(marker, { recursive: true })
        throw Object.assign(new Error(`${code}: injected`), { code })
      },
    })
    return writes
  }
  assert.equal(attempt('darwin', 'EINVAL', { gone: true }), 1, 'macOS create-vs-rmdir race: the host has exited')
  assert.throws(() => attempt('darwin', 'EINVAL', { gone: false }), { code: 'EINVAL' }, 'the host is still there')
  for (const platform of ['linux', 'win32']) {
    assert.throws(() => attempt(platform, 'EINVAL', { gone: true }), { code: 'EINVAL' }, platform)
  }
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const code of ['EACCES', 'EPERM', 'ENOTDIR', 'EMFILE', 'EIO']) {
      assert.throws(() => attempt(platform, code, { gone: true }), { code }, `${platform} ${code}`)
    }
    for (const code of ['ENOENT', 'EEXIST']) assert.equal(attempt(platform, code, { gone: false }), 1, `${platform} ${code}`)
  }
})

test('#328 macOS: retirement requests racing real host exits hit EINVAL and never throw', {
  skip: process.platform !== 'darwin' && 'macOS create-vs-rmdir race',
  timeout: 30_000,
}, async t => {
  const root = lockRoot(t)
  const rounds = 1000
  const markerOf = i => join(root, `m-${i}`)
  for (let i = 0; i < rounds; i++) mkdirSync(markerOf(i))
  const gate = createFileGate(root, 'exits')
  // Another process removes the markers in order the way dropClaim() does, while this one keeps asking.
  const host = spawn(process.execPath, ['--input-type=module', '-e', `
    import { existsSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
    const [root, rounds, ready, release] = process.argv.slice(1)
    writeFileSync(ready, '')
    while (!existsSync(release)) {}
    for (let i = 0; i < Number(rounds); i++) {
      for (;;) {
        try { unlinkSync(root + '/m-' + i + '/retire') } catch (err) { if (err.code !== 'ENOENT') throw err }
        try { rmdirSync(root + '/m-' + i); break } catch (err) { if (err.code !== 'ENOTEMPTY') throw err }
      }
    }
  `, root, String(rounds), gate.readyPath, gate.releasePath], { stdio: ['ignore', 'ignore', 'pipe'] })
  t.after(() => { if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL') })
  let stderr = ''
  host.stderr.on('data', d => { stderr += String(d) })
  const exited = new Promise(resolve => host.once('exit', resolve))
  await gate.waitReady({ signal: t.signal })
  gate.release()
  const codes = {}
  const write = (...args) => {
    try { writeFileSync(...args) } catch (err) {
      codes[err.code] = (codes[err.code] || 0) + 1
      throw err
    }
  }
  for (let i = 0; i < rounds; i++) {
    while (existsSync(markerOf(i))) requestRetirement({ retire: join(markerOf(i), 'retire') }, { write })
  }
  assert.equal(await exited, 0, stderr)
  t.diagnostic(JSON.stringify(codes))
  assert.ok(codes.EINVAL > 0, `the race must actually produce EINVAL: ${JSON.stringify(codes)}`)
})

// ── 2. Real Chromium multi-slot integration probes ───────────────────────────────────────────────────────────

test('#253 multi-slot real Chromium: IC_RENDER_SLOTS=2 runs concurrent BrowserContexts, reuses 2 hosts, leaves 0 leftovers and accurate trace', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: PROBE_QUOTA_WAIT_MS + 90_000,
}, async t => {
  await runMultiSlotConcurrentProbe(t)
})

test('#253 multi-slot crash isolation: SIGKILLing peer slot Chromium leaves concurrent slot unaffected and respawns cleanly', {
  skip: (!binary && 'Chromium unavailable') || (process.platform === 'win32' && 'POSIX signals'),
  timeout: PROBE_QUOTA_WAIT_MS + 90_000,
}, async t => {
  await runPerSlotCrashIsolationProbe(t)
})

test('#253 multi-slot SIGTERM teardown: scripts/run-tests.mjs reaps all concurrent slot Chromium hosts within 1500ms grace', {
  skip: (!binary && 'Chromium unavailable') || (process.platform === 'win32' && 'POSIX signals'),
  timeout: PROBE_QUOTA_WAIT_MS + 90_000,
}, async t => {
  await runMultiSlotSigtermProbe(t)
})

// #391 The probe above used to wait out its 25 seconds for a slot that had already failed, and dropped the reason.
const squat = `const { writeFileSync, renameSync } = require('fs')
const server = require('http').createServer((q, r) => { r.statusCode = 404; r.end() }).listen(0, '127.0.0.1', () => {
  const [profile, taken] = process.argv.slice(1), { port } = server.address()
  writeFileSync(profile, port + '\\n/devtools/browser/stranger')
  writeFileSync(taken + '.tmp', String(port))
  renameSync(taken + '.tmp', taken)
})`
const noPort = 'for arg in "$@"; do shift; case "$arg" in --remote-debugging-port=*) ;; *) set -- "$@" "$arg";; esac; done'
// `shows` is the line of the Chromium that goes wrong. The healthy one may need longer than `readyMs` on a busy machine.
for (const [fault, fails, readyMs, reason, shows] of [
  ['its Chromium exits', () => "echo 'no usable display' >&2; exit 7", undefined,
    /^slot [01] failed while waiting for both slots to hold Chromium: Error: Chromium exited before DevTools came up \(code=7 signal=null\)\n.*\nno usable display/],
  ['its Chromium never opens a DevTools port', () => noPort, 4000,
    /^timed out after 4000ms .*\nslot [01] is not ready\n.*\.host: Chromium pid \d+ runs, but has not reported a DevTools port\n[^]*\nslot [01] is ready: \{/,
    /has not reported a DevTools port/],
  // Chromium binds a free port itself now, so nothing real does this any more: the profile names the port of a stranger.
  ['another process has its DevTools port', root => `for arg in "$@"; do case "$arg" in --user-data-dir=*) profile="\${arg#*=}";; esac; done
mkdir -p "$profile"
'${process.execPath}' -e "${squat}" "$profile/DevToolsActivePort" '${root}/taken' </dev/null >/dev/null 2>&1 &
until [ -f '${root}/taken' ]; do sleep 0.05; done
for arg in "$@"; do shift; case "$arg" in --remote-debugging-port=*) arg="--remote-debugging-port=$(cat '${root}/taken')";; esac; set -- "$@" "$arg"; done`, 4000,
    /^timed out after 4000ms .*\nslot [01] is not ready\n.*\.host: Chromium pid \d+ runs, DevTools port \d+: 127\.0\.0\.1 is something else \(HTTP 404\), \[::1\] (?:is Chromium|does not answer).*\n[^]*\nslot [01] is ready: \{/,
    /127\.0\.0\.1 is something else/],
]) {
  test(`#391 a slot that cannot get ready because ${fault} is reported with that reason`, {
    skip: (!binary && 'Chromium unavailable') || (process.platform === 'win32' && 'POSIX shell'),
    timeout: PROBE_QUOTA_WAIT_MS + 90_000,
  }, async t => {
    // The first launch is the real one, the second goes wrong. The stand-in writes into the probe's own directory, which
    // stays until all its processes have ended (#397).
    const env = root => ({ INFINITE_CODE_CHROMIUM: standInChromium(root, { binary, fails: fails(root) }) })
    await assert.rejects(runMultiSlotSigtermProbe(t, { env, readyMs, shows }), { message: reason })
  })
}

test('#436 a healthy slot that needs longer than the budget of the one that goes wrong is still reported as ready', {
  skip: (!binary && 'Chromium unavailable') || (process.platform === 'win32' && 'POSIX shell'),
  timeout: PROBE_QUOTA_WAIT_MS + 90_000,
}, async t => {
  // No Chromium is up within 1ms, however fast the machine.
  const env = root => ({ INFINITE_CODE_CHROMIUM: standInChromium(root, { binary, fails: noPort }) })
  await assert.rejects(runMultiSlotSigtermProbe(t, { env, readyMs: 1, shows: /has not reported a DevTools port/ }), {
    message: /^timed out after 1ms .*\nslot [01] is not ready\n.*\.host: Chromium pid \d+ runs, but has not reported a DevTools port\n[^]*\nslot [01] is ready: \{/,
  })
})

test('#401 of two launches at the same moment only one is the real Chromium, and each is on record', {
  skip: process.platform === 'win32' && 'POSIX shell',
  timeout: 30_000,
}, async t => {
  const root = realpathSync(lockRoot(t, 'ic-k401-'))
  // The mkdir of Ubuntu 26.04 (uutils 0.10) at its worst: both launches have looked before either creates.
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'mkdir'), `#!/bin/sh
[ -e "$1" ] && exit 1
: > '${root}/looked.'$$
n=0; while set -- "$1" '${root}/looked.'*; [ $# -lt 3 ] && [ $n -lt 500 ]; do sleep 0.02; n=$((n+1)); done
/bin/mkdir "$1" 2>/dev/null || [ -d "$1" ]
`, { mode: 0o755 })
  const launcher = standInChromium(root, { binary: '/bin/echo', fails: 'exit 7' })
  const launches = [0, 1].map(slot => spawnCollect(launcher, ['--user-data-dir=/profile', '--other'], {
    env: { PATH: `${bin}:${process.env.PATH}`, IC_SHARED_BROWSER_CONFIG: JSON.stringify({ host: { slot: 9 }, slot, metaFile: 'secret' }) },
  }))
  await Promise.all(launches.map(run => run.closed))
  assert.deepEqual(launches.map(run => run.proc.exitCode).sort(), [0, 7], launches.map(run => run.stderr()).join(''))
  const real = launches.findIndex(run => run.proc.exitCode === 0)
  assert.equal(launches[real].stdout(), '--user-data-dir=/profile --other\n')
  const line = (slot, way) => new RegExp(`^launch pid ${launches[slot].proc.pid} slot ${slot} at \\d\\d:\\d\\d:\\d\\dZ, ${way}: --user-data-dir=/profile; now `)
  const records = launchesOf(root).sort((a, b) => a.includes('goes wrong') - b.includes('goes wrong'))
  assert.equal(records.length, 2, records.join('\n'))
  assert.match(records[0], line(real, 'the real one'))
  assert.match(records[1], line(1 - real, 'goes wrong'))
})

test('#401 a probe whose slots both get ready against expectation reports every launch, slot and Chromium', {
  skip: (!binary && 'Chromium unavailable') || (process.platform === 'win32' && 'POSIX shell'),
  timeout: PROBE_QUOTA_WAIT_MS + 90_000,
}, async t => {
  // Nothing goes wrong with the second launch either.
  const env = root => ({ INFINITE_CODE_CHROMIUM: standInChromium(root, { binary, fails: '' }) })
  await assert.rejects(runMultiSlotSigtermProbe(t, { env }), ({ message }) => {
    assert.match(message, /^both slots hold Chromium, but one of its launches should have gone wrong\nlaunch pid /)
    const launches = [...message.matchAll(/^launch pid (\d+) slot ([01]) at \S+Z, (.+?): --remote-debugging-port=0 --user-data-dir=\S+; now [A-Z]\S* \S/gm)]
    assert.deepEqual(launches.map(([, , slot]) => slot).sort(), ['0', '1'], message)
    assert.deepEqual(launches.map(([, , , way]) => way).sort(), ['goes wrong', 'the real one'], message)
    const ready = [...message.matchAll(/^slot [01] is ready: (\{.*\})$/gm)].map(([, info]) => JSON.parse(info))
    assert.deepEqual(ready.map(({ slot, browserPid }) => `${browserPid} ${slot}`).sort(), launches.map(([, pid, slot]) => `${pid} ${slot}`).sort(), message)
    for (const { browserPid } of ready) assert.match(message, new RegExp(`\\.host: Chromium pid ${browserPid} runs, DevTools port \\d+: 127\\.0\\.0\\.1 is Chromium`))
    return true
  })
})

// #397 How these probes clean up, without a Chromium. An empty claim directory used to count as the end of all processes.
const posixProcesses = { skip: process.platform === 'win32' && 'POSIX processes', timeout: 60_000 }
const idle = 'setInterval(() => {}, 1000)'

function probeRoot() {
  const root = realpathSync(makeTempRoot('ic-k397-probe-'))
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  return { root, tmp }
}

/** A process group of its own, like a shared browser host. */
function background(t, command, args, options) {
  const proc = spawn(command, args, { ...options, stdio: 'ignore', detached: true })
  t.after(() => { try { process.kill(-proc.pid, 'SIGKILL') } catch {} })
  return { pid: proc.pid, exit: new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal }))) }
}

test('#397 a probe directory outlives a host that still writes into it after its claim is gone', posixProcesses, async t => {
  const { root, tmp } = probeRoot()
  const run = spawnCollect(process.execPath, ['-e', idle])
  // Like the real one, only its environment names the directory. When the run has ended it drops its claim, writes on
  // for a while and ends by itself.
  const host = background(t, process.execPath, ['--input-type=module', '-e', `
    import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
    const dir = process.env.TMPDIR
    const claim = dir + '/infinite-code-render-k397.lock.host'
    const owner = claim + '/' + process.pid + '-1-abcdef'
    process.on('SIGTERM', () => {})
    mkdirSync(owner, { recursive: true })
    writeFileSync(owner + '/holder.json', '{}')
    writeFileSync(dir + '/ready.tmp', '')
    renameSync(dir + '/ready.tmp', dir + '/ready')
    for (;;) {
      try { process.kill(Number(process.argv[1]), 0) } catch { break }
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    rmSync(claim, { recursive: true })
    for (let i = 0, until = Date.now() + 800; Date.now() < until; i++) {
      writeFileSync(dir + '/' + i + '.browser.json.init', '')
      await new Promise(resolve => setTimeout(resolve, 1))
    }
  `, String(run.proc.pid), '--shared-browser-host'], { env: { ...process.env, TMPDIR: tmp } })
  await waitUntil(() => existsSync(join(tmp, 'ready')), { label: 'the host to hold its claim', signal: t.signal })
  await removeProbe(root, [run])
  assert.equal(existsSync(root), false)
  assert.deepEqual(await host.exit, { code: 0, signal: null }, 'the directory was there for every write of the host')
})

test('#397 the cleanup of a probe ends what its runs started and what works in its directory, and nothing else', posixProcesses, async t => {
  const { root, tmp } = probeRoot()
  // Neither the arguments nor the environment of these two say where they belong. The first one ignores SIGTERM and
  // outlives the run that started it, the second only has its working directory there.
  const pidFile = join(root, 'stubborn')
  const run = spawnCollect(process.execPath, ['-e', `
    const { renameSync, writeFileSync } = require('fs')
    const child = require('child_process').spawn('/bin/sh', ['-c', 'trap "" TERM; while :; do /bin/sleep 0.1; done'], { detached: true, stdio: 'ignore', env: {}, cwd: '/' })
    writeFileSync(process.argv[1] + '.tmp', String(child.pid))
    renameSync(process.argv[1] + '.tmp', process.argv[1])
    ${idle}
  `, pidFile])
  const worker = background(t, '/bin/sleep', ['600'], { env: {}, cwd: tmp })
  // The name of its directory only begins like that of the probe.
  const stranger = background(t, process.execPath, ['-e', idle, `${root}-2/file`], { env: { ...process.env, TMPDIR: `${root}2/tmp` } })
  await waitUntil(() => existsSync(pidFile), { label: 'the run to start its child', signal: t.signal })
  const stubborn = Number(readFileSync(pidFile, 'utf8'))
  t.after(() => { try { process.kill(-stubborn, 'SIGKILL') } catch {} })
  await removeProbe(root, [run], { steps: [{ signal: 'SIGTERM', ms: 500 }, { signal: 'SIGKILL', ms: 10_000 }] })
  assert.equal(existsSync(root), false)
  assert.equal(run.ended(), true)
  assert.deepEqual(await worker.exit, { code: null, signal: 'SIGTERM' })
  // Dead, only its new parent may still have to collect it.
  await waitUntil(() => pidGone(stubborn), { timeoutMs: 5000, label: 'the child that ignored SIGTERM to be gone', signal: t.signal })
  assert.equal(pidGone(stranger.pid), false, 'a process of somebody else is left alone')
})

test('#397 a probe that cannot be cleaned up says which processes and files are left', posixProcesses, async t => {
  const { root, tmp } = probeRoot()
  const host = background(t, process.execPath, ['-e', idle, '--', '--shared-browser-host'], { env: { ...process.env, TMPDIR: tmp, K397: 'not for the log' } })
  // Signal 0 ends nobody.
  await assert.rejects(removeProbe(root, [], { steps: [{ signal: 0, ms: 300 }] }), ({ message }) => {
    assert.match(message, /^the probe has not ended, .* stays:\n {2}pid \d+ ppid \d+ pgid \d+ \S+ .* --shared-browser-host$/)
    assert.ok(message.includes(`${root} stays:\n  pid ${host.pid} `), message)
    return true
  })
  assert.equal(existsSync(tmp), true, 'the directory of a live process stays')

  const locked = join(tmp, 'locked')
  mkdirSync(locked)
  writeFileSync(join(locked, 'late.init'), '')
  chmodSync(locked, 0o500)
  t.after(() => { try { chmodSync(locked, 0o700) } catch {} })
  if (process.getuid() === 0) t.diagnostic('root may remove anything')
  else {
    await assert.rejects(removeProbe(root), err => {
      assert.ok(err.message.startsWith(`${err.cause.message}\nleft in ${root}: 3\n`), err.message)
      assert.match(err.message, /\n {2}tmp\/locked\/late\.init\n(?: {2}.*\n)*processes that use it: none$/)
      assert.equal(err.code, err.cause.code)
      return true
    })
    assert.deepEqual(await host.exit, { code: null, signal: 'SIGTERM' })
  }
  chmodSync(locked, 0o700)
  await removeProbe(root)
  assert.equal(existsSync(root), false)
})

test('#253 multi-worktree x multi-slot isolation: 2 concurrent worktrees with IC_RENDER_SLOTS=2 under shared TMPDIR stay isolated with 0 leftovers', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: PROBE_QUOTA_WAIT_MS + 90_000,
}, async t => {
  await runMultiWorktreeMultiSlotProbe(t)
})

test('#318 machine-wide quota with real Chromium: 3 worktrees x 2 slots render at most 3 at once, hand tokens over in FIFO order and leave 0 leftovers', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: PROBE_QUOTA_WAIT_MS + 150_000,
}, async t => {
  const result = await runCrossWorktreeQuotaProbe(t)
  if (result?.samples) t.diagnostic(JSON.stringify({ samples: result.samples, handoffs: result.handoffs, distinctChromium: result.distinctChromium }))
})

test('#365 the multi-slot probe passes with unchanged assertions while other gates hold every machine-wide token', {
  skip: binary ? false : 'Chromium unavailable',
  timeout: PROBE_QUOTA_WAIT_MS + 90_000,
}, async t => {
  await runSaturatedMachineProbe(t)
})

test('#365 a SIGKILLed worker leaves a real Chromium holding the only token: the next waiter reclaims it', {
  skip: (!binary && 'Chromium unavailable') || (process.platform === 'win32' && 'POSIX process groups'),
  timeout: PROBE_QUOTA_WAIT_MS + 90_000,
}, async t => {
  await runKilledWorkerQuotaProbe(t)
})
