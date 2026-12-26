// @tier integration @area todos projects
// #445 小清理的等价性：截断函数与改动前逐字一致，删项目只读窄列查会话号，关口归属先看卡片类型再查项目。
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { AGENT_TODO_STATUSES, MAX_AGENT_TODOS, MAX_AGENT_TODO_CHARS, clampAgentTodos, clampText } from '../src/core/diff-budget.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

// The functions as they were at f9ca8d03, copied verbatim.
function clampTextBefore(value, maxChars) {
  const text = String(value ?? '')
  if (!Number.isFinite(maxChars) || maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  let head = text.slice(0, maxChars - 1)
  const last = head.charCodeAt(head.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1)
  return `${head}…`
}
function clampAgentTodosBefore(todos) {
  if (!Array.isArray(todos)) return []
  return todos
    .map(item => ({ content: clampTextBefore(String(item?.content ?? '').trim(), MAX_AGENT_TODO_CHARS), status: item?.status }))
    .filter(item => item.content && AGENT_TODO_STATUSES.includes(item.status))
    .slice(0, MAX_AGENT_TODOS)
}
function gateOwnerBefore(todo, project) {
  if (!todo) return 'chief'
  if (String(todo.kind || '').trim().toLowerCase() === 'deploy' && project?.requireHumanForDeploy !== false) return 'human'
  return 'chief'
}

test('#445 clampText 与改动前逐字一致：空白、换行、控制符、代理对、长度边界、非字符串与非法上限', () => {
  const values = [
    '', ' ', 'a', 'abcd', 'abcde', '  两端空格  ', '\n首行\n\n末行\n', '\r\n\t\v\f', '\u0000\u0007\u001b[31m红\u001b[0m', '\u200b零宽\ufeff\u00a0',
    '念起，即行。', '😀', '😀😀😀', 'ab😀cd', 'abc😀', '👨‍👩‍👧‍👦一家', '\ud83d', 'abc\ud83d', '\ude00abc', 'e\u0301e\u0301', '…', 'x'.repeat(5000),
    undefined, null, 0, 42, -1.5, NaN, true, false, 12345678901234567890n, Symbol('s'), [1, [2, 3]], {}, new String('包装对象'), { toString: () => '自定义😀文本' },
  ]
  const limits = [0, 1, 2, 3, 4, 5, 6, 7, 8, 4.5, 200, 4999, 5000, 5001, -1, NaN, Infinity, -Infinity, '5', undefined, null, 5n, true]
  let compared = 0
  for (const value of values) {
    const length = String(value ?? '').length
    for (const limit of [...limits, length - 1, length, length + 1]) {
      assert.strictEqual(clampText(value, limit), clampTextBefore(value, limit), `${String(value).slice(0, 20)} @ ${String(limit)}`)
      compared += 1
    }
  }
  assert.ok(compared > 800, `只比对了 ${compared} 组`)
})

test('#445 clampAgentTodos 一次遍历的结果与改动前相同：过滤、截断、上限与不可识别的条目', () => {
  const item = (i, status = AGENT_TODO_STATUSES[i % 3]) => ({ content: `步骤 ${i}`, status, extra: i })
  const noisy = [
    null, undefined, 0, '文字', [], {}, { content: '缺状态' }, { status: 'pending' }, { content: '   ', status: 'pending' }, { content: '状态不对', status: 'blocked' },
    { content: ' \n 两端空白 \t', status: 'completed' }, { content: 123, status: 'in_progress' }, { content: `${'长'.repeat(MAX_AGENT_TODO_CHARS - 2)}😀尾`, status: 'pending' },
  ]
  const many = n => Array.from({ length: n }, (_, i) => item(i))
  const sparse = [item(0), , item(2)]
  const inputs = [
    undefined, null, 'x', {}, [], noisy, sparse, many(MAX_AGENT_TODOS - 1), many(MAX_AGENT_TODOS), many(MAX_AGENT_TODOS + 1),
    many(MAX_AGENT_TODOS * 3), [...noisy, ...many(MAX_AGENT_TODOS), ...noisy], many(80).map((t, i) => (i % 2 ? t : { ...t, status: 'nope' })),
  ]
  for (const input of inputs) assert.deepStrictEqual(clampAgentTodos(input), clampAgentTodosBefore(input))
  assert.equal(clampAgentTodos(many(MAX_AGENT_TODOS + 1)).length, MAX_AGENT_TODOS)
})

// A runtime whose runs never end by themselves. `held` lists sessions whose stop is not confirmed.
function makeRuntime() {
  let seq = 0
  const sessions = new Map()
  const active = new Set()
  return {
    held: new Set(),
    createSession({ title }) {
      const id = `sess-${++seq}`
      sessions.set(id, { id, title, is_running: true, open_tools: 0 })
      return sessions.get(id)
    },
    getSession: id => sessions.get(id) || null,
    isRunning: id => active.has(id),
    setSessionModelConfig() {},
    run(id) {
      active.add(id)
      return { status: 'accepted', session_id: id, run_id: `run-${++seq}` }
    },
    async stop(id) {
      active.delete(id)
      return { ok: true, stopped: true }
    },
    messages: () => ({ messages: [] }),
    pendingCancellation(id) { return this.held.has(id) ? Promise.resolve() : null },
  }
}

function openEngine(t) {
  const { root, defer } = tempDir(t, 'ic-k445-')
  const runtime = makeRuntime()
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), log: quiet })
  defer(() => engine.dispose())
  const calls = { getProject: [], listTodos: [], listSessionIdsByProject: [] }
  for (const name of Object.keys(calls)) {
    const original = engine.db[name]
    engine.db[name] = (...args) => { calls[name].push(args[0]); return original(...args) }
  }
  return { engine, db: engine.db, runtime, calls, reset: () => { for (const list of Object.values(calls)) list.length = 0 } }
}

test('#445 删项目用窄列查会话号：集合与整行读取一致，未确认停止时仍点名同一张卡', async t => {
  const { engine, db, runtime, calls, reset } = openEngine(t)
  const { project } = await engine.dispatchRpc('add-project', { name: 'doomed', defaultBranch: 'main' })
  const { project: other } = await engine.dispatchRpc('add-project', { name: 'keeper', defaultBranch: 'main' })
  const card = async (projectId, title, patch) => {
    const { todo } = await engine.orchestrator.createTodo({ projectId, title, kind: 'research', spec: title })
    return db.updateTodo(todo.id, { buildChat: Array.from({ length: 20 }, (_, i) => ({ role: 'assistant', text: `${i} ${'长对话 '.repeat(1500)}`, at: i + 1 })), ...patch })
  }
  const first = await card(project.id, '构建与审查', { sessionId: 'sess-a', reviewSessionId: 'sess-b' })
  const archived = await card(project.id, '已归档', { sessionId: 'sess-c', reviewSessionId: 'sess-a', phase: 'done' })
  db.updateTodo(archived.id, { archived: true })
  await card(project.id, '还没有会话', {})
  const kept = await card(other.id, '别的项目', { sessionId: 'sess-z', reviewSessionId: 'sess-y' })

  const collect = rows => [...new Set(rows.flatMap(r => [r.sessionId, r.reviewSessionId]).filter(Boolean))].sort()
  const narrow = db.listSessionIdsByProject(project.id)
  assert.equal(narrow.length, 3, '含归档卡')
  for (const row of narrow) assert.deepEqual(Object.keys(row).sort(), ['reviewSessionId', 'sessionId'])
  assert.deepEqual(collect(narrow), collect(db.listTodos({ projectId: project.id, includeArchived: true })))
  assert.deepEqual(collect(narrow), ['sess-a', 'sess-b', 'sess-c'])
  assert.deepEqual(db.listSessionIdsByProject('no-such-project'), [])
  assert.deepEqual(db.listSessionIdsByProject(), [])

  // The refusal names the card the full list puts first, as before; sess-a belongs to two cards.
  for (const held of [['sess-c'], ['sess-b'], ['sess-a']]) {
    runtime.held = new Set(held)
    const expected = db.listTodos({ projectId: project.id, includeArchived: true })
      .find(row => [row.sessionId, row.reviewSessionId].some(sid => runtime.held.has(sid)))
    await assert.rejects(engine.dispatchRpc('delete-project', { id: project.id }), err => {
      assert.equal(err.status, 409)
      assert.match(err.message, new RegExp(`^任务卡 #${expected.number} 的上一回合尚未确认停止`))
      return true
    })
    assert.ok(db.getTodo(first.id) && db.getTodo(archived.id), '项目与卡片保留')
  }

  runtime.held = new Set(['sess-z']) // another project's session does not hold this one
  reset()
  const res = await engine.dispatchRpc('delete-project', { id: project.id })
  assert.equal(res.deleted, true)
  assert.deepEqual(calls.listSessionIdsByProject, [project.id, project.id], '停止前后各查一次')
  assert.equal(calls.listTodos.filter(q => q?.projectId === project.id).length, 2, '整行只读两次：动手前的清单与删行前的复核')
  assert.ok(!db.getTodo(first.id) && !db.getTodo(archived.id))
  assert.ok(db.getTodo(kept.id), '别的项目不受影响')
})

test('#445 关口归属：非部署卡不查项目，部署卡照旧，各分支结论与改动前相同', async t => {
  const { engine, db, calls, reset } = openEngine(t)
  const projects = []
  for (const requireHumanForDeploy of [true, false]) {
    const { project } = await engine.dispatchRpc('add-project', { name: `gate-${requireHumanForDeploy}`, defaultBranch: 'main' })
    projects.push(db.updateProject(project.id, { requireHumanForDeploy }))
  }
  const cards = []
  for (const project of projects) {
    for (const kind of ['code', 'research', 'question', 'ops', 'deploy']) {
      const topic = db.createTopic({ title: `${project.name} ${kind}`, autopilot: true, projectId: project.id })
      const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, topicId: topic.id, title: kind, kind, spec: kind })
      assert.equal(todo.kind, kind)
      cards.push(db.updateTodo(todo.id, { phase: 'confirm' }))
    }
  }

  // Cards that only just reached the gate: the scan asks who owns each one and stops there.
  reset()
  const scan = await engine.orchestrator.tickAutonomy(Date.now())
  assert.deepEqual(scan.gateResweep, { sent: 0 })
  assert.deepEqual(calls.getProject.toSorted(), projects.map(p => p.id).sort(), '每个项目只有那张部署卡查一次')

  // Long after: a confirm card is brought back to the Chief exactly when the Chief owns the gate.
  await engine.orchestrator.tickAutonomy(Date.now() + 24 * 60 * 60 * 1000)
  for (const c of cards) {
    const project = db.getProject(c.projectId)
    const woken = db.getTodo(c.id).timeline.some(e => e.kind === 'autonomy.chiefresweep')
    const expected = gateOwnerBefore(c, project)
    assert.equal(woken ? 'chief' : 'human', expected, `${c.kind} / requireHumanForDeploy=${project.requireHumanForDeploy}`)
    assert.equal((await engine.orchestrator.getTodoDetail({ todoId: c.id })).todo.gateOwner, expected)
  }
  assert.equal(cards.filter(c => gateOwnerBefore(c, db.getProject(c.projectId)) === 'human').length, 1, '只有要求人工放行的部署卡归用户')
})
