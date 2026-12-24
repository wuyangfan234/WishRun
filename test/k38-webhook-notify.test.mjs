// @tier integration @area notify
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createCoreEngine, createOrchestrator, gitExec } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { startWebhookReceiver } from './helpers/webhook-receiver.mjs'

async function receiver(t, path, respond = res => res.end('ok')) {
  const hub = await startWebhookReceiver({ path, respond })
  t.after(() => hub.close())
  return hub
}

// Fake sctapi.ftqq.com on loopback. INFINITE_CODE_SERVERCHAN_BASE only exists for this redirect.
const KEY = 'SCT000000fakekey'
const ok = JSON.stringify({ code: 0, message: '', data: { pushid: '1', readkey: 'r' } })
async function serverchan(t, respond = res => res.end(ok)) {
  const hub = await receiver(t, '/' + KEY + '.send', respond)
  const previous = process.env.INFINITE_CODE_SERVERCHAN_BASE
  process.env.INFINITE_CODE_SERVERCHAN_BASE = hub.url
  t.after(() => {
    if (previous === undefined) delete process.env.INFINITE_CODE_SERVERCHAN_BASE
    else process.env.INFINITE_CODE_SERVERCHAN_BASE = previous
  })
  return hub
}

async function until(check) {
  const end = Date.now() + 10000
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await sleep(10)
  }
  assert.fail('deadline exceeded')
}

function setup(t) {
  const logs = [], events = [], waits = []
  let now = Date.parse('2026-01-01T12:00:00+08:00')
  const clock = () => now
  const advance = ms => { now += ms }
  const collect = (...args) => logs.push(args)
  const log = { info: collect, warn: collect, error: collect }
  const { root: dataDir, defer } = tempDir(t, 'ic-k38-')
  const core = createOrchestrator({
    dataDir, log, clock, emitEvent: (...args) => events.push(args),
    notificationSleep: async ms => { waits.push(ms); advance(ms) },
  })
  defer(() => core.dispose())
  const project = core.db.createProject({ name: 'local' })
  const card = async (kind = 'code') => (await core.createTodo({ projectId: project.id, title: 'Check', kind })).todo
  const ask = todo => core.askUser({ todoId: todo.id, title: 'Approve?' })
  const rpc = core.dispatchRpc
  const save = input => rpc('save-notifications', input)
  const history = async () => (await rpc('get-notifications')).deliveries
  const settled = (n = 1) => until(async () => {
    const rows = await history()
    return rows.length === n && rows.every(row => row.outcome !== 'queued') && rows
  })
  return { core, project, card, ask, rpc, save, history, settled, logs, events, log, waits, clock, advance, dataDir, defer }
}

test('#37 defaults, switches, deployment policy, decision window, Beijing quiet hours and channel spacing', async t => {
  const { hits } = await serverchan(t)
  const { core, card, ask, save, settled, history, advance, waits, rpc } = setup(t)
  const { settings } = await rpc('get-notifications')
  assert.equal(settings.feishu.enabled || settings.serverchan.enabled, false)
  assert.deepEqual(settings.serverchan, { enabled: false, key: '', channel: '', short: false })
  assert.equal(settings.legacyWebhookConfigured, false)
  assert.equal('webhook' in settings, false)
  assert.equal(settings.windowMinutes, 10)
  assert.deepEqual(Object.values(settings.events), Array(6).fill(false))
  const todo = await card()
  await save({ serverchan: { key: KEY, enabled: true } })
  await ask(todo)
  await card('deploy')
  await save({ events: { ask_user: true, deploy_pending: true }, quiet: { enabled: true } })
  const other = core.db.createProject({ name: 'no gate', requireHumanForDeploy: false })
  await core.createTodo({ projectId: other.id, title: 'no gate', kind: 'deploy' })
  assert.equal((await history()).length, 0)
  await ask(todo)
  await ask(todo)
  assert.equal((await settled())[0].count, 2)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].url, '/' + KEY + '.send')
  assert.match(hits[0].body.title, /^需你拍板 · #\d+ Check$/)
  assert.match(hits[0].body.desp, /confirm/)
  assert.match(hits[0].body.desp, /Approve/)
  await card('deploy')
  await settled(2)
  assert.deepEqual(waits, [30000])
  advance(570000)
  await ask(todo)
  await settled(3)
  advance((11 * 60 - 10) * 60000) // 23:00
  await ask(todo)
  advance(8 * 3600000 + 59 * 60000)
  await ask(todo)
  assert.equal((await history()).length, 3)
  advance(60000)
  const topic = core.db.createTopic({ title: 'Decision' })
  await core.askUser({ topicId: topic.id, title: 'Choose' })
  await settled(4)
  assert.deepEqual(hits.map(h => h.body.title.split(' · ')[0]), ['需你拍板', '部署待放行', '需你拍板', '需你拍板'])
  const link = /\[打开看板\]\(([^)]+)\)/.exec(hits[3].body.desp)[1]
  assert.equal(new URL(link).searchParams.get('topic'), topic.id)
})

test('#37/#77 signed Feishu and Server酱: masked GET/save/logs/events, explicit tests, last 20 results', async t => {
  const token = randomUUID(), secret = randomUUID()
  const { hits, url } = await receiver(t, '/' + token, (res, n) => {
    res.end(JSON.stringify({ code: n === 1 ? 19021 : 0, msg: token }))
  })
  const sct = await serverchan(t)
  const { core, card, ask, history, rpc, save, logs, events, log, clock, defer } = setup(t)
  const server = createStandaloneServer({ core, log })
  const { port } = await server.listen(0)
  defer(() => server.close())
  const base = 'http://127.0.0.1:' + port
  const saved = await save({ feishu: { url: url + '/' + token, secret }, serverchan: { key: KEY } })
  const view = await (await fetch(base + '/api/notifications')).json()
  assert.equal(view.ok, true)
  assert.match(view.settings.feishu.url, /\*{4}/)
  assert.equal(view.settings.feishu.secret, '****')
  assert.equal(view.settings.serverchan.key, 'SCT****')
  await save(view.settings)
  await ask(await card())
  assert.equal(hits.length + sct.hits.length, 0)
  assert.deepEqual(await history(), [])
  const send = channel => rpc('test-notification', { channel })
  assert.equal((await send('feishu')).result.outcome, 'rejected')
  assert.equal(hits.length, 1)
  const body = hits[0].body
  assert.equal(body.msg_type, 'text')
  assert.equal(body.timestamp, String(clock() / 1000))
  assert.ok(body.sign === createHmac('sha256', body.timestamp + '\n' + secret).digest('base64'))
  // The masked key from GET was saved back and still resolves to the real SendKey.
  assert.equal((await send('serverchan')).result.outcome, 'sent')
  assert.equal(sct.hits[0].url, '/' + KEY + '.send')
  assert.equal(sct.hits[0].headers['content-type'], 'application/json;charset=utf-8')
  assert.deepEqual(Object.keys(sct.hits[0].body).sort(), ['desp', 'title'])
  assert.equal(sct.hits[0].body.title, '测试通知 · WishRun')
  const bad = await fetch(base + '/api/rpc/save-notifications', { method: 'POST', body: JSON.stringify({ input: { feishu: { url: secret } } }) })
  assert.equal(bad.status, 400)
  const broken = await fetch(base + '/api/rpc/save-notifications', { method: 'POST', body: secret })
  assert.equal(broken.status, 400)
  assert.ok(!(await broken.text()).includes(secret.slice(0, 6)))
  for (let i = 0; i < 20; i++) await send('serverchan')
  const rows = await history()
  assert.equal(rows.length, 20)
  assert.equal(rows[0].id, 22)
  assert.equal(rows[0].channel, 'serverchan')
  const output = JSON.stringify([saved, view, logs, events, rows, await bad.text(), await rpc('get-state'), await rpc('get-diagnostics')])
  for (const value of [token, secret, KEY]) assert.ok(!output.includes(value), 'private setting leaked')
})

// #395 A Chromium that was started with a preassigned port polled this receiver, and its empty body ended the test above.
test('#395 requests meant for somebody else get a 4xx, break nothing and never count as a push', async t => {
  const token = randomUUID(), secret = randomUUID()
  const feishu = await receiver(t, '/' + token, res => res.end('{"code":0}'))
  const sct = await serverchan(t)
  const { history, rpc, save, waits } = setup(t)
  await save({ feishu: { url: feishu.url + '/' + token, secret }, serverchan: { key: KEY } })
  const post = (url, body) => fetch(url, { method: 'POST', body }).then(res => res.status)
  const strangers = async () => {
    for (const [hub, path] of [[feishu, '/' + token], [sct, '/' + KEY + '.send']]) {
      for (const poll of ['/json/list', '/json/version', path]) assert.equal((await fetch(hub.url + poll)).status, 404)
      assert.equal(await post(hub.url + '/other', '{"title":"x"}'), 404)
      for (const body of ['', '{"title":', 'null']) assert.equal(await post(hub.url + path, body), 400)
      // Hangs up in the middle of its body.
      const { hostname, port } = new URL(hub.url)
      const socket = connect(port, hostname)
      await once(socket, 'connect')
      socket.end(`POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{"title"`)
      await once(socket.resume(), 'close')
    }
  }
  await strangers()
  assert.equal(feishu.hits.length + sct.hits.length, 0)
  for (const channel of ['feishu', 'serverchan']) assert.equal((await rpc('test-notification', { channel })).result.outcome, 'sent')
  await strangers()
  const [{ body }] = feishu.hits
  assert.equal(body.sign, createHmac('sha256', body.timestamp + '\n' + secret).digest('base64'))
  assert.equal(sct.hits[0].body.title, '测试通知 · WishRun')
  assert.deepEqual([feishu.hits.length, sct.hits.length], [1, 1])
  assert.deepEqual((await history()).map(({ channel, outcome, attempts }) => [channel, outcome, attempts]), [['serverchan', 'sent', 1], ['feishu', 'sent', 1]])
  assert.deepEqual(waits, [])
  for (const { strays } of [feishu, sct]) assert.deepEqual(strays.map(({ status }) => status), Array(2).fill([404, 404, 404, 404, 400, 400, 400]).flat())
})

test('#77 Server酱: SendKey or .send link only, title cut by character, redacted Markdown desp, code≠0 is readable', async t => {
  const sct = await serverchan(t, (res, n) => res.end(n === 2
    ? JSON.stringify({ code: 40001, message: `bad key ${KEY} mcp_0123456789abcdef0123456789abcdef0123`, data: null })
    : ok))
  const { core, project, rpc, save, history, logs, events } = setup(t)
  const reject = async (input, code) => {
    const err = await save({ serverchan: input }).then(() => null, e => e)
    assert.equal(err?.status, 400, JSON.stringify(input))
    if (code) assert.equal(err.code, code)
    return err
  }
  // Web pages, referral links and look-alike hosts are not the API.
  for (const key of ['https://sct.ftqq.com/r/1000083', 'https://sct.ftqq.com/sendkey', 'sctp123tabcdef', 'SCT12',
    'http://sctapi.ftqq.com/' + KEY + '.send', 'https://sctapi.ftqq.com.evil.test/' + KEY + '.send', 'not a key', 'SCT****']) {
    const err = await reject({ key }, 'NOTIFY_SENDKEY_INVALID')
    assert.match(err.message, /SendKey（SCT 开头）.*sct\.ftqq\.com 网页地址/)
  }
  await reject({ enabled: true }, 'NOTIFY_SENDKEY_INVALID')
  for (const channel of ['abc', '9|66|1', '1234']) await reject({ key: KEY, channel })
  await reject({ key: KEY, short: 'yes' })
  // The whole .send link from the console works the same as the bare key.
  await save({ serverchan: { key: ' https://sctapi.ftqq.com/' + KEY + '.send ', channel: '9|66', short: true } })
  const raw = JSON.parse(core.db.db.prepare('SELECT notifications_json FROM settings WHERE id = 1').get().notifications_json)
  assert.deepEqual(raw.serverchan, { enabled: false, key: KEY, channel: '9|66', short: true })
  assert.equal('webhook' in raw, false)

  const title = '超长任务标题𠀋'.repeat(6) + '\n第二行 mcp_0123456789abcdef0123456789abcdef0123'
  const { todo } = await core.createTodo({ projectId: project.id, title })
  await save({ serverchan: { enabled: true }, events: { ask_user: true } })
  await core.askUser({ todoId: todo.id, title: '是否继续？ Bearer abc.def' })
  await until(() => sct.hits.length === 1)
  const [{ body, headers, url }] = sct.hits
  assert.equal(url, '/' + KEY + '.send')
  assert.equal(headers['content-type'], 'application/json;charset=utf-8')
  assert.deepEqual(Object.keys(body).sort(), ['channel', 'desp', 'short', 'title'])
  assert.equal(body.channel, '9|66')
  assert.ok(Array.from(body.title).length <= 32)
  assert.ok(body.title.endsWith('…'))
  assert.ok(!/[\r\n]/.test(body.title))
  assert.equal(body.title.toWellFormed(), body.title, 'no half surrogate pair')
  assert.ok(body.title.startsWith('需你拍板 · #' + todo.number + ' 超长任务标题𠀋'))
  assert.match(body.desp, /\*\*任务\*\*：/)
  assert.match(body.desp, /\[打开看板\]\(http:\/\/127\.0\.0\.1:47100\/\?todo=/)
  assert.match(body.desp, /北京时间/)
  assert.ok(!body.desp.includes('mcp_0123456789abcdef'), 'desp is redacted')
  assert.ok(!body.desp.includes('Bearer abc.def'))
  assert.ok(Buffer.byteLength(body.desp) <= 32 * 1024)
  assert.ok(Array.from(body.short).length <= 64)

  const { result, deliveries } = await rpc('test-notification', { channel: 'serverchan' })
  assert.equal(result.outcome, 'rejected')
  assert.equal(result.detail, 'bad key SCT**** mcp_<redacted>')
  assert.equal(deliveries[0].detail, 'bad key SCT**** mcp_<redacted>')
  assert.equal((await history())[1].outcome, 'sent')
  const output = JSON.stringify([await rpc('get-notifications'), logs, events, await rpc('get-state')])
  assert.ok(!output.includes(KEY), 'SendKey leaked')
  // Disabled channel: no request at all.
  await save({ serverchan: { enabled: false } })
  await core.askUser({ todoId: todo.id, title: 'again' })
  await sleep(50)
  assert.equal(sct.hits.length, 2)
})

test('#77 retired generic webhook: old row kept and flagged, never sent, channel=webhook is a 400', async t => {
  const legacy = await receiver(t, '/hook')
  const sct = await serverchan(t)
  const { core, project, log, dataDir, clock, defer } = setup(t)
  const old = { enabled: true, url: legacy.url + '/hook?token=' + randomUUID(), contentType: 'application/json', headers: [{ name: 'X-Key', value: randomUUID() }] }
  core.db.db.prepare('UPDATE settings SET notifications_json = ? WHERE id = 1')
    .run(JSON.stringify({ events: { ask_user: true }, minIntervalSec: 0, webhook: old }))
  core.dispose()
  const reopened = createCoreEngine({ dataDir, clock, log })
  defer(() => reopened.dispose())
  const view = await reopened.dispatchRpc('get-notifications')
  assert.equal(view.settings.legacyWebhookConfigured, true)
  assert.equal('webhook' in view.settings, false)
  assert.ok(!JSON.stringify(view).includes(old.url))
  for (const call of [
    () => reopened.dispatchRpc('test-notification', { channel: 'webhook' }),
    () => reopened.dispatchRpc('save-notifications', { webhook: { enabled: false } }),
  ]) {
    const err = await call().then(() => null, e => e)
    assert.equal(err?.status, 400)
    assert.equal(err.code, 'NOTIFY_CHANNEL_RETIRED')
    assert.equal(err.message, '通用 Webhook 已下线，请使用 Server酱 通道')
  }
  await reopened.dispatchRpc('save-notifications', { serverchan: { key: KEY, enabled: true } })
  const stored = JSON.parse(reopened.db.db.prepare('SELECT notifications_json FROM settings WHERE id = 1').get().notifications_json)
  assert.deepEqual(stored.webhook, old, 'legacy row untouched by saves')
  const { todo } = await reopened.orchestrator.createTodo({ projectId: project.id, title: 'Legacy' })
  await reopened.orchestrator.askUser({ todoId: todo.id, title: 'Go?' })
  await until(() => sct.hits.length === 1)
  await sleep(50)
  assert.equal(legacy.hits.length, 0, 'retired webhook never receives traffic')
  const { deliveries } = await reopened.dispatchRpc('get-notifications')
  assert.deepEqual(deliveries.map(d => d.channel), ['serverchan'])
})

test('#77 channel=webhook over HTTP RPC answers 400 NOTIFY_CHANNEL_RETIRED, not 500', async t => {
  const { core, log, defer } = setup(t)
  const server = createStandaloneServer({ core, log })
  const { port } = await server.listen(0)
  defer(() => server.close())
  const res = await fetch('http://127.0.0.1:' + port + '/api/rpc/test-notification', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { channel: 'webhook' } }),
  })
  assert.equal(res.status, 400)
  assert.deepEqual(await res.json(), { ok: false, error: '通用 Webhook 已下线，请使用 Server酱 通道', code: 'NOTIFY_CHANNEL_RETIRED' })
})

test('#37 restart keeps masked channel configuration and the dedup window', async t => {
  const { hits } = await serverchan(t, (res, n) => n === 1 ? res.writeHead(503).end() : res.end(ok))
  const { core, card, ask, save, settled, log, clock, waits, dataDir, defer } = setup(t)
  await save({ serverchan: { key: KEY, enabled: true, channel: '66' }, events: { ask_user: true } })
  const todo = await card()
  await ask(todo)
  const [row] = await settled()
  assert.equal(row.outcome, 'sent')
  assert.equal(row.attempts, 2)
  assert.deepEqual(waits, [1000])
  core.dispose()
  const reopened = createCoreEngine({ dataDir, clock, log })
  defer(() => reopened.dispose())
  await reopened.orchestrator.askUser({ todoId: todo.id })
  const view = await reopened.dispatchRpc('get-notifications')
  assert.equal(view.deliveries[0].count, 2)
  assert.deepEqual(view.settings.serverchan, { enabled: true, key: 'SCT****', channel: '66', short: false })
  assert.equal(hits.length, 2)
  await reopened.dispatchRpc('test-notification', { channel: 'serverchan' })
  assert.equal(hits[2].url, '/' + KEY + '.send')
  assert.equal(hits[2].body.channel, '66')
})

test('#37 HTTP failures retry at 1/2/4s, never change the card, never follow redirects', async t => {
  const { hits, strays } = await serverchan(t, res => res.writeHead(307, { location: '/other' }).end())
  const { save, card, ask, settled, core, waits } = setup(t)
  await save({ serverchan: { key: KEY, enabled: true }, events: { ask_user: true } })
  const todo = await card()
  await ask(todo)
  const [row] = await settled()
  assert.equal(row.status, 307)
  assert.equal(row.attempts, 4)
  assert.equal(row.outcome, 'http')
  assert.deepEqual(waits, [1000, 2000, 4000])
  assert.equal(hits.length, 4)
  assert.ok(hits.every(h => h.url === '/' + KEY + '.send'))
  assert.ok(!strays.some(({ url }) => url === '/other'), 'a redirect was followed')
  assert.equal(core.db.getTodo(todo.id).phase, 'confirm')
  assert.equal(core.db.getTodo(todo.id).lastError, '')
})

test('#37 real 5s timeout, hung Server酱 never blocks task or the other channel', async t => {
  const hung = await serverchan(t, () => {})
  const fast = await receiver(t, '/', res => res.end('{"code":0}'))
  const { save, core, rpc, card, ask, history } = setup(t)
  await save({ feishu: { url: fast.url, enabled: true }, serverchan: { key: KEY, enabled: true }, events: { ask_user: true } })
  const todo = await card()
  await ask(todo)
  await until(() => fast.hits.length === 1 && hung.hits.length === 1)
  assert.equal(core.db.getTodo(todo.id).phase, 'confirm')
  assert.ok((await history()).some(row => row.outcome === 'queued'))
  const started = Date.now()
  const { result, deliveries } = await rpc('test-notification', { channel: 'serverchan' })
  assert.equal(result.outcome, 'timeout')
  assert.ok(deliveries[0].elapsedMs >= 4900)
  assert.ok(Date.now() - started >= 4900 && Date.now() - started < 8500)
  assert.equal(core.db.getTodo(todo.id).phase, 'confirm')
})

// A local file writer replaces the external model only. The session runtime, event forwarder,
// Git worktree, gate subprocess, merge, HTTP RPC and receiving HTTP socket are real.
async function repository(t) {
  const { root, defer } = tempDir(t, 'ic-k38-')
  const repo = join(root, 'repo')
  const dataDir = join(root, 'data')
  mkdirSync(repo)
  const git = (...args) => gitExec(args, { cwd: repo })
  await git('init', '-b', 'main')
  await git('config', 'user.email', 'ci@infinite-code.local')
  await git('config', 'user.name', 'Local test')
  writeFileSync(join(repo, 'version.txt'), '1\n')
  await git('add', '.')
  await git('commit', '-m', 'initial')
  const dirs = new Map()
  const adapters = new Map([['codex', {
    onUpdate() { return () => {} },
    async createSession({ sessionId, cwd }) { dirs.set(sessionId, cwd); return { sessionId } },
    async prompt(id) {
      writeFileSync(join(dirs.get(id), 'version.txt'), '2\n')
      return { stopReason: 'end_turn' }
    },
  }]])
  const log = { info() {}, warn() {}, error() {} }
  const events = createRuntimeEventForwarder(() => core)
  const runtime = createSessionRuntime({ dataDir, adapters, log, emitPluginEvent: events.emit })
  defer(() => runtime.close())
  let now = Date.now()
  const core = createCoreEngine({ dataDir, workspaceDir: repo, runtime, adapters, log, clock: () => now })
  defer(() => core.dispose())
  const server = createStandaloneServer({ core, runtime, log })
  const { port } = await server.listen(0)
  const base = 'http://127.0.0.1:' + port
  const drain = () => events.drain({ isIdle: () => runtime.listSessions().every(s => !s.is_running) })
  defer(async () => {
    await drain()
    assert.deepEqual(events.failures, [])
  })
  defer(() => server.close())
  const rpc = async (name, input) => {
    const response = await fetch(base + '/api/rpc/' + name, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ input }),
    })
    const output = await response.json()
    assert.equal(response.status, 200, output.error)
    return output.result
  }
  const { project } = await rpc('add-project', {
    name: 'Fixture', repoPath: repo, ownerAgentId: 'agent-builder', autoMergeAfterReview: false,
    testCommand: `node -e "process.exit(require('node:fs').readFileSync('version.txt','utf8').trim()==='2'?0:1)"`,
  })
  const { todo } = await rpc('create-todo', { projectId: project.id, title: 'Bump version' })
  const run = async (action, options) => {
    await rpc('todo-action', { action, todoId: todo.id, ...options })
    await drain()
    return core.db.getTodo(todo.id)
  }
  return { base, repo, project, rpc, run, git, adapters, core, todo, advance: ms => { now += ms } }
}

test('#37 isolated E2E: real worktree, passing gate, merge commit, exactly one merged Server酱 push', async t => {
  let pending
  const { hits } = await serverchan(t, res => { pending = res })
  const { base, repo, rpc, run, git } = await repository(t)
  await rpc('save-notifications', { serverchan: { key: KEY, enabled: true }, events: { merged: true } })
  const ready = await run('start_build')
  assert.equal(ready.phase, 'review')
  assert.equal(ready.testGate.exitCode, 0)
  assert.equal(hits.length, 0)
  const done = await run('approve_merge', { confirmUnreviewed: true })
  assert.equal(done.phase, 'done')
  assert.equal(readFileSync(join(repo, 'version.txt'), 'utf8'), '2\n')
  assert.equal((await git('rev-parse', 'main')).stdout.trim(), done.mergeCommitSha)
  // The merge RPC finished even though the endpoint has yet to return a single byte.
  await until(() => pending)
  assert.equal((await rpc('get-notifications')).deliveries[0].outcome, 'queued')
  pending.end(ok)
  const rows = await until(async () => {
    const { deliveries } = await rpc('get-notifications')
    return deliveries[0]?.outcome === 'sent' && deliveries
  })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].count, 1)
  assert.equal(hits.length, 1)
  const [{ body, method, headers, url }] = hits
  assert.equal(method, 'POST')
  assert.equal(url, '/' + KEY + '.send')
  assert.equal(headers['content-type'], 'application/json;charset=utf-8')
  assert.equal(body.title, `任务已合入 · #${done.number} ${done.title}`)
  const sha = done.mergeCommitSha.slice(0, 8)
  assert.match(body.desp, /\*\*项目\*\*：Fixture/)
  assert.ok(body.desp.includes(`${ready.branchName} → main (${sha})`))
  assert.ok(body.desp.includes(`[打开看板](${base}/?todo=${done.id})`))
  assert.ok(!body.desp.includes(repo), 'repository path stays local')
  console.log('k38.merge', JSON.stringify({ gate: ready.testGate.exitCode, phase: done.phase, sha, title: body.title, requests: hits.length }))
})

test('#37 consecutive gate failures aggregate on first result and the same code stays muted beyond the window', async t => {
  const { hits } = await serverchan(t)
  const { rpc, run, project, advance } = await repository(t)
  await rpc('save-notifications', { serverchan: { key: KEY, enabled: true }, events: { gate_failed: true }, minIntervalSec: 0 })
  for (const code of [1, 2, 1, 3]) {
    await rpc('update-project', { id: project.id, testCommand: `node -e "process.exit(${code})"` })
    const result = await run('start_build')
    assert.equal(result.phase, 'failed')
    assert.equal(result.testGate.exitCode, code)
    await until(async () => (await rpc('get-notifications')).deliveries[0]?.outcome === 'sent')
    if (code === 2) advance(601000)
  }
  const { deliveries } = await rpc('get-notifications')
  assert.deepEqual(deliveries.map(d => d.count), [1, 3])
  assert.deepEqual(hits.map(h => /测试门禁失败 · (exit_\d+)/.exec(h.body.desp)[1]), ['exit_1', 'exit_3'])
})

test('#37 plan confirmation sends a decision, build startup alone is silent', async t => {
  const { hits } = await serverchan(t)
  const { rpc, run } = await repository(t)
  await rpc('save-notifications', { serverchan: { key: KEY, enabled: true }, events: { ask_user: true } })
  const todo = await run('start_build', { withPlan: true })
  assert.equal(todo.phase, 'confirm')
  await until(() => hits.length)
  assert.equal(hits.length, 1)
  assert.ok(hits[0].body.title.startsWith('需你拍板 · #' + todo.number))
  assert.match(hits[0].body.desp, /（confirm）/)
})

test('#37 unavailable build engine and dirty Git merge produce distinct failure events', async t => {
  const { hits } = await serverchan(t)
  const { rpc, run, repo, core, todo, adapters, advance } = await repository(t)
  await rpc('save-notifications', {
    serverchan: { key: KEY, enabled: true }, events: { build_failed: true, merge_failed: true }, minIntervalSec: 0,
  })
  const builder = adapters.get('codex')
  adapters.delete('codex')
  assert.equal((await run('start_build')).phase, 'failed')
  await until(() => hits.length === 1)
  assert.ok(hits[0].body.title.startsWith('构建失败 · '))
  adapters.set('codex', builder)
  advance(601000)
  assert.equal((await run('start_build')).phase, 'review')
  writeFileSync(join(repo, 'version.txt'), 'uncommitted\n')
  await assert.rejects(core.orchestrator.mergeBuild({ todoId: todo.id, caller: 'user', confirmUnreviewed: true }), /未提交/)
  await until(() => hits.length === 2)
  assert.ok(hits[1].body.title.startsWith('合入失败 · '))
  assert.match(hits[1].body.desp, /合入失败 · dirty_main/)
  assert.equal(core.db.getTodo(todo.id).phase, 'failed')
})

test('#37 disabling a channel cancels in-flight retries and queued work, including after re-enable', async t => {
  const { hits } = await serverchan(t, () => {})
  const { save, card, ask, settled, waits } = setup(t)
  await save({ serverchan: { key: KEY, enabled: true }, events: { ask_user: true } })
  await ask(await card())
  await until(() => hits.length)
  await ask(await card())
  await save({ serverchan: { enabled: false } })
  await save({ serverchan: { enabled: true } })
  const results = await settled(2)
  assert.ok(results.every(row => row.outcome === 'cancelled'))
  assert.equal(hits.length, 1)
  assert.deepEqual(waits, [])
})
