// @tier unit @area todos knowledge
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  TODO_PHASES,
  allowedEvents,
  canTransition,
  isActivePhase,
  isTerminalPhase,
  transitionPhase,
} from '../src/core/state-machine.mjs'
import {
  applyDiffBudget,
  assertMaxLength,
  clampDiffEntry,
  clampDiffs,
  clampText,
  clampUtf8,
  fitSnapshotBudget,
  fitTodoDetail,
} from '../src/core/diff-budget.mjs'
import { DB_FILENAME, openCoreDb } from '../src/core/db.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

test('state-machine: all 10 phases, deterministic transitions, and illegal guards', () => {
  assert.deepEqual(
    TODO_PHASES,
    ['todo', 'queued', 'confirm', 'building', 'reviewing', 'merging', 'review', 'failed', 'done', 'closed'],
  )
  assert.equal(canTransition('todo', 'START_BUILD'), true)
  assert.equal(transitionPhase('todo', 'START_BUILD'), 'building')
  assert.equal(transitionPhase('building', 'START_REVIEW'), 'reviewing')
  assert.equal(transitionPhase('reviewing', 'REVIEW_APPROVED'), 'review')
  assert.equal(transitionPhase('review', 'START_MERGE'), 'merging')
  assert.equal(transitionPhase('merging', 'MERGE_COMPLETED'), 'done')
  assert.equal(transitionPhase('reviewing', 'REVIEW_CHANGES_REQUESTED'), 'review')
  assert.equal(transitionPhase('failed', 'RETRY_MERGE'), 'review')
  assert.equal(transitionPhase('confirm', 'ANSWER_AT_GATE'), 'review')
  assert.equal(isTerminalPhase('done'), true)
  assert.equal(isTerminalPhase('closed'), true)
  assert.equal(isTerminalPhase('review'), false)
  assert.equal(isActivePhase('building'), true)
  assert.equal(isActivePhase('queued'), true)
  assert.equal(isActivePhase('todo'), false)
  assert.ok(allowedEvents('todo').includes('ENQUEUE'))

  assert.equal(canTransition('todo', 'MERGE_COMPLETED'), false)
  assert.equal(canTransition('reviewing', 'START_MERGE'), false)
  assert.equal(canTransition('reviewing', 'APPROVE_MERGE'), false)
  assert.throws(() => transitionPhase('reviewing', 'START_MERGE'), /not allowed/)
  assert.throws(() => transitionPhase('reviewing', 'APPROVE_MERGE'), /not allowed/)
  assert.throws(() => transitionPhase('todo', 'MERGE_COMPLETED'), /not allowed/)
  assert.throws(() => transitionPhase('bogus', 'START_BUILD'), /Invalid todo phase/)
})

test('diff-budget: clamping, generated file skipping, length guard, and snapshot fitting', () => {
  const gen = clampDiffEntry({ path: 'dist/bundle.min.js', hunk: '+var a=1;' })
  assert.equal(gen.generated, true)
  assert.equal(gen.hunk, '')

  const longHunk = Array.from({ length: 500 }, (_, i) => `+line ${i} ${'x'.repeat(100)}`).join('\n')
  const clamped = clampDiffEntry({ path: 'src/app.mjs', hunk: longHunk }, 1200, 30)
  assert.ok(clamped.hunk.includes('more lines truncated'))
  assert.ok(clamped.hunk.length < 1500)

  const multi = clampDiffs([
    { path: 'a.mjs', hunk: '+a\n'.repeat(100) },
    { path: 'b.mjs', hunk: '+b\n'.repeat(100) },
  ], 500)
  assert.equal(multi.length, 2)

  const budgeted = applyDiffBudget([{ path: 'big.mjs', hunk: '+'.repeat(10000) }], 200)
  assert.ok(Buffer.byteLength(JSON.stringify(budgeted), 'utf8') <= 200)

  assert.equal(clampText('hello world', 6), 'hello…')
  assert.equal(clampUtf8('你好世界测试', 10), '你好…')
  assert.throws(() => assertMaxLength('repoPath', 'a'.repeat(20), 10), /超过 10 字符上限/)

  const fittedDetail = fitTodoDetail({
    id: 'td-1',
    spec: 'x'.repeat(50000),
    diffs: [{ path: 'a.mjs', hunk: '+abc\n'.repeat(5000) }],
    buildChat: Array.from({ length: 30 }, (_, i) => ({ text: `${i}:${'y'.repeat(1000)}` })),
  }, 8000)
  assert.ok(Buffer.byteLength(JSON.stringify(fittedDetail), 'utf8') <= 12000)

  const fittedSnap = fitSnapshotBudget({
    todos: Array.from({ length: 20 }, (_, i) => ({
      id: `td-${i}`,
      title: `Task ${i}`,
      diffs: [{ path: 'f.mjs', hunk: '+'.repeat(5000) }],
    })),
    topics: [{ id: 't1', messages: Array.from({ length: 20 }, () => ({ content: 'z'.repeat(2000) })) }],
  }, 6000)
  assert.equal(fittedSnap.todos[0].stub, true)
  assert.ok(fittedSnap.topics[0].messages.length <= 10)
})

test('db: infinite-code.sqlite schema, native harness+authMode, unique watch constraint, and persistence', () => {
  const dir = makeTempRoot('ic-db-test-')
  try {
    const db = openCoreDb({ dataDir: dir, defaultHarness: 'hermes-acp' })
    assert.equal(DB_FILENAME, 'infinite-code.sqlite')
    assert.ok(existsSync(join(dir, 'infinite-code.sqlite')))

    const tables = db.listTables()
    for (const required of [
      'settings', 'projects', 'agents', 'config_cooldowns', 'memories',
      'topics', 'topic_messages', 'topic_queue', 'todos', 'todo_watches',
      'todo_queue', 'documents', 'schedules', 'quota_providers', 'usage_records',
      'wake_log', 'kv_state',
    ]) {
      assert.ok(tables.includes(required), `missing table ${required}`)
    }

    // Builtin agents use native harness + default authMode='native' (no scoped/global mode)
    const agents = db.listAgents()
    assert.ok(agents.length >= 3)
    for (const ag of agents) {
      assert.ok(ag.harness)
      assert.equal(ag.authMode, 'native')
      assert.equal(Object.hasOwn(ag, 'mode'), false)
    }

    // Backward compatibility: legacy 'isolated' authMode rows remain accepted and readable
    const legacyIsolated = db.saveAgent({
      name: '兼容旧配置',
      role: 'specialist',
      harness: 'hermes-acp',
      authMode: 'isolated',
    })
    assert.equal(legacyIsolated.authMode, 'isolated')
    assert.equal(db.getAgent(legacyIsolated.id)?.authMode, 'isolated')

    const customAgent = db.saveAgent({
      name: '前端主程',
      role: 'builder',
      harness: 'codex-acp',
      authMode: 'native',
      profile: 'work',
      model: 'gpt-5',
      effort: 'high',
      sandbox: 'workspace-write',
      modelConfigs: [
        { id: 'cfg-1', label: '主', harness: 'codex-acp', authMode: 'native', model: 'gpt-5' },
        { id: 'cfg-2', label: '备', harness: 'claude-acp', authMode: 'isolated', model: 'claude-sonnet' },
      ],
    })
    assert.equal(customAgent.harness, 'codex-acp')
    assert.equal(customAgent.authMode, 'native')
    assert.equal(customAgent.modelConfigs.length, 2)

    const project = db.createProject({ name: 'demo', repoPath: '/tmp/demo', defaultBranch: 'main', testCommand: 'npm test' })
    const topic1 = db.createTopic({ title: 'T1', projectId: project.id })
    const topic2 = db.createTopic({ title: 'T2', projectId: project.id })
    const todo = db.createTodo({ projectId: project.id, title: 'Fix bug', topicId: topic1.id })
    assert.equal(todo.number, 1)

    // Single managing topic constraint on todo_watches
    db.setTodoWatch({ todoId: todo.id, topicId: topic1.id, reason: 'owner' })
    assert.throws(
      () => db.setTodoWatch({ todoId: todo.id, topicId: topic2.id, reason: 'steal' }),
      /已由话题/,
    )
    const taken = db.setTodoWatch({ todoId: todo.id, topicId: topic2.id, reason: 'handover', takeOver: true })
    assert.equal(taken.topicId, topic2.id)

    // Topic messages + queue + memories + docs + schedules + quotas + usage + wake + kv
    db.appendTopicMessage(topic1.id, { role: 'user', content: 'hello' })
    db.enqueueTopicMessage(topic1.id, 'queued-1')
    db.enqueueTopicMessage(topic1.id, 'queued-2')
    const mem = db.saveMemory({ scope: 'project', scopeId: project.id, category: 'pitfall', title: 'Pitfall A', content: 'Detail A' })
    const doc = db.saveDocument({ projectId: project.id, title: 'Design', content: '# Arch' })
    const sch = db.saveSchedule({ projectId: project.id, todoId: todo.id, frequency: 'daily', hour: 9, minute: 30, nextRunAt: Date.now() + 60_000 })
    const qp = db.saveQuotaProvider({ provider: 'codex', label: 'Codex' })
    db.recordUsage({ todoId: todo.id, harness: 'codex-acp', model: 'gpt-5', inputTokens: 100, outputTokens: 50 })
    db.appendWakeLog({ topicId: topic1.id, todoId: todo.id, trigger: 'test', summary: 'ok' })
    db.setKv('cursor', { v: 42 })
    db.recordConfigCooldown({ agentId: customAgent.id, configId: 'cfg-1', category: 'rate_limited', reason: '429' })
    db.close()

    // Re-open to verify SQLite persistence across restarts
    const db2 = openCoreDb({ dataDir: dir })
    assert.equal(db2.getProject(project.id)?.name, 'demo')
    assert.equal(db2.getTodo(todo.id)?.title, 'Fix bug')
    assert.equal(db2.getTodoWatch(todo.id)?.topicId, topic2.id)
    assert.equal(db2.listTopicMessages(topic1.id).messages.length, 1)
    assert.equal(db2.listTopicQueue(topic1.id).length, 2)
    assert.equal(db2.getMemory(mem.id)?.title, 'Pitfall A')
    assert.equal(db2.getDocument(doc.id)?.content, '# Arch')
    assert.equal(db2.getSchedule(sch.id)?.minute, 30)
    assert.equal(db2.getQuotaProvider(qp.id)?.provider, 'codex')
    assert.equal(db2.summarizeUsage().totalTokens, 150)
    assert.equal(db2.listWakeLog().length, 1)
    assert.deepEqual(db2.getKv('cursor'), { v: 42 })
    assert.equal(db2.listCooldownsForAgent(customAgent.id).length, 1)
    const search = db2.searchWorkspace('Pitfall')
    assert.equal(search.memories.length, 1)
    db2.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
