// @tier unit
// #71 默认四角色：新库种入总管 / 主程 / 审查官 / 日常助理，已有库不重复种入。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DB_FILENAME, DEFAULT_BUILTIN_AGENT_IDS, openCoreDb } from '../src/core/db.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const EXPECTED = [
  ['agent-chief', 'chief'],
  ['agent-builder', 'builder'],
  ['agent-reviewer', 'reviewer'],
  ['agent-assistant', 'custom'],
]

function withDir(fn) {
  const dir = makeTempRoot('ic-k71-agents-')
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('新库首启种入四角色，id 与 role 稳定', () => withDir(dir => {
  const db = openCoreDb({ dataDir: dir })
  try {
    const agents = db.listAgents()
    assert.deepEqual(agents.map(a => [a.id, a.role]).sort(), [...EXPECTED].sort())
    assert.deepEqual([...DEFAULT_BUILTIN_AGENT_IDS], EXPECTED.map(([id]) => id))
  } finally { db.close() }
}))

test('日常助理：custom 角色、日常杂务、workspace-write、approval=never，不是总管也不是审查官', () => withDir(dir => {
  const db = openCoreDb({ dataDir: dir })
  try {
    const a = db.listAgents().find(x => x.id === 'agent-assistant')
    assert.ok(a, 'agent-assistant seeded')
    assert.equal(a.name, '日常助理')
    assert.equal(a.role, 'custom')
    assert.notEqual(a.role, 'chief')
    assert.notEqual(a.role, 'reviewer')
    assert.equal(a.roleLabel, '日常杂务')
    assert.equal(a.sandbox, 'workspace-write')
    assert.equal(a.approvalPolicy, 'never')
    assert.match(a.description, /文档/)
    assert.match(a.description, /PPT/)
    assert.match(a.description, /视频/)
    assert.match(a.description, /调研/)
    assert.equal(db.getSettings().chiefAgentId, 'agent-chief', 'the lead stays the chief')
  } finally { db.close() }
}))

test('日常助理与总管跟随同一个默认引擎（含非 hermes 默认值）', () => {
  for (const defaultHarness of ['hermes-acp', 'codex-acp']) {
    withDir(dir => {
      const db = openCoreDb({ dataDir: dir, defaultHarness })
      try {
        const byId = Object.fromEntries(db.listAgents().map(a => [a.id, a]))
        assert.equal(byId['agent-chief'].harness, defaultHarness)
        assert.equal(byId['agent-assistant'].harness, defaultHarness)
        assert.equal(byId['agent-assistant'].modelConfigs[0].harness, defaultHarness)
        // Builder and reviewer keep their own engines.
        assert.equal(byId['agent-builder'].harness, 'codex-acp')
        assert.equal(byId['agent-reviewer'].harness, 'claude-acp')
      } finally { db.close() }
    })
  }
})

test('已有库重开不重复种入；已删除的内置角色不会被补回', () => withDir(dir => {
  let db = openCoreDb({ dataDir: dir })
  db.close()
  db = openCoreDb({ dataDir: dir })
  try {
    assert.equal(db.listAgents().length, 4)
  } finally { db.close() }

  // An existing workbench (agents table non-empty) without the assistant stays as it is.
  const raw = new DatabaseSync(join(dir, DB_FILENAME))
  raw.prepare('DELETE FROM agents WHERE id = ?').run('agent-assistant')
  raw.close()
  db = openCoreDb({ dataDir: dir })
  try {
    assert.deepEqual(db.listAgents().map(a => a.id).sort(), ['agent-builder', 'agent-chief', 'agent-reviewer'])
  } finally { db.close() }
}))
