// @tier integration @area ops board
// #347 The diagnostics page reads only what it shows: quota-blocked cards by a narrow query, storage sizes from a
// kept measurement. Its answer stays what the full card list and a fresh scan give.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCoreEngine } from '../src/core/index.mjs'
import { hasDbstat } from './helpers/dbstat.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function kernel(t) {
  const { root, defer } = tempDir(t, 'ic-k347-diag-')
  const core = createCoreEngine({ dataDir: root, workspaceDir: root, harnessAutoProbe: false, adapters: {}, log: quiet })
  defer(() => core.dispose())
  return core
}

test('#347 诊断里的额度阻塞卡与整表过滤结果逐字段一致，且不再读取整张卡片表', async t => {
  const core = kernel(t)
  const { db } = core
  const project = db.listProjects()[0] || db.createProject({ name: 'p' })
  const cards = Array.from({ length: 9 }, (_, i) => db.createTodo({ projectId: project.id, title: `卡 ${i}`, spec: 's' }))
  // Blocked, never blocked, blocked but archived, and two blocked cards updated in the same millisecond.
  const set = db.db.prepare('UPDATE todos SET quota_blocked_at = ?, quota_fail_count = ?, archived = ?, updated_at = ?, created_at = ? WHERE id = ?')
  cards.forEach((card, i) => set.run(i % 2 ? 0 : 1000 + i, i, i === 4 ? 1 : 0, i >= 6 ? 5000 : 4000 - i, 100 + i, card.id))
  const expected = db.listTodos({ includeArchived: false }).filter(card => card.quotaBlockedAt > 0)
    .map(card => ({ id: card.id, number: card.number, title: card.title, quotaFailCount: card.quotaFailCount, quotaBlockedAt: card.quotaBlockedAt }))
  assert.deepEqual(expected.map(card => card.title), ['卡 8', '卡 6', '卡 0', '卡 2'], 'the fixture covers order, ties and archived cards')

  const listed = t.mock.method(db, 'listTodos')
  const { quotaGate } = await core.dispatchRpc('get-diagnostics')
  assert.deepEqual(quotaGate.blockedTodos, expected)
  assert.equal(listed.mock.callCount(), 0, 'diagnostics does not load the cards')
})

test('#347 诊断复用上一次占用统计，行数照常实时；容量页与清理后重新统计', async t => {
  const core = kernel(t)
  const { db } = core
  if (!hasDbstat(db)) return t.skip('SQLite 未编译 dbstat')
  const memories = stats => stats.tables.find(table => table.name === 'memories')
  const diagnosed = async () => memories((await core.dispatchRpc('get-diagnostics')).storage)
  const capacity = async () => memories((await core.dispatchRpc('get-storage-stats')).storage)
  const fill = n => { for (let i = 0; i < n; i++) db.saveMemory({ scope: 'global', title: `m${i}`, content: 'x'.repeat(8000) }) }

  // The text lengths read every card, so they are kept with the page sizes.
  const specBytes = async (rpc = 'get-diagnostics') => (await core.dispatchRpc(rpc)).storage.todoColumns.specBytes

  const first = await diagnosed()
  assert.deepEqual(first, await capacity(), 'same shape and values as a fresh scan')
  fill(20)
  const kept = await diagnosed()
  assert.deepEqual([kept.rows, kept.bytes], [first.rows + 20, first.bytes], 'rows are read now, page sizes are kept')
  const scanned = await capacity()
  assert.ok(scanned.bytes > first.bytes, 'the capacity page scans on demand')
  assert.deepEqual(await diagnosed(), scanned, 'and diagnostics shows that newer scan')
  fill(20)
  // An archived card with a diff body gives the trim something to remove; without that it changes nothing.
  const project = db.listProjects()[0] || db.createProject({ name: 'p' })
  const card = db.createTodo({ projectId: project.id, title: '归档卡', spec: 's' })
  db.db.prepare('UPDATE todos SET archived = 1, diffs_json = ? WHERE id = ?').run(JSON.stringify([{ path: 'a', hunk: '+x' }]), card.id)
  assert.equal((await core.dispatchRpc('trim-storage', { dryRun: true })).archivedTodos, 1)
  assert.deepEqual((await diagnosed()).bytes, scanned.bytes, 'a preview changes nothing')
  assert.equal(await specBytes(), 0, 'text lengths as measured before the card existed')
  await core.dispatchRpc('trim-storage', { dryRun: false })
  assert.ok((await diagnosed()).bytes > scanned.bytes, 'a trim drops the kept sizes')
  assert.equal(await specBytes(), 1)
  assert.equal(await specBytes('get-storage-stats'), 1)
})
