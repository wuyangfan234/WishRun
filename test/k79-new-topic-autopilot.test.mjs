// @tier integration @area topics
// #79 新建话题 AUTO 默认开启：settings.newTopicAutopilotDefault（默认开）+ createTopic 未显式传 autopilot 时回落到设置值。
// 断言打真实入口：真 openCoreDb（关库重开验迁移幂等）、真 createCoreEngine.dispatchRpc（与前端同一 RPC 名）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const tmp = () => makeTempRoot('ic-k79-')
const dist = db => Object.fromEntries(
  db.prepare('SELECT autopilot, COUNT(*) AS n FROM topics GROUP BY autopilot ORDER BY autopilot').all().map(r => [r.autopilot, r.n]),
)

test('#79 新库默认 newTopicAutopilotDefault=true，未传 autopilot 的新话题为 AUTO 开', () => {
  const dir = tmp()
  try {
    const db = openCoreDb({ dataDir: dir })
    assert.equal(db.getSettings().newTopicAutopilotDefault, true)
    assert.equal(db.createTopic({ title: 'a' }).autopilot, true)
    assert.equal(db.createTopic({ title: 'b', autopilot: undefined }).autopilot, true)
    assert.equal(db.createTopic({ title: 'c', autopilot: null }).autopilot, true)
    db.close?.()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#79 显式传 autopilot 以传入为准（false 不被设置覆盖；设置关时 true 仍为 true）', () => {
  const dir = tmp()
  try {
    const db = openCoreDb({ dataDir: dir })
    assert.equal(db.createTopic({ title: 'off', autopilot: false }).autopilot, false)
    db.updateSettings({ newTopicAutopilotDefault: false })
    assert.equal(db.createTopic({ title: 'on', autopilot: true }).autopilot, true)
    db.close?.()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#79 设置变更后新话题跟随，已有话题不被改写', () => {
  const dir = tmp()
  try {
    const db = openCoreDb({ dataDir: dir })
    const first = db.createTopic({ title: 'first' })
    assert.equal(first.autopilot, true)
    const s = db.updateSettings({ newTopicAutopilotDefault: false })
    assert.equal(s.newTopicAutopilotDefault, false)
    // 其他设置的保存不会把它悄悄改回去
    assert.equal(db.updateSettings({ retentionDays: 40 }).newTopicAutopilotDefault, false)
    const second = db.createTopic({ title: 'second' })
    assert.equal(second.autopilot, false)
    assert.equal(db.getTopic(first.id).autopilot, true, '已有话题不随设置变化')
    db.updateSettings({ newTopicAutopilotDefault: true })
    assert.equal(db.getTopic(second.id).autopilot, false, '设置改回开也不改写已有话题')
    assert.equal(db.createTopic({ title: 'third' }).autopilot, true)
    db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#79 迁移：旧库（无该列）补列默认 1，幂等，且不 UPDATE 任何已有 topics.autopilot', () => {
  const dir = tmp()
  try {
    // 造一个 #79 之前的库：先建全量 schema，再删掉新列，并直插已有话题（含 AUTO 关/开两种）。
    const db0 = openCoreDb({ dataDir: dir })
    db0.createTopic({ title: 'old-off-1', autopilot: false })
    db0.createTopic({ title: 'old-off-2', autopilot: false })
    db0.createTopic({ title: 'old-on', autopilot: true })
    db0.close()
    const raw = new DatabaseSync(join(dir, 'infinite-code.sqlite'))
    raw.exec('ALTER TABLE settings DROP COLUMN new_topic_autopilot_default')
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('settings') WHERE name = 'new_topic_autopilot_default'").get().n, 0)
    const before = dist(raw)
    raw.close()
    assert.deepEqual(before, { 0: 2, 1: 1 })

    for (let i = 0; i < 2; i++) {
      const db = openCoreDb({ dataDir: dir })
      assert.equal(db.getSettings().newTopicAutopilotDefault, true)
      db.close()
    }
    const after = new DatabaseSync(join(dir, 'infinite-code.sqlite'), { readOnly: true })
    assert.deepEqual(dist(after), before, '迁移不改写已有话题 autopilot 分布')
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('settings') WHERE name = 'new_topic_autopilot_default'").get().n, 1)
    assert.equal(after.prepare('SELECT new_topic_autopilot_default AS v FROM settings WHERE id = 1').get().v, 1)
    after.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#79 RPC：create-topic 回落设置；用户关掉 AUTO 后后续操作不会重新打开；get-state 透出设置；工具数不变', async () => {
  const dir = tmp()
  const mk = () => createCoreEngine({ dataDir: dir, workspaceDir: dir, log: quiet, startupRecovery: false, drainOnStartup: false })
  let engine = mk()
  try {
    const state0 = await engine.dispatchRpc('get-state', {})
    assert.equal(state0.settings.newTopicAutopilotDefault, true)
    const { topic } = await engine.dispatchRpc('create-topic', { title: '新话题 1', projectId: '' })
    assert.equal(topic.autopilot, true)
    await engine.dispatchRpc('set-topic-autopilot', { topicId: topic.id, autopilot: false })
    // 后续操作：再建话题、改名、保存设置、重启内核——都不得把它打开
    await engine.dispatchRpc('create-topic', { title: '新话题 2' })
    await engine.dispatchRpc('update-topic', { topicId: topic.id, title: '改名' }).catch(() => {})
    await engine.dispatchRpc('save-settings', { newTopicAutopilotDefault: true, retentionDays: 31 })
    engine.dispose()
    engine = mk()
    const st = await engine.dispatchRpc('get-state', {})
    assert.equal(st.topics.find(t => t.id === topic.id).autopilot, false)
    // set-topic-autopilot 行为不变：可再打开
    const on = await engine.dispatchRpc('set-topic-autopilot', { topicId: topic.id, autopilot: true })
    assert.equal(on.topic.autopilot, true)
    // 设置关 → 新话题 false
    const saved = await engine.dispatchRpc('save-settings', { newTopicAutopilotDefault: false })
    assert.equal(saved.settings.newTopicAutopilotDefault, false)
    const { topic: t3 } = await engine.dispatchRpc('create-topic', { title: '新话题 3' })
    assert.equal(t3.autopilot, false)
    assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53)
  } finally {
    engine.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#79 前端：前端不硬编码 autopilot:true，设置页有开关', () => {
  const app = readFileSync(new URL('../frontend/src/App.jsx', import.meta.url), 'utf8')
  const m = app.match(/rpc\('create-topic',\s*\{[\s\S]*?\}\)/)
  assert.ok(m, 'create-topic 调用存在')
  assert.doesNotMatch(m[0], /autopilot/)
  const sv = readFileSync(new URL('../frontend/src/components/SettingsView.jsx', import.meta.url), 'utf8')
  assert.match(sv, /switch-new-topic-autopilot-default/)
  assert.match(sv, /saveNow\(\{ newTopicAutopilotDefault: v \}/)
})
