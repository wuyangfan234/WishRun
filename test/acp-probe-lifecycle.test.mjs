// @tier integration @area engine quota
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { releaseSession } from '../src/harness/acp/session-cleanup.mjs'
import { detectSpecFor } from '../src/harness/detect-specs.mjs'
import { createHarnessDiscoveryService } from '../src/harness/model-discovery.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

function recordedCaps(id) {
  const url = new URL(`./fixtures/recorded/harness-frames/${id}.jsonl`, import.meta.url)
  const frames = readFileSync(url, 'utf8').trim().split('\n').map(line => JSON.parse(line).frame)
  const init = frames.find(frame => frame.method === 'initialize')
  return frames.find(frame => frame.id === init.id && frame.result).result.agentCapabilities.sessionCapabilities ?? {}
}

// Discovery-relevant subsets of isolated handshakes, or recorded initialize responses.
const matrix = {
  'kimi-acp': { list: {}, close: {}, delete: {} },
  'auggie-acp': recordedCaps('auggie-acp'),
  'cline-acp': recordedCaps('cline-acp'),
  'qwen-acp': recordedCaps('qwen-acp'),
  'dsh-acp': { list: {}, close: {} },
  'devin-acp': recordedCaps('devin-acp'),
  'antigravity-cli': { close: {} },
}

test('native model catalogs retain their dedicated discovery strategies', () => {
  for (const [id, strategy] of Object.entries({
    'codex-acp': 'codex-app-server', 'opencode-acp': 'opencode-http', 'cursor-cli': 'cursor-models',
  })) assert.equal(detectSpecFor({ id }).discovery, strategy)
})

function discovery(t, id, caps, preview = 'ok') {
  const dir = makeTempRoot('ic-acp-')
  const log = join(dir, 'calls')
  const script = `
    const model = { configOptions: [{ id: 'model', currentValue: 'demo', options: [{ value: 'demo', name: 'Demo' }] }] }
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      require('node:fs').appendFileSync(process.env.LOG, line + '\\n')
      const { id, method } = JSON.parse(line)
      const reply = body => console.log(JSON.stringify({jsonrpc:'2.0', id, ...body}))
      if (method === 'initialize') return reply({result:{agentCapabilities:{sessionCapabilities:JSON.parse(process.env.CAPS)}}})
      if (method === 'session/options') return reply(process.env.PREVIEW === 'ok' ? {result:model} : {error:{code:-32601}})
      if (method === 'session/new') return reply({result:{sessionId:'wire', ...model}})
      if (method === 'session/close') return reply({error:{code:-32002}})
      reply({result:{}})
    })`
  const manifest = { id, launch: { command: process.execPath, args: ['-e', script] } }
  const env = { [detectSpecFor(manifest).overrideEnv]: process.execPath, LOG: log, CAPS: JSON.stringify(caps), PREVIEW: preview }
  const svc = createHarnessDiscoveryService({ registry: { list: () => [manifest] }, env, workspaceDir: dir, home: dir })
  t.after(() => { svc.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { svc, dir, calls, methods: () => calls().map(c => c.method) }
}

for (const [id, caps] of Object.entries(matrix)) {
  test(`${id} session list alone is not a model catalog`, async t => {
    const { svc, methods } = discovery(t, id, { list: {} })
    await svc.refreshAll()
    assert.deepEqual(methods(), ['initialize'])
    await svc.refreshOne(id, { force: true })
    assert.deepEqual(methods(), ['initialize', 'initialize', 'session/new'])
  })

  test(`${id} advertised options take priority over list and cleanup capabilities`, async t => {
    const { svc, methods } = discovery(t, id, { ...caps, list: {}, options: {} })
    await svc.refreshAll()
    assert.deepEqual(methods(), ['initialize', 'session/options'])
    assert.equal(svc.getEntry(id).models[0]?.id, 'demo')
  })

  test(`${id} automatic discovery never opens a session, manual cleanup follows initialize`, async t => {
    const { svc, methods, dir, calls } = discovery(t, id, caps)
    await svc.refreshAll()
    assert.deepEqual(methods(), ['initialize'])
    assert.equal(svc.getEntry(id).state, 'unknown')
    const result = await svc.refreshOne(id, { force: true })
    assert.equal(result.models[0]?.id, 'demo', result.reason)
    await svc.refreshOne(id, { force: true }) // debounce
    const expected = ['initialize', 'initialize', 'session/new']
    if (caps.close) expected.push('session/close')
    if (caps.delete) expected.push('session/delete')
    assert.deepEqual(methods(), expected)
    assert.equal(calls()[2].params.cwd, join(dir, '.acp-probe'))
    for (const c of calls().slice(3)) assert.deepEqual(c.params, { sessionId: 'wire' })
  })
}

for (const id of [...Object.keys(matrix), 'claude-acp']) test(`${id} uses options without opening a session, even for manual refresh`, async t => {
  const { svc, dir, methods, calls } = discovery(t, id, { options: {} })
  await svc.refreshAll({ force: true })
  assert.deepEqual(methods(), ['initialize', 'session/options'])
  assert.deepEqual(calls()[1].params, { cwd: dir })
  assert.equal(svc.getCachedModels()[0]?.id, 'demo')
})

test('unsupported preview preserves learned models and falls back only on manual refresh', async t => {
  const { svc, methods } = discovery(t, 'kimi-acp', { options: {}, delete: {} }, 'fail')
  svc.recordExternalModels('kimi-acp', 'kimi', [{ id: 'learned' }])
  await svc.refreshAll({ revalidate: true })
  assert.deepEqual(methods(), ['initialize', 'session/options'])
  assert.equal(svc.getCachedModels()[0]?.id, 'learned')
  await svc.refreshAll({ force: true })
  assert.deepEqual(methods().slice(2), ['initialize', 'session/options', 'session/new', 'session/delete'])
})

test('Cline manual refresh during automatic initialize gets a single session fallback', async t => {
  const { svc, methods } = discovery(t, 'cline-acp', {})
  const auto = svc.refreshOne('cline-acp')
  const manuals = Array.from({ length: 3 }, () => svc.refreshOne('cline-acp', { force: true }))
  assert.equal((await auto).models.length, 0)
  for (const entry of await Promise.all(manuals)) assert.equal(entry.models[0]?.id, 'demo')
  assert.deepEqual(methods(), ['initialize', 'initialize', 'session/new'])
})

for (const code of ['ACP_TIMEOUT', -32603, -32002]) {
  test(`close error ${code} does not block probe deletion or expose the error message`, async () => {
    const warnings = [], calls = []
    const request = async (method, params, opts) => {
      calls.push([method, params.sessionId, opts.timeoutMs])
      if (method === 'session/close') throw Object.assign(new Error('private details'), { code })
    }
    await releaseSession(request, { close: {}, delete: {} }, 'probe', {
      probe: true, log: { warn: (...args) => warnings.push(args) },
    })
    assert.deepEqual(calls, [['session/close', 'probe', 2000], ['session/delete', 'probe', 2000]])
    assert.deepEqual(warnings, code === -32002 ? [] : [['[acp] session/close failed', { code }]])
  })
}

for (const preview of ['ok', 'fail']) {
  test(`concurrent manual refresh waits for ${preview} preview and shares at most one fallback`, async t => {
    const id = 'kimi-acp'
    const { svc, methods } = discovery(t, id, { options: {}, close: {} }, preview)
    svc.recordExternalModels(id, 'kimi', [{ id: 'old' }])
    const auto = svc.refreshOne(id, { revalidate: true })
    const one = svc.refreshOne(id, { force: true })
    const all = svc.refreshAll({ force: true })
    assert.equal((await auto).models[0]?.id, preview === 'ok' ? 'demo' : 'old')
    assert.equal((await one).models[0]?.id, 'demo')
    assert.equal((await all)[0].entry, await one)
    const expected = ['initialize', 'session/options']
    if (preview === 'fail') expected.push('initialize', 'session/options', 'session/new', 'session/close')
    assert.deepEqual(methods(), expected)
  })
}

test('concurrent automatic refreshes never escalate to session/new', async t => {
  const { svc, methods } = discovery(t, 'kimi-acp', {}, 'fail')
  await Promise.all([svc.refreshAll(), svc.refreshOne('kimi-acp', { revalidate: true })])
  assert.deepEqual(methods(), ['initialize'])
})

test('failed reattach closes the detached ID before replacing it', async t => {
  let exit
  const calls = []
  let seq = 0
  const adapter = createAcpAdapter({
    manifest: { id: 'fake-acp', launch: { command: process.execPath }, _meta: { 'infinite-code': {
      permission: 'reject', mcp: { transport: 'stdio' }, capabilities: { resumeSession: true },
    } } },
    log: {},
    clientFactory({ onExit }) {
      exit = onExit
      return {
        async start() {}, async dispose() {},
        async initialize() { return { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } } },
        notify(method, params) { calls.push([method, params.sessionId]) },
        async request(method, params) {
          calls.push([method, params.sessionId])
          if (method === 'session/resume') throw new Error('unavailable')
          if (method === 'session/new') return { sessionId: `wire-${++seq}` }
          return {}
        },
      }
    },
  })
  t.after(() => adapter.dispose())
  await adapter.createSession({ sessionId: 'topic' })
  exit(new Error('exit'))
  await adapter.createSession({ sessionId: 'topic' })
  assert.deepEqual(calls.slice(1), [
    ['session/resume', 'wire-1'], ['session/cancel', 'wire-1'], ['session/close', 'wire-1'], ['session/new', undefined],
  ])
})

for (const close of [true, false]) {
  test(`discard cancels once then closes only with capability (${close}), never deletes history`, async t => {
    const calls = []
    const adapter = createAcpAdapter({
      manifest: { id: 'fake-acp', launch: { command: process.execPath }, _meta: { 'infinite-code': { permission: 'reject', mcp: { transport: 'stdio' } } } },
      log: {},
      clientFactory: () => ({
        async start() {}, async dispose() {},
        async initialize() { return { agentCapabilities: { sessionCapabilities: { close: close ? {} : false, delete: {} } } } },
        notify(method, params) { calls.push([method, params.sessionId]) },
        async request(method, params) {
          if (method === 'session/new') return { sessionId: 'wire' }
          calls.push([method, params.sessionId])
          throw Object.assign(new Error('missing'), { code: -32002 })
        },
      }),
    })
    t.after(() => adapter.dispose())
    await adapter.createSession({ sessionId: 'review', sessionRole: 'reviewer' })
    await adapter.cancel('review')
    assert.deepEqual(calls.splice(0), [['session/cancel', 'wire']])
    assert.equal(await adapter.discardSession('review'), true)
    assert.equal(await adapter.discardSession('review'), false)
    assert.deepEqual(calls, close ? [['session/cancel', 'wire'], ['session/close', 'wire']] : [['session/cancel', 'wire']])
  })
}
