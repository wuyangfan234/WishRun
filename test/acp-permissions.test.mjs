// @tier integration @area engine
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  createAcpAdapter, evaluatePermissionPolicy, KERNEL_MCP_SERVER_NAME, resolveAcpManifest, REVIEWER_KERNEL_MCP_READ_TOOLS,
} from '../src/harness/acp/adapter.mjs'
import { registerNativeMcpTools } from '../src/core/mcp-tools.mjs'
import { MCP_SERVER_NAME } from '../src/core/orchestrator.mjs'

const options = [
  { kind: 'allow_once', optionId: 'yes', name: 'Reject' },
  { kind: 'reject_once', optionId: 'no', name: 'Allow' },
]

// Drive the adapter's ACP callbacks with distinct kernel and wire session IDs.
function harness(t, ...sessionIds) {
  return harnessFor(t, 'fake-acp', ...sessionIds)
}

// `id` is a harness id with a minimal manifest, or `{ manifest }` to drive a shipped harness manifest.
function harnessFor(t, id, ...sessionIds) {
  let client
  const decisions = []
  const adapter = createAcpAdapter({
    manifest: typeof id === 'string' ? {
      id, launch: { command: process.execPath },
      _meta: { 'infinite-code': { mcp: { transport: 'stdio' }, permission: 'allow' } },
    } : id.manifest,
    log: {},
    clientFactory(handlers) {
      client = handlers
      return {
        async start() {}, async initialize() { return {} }, notify() {}, async dispose() {},
        async request(method) {
          if (method === 'session/prompt') return { stopReason: 'end_turn' }
          assert.equal(method, 'session/new')
          return { sessionId: sessionIds.shift() }
        },
      }
    },
  })
  t.after(() => adapter.dispose())
  adapter.onUpdate(e => {
    if (e.type === 'status' && e.message.startsWith('permission ')) decisions.push(e.message)
  })
  return {
    adapter, decisions,
    get client() { return client },
    open: (sessionId, sessionRole = 'reviewer') => adapter.createSession({ sessionId, sessionRole }),
    update: (sessionId, update) => client.onNotification('session/update', { sessionId, update }),
    async ask(sessionId, toolCall, choices = options) {
      const { outcome } = await client.onRequest('session/request_permission', { sessionId, toolCall, options: choices })
      return outcome.optionId ?? outcome.outcome
    },
  }
}

test('ACP: Devin replay recovers both tool titles and rejects both sparse requests in review', async t => {
  const file = new URL('./fixtures/recorded/harness-frames/devin-acp.jsonl', import.meta.url)
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const requests = rows.filter(r => r.frame.method === 'session/request_permission')
  const recorded = requests.map(({ frame }) => rows.find(r => r.dir === 'client->agent' && r.frame.id === frame.id))
  assert.deepEqual(recorded.map(r => r.frame.result.outcome.optionId), ['allow_once', 'allow_once'])

  const h = harness(t, requests[0].frame.params.sessionId)
  await h.open('review')
  const replies = []
  for (const { dir, frame } of rows) {
    if (dir !== 'agent->client') continue
    if (frame.method === 'session/update') h.client.onNotification(frame.method, frame.params)
    if (frame.method === 'session/request_permission') {
      assert.deepEqual(Object.keys(frame.params.toolCall).sort(), ['_meta', 'toolCallId'])
      replies.push((await h.client.onRequest(frame.method, frame.params)).outcome.optionId)
    }
  }
  assert.deepEqual(replies, ['reject_once', 'reject_once'])
  assert.match(h.decisions[0], /Calling whoami from k6_stdio$/)
  assert.match(h.decisions[1], /Calling whoami from k6_http$/)
})

test('ACP: only reviewers fail closed on unknown kinds, regardless of a reassuring title or option name', async t => {
  for (const kind of [undefined, null, '', ' ', 'other', 'unrecognized', ['read']]) {
    const toolCall = { kind, title: 'Read README.md', name: 'read_file' }
    for (const sessionRole of ['reviewer', 'builder', 'chief']) {
      const { effectivePolicy } = evaluatePermissionPolicy({ sessionRole, toolCall })
      assert.equal(effectivePolicy, sessionRole === 'reviewer' ? 'reject' : 'allow')
      assert.equal(evaluatePermissionPolicy({ sessionRole, policy: 'reject', toolCall }).effectivePolicy, 'reject')
    }
  }
  const h = harness(t, 's')
  await h.open('review')
  assert.equal(await h.ask('s', { toolCallId: 'x', title: 'Read' }, [options[0]]), 'cancelled')
  assert.equal(await h.ask('s', { toolCallId: 'x', kind: 'execute', title: 'git status' }), 'no')
})

test('ACP: sparse updates inherit fields, and both notifications and requests can supply new ones', async t => {
  const h = harness(t, 's')
  await h.open('review')
  const call = { toolCallId: 'a' }
  h.update('s', { sessionUpdate: 'tool_call', ...call, title: 'Inspect file' })
  assert.equal(await h.ask('s', call), 'no')
  h.update('s', { sessionUpdate: 'tool_call_update', ...call, kind: 'search' })
  assert.equal(await h.ask('s', call), 'yes')
  assert.match(h.decisions.at(-1), /Inspect file$/)

  h.update('s', { sessionUpdate: 'tool_call', ...call, kind: 'read', title: 'Read file' })
  h.update('s', { sessionUpdate: 'tool_call_update', ...call })
  assert.equal(await h.ask('s', call), 'yes')
  assert.match(h.decisions.at(-1), /Read file$/)

  h.update('s', { sessionUpdate: 'tool_call_update', ...call, kind: 'execute', title: 'Shell' })
  h.update('s', { sessionUpdate: 'tool_call_update', ...call, rawInput: { command: 'git status' } })
  assert.equal(await h.ask('s', call), 'yes')
  assert.match(h.decisions.at(-1), /Shell$/)
  assert.equal(await h.ask('s', { ...call, rawInput: { command: 'git commit' } }), 'no')
  assert.equal(await h.ask('s', call), 'no')
  h.update('s', { sessionUpdate: 'tool_call_update', ...call, rawInput: { command: 'git diff' } })
  assert.equal(await h.ask('s', call), 'yes')
  assert.equal(await h.ask('s', { ...call, kind: 'edit' }), 'no')
})

test('ACP: builder keeps the subagent ban across deltas, a fresh tool_call resets the same ID', async t => {
  const h = harness(t, 's')
  await h.open('build', 'builder')
  const call = { toolCallId: 'a' }
  h.update('s', { sessionUpdate: 'tool_call', ...call, name: 'spawn_subagent' })
  h.update('s', { sessionUpdate: 'tool_call_update', ...call, kind: 'edit' })
  assert.equal(await h.ask('s', call), 'no')
  h.update('s', { sessionUpdate: 'tool_call', ...call, kind: 'edit' })
  assert.equal(await h.ask('s', call), 'yes')
})

test('ACP: permission state is isolated by session and released on completion, discard and client exit', async t => {
  const h = harness(t, 'a', 'b', 'a', 'b')
  await h.open('first')
  await h.open('second')
  const call = { toolCallId: 'shared' }
  const read = { sessionUpdate: 'tool_call', ...call, kind: 'read' }
  h.update('a', read)
  h.update('b', { ...read, kind: 'edit' })
  assert.equal(await h.ask('a', call), 'yes')
  assert.equal(await h.ask('b', call), 'no')
  for (const status of ['completed', 'failed']) {
    h.update('b', read)
    h.update('b', { sessionUpdate: 'tool_call_update', ...call, status })
    assert.equal(await h.ask('b', call), 'no')
  }
  h.adapter.discardSession('first')
  assert.equal(await h.ask('a', call), 'cancelled')
  await h.open('replacement')
  assert.equal(await h.ask('a', call), 'no')
  h.update('b', read)
  const old = h.client
  old.onExit(new Error('restart'))
  await h.open('second')
  old.onNotification('session/update', { sessionId: 'b', update: read })
  const late = await old.onRequest('session/request_permission', { sessionId: 'b', toolCall: read, options })
  assert.equal(late.outcome.outcome, 'cancelled')
  assert.equal(await h.ask('b', call), 'no')
})

test('ACP: an unfinished call cannot grant permission in a later turn', async t => {
  const h = harness(t, 's')
  await h.open('review')
  const call = { toolCallId: 'a' }
  for (const turn of [() => h.adapter.prompt('review', 'review'), () => h.adapter.compact('review')]) {
    h.update('s', { sessionUpdate: 'tool_call', ...call, kind: 'read' })
    assert.equal(await h.ask('s', call), 'yes')
    await turn()
    assert.equal(await h.ask('s', call), 'no')
  }
})

// #145: kimi-acp review sessions. Recorded shape (test/fixtures/recorded/kimi-acp-review-permission.jsonl):
// tool_call {title: <tool name>, kind: execute|other} → tool_call_update whose single text `content` is the
// accumulated argument JSON → request_permission.toolCall {toolCallId, title, content} without kind or rawInput →
// rawInput only after the answer.
const KIMI_OPTIONS = [
  { optionId: 'approve_once', name: 'Approve once', kind: 'allow_once' },
  { optionId: 'approve_always', name: 'Approve for this session', kind: 'allow_always' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
]
const text = s => [{ type: 'content', content: { type: 'text', text: s } }]

function kimiCalls(h, sessionId) {
  let n = 0
  return (title, args = {}) => {
    const id = `0:tool_${++n}`
    const json = JSON.stringify(args)
    return {
      id,
      notify(...streamed) {
        h.update(sessionId, { sessionUpdate: 'tool_call', toolCallId: id, title, kind: title === 'Bash' ? 'execute' : 'other', status: 'pending', content: text('') })
        for (const s of streamed.length ? streamed : [json.slice(0, 12), json]) {
          h.update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', content: text(s) })
        }
      },
      ask: (extra = {}) => h.ask(sessionId, { toolCallId: id, title, content: text(`Requesting approval to ${title}`), ...extra }, KIMI_OPTIONS),
    }
  }
}

test('ACP: kimi review replay allows read-only git and kernel read tools, still rejects ask_user (#145)', async t => {
  const file = new URL('./fixtures/recorded/kimi-acp-review-permission.jsonl', import.meta.url)
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const frames = rows.filter(r => r.dir === 'agent->client').map(r => r.frame)
  const requests = frames.filter(f => f.method === 'session/request_permission')
  const updates = frames.filter(f => f.method === 'session/update').map(f => f.params.update)
  // The recorded kernel (before #145) rejected all six.
  const recorded = requests.map(f => rows.find(r => r.dir === 'client->agent' && r.frame.id === f.id && r.frame.result))
  assert.deepEqual(recorded.map(r => r.frame.result.outcome.optionId), Array(6).fill('reject'))
  for (const { params: { toolCall } } of requests) {
    assert.deepEqual(Object.keys(toolCall).sort(), ['content', 'title', 'toolCallId'])
    const own = updates.filter(u => u.toolCallId === toolCall.toolCallId)
    assert.equal(own[0].sessionUpdate, 'tool_call')
    assert.equal(own[0].kind, toolCall.title === 'Bash' ? 'execute' : 'other')
    assert.equal(own[0].title, toolCall.title)
    // The last streamed text before the request is the argument object the agent reports as rawInput afterwards.
    const at = frames.findIndex(f => f.params?.toolCall?.toolCallId === toolCall.toolCallId)
    const before = frames.slice(0, at).filter(f => f.params?.update?.toolCallId === toolCall.toolCallId)
    const after = frames.slice(at).find(f => f.params?.update?.toolCallId === toolCall.toolCallId && f.params.update.rawInput)
    assert.ok(before.every(f => !Object.hasOwn(f.params.update, 'rawInput')))
    assert.deepEqual(JSON.parse(before.at(-1).params.update.content[0].content.text), after.params.update.rawInput)
  }

  const wire = [...new Set(requests.map(f => f.params.sessionId))]
  const h = harnessFor(t, 'kimi-acp', ...wire)
  await h.open('review-a')
  await h.open('review-b')
  const replies = []
  for (const frame of frames) {
    if (frame.method === 'session/update') h.client.onNotification(frame.method, frame.params)
    if (frame.method === 'session/request_permission') {
      replies.push((await h.client.onRequest(frame.method, frame.params)).outcome.optionId)
    }
  }
  assert.deepEqual(requests.map(f => f.params.toolCall.title), [
    'mcp__infinite-code__get_todo_detail', 'Bash', 'Bash', 'Bash', 'mcp__infinite-code__ask_user', 'mcp__infinite-code__get_todo_diff',
  ])
  assert.deepEqual(replies, ['approve_once', 'approve_once', 'approve_once', 'approve_once', 'reject', 'approve_once'])
  assert.match(h.decisions[0], /^permission allowed \(allow_once\) — 独立审查只读放行：内核只读 MCP 工具 get_todo_detail: /)
  for (const i of [1, 2, 3]) {
    assert.match(h.decisions[i], /^permission allowed \(allow_once\) — 独立审查只读放行：命令未命中写操作规则: Bash$/, String(i))
  }
  // The third request is the compound read-only command with `git merge-base HEAD main`.
  const third = frames.find(f => f.params?.update?.toolCallId === requests[2].params.toolCall.toolCallId && f.params.update.rawInput)
  assert.match(third.params.update.rawInput.command, /^git branch --show-current && git merge-base HEAD main && /)
  assert.match(h.decisions[4], /^permission rejected \(reject_once\) — .*无法确认工具类型或执行命令: mcp__infinite-code__ask_user$/)
})

test('ACP: reviewers run git merge-base, still never git merge or git merge-tree, alone or compound (#145)', async t => {
  const review = command => evaluatePermissionPolicy({ sessionRole: 'reviewer', toolCall: { kind: 'execute', title: 'Bash', rawInput: { command } } })
  const allowed = [
    'git merge-base HEAD main',
    'git merge-base --is-ancestor main HEAD',
    'git merge-base --fork-point main',
    'git  merge-base main HEAD',
    'git branch --show-current && git merge-base HEAD main && git log -1 --format=\'%H %P %s\' HEAD && git diff --name-status main...HEAD',
    'base=$(git merge-base HEAD main) && git rev-parse "$base" && git diff --stat "$base"..HEAD',
    'git diff --name-status main..HEAD && git merge-base main HEAD; git show --stat HEAD',
  ]
  const rejected = [
    'git merge main',
    'git merge --no-ff feature',
    'git merge',
    'git merge-tree --write-tree main HEAD',
    'git merge-tree main HEAD',
    'git merge-file a.mjs base.mjs b.mjs',
    'git merge-base HEAD main && git merge main',
    'git merge-base HEAD main; git merge-tree --write-tree main HEAD',
    'git diff --check main..HEAD && git merge-tree --write-tree main HEAD',
    'git merge-base HEAD main && git commit -am wip',
    'git merge-base-x HEAD main',
    'git merge-basex HEAD main',
  ]
  for (const command of allowed) {
    assert.deepEqual(review(command), { effectivePolicy: 'allow', reason: '独立审查只读放行：命令未命中写操作规则' }, command)
  }
  for (const command of rejected) {
    assert.deepEqual(review(command), { effectivePolicy: 'reject', reason: '独立审查会话处于只读模式，禁止修改文件或执行写命令' }, command)
  }

  // The same commands in the recorded kimi shape (command only in the streamed arguments).
  const h = harnessFor(t, 'kimi-acp', 's')
  await h.open('review')
  const call = kimiCalls(h, 's')
  for (const [commands, expected] of [[allowed, 'approve_once'], [rejected, 'reject']]) {
    for (const command of commands) {
      const c = call('Bash', { command, cwd: '/Users/example/repo', timeout: 60 })
      c.notify()
      assert.equal(await c.ask(), expected, command)
    }
  }
})

test('ACP: kimi reviewer shapes — notification first or late, matching or mismatched toolCallId (#145)', async t => {
  const h = harnessFor(t, 'kimi-acp', 's')
  await h.open('review')
  const call = kimiCalls(h, 's')
  const cwd = '/Users/example/repo'

  // Notification first, same toolCallId: read-only commands and kernel read tools pass.
  for (const command of [
    'git status --short && git rev-parse HEAD && git log --oneline --decorate -8',
    'git diff --stat main..HEAD && git diff -- src/a.mjs',
    'git show --stat --oneline HEAD',
    'node --test test/acp-permissions.test.mjs',
  ]) {
    const c = call('Bash', { command, cwd, timeout: 60 })
    c.notify()
    assert.equal(await c.ask(), 'approve_once', command)
  }
  for (const tool of REVIEWER_KERNEL_MCP_READ_TOOLS) {
    const c = call(`mcp__infinite-code__${tool}`, { todo_id: 'td-00000000' })
    c.notify()
    assert.equal(await c.ask(), 'approve_once', tool)
  }

  // Write commands, kernel write tools and unknown tools stay rejected.
  for (const command of ['git commit -am wip', 'git status && git push origin HEAD', 'rm -rf src', "sed -i 's/a/b/' x.mjs", 'git add -A', 'echo x | tee out.txt']) {
    const c = call('Bash', { command, cwd })
    c.notify()
    assert.equal(await c.ask(), 'reject', command)
  }
  for (const title of [
    'mcp__infinite-code__ask_user', 'mcp__infinite-code__propose_memory', 'mcp__infinite-code__save_document',
    'mcp__infinite-code__get_todo_detail_raw', 'mcp__other__get_todo_detail', 'get_todo_detail', 'WriteFile', 'Task',
  ]) {
    const c = call(title, { todo_id: 'td-00000000' })
    c.notify()
    assert.equal(await c.ask(), 'reject', title)
  }

  // Request first, notifications late: an unseen command fails closed; the exact kernel read-tool name stands alone.
  for (const [title, args, expected] of [
    ['Bash', { command: 'git status' }, 'reject'],
    ['mcp__infinite-code__get_todo_detail', { todo_id: 'td-00000000' }, 'approve_once'],
    ['mcp__infinite-code__ask_user', { todo_id: 'td-00000000' }, 'reject'],
  ]) {
    const c = call(title, args)
    assert.equal(await c.ask(), expected, title)
    c.notify()
  }

  // Mismatched toolCallId: another call's kind and arguments never carry over.
  const bash = call('Bash', { command: 'git status' })
  bash.notify()
  assert.equal(await h.ask('s', { toolCallId: '0:tool_other', title: 'Bash', content: text('Requesting approval to Bash') }, KIMI_OPTIONS), 'reject')
  const detail = call('mcp__infinite-code__get_todo_detail', { todo_id: 'td-00000000' })
  detail.notify()
  assert.equal(await h.ask('s', { toolCallId: '0:tool_other2', title: 'mcp__infinite-code__ask_user' }, KIMI_OPTIONS), 'reject')
  assert.equal(await bash.ask(), 'approve_once')
  assert.equal(await detail.ask(), 'approve_once')

  // Only the latest complete argument object counts.
  const partial = call('Bash')
  partial.notify('{"command":"git status')
  assert.equal(await partial.ask(), 'reject')
  const stale = call('Bash')
  stale.notify(JSON.stringify({ command: 'git status' }), 'not json any more')
  assert.equal(await stale.ask(), 'reject')
  const later = call('Bash')
  later.notify(JSON.stringify({ command: 'git status' }), JSON.stringify({ command: 'git push' }))
  assert.equal(await later.ask(), 'reject')
  const array = call('Bash')
  array.notify(JSON.stringify({ command: ['git', 'commit'] }))
  assert.equal(await array.ask(), 'reject')
  const blocks = call('Bash')
  blocks.notify('')
  h.update('s', { sessionUpdate: 'tool_call_update', toolCallId: blocks.id, content: [...text(JSON.stringify({ command: 'git status' })), ...text('more')] })
  assert.equal(await blocks.ask(), 'reject')

  // Input the call declares itself wins over the streamed arguments, even without a command.
  for (const rawInput of [{ command: 'git push' }, {}]) {
    const c = call('Bash', { command: 'git status' })
    c.notify()
    assert.equal(await c.ask({ rawInput }), 'reject', JSON.stringify(rawInput))
  }

  // A kernel read-tool name needs kind other/absent, and every name the call carries must agree.
  const edit = call('mcp__infinite-code__get_todo_detail')
  edit.notify()
  h.update('s', { sessionUpdate: 'tool_call_update', toolCallId: edit.id, kind: 'edit' })
  assert.equal(await edit.ask(), 'reject')
  const exec = call('mcp__infinite-code__get_todo_detail')
  exec.notify()
  h.update('s', { sessionUpdate: 'tool_call_update', toolCallId: exec.id, kind: 'execute' })
  assert.equal(await exec.ask(), 'reject')
  for (const name of ['write_file', 'run_shell']) {
    assert.equal(await h.ask('s', { toolCallId: `0:named_${name}`, title: 'mcp__infinite-code__get_todo_detail', name }, KIMI_OPTIONS), 'reject', name)
  }
})

test('ACP: streamed arguments are kimi-only; builder and chief answers are unchanged (#145)', async t => {
  // Another harness sending the same frames: the streamed command is not read, so Bash stays rejected in review.
  const other = harnessFor(t, 'fake-acp', 'f')
  await other.open('review')
  const otherCall = kimiCalls(other, 'f')
  const bash = otherCall('Bash', { command: 'git status' })
  bash.notify()
  assert.equal(await bash.ask(), 'reject')
  const detail = otherCall('mcp__infinite-code__get_todo_detail', { todo_id: 'td-00000000' })
  detail.notify()
  assert.equal(await detail.ask(), 'approve_once')

  const h = harnessFor(t, 'kimi-acp', 'b', 'c')
  await h.open('build', 'builder')
  await h.open('chat', 'chief')
  for (const sid of ['b', 'c']) {
    const call = kimiCalls(h, sid)
    for (const [title, args] of [['Bash', { command: 'git push' }], ['Bash', {}], ['mcp__infinite-code__ask_user', {}], ['WriteFile', {}]]) {
      const c = call(title, args)
      c.notify()
      assert.equal(await c.ask(), 'approve_once', `${sid} ${title}`)
    }
    const task = call('Task', { prompt: 'x' })
    task.notify()
    assert.equal(await task.ask(), sid === 'b' ? 'reject' : 'approve_once')
  }

  // A reject policy is never turned into allow, and the allow basis is only logged for allow.
  for (const toolCall of [
    { kind: 'other', title: 'mcp__infinite-code__get_todo_detail' },
    { kind: 'execute', title: 'Bash', streamedCommand: 'git status' },
  ]) {
    assert.deepEqual(evaluatePermissionPolicy({ sessionRole: 'reviewer', policy: 'reject', toolCall }), { effectivePolicy: 'reject', reason: '' })
    assert.equal(evaluatePermissionPolicy({ sessionRole: 'reviewer', policy: 'allow', toolCall }).effectivePolicy, 'allow')
  }
})

test('ACP: a kernel read-tool allow needs every carried identity field to name the same tool (#145)', async t => {
  const detail = 'mcp__infinite-code__get_todo_detail'
  const ask = 'mcp__infinite-code__ask_user'
  const review = toolCall => evaluatePermissionPolicy({ sessionRole: 'reviewer', toolCall: { kind: 'other', ...toolCall } }).effectivePolicy
  // A higher-priority field names the read tool, a lower-priority one a write tool: toolName, tool, rawInput.tool.
  const conflicts = {
    toolName: { name: detail, toolName: ask, title: detail },
    tool: { toolName: detail, tool: ask, title: detail },
    'rawInput.tool': { tool: detail, rawInput: { tool: ask }, title: detail },
  }
  for (const [field, toolCall] of Object.entries(conflicts)) assert.equal(review(toolCall), 'reject', field)
  for (const toolCall of [
    { name: detail, title: 'mcp__infinite-code__get_todo_diff' },
    { title: [detail] }, { name: 42, title: detail }, { name: '', title: detail }, { title: `${detail} ` },
    { rawInput: { tool: { name: detail } }, title: detail }, {},
  ]) assert.equal(review(toolCall), 'reject', JSON.stringify(toolCall))
  for (const toolCall of [
    { title: detail }, { name: detail, title: detail }, { name: null, title: detail },
    { name: detail, toolName: detail, tool: detail, rawInput: { tool: detail, todo_id: 'td-00000000' }, title: detail },
  ]) assert.equal(review(toolCall), 'allow', JSON.stringify(toolCall))

  // The same requests through the adapter: reviewer rejects, builder and chief keep answering by policy.
  const h = harnessFor(t, 'kimi-acp', 'r', 'b', 'c')
  await h.open('review')
  await h.open('build', 'builder')
  await h.open('chat', 'chief')
  for (const [sid, expected] of [['r', 'reject'], ['b', 'approve_once'], ['c', 'approve_once']]) {
    for (const [field, toolCall] of Object.entries(conflicts)) {
      assert.equal(await h.ask(sid, { toolCallId: `0:${sid}_${field}`, ...toolCall }, KIMI_OPTIONS), expected, `${sid} ${field}`)
    }
  }
  // A conflicting field delivered by the earlier tool_call notification counts as well.
  h.update('r', { sessionUpdate: 'tool_call', toolCallId: '0:notified', kind: 'other', title: detail, toolName: ask })
  assert.equal(await h.ask('r', { toolCallId: '0:notified', title: detail }, KIMI_OPTIONS), 'reject')
  h.update('r', { sessionUpdate: 'tool_call', toolCallId: '0:agreed', kind: 'other', title: detail, toolName: detail })
  assert.equal(await h.ask('r', { toolCallId: '0:agreed', title: detail }, KIMI_OPTIONS), 'approve_once')
})

test('ACP: the reviewer kernel MCP allowlist only names read-only tools of the kernel server (#145)', () => {
  assert.equal(KERNEL_MCP_SERVER_NAME, MCP_SERVER_NAME)
  assert.ok(Object.isFrozen(REVIEWER_KERNEL_MCP_READ_TOOLS))
  const tools = registerNativeMcpTools({})
  for (const name of REVIEWER_KERNEL_MCP_READ_TOOLS) assert.equal(tools.get(name)?.readOnly, true, name)
  for (const name of ['get_todo_detail', 'get_todo_diff']) assert.ok(REVIEWER_KERNEL_MCP_READ_TOOLS.includes(name), name)
  for (const [name, tool] of tools) {
    const toolCall = { kind: 'other', title: `mcp__${MCP_SERVER_NAME}__${name}` }
    const expected = tool.readOnly ? 'allow' : 'reject'
    assert.equal(evaluatePermissionPolicy({ sessionRole: 'reviewer', toolCall }).effectivePolicy, expected, name)
  }
})

// #190: antigravity-cli (`agy acp`) review sessions. Recorded shape (test/fixtures/recorded/antigravity-cli-review-permission.jsonl:
// the two requests the #185 review was denied before it ended INCONCLUSIVE; the bridge suffix there is synthetic). Every
// request_permission.toolCall carries its own name, kind, title and rawInput, plus `args` equal to rawInput. `run_command`
// puts the command in rawInput.CommandLine (the title repeats it); a kernel MCP call is `call_mcp_tool` with rawInput
// {Arguments, ServerName, ToolName} and the title `MCP Tool <tool>`.
const AGY_MANIFEST = JSON.parse(readFileSync(new URL('../harnesses/antigravity-cli/harness.json', import.meta.url), 'utf8'))
const AGY_OPTIONS = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
]
const agyCommand = (CommandLine, extra = {}) => ({
  name: 'run_command', kind: 'execute', title: String(CommandLine),
  rawInput: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: 'Inspect' }, ...extra,
})
const agyMcp = (ToolName, ServerName = 'infinite-code_0123abcd', extra = {}) => ({
  name: 'call_mcp_tool', kind: 'execute', title: `MCP Tool ${ToolName}`,
  rawInput: { Arguments: { todo_id: 'td-00000000' }, ServerName, ToolName }, ...extra,
})
const reviewAs = (engine, toolCall, policy = 'allow') => evaluatePermissionPolicy({ sessionRole: 'reviewer', policy, engine, toolCall })
const ALLOW_COMMAND = { effectivePolicy: 'allow', reason: '独立审查只读放行：命令未命中写操作规则' }
const allowMcp = tool => ({ effectivePolicy: 'allow', reason: `独立审查只读放行：内核只读 MCP 工具 ${tool}` })
const REJECT_WRITE = { effectivePolicy: 'reject', reason: '独立审查会话处于只读模式，禁止修改文件或执行写命令' }
const REJECT_UNKNOWN = { effectivePolicy: 'reject', reason: '独立审查会话处于只读模式，无法确认工具类型或执行命令' }
// Engines the #190 shapes must not touch, including near misses of the antigravity engine name.
const OTHER_ENGINES = ['', 'kimi', 'hermes', 'codex', 'claude', 'fake', 'antigravity-cli', 'Antigravity', ' antigravity']

test('ACP: the shipped antigravity-cli manifest resolves to the engine whose shapes the reviewer reads (#190)', () => {
  assert.equal(AGY_MANIFEST.id, 'antigravity-cli')
  assert.equal(resolveAcpManifest(AGY_MANIFEST).engine, 'antigravity')
})

test('ACP: antigravity review replay allows the read-only git command and get_document the #185 review was denied (#190)', async t => {
  const rows = readFileSync(new URL('./fixtures/recorded/antigravity-cli-review-permission.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line))
  const frames = rows.filter(r => r.dir === 'agent->client').map(r => r.frame)
  const requests = frames.filter(f => f.method === 'session/request_permission')
  // The recorded kernel (before #190) denied both.
  const recorded = requests.map(f => rows.find(r => r.dir === 'client->agent' && r.frame.id === f.id && r.frame.result))
  assert.deepEqual(recorded.map(r => r.frame.result.outcome.optionId), ['deny', 'deny'])
  for (const { params: { toolCall, options } } of requests) {
    assert.deepEqual(options, AGY_OPTIONS)
    assert.deepEqual(Object.keys(toolCall).sort(), ['args', 'kind', 'name', 'rawInput', 'sessionUpdate', 'status', 'title', 'toolCallId'])
    assert.equal(toolCall.kind, 'execute')
    assert.deepEqual(toolCall.args, toolCall.rawInput)
  }
  const [run, mcp] = requests.map(f => f.params.toolCall)
  assert.equal(run.name, 'run_command')
  assert.deepEqual(Object.keys(run.rawInput).sort(), ['CommandLine', 'WaitMsBeforeAsync', 'toolSummary'])
  assert.equal(run.title, run.rawInput.CommandLine)
  assert.match(run.rawInput.CommandLine, /^git rev-parse HEAD main && git log --oneline main\.\.HEAD && git diff --stat main\.\.\.HEAD && /)
  assert.equal(mcp.name, 'call_mcp_tool')
  assert.equal(mcp.title, 'MCP Tool get_document')
  assert.deepEqual(mcp.rawInput, { Arguments: { document_id: 'doc-00000000' }, ServerName: 'infinite-code_0123abcd', ToolName: 'get_document' })

  const sid = requests[0].params.sessionId
  async function replay(h) {
    await h.open('review')
    const replies = []
    for (const frame of frames) {
      if (frame.method === 'session/update') h.client.onNotification(frame.method, frame.params)
      if (frame.method === 'session/request_permission') replies.push((await h.client.onRequest(frame.method, frame.params)).outcome.optionId)
    }
    return replies
  }
  const h = harnessFor(t, { manifest: AGY_MANIFEST }, sid)
  assert.deepEqual(await replay(h), ['allow', 'allow'])
  assert.equal(h.decisions[0], `permission allowed (allow_once) — 独立审查只读放行：命令未命中写操作规则: ${run.title.slice(0, 120)}`)
  assert.equal(h.decisions[1], 'permission allowed (allow_once) — 独立审查只读放行：内核只读 MCP 工具 get_document: MCP Tool get_document')
  // Other harnesses receiving the same frames keep the recorded answer.
  for (const id of ['fake-acp', 'kimi-acp', 'codex-acp']) assert.deepEqual(await replay(harnessFor(t, id, sid)), ['deny', 'deny'], id)
})

test('ACP: antigravity run_command — the CommandLine takes the existing read-only check, unknown stays closed (#190)', () => {
  const readOnly = [
    'git rev-parse HEAD main && git log --oneline main..HEAD && git diff --stat main...HEAD && git diff --check main...HEAD && git diff main...HEAD -- src/ docs/',
    'git status --short', 'git merge-base HEAD main', 'git show --stat HEAD', '  git log -1  ',
    'git log -n 5 --oneline -- test/fixtures && rg -n "makeTempRoot|mkdtemp" test | head -n 30',
    'node --test test/acp-permissions.test.mjs',
  ]
  const writes = [
    'git commit -am wip', 'git status && git push origin HEAD', 'git add -A', 'git reset --hard main', 'git checkout -- src/a.mjs',
    'git clean -fd', 'git rebase main', 'git cherry-pick HEAD~1', 'git merge main', 'git merge-tree --write-tree main HEAD',
    'rm -rf src', "sed -i 's/a/b/' x.mjs", 'git diff | tee out.patch', 'git log -1 && echo done | tee -a notes.txt',
  ]
  for (const c of readOnly) assert.deepEqual(reviewAs('antigravity', agyCommand(c)), ALLOW_COMMAND, c)
  for (const c of writes) {
    assert.deepEqual(reviewAs('antigravity', agyCommand(c)), REJECT_WRITE, c)
    // The CommandLine itself is checked, not only the title that repeats it.
    assert.deepEqual(reviewAs('antigravity', agyCommand(c, { title: 'git status' })), REJECT_WRITE, `${c} (title git status)`)
  }

  // Unknown, ambiguous or misplaced commands fail closed.
  const call = (rawInput, extra = {}) => ({ name: 'run_command', kind: 'execute', title: 'git status', rawInput, ...extra })
  for (const [label, toolCall] of [
    ['empty', agyCommand('')], ['blank', agyCommand('   ')], ['null', agyCommand(null)], ['array', agyCommand(['git', 'status'])],
    ['number', agyCommand(42)], ['object', agyCommand({ command: 'git status' })],
    ['no CommandLine', call({ WaitMsBeforeAsync: 5000 })],
    ['command instead of CommandLine', call({ command: 'git status' })],
    ['commandLine (lower c)', call({ commandLine: 'git status' })],
    ['conflicting write rawInput.command', call({ CommandLine: 'git status', command: 'git push' })],
    ['conflicting rawInput.command', call({ CommandLine: 'git status', command: 'git log -1' })],
    ['conflicting input.command', call({ CommandLine: 'git status' }, { input: { command: 'git log -1' } })],
    ['conflicting command', call({ CommandLine: 'git status' }, { command: 'git log -1' })],
    ['another tool name', call({ CommandLine: 'git status' }, { name: 'shell' })],
    ['call_mcp_tool', call({ CommandLine: 'git status' }, { name: 'call_mcp_tool' })],
    ['no name', call({ CommandLine: 'git status' }, { name: undefined })],
    ['toolName only', call({ CommandLine: 'git status' }, { name: undefined, toolName: 'run_command' })],
    ['padded name', call({ CommandLine: 'git status' }, { name: 'run_command ' })],
    ['kind other', call({ CommandLine: 'git status' }, { kind: 'other' })],
    ['kind absent', call({ CommandLine: 'git status' }, { kind: undefined })],
    ['kind unrecognized', call({ CommandLine: 'git status' }, { kind: 'unrecognized' })],
  ]) assert.deepEqual(reviewAs('antigravity', toolCall), REJECT_UNKNOWN, label)
  // Another command field that names the same command is no conflict.
  for (const toolCall of [
    call({ CommandLine: 'git status', command: 'git status' }),
    call({ CommandLine: 'git status' }, { input: { command: 'git status' } }),
    call({ CommandLine: 'git status', command: null }),
    call({ CommandLine: 'git status' }, { command: null }),
  ]) assert.deepEqual(reviewAs('antigravity', toolCall), ALLOW_COMMAND, JSON.stringify(toolCall))

  // Other engines never read CommandLine: the pre-#190 answer stands, and their own `command` shape is unchanged.
  for (const engine of OTHER_ENGINES) {
    assert.deepEqual(reviewAs(engine, agyCommand('git status')), REJECT_UNKNOWN, engine)
    assert.deepEqual(reviewAs(engine, agyCommand('git push', { title: 'git status' })), REJECT_UNKNOWN, engine)
    assert.deepEqual(reviewAs(engine, { kind: 'execute', title: 'Bash', rawInput: { command: 'git status' } }), ALLOW_COMMAND, engine)
    assert.deepEqual(reviewAs(engine, call({ command: 'git status' })), ALLOW_COMMAND, engine)
  }
  // A reject policy is never turned into allow.
  assert.deepEqual(reviewAs('antigravity', agyCommand('git status'), 'reject'), { effectivePolicy: 'reject', reason: '' })
})

test('ACP: antigravity call_mcp_tool — only read tools of the kernel bridge pass, every part of the call must agree (#190)', () => {
  const tools = registerNativeMcpTools({})
  for (const name of ['ask_user', 'propose_memory', 'create_todo', 'run_build', 'save_document']) {
    assert.ok(tools.has(name) && !tools.get(name).readOnly, name)
  }
  for (const server of ['infinite-code', 'infinite-code_0123abcd', 'infinite-code_ffffffff']) {
    for (const name of tools.keys()) {
      const verdict = reviewAs('antigravity', agyMcp(name, server))
      if (REVIEWER_KERNEL_MCP_READ_TOOLS.includes(name)) assert.deepEqual(verdict, allowMcp(name), `${server} ${name}`)
      else assert.equal(verdict.effectivePolicy, 'reject', `${server} ${name}`)
    }
  }
  for (const name of ['get_document_raw', 'GET_DOCUMENT', 'get_documents', 'mcp__infinite-code__get_document', 'read_file', '']) {
    assert.deepEqual(reviewAs('antigravity', agyMcp(name)), REJECT_UNKNOWN, name)
  }
  // Servers that are not the kernel bridge.
  for (const server of [
    'infinite-code-x', 'infinite-code_0123abc', 'infinite-code_0123abcde', 'infinite-code_0123ABCD', 'infinite-code_0123abcg',
    'infinite-code_', 'infinite-code__0123abcd', 'infinite-code_0123abcd_0123abcd', 'xinfinite-code', ' infinite-code',
    'infinite-code ', 'infinite-code\n', 'Infinite-Code', 'other', 'other_0123abcd', 'mcp__infinite-code', '', null, 42, ['infinite-code'],
  ]) assert.deepEqual(reviewAs('antigravity', agyMcp('get_document', server)), REJECT_UNKNOWN, JSON.stringify(server))

  // Identity fields that disagree or are missing, and rawInput outside the recorded shape.
  const base = agyMcp('get_document')
  const input = base.rawInput
  for (const [label, toolCall] of [
    ['title names another read tool', { ...base, title: 'MCP Tool get_todo_detail' }],
    ['title names a write tool', { ...base, title: 'MCP Tool ask_user' }],
    ['ToolName names a write tool', { ...agyMcp('ask_user'), title: 'MCP Tool get_document' }],
    ['title missing', { ...base, title: undefined }],
    ['title padded', { ...base, title: 'MCP Tool get_document ' }],
    ['title lower case', { ...base, title: 'mcp tool get_document' }],
    ['qualified title', { ...base, title: 'mcp__infinite-code__get_document' }],
    ['name missing', { ...base, name: undefined }],
    ['name padded', { ...base, name: 'call_mcp_tool ' }],
    ['another name', { ...base, name: 'run_command' }],
    ['qualified name', { ...base, name: 'mcp__infinite-code__get_document' }],
    ['toolName', { ...base, toolName: 'call_mcp_tool' }],
    ['tool', { ...base, tool: 'get_document' }],
    ['input', { ...base, input: { ...input } }],
    ['command', { ...base, command: 'git status' }],
    ['rawInput missing', { ...base, rawInput: undefined }],
    ['rawInput null', { ...base, rawInput: null }],
    ['rawInput array', { ...base, rawInput: [input] }],
    ['rawInput string', { ...base, rawInput: JSON.stringify(input) }],
    ['ToolName missing', { ...base, rawInput: { Arguments: {}, ServerName: 'infinite-code' } }],
    ['ServerName missing', { ...base, rawInput: { Arguments: {}, ToolName: 'get_document' } }],
    ['Arguments missing', { ...base, rawInput: { ServerName: 'infinite-code', ToolName: 'get_document' } }],
    ['Arguments null', { ...base, rawInput: { ...input, Arguments: null } }],
    ['Arguments array', { ...base, rawInput: { ...input, Arguments: [] } }],
    ['Arguments string', { ...base, rawInput: { ...input, Arguments: '{"document_id":"doc-00000000"}' } }],
    ['ToolName array', { ...base, rawInput: { ...input, ToolName: ['get_document'] } }],
    ['extra rawInput.tool', { ...base, rawInput: { ...input, tool: 'get_document' } }],
    ['extra rawInput.command', { ...base, rawInput: { ...input, command: 'git status' } }],
    ['extra rawInput.CommandLine', { ...base, rawInput: { ...input, CommandLine: 'git status' } }],
    ['extra rawInput key', { ...base, rawInput: { ...input, toolSummary: 'Read the document' } }],
    ['lower-case keys', { ...base, rawInput: { arguments: {}, serverName: 'infinite-code', toolName: 'get_document' } }],
    ['kind other', { ...base, kind: 'other' }],
    ['kind absent', { ...base, kind: undefined }],
    ['kind unrecognized', { ...base, kind: 'unrecognized' }],
  ]) assert.deepEqual(reviewAs('antigravity', toolCall), REJECT_UNKNOWN, label)
  for (const toolCall of [
    { ...base, toolName: null, tool: null, input: null, command: null },
    { ...base, rawInput: { ...input, Arguments: {} } },
    { ...base, rawInput: { ToolName: 'get_document', ServerName: 'infinite-code', Arguments: { document_id: 'doc-00000000' } } },
  ]) assert.deepEqual(reviewAs('antigravity', toolCall), allowMcp('get_document'), JSON.stringify(toolCall))

  // Other engines: the antigravity shape stays rejected, their #145 kernel tool shape is unchanged.
  for (const engine of OTHER_ENGINES) {
    for (const server of ['infinite-code', 'infinite-code_0123abcd']) {
      assert.deepEqual(reviewAs(engine, agyMcp('get_document', server)), REJECT_UNKNOWN, `${engine} ${server}`)
    }
    assert.deepEqual(reviewAs(engine, { kind: 'other', title: 'mcp__infinite-code__get_document' }), allowMcp('get_document'), engine)
  }
  // For antigravity the #145 shape keeps its own rule: every identity field must name the same qualified tool.
  assert.deepEqual(reviewAs('antigravity', { kind: 'other', title: 'mcp__infinite-code__get_document' }), allowMcp('get_document'))
  assert.deepEqual(reviewAs('antigravity', { kind: 'other', name: 'call_mcp_tool', title: 'mcp__infinite-code__get_document' }), REJECT_UNKNOWN)
  assert.deepEqual(reviewAs('antigravity', agyMcp('get_document'), 'reject'), { effectivePolicy: 'reject', reason: '' })
})

test('ACP: antigravity through the adapter — reads pass, edits and kernel writes stay rejected, builder and chief unchanged (#190)', async t => {
  const h = harnessFor(t, { manifest: AGY_MANIFEST }, 'r', 'b', 'c')
  await h.open('review')
  await h.open('build', 'builder')
  await h.open('chat', 'chief')
  let n = 0
  const ask = (sid, toolCall) => h.ask(sid, { sessionUpdate: 'tool_call', toolCallId: `call_${++n}`, status: 'pending', ...toolCall, args: toolCall.rawInput }, AGY_OPTIONS)
  const path = '/Users/example/repo/src/a.mjs'
  for (const [toolCall, ...expected] of [
    [{ name: 'read_file', kind: 'read', title: 'File src/a.mjs', rawInput: { Path: path } }, 'allow', 'allow', 'allow'],
    [agyCommand('git diff --stat main...HEAD'), 'allow', 'allow', 'allow'],
    [agyMcp('get_todo_diff', 'infinite-code'), 'allow', 'allow', 'allow'],
    [{ name: 'edit_file', kind: 'edit', title: 'Edit src/a.mjs', rawInput: { Path: path, Target: 'a', Replacement: 'b' } }, 'deny', 'allow', 'allow'],
    [{ name: 'write_file', kind: 'edit', title: 'Write src/a.mjs', rawInput: { Path: path, Content: 'x', Overwrite: true } }, 'deny', 'allow', 'allow'],
    [agyCommand('git commit -am wip'), 'deny', 'allow', 'allow'],
    [agyMcp('ask_user'), 'deny', 'allow', 'allow'],
    [agyMcp('get_document', 'infinite-code-x'), 'deny', 'allow', 'allow'],
    [{ name: 'spawn_subagent', kind: 'other', title: 'Spawn', rawInput: {} }, 'deny', 'deny', 'allow'],
  ]) {
    const got = []
    for (const sid of ['r', 'b', 'c']) got.push(await ask(sid, toolCall))
    assert.deepEqual(got, expected, toolCall.title)
  }

  // A request without rawInput inherits the notified one; the request's own rawInput replaces it.
  const notify = (toolCallId, toolCall) => h.update('r', { sessionUpdate: 'tool_call', toolCallId, status: 'in_progress', ...toolCall, args: toolCall.rawInput })
  notify('call_n1', agyCommand('git status'))
  assert.equal(await h.ask('r', { toolCallId: 'call_n1' }, AGY_OPTIONS), 'allow')
  notify('call_n2', agyCommand('git status'))
  assert.equal(await h.ask('r', { toolCallId: 'call_n2', rawInput: { CommandLine: 'git push' } }, AGY_OPTIONS), 'deny')
  notify('call_n3', agyMcp('get_document'))
  assert.equal(await h.ask('r', { toolCallId: 'call_n3' }, AGY_OPTIONS), 'allow')
  assert.equal(await h.ask('r', { toolCallId: 'call_n3', rawInput: agyMcp('ask_user').rawInput }, AGY_OPTIONS), 'deny')
  // Another call's fields never carry over, and a streamed argument text is not read for antigravity.
  assert.equal(await h.ask('r', { toolCallId: 'call_other', title: 'git status' }, AGY_OPTIONS), 'deny')
  h.update('r', { sessionUpdate: 'tool_call', toolCallId: 'call_s', name: 'run_command', kind: 'execute', title: 'Run', status: 'pending', content: text(JSON.stringify({ command: 'git status' })) })
  assert.equal(await h.ask('r', { toolCallId: 'call_s' }, AGY_OPTIONS), 'deny')
})
