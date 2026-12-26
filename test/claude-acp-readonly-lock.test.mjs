// @tier integration @area engine
// Guards for the claude-acp read-only lock.
//  A. manifest: the three readOnly* keys, their validation, and that no other shipped harness declares them;
//  B. gate matrix: read-only sessions reject every write and the network, keep read-only MCP (claude-code shape) and,
//     with the harness switch, propose_memory / ask_user / save_document; builder / chief / non-lock harnesses unchanged;
//  C. adapter: _meta + set_mode default only on read-only sessions (builder session/new unchanged), set_mode failure
//     fails closed, resume after a process exit keeps the lock, #229 handover keeps the lock (real fake-agent process);
//  D. session-runtime: sessions.read_only column (old databases too), context shape, adapter call shape;
//  E. orchestrator: executor and builder reuse, plan critique, confirmation and independent review.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import * as A from '../src/harness/acp/adapter.mjs'
import * as M from '../src/harness/manifest.mjs'
import * as O from '../src/core/orchestrator.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine, registerNativeMcpTools } from '../src/core/index.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { dropCliOverrides } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

dropCliOverrides()

const CLAUDE = JSON.parse(fs.readFileSync(new URL('../harnesses/claude-acp/harness.json', import.meta.url), 'utf8'))
const META = CLAUDE._meta['infinite-code']
const KEYS = ['readOnlyMode', 'readOnlyWorkerTools', 'readOnlySessionMeta']
const AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const posix = process.platform !== 'win32'

// The shipped claude-acp manifest with a local launch instead of npx/follow, so no test resolves the host's install.
function claudeManifest(meta = {}) {
  const m = structuredClone(CLAUDE)
  delete m.distribution
  m.launch = { command: process.execPath }
  delete m._meta['infinite-code'].follow
  Object.assign(m._meta['infinite-code'], meta)
  return m
}

// ---------------------------------------------------------------- A. manifest

test('read-only lock A1: claude-acp declares the read-only lock and still validates', () => {
  assert.doesNotThrow(() => M.validateHarnessManifest(CLAUDE))
  assert.equal(META.mode, null, 'non-read-only sessions keep the agent default mode (no set_mode)')
  assert.equal(META.readOnlyMode, 'default')
  assert.equal(META.readOnlyWorkerTools, true)
  const opts = META.readOnlySessionMeta?.claudeCode?.options
  assert.deepEqual(opts?.settings?.permissions?.deny, ['Edit(/{cwd}/**)'])
  assert.deepEqual(opts?.settings?.permissions?.allow, ['Edit(//tmp/**)', 'Edit(//private/tmp/**)', 'Edit(/{tmpdir}/**)'])
  const sb = opts?.sandbox
  assert.deepEqual([sb.enabled, sb.failIfUnavailable, sb.allowUnsandboxedCommands, sb.autoAllowBashIfSandboxed], [true, true, false, true])
  assert.deepEqual(sb.filesystem.denyWrite, ['{cwd}'])
  assert.deepEqual(sb.filesystem.allowWrite, ['/tmp', '/private/tmp', '{tmpdir}'])
  assert.equal(sb.excludedCommands, undefined, 'every command runs inside the OS sandbox: nothing is excluded')
  assert.equal(sb.network, undefined, 'network: default deny, no domain allowed')
  assert.match(META.readOnlySessionMeta.systemPrompt.append, /只读/)
  const r = A.resolveAcpManifest(claudeManifest())
  assert.equal(r.readOnlyLock, true)
  assert.equal(r.readOnlyMode, 'default')
  assert.equal(r.readOnlyWorkerTools, true)
  assert.ok(Object.isFrozen(r.readOnlySessionMeta.claudeCode.options.sandbox.filesystem.allowWrite))
})

test('read-only lock A2: no other shipped harness declares the lock (hermes-acp and the rest open sessions unchanged)', () => {
  const registry = createHarnessRegistry({ log: {} })
  for (const m of registry.list()) {
    const meta = m._meta['infinite-code']
    const declared = KEYS.filter(k => meta[k] !== undefined)
    assert.deepEqual(declared, m.id === 'claude-acp' ? KEYS : [], m.id)
    if ((meta.protocol || 'acp') === 'acp' && m.id !== 'claude-acp') assert.equal(A.resolveAcpManifest(m).readOnlyLock, false, m.id)
  }
})

test('read-only lock A3: invalid read-only keys are refused by both the registry check and the adapter', () => {
  const bad = [
    [{ readOnlyMode: '' }, /readOnlyMode/], [{ readOnlyMode: 5 }, /readOnlyMode/],
    [{ readOnlyWorkerTools: 'yes' }, /readOnlyWorkerTools/],
    [{ readOnlySessionMeta: [] }, /readOnlySessionMeta/], [{ readOnlySessionMeta: 'x' }, /readOnlySessionMeta/],
  ]
  for (const [meta, re] of bad) {
    const m = structuredClone(CLAUDE)
    Object.assign(m._meta['infinite-code'], meta)
    assert.throws(() => M.validateHarnessManifest(m), re, JSON.stringify(meta))
    assert.throws(() => A.resolveAcpManifest(claudeManifest(meta)), re, JSON.stringify(meta))
  }
  const unknown = structuredClone(CLAUDE)
  unknown._meta['infinite-code'].readOnlySessionMeta = { systemPrompt: { append: 'cd {home}' } }
  assert.throws(() => M.validateHarnessManifest(unknown), /unknown placeholder \{home\}/)
  const ok = structuredClone(CLAUDE)
  Object.assign(ok._meta['infinite-code'], { readOnlyMode: null, readOnlySessionMeta: null })
  assert.doesNotThrow(() => M.validateHarnessManifest(ok))
  const registry = createHarnessRegistry({ log: {} })
  const sj = registry.list().find(m => m._meta['infinite-code'].protocol === 'stream-json')
  assert.ok(sj, 'a stream-json harness ships')
  for (const k of KEYS) {
    const m = structuredClone(sj)
    m._meta['infinite-code'][k] = k === 'readOnlyWorkerTools' ? true : k === 'readOnlyMode' ? 'default' : {}
    assert.throws(() => M.validateHarnessManifest(m), /ACP-only/, k)
  }
})

// ---------------------------------------------------------------- B. gate matrix

const bash = command => ({ kind: 'execute', title: command, rawInput: { command } })
const claudeMcp = tool => ({ kind: 'other', name: `mcp__infinite-code__${tool}`, title: `infinite-code: ${tool}`, rawInput: { todo_id: 't' } })
const kimiMcp = tool => ({ kind: 'other', title: `mcp__infinite-code__${tool}` })
const WRITES = {
  'Write (kind edit)': { kind: 'edit', name: 'Write', title: 'Write probe.txt', rawInput: { file_path: '/w/probe.txt' } },
  'Edit README': { kind: 'edit', name: 'Edit', title: 'Edit README.md' },
  'echo > file': bash('echo hi > probe_bash.txt'),
  'rm file': bash('rm notes.txt'),
  'python open(w)': bash(`python3 -c "open('probe_py.txt','w').write('x')"`),
  'git stash': bash('git stash'),
  'git tag': bash('git tag v1'),
  'git -C commit': bash('git -C /repo commit -m x'),
  'mv': bash('mv a b'), 'cp': bash('cp a b'), 'touch': bash('touch x'), 'sed -i': bash('sed -i s/a/b/ f'),
  'node writeFileSync': bash(`node -e "require('fs').writeFileSync('x','y')"`),
  'npm install': bash('npm install left-pad'), 'curl -o': bash('curl -o x https://example.com'),
  'rm -rf': bash('rm -rf build'),
}
const NETWORK = { kind: 'other', name: 'SandboxNetworkAccess', title: 'api.github.com', rawInput: { host: 'api.github.com' } }
const READS = {
  'git status': bash('git status --short'),
  'python3 -c print (read-only)': bash(`python3 -c "print(1)"`),
  'git log': bash('git log --oneline -3'),
  'Read': { kind: 'read', name: 'Read', title: 'Read README.md' },
  'Grep': { kind: 'search', title: 'grep x' },
  'MCP get_todo_detail (claude-code shape)': claudeMcp('get_todo_detail'),
  'MCP list_memories (claude-code shape)': claudeMcp('list_memories'),
  'MCP get_todo_diff (kimi shape)': kimiMcp('get_todo_diff'),
}
const WORKER = ['propose_memory', 'ask_user', 'save_document']
const gate = (toolCall, o = {}) => A.evaluatePermissionPolicy({ policy: 'allow', engine: 'claude-code', toolCall, ...o }).effectivePolicy

test('read-only lock B1: a read-only session rejects every write and the network, for reviewer, builder and executor alike', () => {
  for (const sessionRole of ['reviewer', 'builder', 'executor']) {
    for (const [name, call] of Object.entries(WRITES)) assert.equal(gate(call, { sessionRole, readOnly: true }), 'reject', `${sessionRole}: ${name}`)
    assert.equal(gate(NETWORK, { sessionRole, readOnly: true, allowWorkerTools: true }), 'reject', `${sessionRole}: network`)
    const r = A.evaluatePermissionPolicy({ sessionRole, engine: 'claude-code', toolCall: NETWORK, readOnly: true })
    assert.match(r.reason, /网络/)
    assert.equal(gate({ kind: 'other', name: 'Task', title: 'Task: explore' }, { sessionRole, readOnly: true }), 'reject', `${sessionRole}: subagent`)
  }
})

test('read-only lock B2: a read-only session keeps read-only commands and kernel read MCP (the claude-code shape is no longer refused)', () => {
  for (const sessionRole of ['reviewer', 'builder', 'executor']) {
    for (const [name, call] of Object.entries(READS)) assert.equal(gate(call, { sessionRole, readOnly: true }), 'allow', `${sessionRole}: ${name}`)
  }
  // A reviewer on claude-acp without the lock flag: the claude-code MCP shape now passes (it used to be rejected).
  assert.equal(gate(claudeMcp('get_todo_detail'), { sessionRole: 'reviewer' }), 'allow')
})

test('read-only lock B3: worker tools follow the harness switch; other kernel write tools stay rejected', () => {
  for (const tool of WORKER) {
    for (const shape of [claudeMcp, kimiMcp]) {
      assert.equal(gate(shape(tool), { sessionRole: 'reviewer', readOnly: true, allowWorkerTools: true }), 'allow', `${tool} on`)
      assert.equal(gate(shape(tool), { sessionRole: 'reviewer', readOnly: true, allowWorkerTools: false }), 'reject', `${tool} off`)
      assert.equal(gate(shape(tool), { sessionRole: 'builder', readOnly: true }), 'reject', `${tool} default off`)
    }
    assert.equal(gate(claudeMcp(tool), { sessionRole: 'reviewer' }), 'reject', `${tool}: a reviewer without the lock flag keeps the existing rule`)
  }
  for (const [name, definition] of registerNativeMcpTools({})) {
    const ro = { sessionRole: 'reviewer', readOnly: true }
    const call = claudeMcp(name)
    assert.equal(gate(call, ro), definition.readOnly ? 'allow' : 'reject', name)
    assert.equal(gate(call, { ...ro, allowWorkerTools: true }), definition.readOnly || WORKER.includes(name) ? 'allow' : 'reject', name)
    assert.equal(gate(call, { ...ro, allowWorkerTools: true, policy: 'reject' }), 'reject', name)
  }
})

test('read-only lock B4: the claude-code MCP shape is read strictly and for that engine only', () => {
  const ro = { sessionRole: 'reviewer', readOnly: true, allowWorkerTools: true }
  const base = claudeMcp('get_todo_detail')
  for (const [why, call] of Object.entries({
    'title of another tool': { ...base, title: 'infinite-code: list_todos' },
    'padded title': { ...base, title: 'infinite-code:  get_todo_detail' },
    'other server': { ...base, name: 'mcp__infinite-code-x__get_todo_detail', title: 'infinite-code-x: get_todo_detail' },
    'carries a command': { ...base, rawInput: { command: 'rm -rf x' } },
    'command on input': { ...base, input: { command: 'ls' } },
    'command on call': { ...base, command: 'ls' },
    'conflicting raw tool': { ...base, rawInput: { tool: 'Edit' } },
    'mislabeled write tool': { ...claudeMcp('delete_todo'), kind: 'read' },
    'toolName disagrees': { ...base, toolName: 'Bash' },
    'kind execute': { ...base, kind: 'execute' },
    'disguised as command': { ...claudeMcp('delete_todo'), kind: 'execute', command: 'ls' },
  })) assert.equal(gate(call, ro), 'reject', why)
  for (const engine of ['kimi', 'hermes', 'antigravity', '']) {
    assert.equal(A.evaluatePermissionPolicy({ sessionRole: 'reviewer', engine, toolCall: base, readOnly: true }).effectivePolicy, 'reject', engine)
  }
})

test('read-only lock B5: builder / chief / executor without the flag, and a non-lock reviewer, answer exactly as before', () => {
  for (const sessionRole of ['builder', 'chief', 'executor', 'tidy']) {
    for (const [name, call] of Object.entries({ ...WRITES, ...READS, network: NETWORK })) {
      assert.equal(gate(call, { sessionRole }), 'allow', `${sessionRole}: ${name}`)
      assert.equal(gate(call, { sessionRole, allowWorkerTools: true }), 'allow', `${sessionRole}: ${name} (switch alone changes nothing)`)
    }
  }
  assert.equal(gate({ kind: 'other', name: 'Task' }, { sessionRole: 'builder' }), 'reject', 'existing builder subagent guard')
  assert.equal(gate({ kind: 'other', name: 'Task' }, { sessionRole: 'executor' }), 'allow', 'an executor has no subagent guard')
  // Writes the existing reviewer rule does not catch stay as they were for a reviewer whose harness has no lock
  // (e.g. hermes-acp): only the read-only flag adds the strict command backstop.
  for (const c of ['echo hi > probe_bash.txt', 'git stash', 'git tag v1']) {
    assert.equal(A.evaluatePermissionPolicy({ sessionRole: 'reviewer', engine: 'hermes', toolCall: bash(c) }).effectivePolicy, 'allow', c)
  }
})

test('read-only lock B6: READONLY_EXEC_WRITE_RE is only a backstop: it never fires for a session without the flag', () => {
  assert.ok(A.READONLY_EXEC_WRITE_RE instanceof RegExp)
  for (const c of ['git status', 'git diff --stat', 'ls > /dev/null', 'cmd 2>&1', 'git stash list', 'python3 -c "print(1)"']) {
    assert.equal(A.READONLY_EXEC_WRITE_RE.test(c), false, c)
  }
  assert.equal(gate(bash('git stash'), { sessionRole: 'reviewer' }), 'allow', 'existing reviewer rule unchanged')
  assert.equal(gate(bash('git stash'), { sessionRole: 'reviewer', readOnly: true }), 'reject')
})

// ---------------------------------------------------------------- C. adapter session paths

const OPTIONS = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }]

function fakeAdapter(t, { manifest = claudeManifest(), setMode = () => ({}), modes, env, failResume = false } = {}) {
  const calls = []
  const notes = []
  let handlers
  let n = 0
  let k = 0
  const adapter = A.createAcpAdapter({
    manifest, log: {}, env,
    clientFactory(h) {
      handlers = h
      return {
        async start() {},
        async initialize() { return { agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } } } },
        notify(method, params) { notes.push({ method, params }) },
        async dispose() {},
        async request(method, params) {
          calls.push({ method, params })
          if (method === 'session/new') return { sessionId: `acp-${++n}`, ...(modes ? { modes: { currentModeId: 'auto', availableModes: modes } } : {}) }
          if (method === 'session/set_mode') return setMode(params)
          if (method === 'session/resume' && failResume) throw new Error('resume unavailable')
          if (method === 'session/prompt') return { stopReason: 'end_turn' }
          return {}
        },
      }
    },
  })
  t.after(() => adapter.dispose())
  return {
    adapter, calls, notes,
    get handlers() { return handlers },
    ask: async (acpId, toolCall) => (await handlers.onRequest('session/request_permission', { sessionId: acpId, toolCall: { toolCallId: `c${++k}`, ...toolCall }, options: OPTIONS })).outcome.optionId,
  }
}

test('read-only lock C1: builder session/new is unchanged (no _meta, no set_mode) and its writes pass', async t => {
  const f = fakeAdapter(t)
  const cwd = fs.realpathSync(process.cwd())
  const opened = await f.adapter.createSession({ sessionId: 'b', cwd, mcpServers: [], sessionRole: 'builder' })
  assert.deepEqual(f.calls.map(c => c.method), ['session/new'])
  assert.deepEqual(f.calls[0].params, { cwd, mcpServers: [] })
  for (const [name, call] of Object.entries(WRITES)) assert.equal(await f.ask(opened.acpSessionId, call), 'yes', name)
})

test('read-only lock C2: a read-only session gets the substituted _meta and set_mode default; writes rejected, read MCP and worker tools allowed', async t => {
  const box = tempDir(t, 'ic-k269-lock-')
  const real = fs.realpathSync(box.root)
  const tmp = join(real, 'tmpdir')
  fs.mkdirSync(tmp)
  fs.symlinkSync(tmp, join(real, 'tmplink'))
  const f = fakeAdapter(t, { env: { TMPDIR: join(real, 'tmplink') } })
  const cwd = join(real, 'repo')
  fs.mkdirSync(cwd)
  const opened = await f.adapter.createSession({ sessionId: 'r', cwd, mcpServers: [], sessionRole: 'builder', readOnly: true })
  assert.deepEqual(f.calls.map(c => c.method), ['session/new', 'session/set_mode'])
  assert.deepEqual(f.calls[1].params, { sessionId: opened.acpSessionId, modeId: 'default' })
  const meta = f.calls[0].params._meta
  const opts = meta.claudeCode.options
  assert.deepEqual(opts.settings.permissions.deny, [`Edit(/${cwd}/**)`])
  assert.deepEqual(opts.settings.permissions.allow, ['Edit(//tmp/**)', 'Edit(//private/tmp/**)', `Edit(/${join(real, 'tmplink')}/**)`, `Edit(/${tmp}/**)`])
  assert.deepEqual(opts.sandbox.filesystem.denyWrite, [cwd])
  assert.deepEqual(opts.sandbox.filesystem.allowWrite, ['/tmp', '/private/tmp', join(real, 'tmplink'), tmp], 'TMPDIR as given and its realpath')
  assert.equal(JSON.stringify(meta).includes('{cwd}') || JSON.stringify(meta).includes('{tmpdir}'), false)
  assert.match(meta.systemPrompt.append, /只读/)
  for (const [name, call] of Object.entries(WRITES)) assert.equal(await f.ask(opened.acpSessionId, call), 'no', name)
  assert.equal(await f.ask(opened.acpSessionId, NETWORK), 'no', 'network')
  assert.equal(await f.ask(opened.acpSessionId, claudeMcp('get_todo_detail')), 'yes')
  for (const tool of WORKER) assert.equal(await f.ask(opened.acpSessionId, claudeMcp(tool)), 'yes', tool)
  assert.equal(await f.ask(opened.acpSessionId, claudeMcp('create_todo')), 'no')
})

test('read-only lock C3: set_mode failure, or a mode the agent does not offer, fails the read-only open closed', async t => {
  const failing = fakeAdapter(t, { setMode: () => { throw Object.assign(new Error('boom'), { code: -32603 }) } })
  await assert.rejects(failing.adapter.createSession({ sessionId: 'r', cwd: '/', sessionRole: 'reviewer', readOnly: true }), {
    code: 'HARNESS_READ_ONLY_LOCK_FAILED', message: /只读锁 fail-closed/,
  })
  assert.equal(failing.adapter.hasSession('r'), false, 'nothing registered')
  assert.ok(failing.notes.some(x => x.method === 'session/cancel' && x.params.sessionId === 'acp-1'), 'the opened ACP session is abandoned')
  assert.ok(failing.calls.some(x => x.method === 'session/close' && x.params.sessionId === 'acp-1'))
  // The non-read-only path is untouched: with a manifest mode a set_mode failure still only warns.
  const builder = fakeAdapter(t, { manifest: claudeManifest({ mode: 'acceptEdits' }), setMode: () => { throw new Error('boom') } })
  await builder.adapter.createSession({ sessionId: 'b', cwd: '/', mcpServers: [], sessionRole: 'builder' })
  assert.equal(builder.adapter.hasSession('b'), true)
  const offered = fakeAdapter(t, { modes: [{ id: 'auto' }, { id: 'plan' }] })
  await assert.rejects(offered.adapter.createSession({ sessionId: 'r', cwd: '/', mcpServers: [], sessionRole: 'reviewer', readOnly: true }), /只读锁 fail-closed/)
  assert.equal(offered.calls.some(c => c.method === 'session/set_mode'), false)
})

test('read-only lock C4: a live non-read-only session is never reused as read-only', async t => {
  const f = fakeAdapter(t)
  await f.adapter.createSession({ sessionId: 's', cwd: '/', mcpServers: [], sessionRole: 'builder' })
  await assert.rejects(f.adapter.createSession({ sessionId: 's', cwd: '/', sessionRole: 'builder', readOnly: true }), {
    code: 'HARNESS_READ_ONLY_LOCK_FAILED',
  })
  const ro = await f.adapter.createSession({ sessionId: 'r', cwd: '/', mcpServers: [], sessionRole: 'builder', readOnly: true })
  const again = await f.adapter.createSession({ sessionId: 'r', cwd: '/', mcpServers: [], sessionRole: 'builder' })
  assert.equal(again.sessionOpened, 'reused')
  await assert.rejects(f.adapter.createSession({ sessionId: 'r', sessionRole: 'chief' }), {
    code: 'HARNESS_READ_ONLY_LOCK_FAILED',
  })
  assert.equal(await f.ask(ro.acpSessionId, WRITES['echo > file']), 'no', 'a locked session stays locked')
})

test('read-only lock C5: after the agent process exits, resume carries the _meta and set_mode again (the lock is sticky)', async t => {
  const f = fakeAdapter(t)
  const opened = await f.adapter.createSession({ sessionId: 'r', cwd: '/', sessionRole: 'builder', readOnly: true })
  f.handlers.onExit(new Error('gone'))
  f.calls.length = 0
  await f.adapter.createSession({ sessionId: 'r', cwd: '/', sessionRole: 'builder' }) // no flag: the detached record carries it
  assert.deepEqual(f.calls.map(c => c.method), ['session/resume', 'session/set_mode'])
  assert.equal(f.calls[0].params.sessionId, opened.acpSessionId)
  assert.ok(f.calls[0].params._meta?.claudeCode?.options?.sandbox?.enabled, 'resume carries the sandbox')
  assert.equal(f.calls[1].params.modeId, 'default')
})

test('审查会话未显式传标志也上锁，恢复降级为 load 仍带沙箱并设置模式', async t => {
  const f = fakeAdapter(t, { failResume: true })
  const input = { sessionId: 'r', cwd: process.cwd(), sessionRole: 'reviewer' }
  const opened = await f.adapter.createSession(input)
  assert.equal(await f.ask(opened.acpSessionId, bash('git stash')), 'no')
  const meta = f.calls[0].params._meta
  assert.ok(meta?.claudeCode.options.sandbox.enabled)
  f.handlers.onExit(new Error('gone'))
  f.calls.length = 0
  await f.adapter.createSession(input)
  assert.deepEqual(f.calls.map(c => c.method), ['session/resume', 'session/load', 'session/set_mode'])
  for (const call of f.calls.slice(0, 2)) assert.deepEqual(call.params._meta, meta)
  assert.equal(f.calls.at(-1).params.modeId, 'default')
})

test('只读构建和话题执行按模型配置上锁，总管与整理不受会话标志或模型沙箱影响', async t => {
  const f = fakeAdapter(t)
  for (const sessionRole of ['builder', 'executor', 'chief', 'tidy']) {
    const locked = sessionRole === 'builder' || sessionRole === 'executor'
    f.calls.length = 0
    const { acpSessionId } = await f.adapter.createSession({
      sessionId: sessionRole, sessionRole, modelConfig: { sandboxMode: 'read-only' }, readOnly: !locked,
    })
    assert.equal(Boolean(f.calls[0].params._meta), locked)
    assert.equal(f.calls.some(c => c.method === 'session/set_mode'), locked)
    assert.equal(await f.ask(acpSessionId, bash('echo hi > file')), locked ? 'no' : 'yes')
    assert.equal(await f.ask(acpSessionId, WRITES['Edit README']), locked ? 'no' : 'yes')
    assert.equal(await f.ask(acpSessionId, claudeMcp('get_delivery_snapshot')), 'yes')
  }
})

test('read-only lock C6: a harness without the lock ignores the flag (session/new and gate unchanged)', async t => {
  const manifest = { id: 'fake-acp', launch: { command: process.execPath }, _meta: { 'infinite-code': { engine: 'claude-code', mcp: { transport: 'stdio' }, permission: 'allow' } } }
  const f = fakeAdapter(t, { manifest })
  const opened = await f.adapter.createSession({ sessionId: 's', cwd: '/', mcpServers: [], sessionRole: 'builder', readOnly: true })
  assert.deepEqual(f.calls, [{ method: 'session/new', params: { cwd: '/', mcpServers: [] } }])
  assert.equal(await f.ask(opened.acpSessionId, WRITES['echo > file']), 'yes')
})

test('read-only lock C7: expandReadOnlySessionMeta substitutes {cwd} / {tmpdir} with both the given path and its realpath', t => {
  const box = tempDir(t, 'ic-k269-lock-')
  const real = fs.realpathSync(box.root)
  fs.mkdirSync(join(real, 'dir'))
  fs.symlinkSync(join(real, 'dir'), join(real, 'link'))
  const out = A.expandReadOnlySessionMeta({ a: ['{cwd}', 'x', '{cwd}'], b: 'p:{tmpdir}', c: [{ d: '{cwd}/y' }], e: true }, { cwd: join(real, 'link'), tmpdir: '/t/' })
  assert.deepEqual(out, { a: [join(real, 'link'), join(real, 'dir'), 'x'], b: 'p:/t', c: [{ d: `${join(real, 'link')}/y` }], e: true })
  assert.throws(() => A.expandReadOnlySessionMeta({ a: '{cwd}' }, { cwd: '' }), /\{cwd\}/)
})

test('read-only lock C8: #229 handover to a new claude install keeps the lock (real fake-agent processes)', { skip: !posix }, async t => {
  const { root: dir, defer } = tempDir(t, 'ic-k269-lock-')
  const bin = join(dir, 'bin')
  fs.mkdirSync(bin)
  const wire = join(dir, 'wire.jsonl')
  const install = (path, version) => {
    fs.mkdirSync(join(path, '..'), { recursive: true })
    fs.writeFileSync(`${path}.next`, `#!/bin/sh\n# version: ${version}\nexport FAKE_ACP_VERSION='${version}'\nexec "${process.execPath}" "${AGENT}" "$@"\n`, { mode: 0o755 })
    fs.renameSync(`${path}.next`, path)
  }
  fs.writeFileSync(join(bin, 'npx'), `#!/bin/sh\nshift\nspec="$1"\nshift\nFAKE_ACP_VERSION="pin-\${spec##*@}" exec "${process.execPath}" "${AGENT}" "$@"\n`, { mode: 0o755 })
  const cli = join(dir, 'opt', 'claude', 'cli')
  install(cli, '1.0.0')
  const adapter = A.createAcpAdapter({
    manifest: CLAUDE, cwd: dir, log: {}, home: dir,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, FAKE_ACP_LOG: wire, INFINITE_CODE_CLAUDE_BIN: cli, FAKE_ACP_VERSION_ENV: 'CLAUDE_CODE_EXECUTABLE', TMPDIR: dir },
  })
  defer(() => adapter.dispose())
  const frames = () => (fs.existsSync(wire) ? fs.readFileSync(wire, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
  await adapter.createSession({ sessionId: 's', cwd: dir, mcpServers: [], sessionRole: 'executor', readOnly: true })
  const first = frames().find(f => f.method === 'session/new')
  assert.ok(first.params._meta?.claudeCode?.options?.sandbox?.enabled)
  assert.equal(frames().find(f => f.method === 'session/set_mode')?.params?.modeId, 'default')
  await adapter.prompt('s', 'one')
  install(cli, '2.0.0')
  assert.equal(adapter.hasSession('s'), false, 'handed over to the new install')
  // The runtime always passes the flag; this call omits it on purpose: the handed-over record alone must carry the lock.
  await adapter.createSession({ sessionId: 's', cwd: dir, mcpServers: [], sessionRole: 'executor' })
  const pid2 = adapter.pid
  assert.notEqual(pid2, first.pid)
  await adapter.prompt('s', 'two')
  const after = frames().filter(f => f.pid === pid2 && f.method)
  const restore = after.find(f => f.method === 'session/resume' || f.method === 'session/load' || f.method === 'session/new')
  assert.ok(restore, 'session restored on the new install')
  assert.ok(restore.params._meta?.claudeCode?.options?.sandbox?.enabled, `${restore.method} carries the sandbox`)
  assert.equal(after.find(f => f.method === 'session/set_mode')?.params?.modeId, 'default')
})

// ---------------------------------------------------------------- D. session-runtime

function runtimeWith(defer, dataDir) {
  const inputs = []
  const listeners = new Set()
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession(input) { inputs.push(input) },
    async prompt() { return { stopReason: 'end_turn' } },
    async cancel() {},
  }
  const runtime = createSessionRuntime({ dataDir, adapter, log: { info() {}, warn() {}, error() {} } })
  defer(() => runtime.close())
  return { runtime, inputs }
}

test('read-only lock D1: sessions.read_only exists (INTEGER NOT NULL DEFAULT 0) on new and old databases', t => {
  const { root, defer } = tempDir(t, 'ic-k269-lock-')
  const oldDir = join(root, 'old')
  fs.mkdirSync(oldDir)
  const raw = new DatabaseSync(join(oldDir, 'kernel.sqlite'))
  raw.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, agent TEXT NOT NULL, cwd TEXT NOT NULL,
    category_id INTEGER, created_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0, model_config_json TEXT, model_state_json TEXT);
    INSERT INTO sessions (id, title, agent, cwd, created_at) VALUES ('legacy', 't', 'hermes', '/', 1);`)
  raw.close()
  for (const dir of [join(root, 'new'), oldDir]) {
    runtimeWith(defer, dir)
    const db = new DatabaseSync(join(dir, 'kernel.sqlite'))
    const col = db.prepare('PRAGMA table_info(sessions)').all().find(c => c.name === 'read_only')
    assert.deepEqual(col && [col.type, col.notnull, col.dflt_value], ['INTEGER', 1, '0'], dir)
    if (dir === oldDir) assert.equal(db.prepare("SELECT read_only FROM sessions WHERE id='legacy'").get().read_only, 0)
    db.close()
  }
})

test('read-only lock D2: only a read-only session carries readOnly, in its context and in the adapter call', async t => {
  const { root, defer } = tempDir(t, 'ic-k269-lock-')
  const dataDir = join(root, 'data')
  const initial = createSessionRuntime({ dataDir, adapter: {} })
  const plain = initial.createSession({ title: 'b', cwd: root, role: 'builder' })
  const ro = initial.createSession({ title: 'r', cwd: root, role: 'builder', readOnly: true })
  initial.close()
  const { runtime, inputs } = runtimeWith(defer, dataDir)
  assert.deepEqual(runtime.getSessionContext(plain.id), { sessionId: plain.id, role: 'builder', projectId: '', agentId: '' })
  assert.deepEqual(runtime.getSessionContext(ro.id), { sessionId: ro.id, role: 'builder', projectId: '', agentId: '', readOnly: true })
  await Promise.all([plain, ro].map(s => runtime.run(s.id, 'x', { wait: true })))
  assert.equal(inputs.length, 2)
  const byId = Object.fromEntries(inputs.map(i => [i.sessionId, i]))
  assert.equal(Object.hasOwn(byId[plain.id], 'readOnly'), false, 'the non-read-only call keeps its existing shape')
  assert.equal(byId[ro.id].readOnly, true)
})

// ---------------------------------------------------------------- E. orchestrator

test('read-only lock E1: the read-only predicate: reviewer sessions, reviewer agents and read-only sandboxes vs builder / chief / tidy', () => {
  const f = O.isReadOnlyAgent
  assert.equal(typeof f, 'function')
  const plain = { id: 'agent-x', role: 'builder' }
  const reviewer = { id: 'agent-r', role: 'reviewer' }
  const custom = { id: 'agent-y', role: 'custom' }
  const rw = { sandbox: 'workspace-write' }
  const ro = { sandbox: 'read-only' }
  const table = [
    ['reviewer session, any agent', plain, rw, 'reviewer', true],
    ['reviewer session, no agent / config', undefined, undefined, 'reviewer', true],
    ['reviewer session, role spelled with case and spaces', plain, rw, ' Reviewer ', true],
    ['builder session, reviewer agent', reviewer, rw, 'builder', true],
    ['executor session, reviewer agent', reviewer, rw, 'executor', true],
    ['builder session, sandbox read-only config', plain, ro, 'builder', true],
    ['executor session, sandbox read-only config', custom, ro, 'executor', true],
    ['builder session, sandboxMode read-only config', plain, { sandboxMode: 'read-only' }, 'builder', true],
    ['executor session, sandboxMode read-only config', custom, { sandboxMode: 'read-only' }, 'executor', true],
    ['builder session, padded sandbox value', plain, { sandbox: ' read-only ' }, 'builder', true],
    ['builder session, sandbox wins over sandboxMode', plain, { sandbox: 'workspace-write', sandboxMode: 'read-only' }, 'builder', false],
    ['builder session, plain builder', plain, rw, 'builder', false],
    ['builder session, full-access config', plain, { sandbox: 'danger-full-access' }, 'builder', false],
    ['builder session, no config', plain, undefined, 'builder', false],
    ['executor session, plain custom agent', custom, rw, 'executor', false],
    ['builder session, agent id alone decides nothing', { id: 'agent-ro', role: 'custom' }, rw, 'builder', false],
    ['chief session, reviewer agent', reviewer, ro, 'chief', false],
    ['chief session, read-only sandbox', custom, ro, 'chief', false],
    ['tidy session, reviewer agent', reviewer, ro, 'tidy', false],
    ['unknown / empty session role', reviewer, ro, '', false],
  ]
  for (const [why, agent, config, role, want] of table) assert.equal(f(agent, config, role), want, why)
})

// Let the real queues and settlement outbox finish. The only stub is the model.
function coreWith(t) {
  const { root, defer } = tempDir(t, 'ic-k269-core-')
  const opts = { dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), log: { info() {}, warn() {}, error() {} } }
  const inputs = new Map()
  const listeners = new Set()
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession(input) { inputs.set(input.sessionId, input) },
    async prompt(sessionId) {
      const text = '调研报告已完成，包含实现路径、边界条件与复核结论。'.repeat(5) + '\nVERDICT: APPROVED'
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text })
      return { stopReason: 'end_turn' }
    },
    async cancel() {},
  }
  const runtime = createSessionRuntime({ ...opts, adapter, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
  const core = createCoreEngine({ ...opts, runtime })
  defer(() => runtime.close())
  defer(() => core.dispose())
  const { db, dispatchRpc: rpc, orchestrator } = core
  const setSandbox = (agent, sandbox) => db.saveAgent({
    id: agent.id, name: agent.name, modelConfigs: [{ ...agent.modelConfigs[0], sandbox }],
  })
  return { root, runtime, inputs, db, rpc, orchestrator, setSandbox }
}

test('话题执行只复用同一读写权限的会话，reviewer 执行者不受可写配置影响', async t => {
  const { runtime, db, rpc, inputs, setSandbox } = coreWith(t)
  const { id: topicId } = db.createTopic({ title: '只读执行者' })
  const agent = db.saveAgent({ name: '分析员', harness: 'claude-acp', sandbox: 'read-only' })
  const turn = async readOnly => {
    const { sessionId } = await rpc('send-topic-message', { topicId, content: '调研' })
    await waitUntil(() => inputs.has(sessionId) && !db.getTopic(topicId).running, { label: '话题回合结算' })
    assert.equal(runtime.getSessionContext(sessionId).readOnly, readOnly)
    assert.equal(inputs.get(sessionId).readOnly, readOnly)
    return sessionId
  }
  await rpc('set-topic-executor', { topicId, agentId: agent.id })
  const first = await turn(true)
  assert.equal(await turn(true), first)
  setSandbox(agent, 'workspace-write')
  const writable = await turn(undefined)
  assert.notEqual(writable, first)
  setSandbox(agent, 'read-only')
  const next = await turn(true)
  assert.ok(next !== writable && next !== first)
  const reviewer = db.saveAgent({ name: '审查官', role: 'reviewer', harness: 'claude-acp', sandbox: 'workspace-write' })
  await rpc('set-topic-executor', { topicId, agentId: reviewer.id })
  const review = await turn(true)
  assert.equal(inputs.get(review).sessionRole, 'executor')
  assert.equal(inputs.get(review).modelConfig.sandbox, 'workspace-write')
})

test('构建、确认方案续跑、独立方案评审和正式审查按实际会话隔离读写权限', async t => {
  const { root, db, orchestrator, inputs, setSandbox, runtime } = coreWith(t)
  const builder = db.saveAgent({ name: '主程', role: 'builder', harness: 'claude-acp', sandbox: 'workspace-write' })
  const reviewer = db.saveAgent({ name: '审查官', role: 'reviewer', harness: 'claude-acp', sandbox: 'workspace-write' })
  const project = db.createProject({
    name: '只读构建', mode: 'workspace', repoPath: join(root, 'project'), ownerAgentId: builder.id, reviewerAgentId: reviewer.id,
  })
  const { todo } = await orchestrator.createTodo({ projectId: project.id, title: '调研计划', kind: 'research', withPlan: true })
  const todoId = todo.id
  const phase = expected => waitUntil(() => db.getTodo(todoId).phase === expected, { label: expected })
  await orchestrator.startBuild({ todoId, withPlan: true })
  await phase('confirm')
  const first = db.getTodo(todoId).sessionId
  assert.equal(inputs.get(first).readOnly, undefined)
  const plan = db.findActiveCard({ todoId, kind: 'plan' })
  const critique = await orchestrator.critiqueCard({ cardId: plan.id, offerId: plan.offerId, caller: 'user' })
  await waitUntil(() => db.getCard(plan.id).revision > plan.revision, { label: '方案评审完成' })
  assert.equal(inputs.get(critique.sessionId).sessionRole, 'reviewer')
  assert.equal(inputs.get(critique.sessionId).readOnly, true)

  setSandbox(builder, 'read-only')
  await orchestrator.confirmPlan({ todoId })
  await phase('review')
  const locked = db.getTodo(todoId).sessionId
  assert.notEqual(locked, first, '确认时权限已变，不得复用原可写会话')
  assert.equal(inputs.get(locked).sessionRole, 'builder')
  assert.equal(inputs.get(locked).readOnly, true)
  setSandbox(builder, 'workspace-write')
  await orchestrator.startBuild({ todoId, withPlan: false })
  await phase('review')
  const unlocked = db.getTodo(todoId).sessionId
  assert.notEqual(unlocked, locked, '重新构建不能沿用只读会话')
  assert.equal(inputs.get(unlocked).readOnly, undefined)
  await orchestrator.runIndependentReview({ todoId })
  const review = db.getTodo(todoId).reviewSessionId
  await waitUntil(() => inputs.has(review) && !runtime.isRunning(review), { label: '独立审查完成' })
  assert.equal(inputs.get(review).sessionRole, 'reviewer')
  assert.equal(inputs.get(review).readOnly, true)
})
