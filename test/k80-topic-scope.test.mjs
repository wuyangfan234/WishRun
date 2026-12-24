// @tier integration @area topics
// #80 话题 / 项目 / 卡片归属：话题列表不随项目过滤 + 显式「全部 / 本项目」切换 + 未归属可见可归属 + 卡片标所属话题。
// 纯函数直测 frontend/src/lib/topic-scope.js；归属写入打真实 createCoreEngine.dispatchRpc('update-topic')（与前端同一 RPC）。
// 渲染几何（两行话题行、卡片话题行不挤 #54 底栏）由 evidence/k80/render-probe.py 守护。
import { zhSource } from './helpers/zh-source.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  DEFAULT_TOPIC_SCOPE,
  TOPIC_SCOPE_KEY,
  assignTopicPayload,
  isTopicRunning,
  projectTopicCount,
  readTopicScope,
  resolveCardTopic,
  scopeTopics,
  topicCardStats,
  topicOwnership,
  topicStatsTitle,
  writeTopicScope,
} from '../frontend/src/lib/topic-scope.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const read = rel => zhSource(readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8'))

const projects = [
  { id: 'pA', name: 'a', displayName: '项目甲' },
  { id: 'pB', name: 'b', displayName: '项目乙' },
]
const topics = [
  { id: 't1', title: '甲一', projectId: 'pA' },
  { id: 't2', title: '乙一', projectId: 'pB' },
  { id: 't3', title: '散落', projectId: '' },
  { id: 't4', title: '孤儿', projectId: 'p-gone' },
  { id: 't5', title: '已归档', projectId: 'pA', archived: true },
]
const ids = rows => rows.map(r => r.topic.id)

function memStorage() {
  const m = new Map()
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }
}

test('#80 默认 scope=all：任何项目下都显示全部未归档话题（含未归属），与选中项目无关', () => {
  assert.equal(DEFAULT_TOPIC_SCOPE, 'all')
  for (const activeProjectId of ['', 'pA', 'pB']) {
    assert.deepEqual(ids(scopeTopics(topics, { scope: 'all', activeProjectId, projects })), ['t1', 't2', 't3', 't4'])
  }
})

test('#80 scope=project：只显示本项目话题 + 未归属话题排在末尾并打标，别的项目的话题不出现', () => {
  const a = scopeTopics(topics, { scope: 'project', activeProjectId: 'pA', projects })
  assert.deepEqual(ids(a), ['t1', 't3', 't4'])
  assert.deepEqual(a.map(r => r.unassignedTail), [false, true, true])
  assert.deepEqual(a.map(r => r.unassigned), [false, true, true], 'projectId 指向已删除项目也算未归属')
  const b = scopeTopics(topics, { scope: 'project', activeProjectId: 'pB', projects })
  assert.deepEqual(ids(b), ['t2', 't3', 't4'])
  // 没选中项目时 project 模式回落为全部，不会出现空列表
  assert.deepEqual(ids(scopeTopics(topics, { scope: 'project', activeProjectId: '', projects })), ['t1', 't2', 't3', 't4'])
  assert.equal(projectTopicCount(topics, 'pA'), 1, '本项目 N 不含已归档')
})

test('#80 未归属话题在两种 scope 下都可见', () => {
  for (const scope of ['all', 'project']) {
    for (const activeProjectId of ['pA', 'pB']) {
      const got = ids(scopeTopics(topics, { scope, activeProjectId, projects }))
      assert.ok(got.includes('t3') && got.includes('t4'), `${scope}/${activeProjectId}: ${got}`)
    }
  }
})

test('#80 旧口径（!t.projectId || t.projectId === active）已从 App.jsx 移除，侧栏拿全部话题', () => {
  const app = read('frontend/src/App.jsx')
  assert.doesNotMatch(app, /!t\.projectId \|\| t\.projectId === activeProjectId/)
  assert.doesNotMatch(app, /projectTopics/)
  assert.match(app, /topics=\{topics\}\s+topicScope=\{topicScope\}/)
  // 选项目不改 scope：onSelectProject 里不调 setTopicScope
  const sel = app.slice(app.indexOf('onSelectProject={id => {'), app.indexOf('onSelectTopic={tp => {'))
  assert.doesNotMatch(sel, /setTopicScope/)
})

test('#80 topicScope 持久化：默认 all、非法值回落、写入即读出', () => {
  const st = memStorage()
  assert.equal(readTopicScope(st), 'all')
  assert.equal(writeTopicScope('project', st), 'project')
  assert.equal(st.m.get(TOPIC_SCOPE_KEY), 'project')
  assert.equal(readTopicScope(st), 'project')
  assert.equal(writeTopicScope('weird', st), 'all')
  st.setItem(TOPIC_SCOPE_KEY, 'bogus')
  assert.equal(readTopicScope(st), 'all')
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') } }
  assert.equal(readTopicScope(broken), 'all')
  assert.equal(writeTopicScope('project', broken), 'project')
})

test('#80 话题行在飞计数：进行中=building/reviewing/merging，待你处理=gateOwner=human 且未完成，已完成=done', () => {
  const todos = [
    { topicId: 't1', phase: 'building' },
    { topicId: 't1', phase: 'reviewing' },
    { topicId: 't1', phase: 'merging' },
    { topicId: 't1', phase: 'review', gateOwner: 'human' },
    { topicId: 't1', phase: 'done', gateOwner: 'human' },
    { topicId: 't1', phase: 'done' },
    { topicId: 't2', phase: 'todo' },
    { topicId: '', phase: 'building' },
  ]
  const m = topicCardStats(todos)
  assert.deepEqual(m.get('t1'), { active: 3, human: 1, done: 2, total: 6 })
  assert.deepEqual(m.get('t2'), { active: 0, human: 0, done: 0, total: 1 })
  assert.equal(m.has(''), false)
  assert.equal(topicStatsTitle(m.get('t1')), '进行中 3 / 待你处理 1 / 已完成 2')
  assert.equal(isTopicRunning({ running: false }, m.get('t1')), true, '卡在跑即运行中')
  assert.equal(isTopicRunning({ running: true }, m.get('t2')), true, '总管会话在跑即运行中')
  assert.equal(isTopicRunning({ running: false }, m.get('t2')), false)
})

test('#80 归属徽章：已归属显示 displayName，未归属 / 项目已删 显示「未归属」', () => {
  assert.equal(topicOwnership(topics[0], projects).label, '项目甲')
  assert.equal(topicOwnership(topics[0], projects).kind, 'project')
  assert.equal(topicOwnership(topics[2], projects).label, '未归属')
  assert.equal(topicOwnership(topics[3], projects).kind, 'missing')
  assert.equal(topicOwnership(topics[3], projects).label, '未归属')
  assert.deepEqual(assignTopicPayload('t3', 'pA'), { id: 't3', projectId: 'pA' })
  assert.deepEqual(assignTopicPayload('t3', null), { id: 't3', projectId: '' })
})

test('#80 卡片 topicId → 话题标题；无 topicId 不显示；找不到 / 已归档降级「话题不可用」', () => {
  const byId = new Map(topics.map(t => [t.id, t]))
  assert.equal(resolveCardTopic({ topicId: '' }, byId), null)
  assert.equal(resolveCardTopic({}, byId), null)
  assert.deepEqual(resolveCardTopic({ topicId: 't1' }, byId), { ok: true, topicId: 't1', label: '甲一', title: '话题：甲一' })
  const gone = resolveCardTopic({ topicId: 't-deleted' }, byId)
  assert.equal(gone.ok, false)
  assert.equal(gone.label, '话题不可用')
  assert.equal(resolveCardTopic({ topicId: 't5' }, byId).label, '话题不可用', '已归档话题不在 get-state 里')
  assert.equal(resolveCardTopic({ topicId: 'x' }, new Map([['x', { id: 'x', title: '  ' }]])).label, '未命名话题')
})

test('#80 真引擎：get-state 的卡片 stub 透出 topicId；update-topic 归属/取消归属后 state 正确且其他字段不变', async () => {
  const root = makeTempRoot('ic-k80-')
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), log: quiet, startupRecovery: false, drainOnStartup: false })
  try {
    const { project: pa } = await engine.dispatchRpc('add-project', { name: 'k80-a', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    const { project: pb } = await engine.dispatchRpc('add-project', { name: 'k80-b', defaultBranch: 'main', ownerAgentId: 'agent-builder' })
    const { topic } = await engine.dispatchRpc('create-topic', { title: '散落话题', projectId: '', autopilot: false })
    const { todo } = await engine.orchestrator.createTodo({ projectId: pa.id, topicId: topic.id, title: '从话题建的卡', kind: 'research', spec: 'x' })

    let state = await engine.dispatchRpc('get-state', {})
    const stub = state.todos.find(t => t.id === todo.id)
    assert.equal(stub.topicId, topic.id, 'todoCardStub 透出 topicId')
    const byId = new Map(state.topics.map(t => [t.id, t]))
    assert.deepEqual(resolveCardTopic(stub, byId), { ok: true, topicId: topic.id, label: '散落话题', title: '话题：散落话题' })
    assert.equal(topicOwnership(byId.get(topic.id), state.projects).kind, 'unassigned')
    // 未归属：两个项目的 project scope 都在末尾看得见
    for (const pid of [pa.id, pb.id]) {
      const rows = scopeTopics(state.topics, { scope: 'project', activeProjectId: pid, projects: state.projects })
      assert.deepEqual(rows.filter(r => r.topic.id === topic.id).map(r => r.unassignedTail), [true])
    }

    const res = await engine.dispatchRpc('update-topic', assignTopicPayload(topic.id, pa.id))
    assert.equal(res.topic.projectId, pa.id)
    state = res.state
    const after = state.topics.find(t => t.id === topic.id)
    assert.equal(after.projectId, pa.id)
    assert.equal(after.title, '散落话题', '标题不变')
    assert.equal(after.autopilot, false, 'AUTO 不变')
    assert.equal(topicOwnership(after, state.projects).label, 'k80-a')
    assert.ok(after.updatedAt >= topic.updatedAt)
    // 归属后：A 的本项目模式在前段（非末尾），B 的本项目模式看不到，全部模式两边都在
    assert.deepEqual(scopeTopics(state.topics, { scope: 'project', activeProjectId: pa.id, projects: state.projects }).filter(r => r.topic.id === topic.id).map(r => r.unassignedTail), [false])
    assert.equal(scopeTopics(state.topics, { scope: 'project', activeProjectId: pb.id, projects: state.projects }).some(r => r.topic.id === topic.id), false)
    for (const pid of [pa.id, pb.id]) {
      assert.ok(scopeTopics(state.topics, { scope: 'all', activeProjectId: pid, projects: state.projects }).some(r => r.topic.id === topic.id))
    }

    const cleared = await engine.dispatchRpc('update-topic', assignTopicPayload(topic.id, ''))
    assert.equal(cleared.state.topics.find(t => t.id === topic.id).projectId, '')

    await engine.dispatchRpc('delete-topic', { id: topic.id })
    state = await engine.dispatchRpc('get-state', {})
    const orphan = resolveCardTopic(state.todos.find(t => t.id === todo.id), new Map(state.topics.map(t => [t.id, t])))
    assert.equal(orphan.ok, false)
    assert.equal(orphan.label, '话题不可用', '话题删了卡片降级而不是空白')
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('#80 / #244 / #259 接线：侧栏有 全部/本项目 切换；归属入口收敛为侧栏右键/菜单（topic-ctx-assign），聊天头与行内不再重复；看板卡片渲染话题行并可跳转', () => {
  const sb = read('frontend/src/components/Sidebar.jsx')
  assert.match(sb, /data-testid="topic-scope-all"/)
  assert.match(sb, /data-testid="topic-scope-project"/)
  // #309 Word and count are separate spans so a too-narrow head drops the count whole; the chip still reads 本项目 N.
  assert.match(sb, /本项目<\/span>\{' '\}<span className="ic-topic-scope-n">\{projectScopeCount\}<\/span>/)
  assert.doesNotMatch(sb, /ic-topic-assign-btn|ic-topic-unassigned|ic-topic-auto/, '侧栏行不再常驻归属按钮、未归属标签与闪电图标')
  assert.match(sb, /data-testid="topic-ctx-assign"[\s\S]{0,300}openAssignAt\(/, '右键/操作菜单保留完整归属入口')
  assert.match(sb, /data-testid=\{`topic-more-\$\{tp\.id\}`\}[\s\S]{0,160}openTopicContextMenu\(tp, e\)/, '触屏/移动端经行尾 ⋯ 按钮打开操作菜单')
  assert.match(sb, /onAssignTopic\?\.\(tp, projectId\)/)
  const app = read('frontend/src/App.jsx')
  assert.match(app, /rpc\('update-topic', assignTopicPayload\(topic\.id, projectId\)\)/, '归属复用 update-topic，不新增 RPC')
  const kb = read('frontend/src/components/KanbanBoard.jsx')
  assert.match(kb, /resolveCardTopic\(card, topicsById\)/)
  assert.match(kb, /data-testid=\{`todo-card-topic-\$\{card\.id\}`\}/)
  const wb = read('frontend/src/components/WorkbenchView.jsx')
  assert.doesNotMatch(wb, /<TopicOwnershipPill\b/, '聊天头不再渲染重复归属胶囊，由侧栏右键菜单承担')
  assert.match(wb, /onSelectTopic=\{handleCardTopic\}/)
})
