// @tier integration @area topics
// #77 话题置顶：topics.pinned 幂等补列 + listTopics 置顶优先 + set-topic-pinned RPC + 侧栏排序/按钮。
// 断言打真实入口：真 openCoreDb（关库重开验迁移幂等）、真 createCoreEngine.dispatchRpc（与前端同一 RPC 名）、
// 前端纯函数 scopeTopics 直接 import。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import { pinnedFirst, scopeTopics } from '../frontend/src/lib/topic-scope.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const tmp = () => makeTempRoot('ic-k77-')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const pinnedCol = raw => raw.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('topics') WHERE name = 'pinned'").get().n

test('#77 迁移：旧库（无 pinned 列）补列默认 0、建索引，连开两次幂等且不改写已有行', () => {
  const dir = tmp()
  try {
    const db0 = openCoreDb({ dataDir: dir })
    db0.createTopic({ title: 'old-1' })
    db0.createTopic({ title: 'old-2' })
    db0.close()
    const raw = new DatabaseSync(join(dir, 'infinite-code.sqlite'))
    raw.exec('DROP INDEX IF EXISTS idx_topics_pinned')
    raw.exec('ALTER TABLE topics DROP COLUMN pinned')
    assert.equal(pinnedCol(raw), 0)
    const fp = r => r.prepare("SELECT group_concat(id || '|' || title || '|' || updated_at, ',') AS s FROM (SELECT * FROM topics ORDER BY id)").get().s
    const before = fp(raw)
    raw.close()

    for (let i = 0; i < 2; i++) {
      const db = openCoreDb({ dataDir: dir })
      assert.deepEqual(db.listTopics().map(t => t.pinned), [false, false])
      db.close()
    }
    const after = new DatabaseSync(join(dir, 'infinite-code.sqlite'))
    assert.equal(pinnedCol(after), 1)
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='idx_topics_pinned'").get().n, 1)
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM topics WHERE pinned = 1').get().n, 0)
    assert.equal(fp(after), before, '迁移不改写已有话题的任何字段')
    after.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#77 排序：置顶优先，其余仍按最近活动；置顶/取消不改 updated_at，不打乱活动顺序', async () => {
  const dir = tmp()
  try {
    const db = openCoreDb({ dataDir: dir })
    const a = db.createTopic({ title: 'A' }); await sleep(3)
    const b = db.createTopic({ title: 'B' }); await sleep(3)
    const c = db.createTopic({ title: 'C' })
    assert.deepEqual(db.listTopics().map(t => t.title), ['C', 'B', 'A'])
    const beforeUpdated = db.getTopic(a.id).updatedAt
    const pinned = db.setTopicPinned(a.id, true)
    assert.equal(pinned.pinned, true)
    assert.equal(pinned.updatedAt, beforeUpdated, '置顶不刷新 updated_at')
    assert.deepEqual(db.listTopics().map(t => t.title), ['A', 'C', 'B'])
    // 别的话题有新活动：仍排在置顶之后
    await sleep(3)
    db.appendTopicMessage(b.id, { role: 'user', content: 'hi' })
    assert.deepEqual(db.listTopics().map(t => t.title), ['A', 'B', 'C'])
    // 自动路径（运行态、简报、归属、改名）都走 updateTopic，不得覆盖置顶（sleep：避免与 B 同毫秒打平）
    await sleep(3)
    db.updateTopic(a.id, { running: true, brief: { goal: 'x' }, projectId: 'p1', title: 'A2' })
    db.updateTopic(a.id, { running: false })
    assert.equal(db.getTopic(a.id).pinned, true)
    // 多个置顶之间按最近活动
    db.setTopicPinned(c.id, true)
    assert.deepEqual(db.listTopics().map(t => t.title), ['A2', 'C', 'B'])
    // 取消置顶：回到按活动排序的位置
    db.setTopicPinned(a.id, false)
    assert.deepEqual(db.listTopics().map(t => t.title), ['C', 'A2', 'B'])
    db.close()
    // 关库重开（=重启内核）仍生效
    const db2 = openCoreDb({ dataDir: dir })
    assert.deepEqual(db2.listTopics().map(t => [t.title, t.pinned]), [['C', true], ['A2', false], ['B', false]])
    db2.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#77 置顶不影响 archived 过滤：已归档的置顶话题不出现在默认列表，includeArchived 时仍在且保留置顶', () => {
  const dir = tmp()
  try {
    const db = openCoreDb({ dataDir: dir })
    const a = db.createTopic({ title: 'A' })
    db.createTopic({ title: 'B' })
    db.setTopicPinned(a.id, true)
    db.updateTopic(a.id, { archived: true })
    assert.deepEqual(db.listTopics().map(t => t.title), ['B'])
    const all = db.listTopics({ includeArchived: true })
    assert.deepEqual(all.map(t => [t.title, t.pinned, t.archived]), [['A', true, true], ['B', false, false]])
    db.updateTopic(a.id, { archived: false })
    assert.deepEqual(db.listTopics().map(t => t.title), ['A', 'B'], '取消归档后置顶仍在')
    // 项目过滤同样叠加置顶排序
    const p = db.createTopic({ title: 'P', projectId: 'proj-x' })
    db.setTopicPinned(p.id, true)
    assert.deepEqual(db.listTopics({ projectId: 'proj-x' }).map(t => t.title), ['P'])
    db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#77 RPC set-topic-pinned：写库后返回更新后的话题 + state；非法 topicId / pinned 被拒且不写库', async () => {
  const dir = tmp()
  const mk = () => createCoreEngine({ dataDir: dir, workspaceDir: dir, log: quiet, startupRecovery: false, drainOnStartup: false })
  try {
    let engine = mk()
    const { topic: t1 } = await engine.dispatchRpc('create-topic', { title: 'T1' })
    await sleep(3)
    const { topic: t2 } = await engine.dispatchRpc('create-topic', { title: 'T2' })
    const res = await engine.dispatchRpc('set-topic-pinned', { topicId: t1.id, pinned: true })
    assert.equal(res.topic.id, t1.id)
    assert.equal(res.topic.pinned, true)
    assert.deepEqual(res.state.topics.map(t => t.id), [t1.id, t2.id], 'state 快照里置顶话题排第一')
    assert.equal(res.state.topics[0].pinned, true)

    for (const [payload, status, re] of [
      [{ topicId: 'topic-nope', pinned: true }, 404, /Topic not found/],
      [{ topicId: '', pinned: true }, 400, /topicId is required/],
      [{ pinned: true }, 400, /topicId is required/],
      [{ topicId: 42, pinned: true }, 400, /topicId is required/],
      [{ topicId: t2.id, pinned: 'yes' }, 400, /pinned must be a boolean/],
      [{ topicId: t2.id }, 400, /pinned must be a boolean/],
    ]) {
      await assert.rejects(engine.dispatchRpc('set-topic-pinned', payload), err => re.test(err.message) && err.status === status)
    }
    assert.equal(engine.db.getTopic(t2.id).pinned, false, '被拒的调用不写库')
    engine.dispose()

    // 重启内核后仍置顶
    engine = mk()
    const state = await engine.dispatchRpc('get-state', {})
    assert.deepEqual(state.topics.map(t => [t.id, t.pinned]), [[t1.id, true], [t2.id, false]])
    await engine.dispatchRpc('set-topic-pinned', { topicId: t1.id, pinned: false })
    assert.equal(engine.db.getTopic(t1.id).pinned, false)
    engine.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#77 不新增 pin 相关 MCP 工具（总计 52 个），且没有任何 MCP 工具名含 pin', () => {
  assert.equal(NATIVE_MCP_TOOL_NAMES.length, 52)
  assert.equal(NATIVE_MCP_TOOL_NAMES.filter(n => /pin/i.test(n)).length, 0)
})

test('#77 前端 scopeTopics：全部模式置顶优先；本项目模式置顶（含未归属）排最前、未归属分组只剩未置顶', () => {
  const projects = [{ id: 'p1' }, { id: 'p2' }]
  const topics = [
    { id: 'a', projectId: 'p1' },
    { id: 'b', projectId: '', pinned: true },
    { id: 'c', projectId: 'p2', pinned: true },
    { id: 'd', projectId: 'p1', pinned: true },
    { id: 'e', projectId: '' },
    { id: 'z', projectId: 'p1', pinned: true, archived: true },
  ]
  assert.deepEqual(pinnedFirst(topics.slice(0, 3)).map(t => t.id), ['b', 'c', 'a'])
  assert.deepEqual(scopeTopics(topics, { projects }).map(r => r.topic.id), ['b', 'c', 'd', 'a', 'e'])
  const rows = scopeTopics(topics, { scope: 'project', activeProjectId: 'p1', projects })
  assert.deepEqual(rows.map(r => r.topic.id), ['b', 'd', 'a', 'e'], '别的项目的置顶话题不进本项目视图')
  assert.deepEqual(rows.map(r => r.unassignedTail), [false, false, false, true])
  assert.equal(rows[0].unassigned, true, '置顶的未归属话题仍带未归属标记')
})

test('#77 / #244 侧栏：置顶徽章仅 pinned=true 时常驻可见；未置顶图钉默认隐藏（含激活态与移动端），仅桌面悬停/聚焦显现，右键菜单始终保留置顶项并接到 set-topic-pinned', () => {
  const sidebar = readFileSync(new URL('../frontend/src/components/Sidebar.jsx', import.meta.url), 'utf8')
  const app = readFileSync(new URL('../frontend/src/App.jsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../frontend/src/styles/app.css', import.meta.url), 'utf8')
  assert.match(sidebar, /data-testid=\{`topic-pin-\$\{tp\.id\}`\}/)
  assert.match(sidebar, /data-testid="topic-ctx-pin"/)
  assert.match(sidebar, /aria-pressed=\{Boolean\(tp\.pinned\)\}/)
  assert.match(sidebar, /onPinTopic\?\.\(tp, !tp\.pinned\)/)
  assert.match(sidebar, /data-topic-pinned=/)
  assert.match(app, /rpc\('set-topic-pinned', \{ topicId: topic\.id, pinned: Boolean\(pinned\) \}\)/)
  assert.match(app, /onPinTopic=\{handlePinTopic\}/)
  const blockStart = css.indexOf('/* #77 / k244 Pinned topics')
  assert.ok(blockStart > 0 && blockStart < css.indexOf('#81 Mobile touch targets'), '#77/#244 置顶规则在 #81 块之前')
  const block = css.slice(blockStart, css.indexOf('/* ====', blockStart))
  assert.match(block, /\.ic-topic-pin\.is-pinned[\s\S]*?color: var\(--text-heading\);[\s\S]*?opacity: 1;/)
  const beforeMedia = block.slice(0, block.indexOf('@media (hover: hover)'))
  assert.match(beforeMedia, /\.ic-nav-item \.ic-topic-pin:not\(\.is-pinned\) \{\s*display: none;/, '未置顶图钉默认全端隐藏')
  const hoverRule = block.match(/@media \(hover: hover\) and \(pointer: fine\) and \(min-width: 861px\) \{([\s\S]*?)\n\}/)
  assert.ok(hoverRule, '桌面悬停/聚焦显现规则必须限定在 hover:hover + pointer:fine + 桌面宽 媒体查询里')
  assert.match(hoverRule[1], /\.ic-topic-row:not\(\.is-confirm\):hover \.ic-topic-pin:not\(\.is-pinned\)/)
  assert.match(hoverRule[1], /\.ic-topic-row:not\(\.is-confirm\):focus-visible \.ic-topic-pin:not\(\.is-pinned\)/)
  assert.doesNotMatch(hoverRule[1], /\.active\s+\.ic-topic-pin/, '激活态未置顶行不得常驻显示图钉')
})
