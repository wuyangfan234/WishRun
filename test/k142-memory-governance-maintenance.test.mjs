// @tier render @area knowledge ops settings
// #142 tickMaintenance 轻量记忆治理统计：每日重复/陈旧/非法作用域报告与只读展示。
// IC_K142_EVIDENCE=1 node --test test/k142-memory-governance-maintenance.test.mjs writes browser screenshots
// & report.json into an isolated evidence directory (evidence/k142-memory-gov/ or temp fallback).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  STALE_MEMORY_DAYS,
  VALID_MEMORY_SCOPES,
  duplicateGroups,
  isValidMemoryScope,
  staleCandidates,
  summarizeMemoryGovernance,
} from '../src/core/memory-governance.mjs'
import { t, writeLocale } from '../frontend/src/lib/i18n/index.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { evidenceOut } from './helpers/evidence-out.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot, tempDir } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const quiet = { info() {}, warn() {}, error() {} }
const DAY = 24 * 60 * 60 * 1000

function makeFakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  return {
    runs,
    createSession(opts = {}) {
      seq += 1
      const id = `sess-${seq}`
      sessions.set(id, { id, ...opts, running: false })
      return { id }
    },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) {
      seq += 1
      runs.push({ sessionId, prompt: String(prompt) })
      return { run_id: `run-${seq}` }
    },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop() { return { ok: true } },
    messages: () => ({ messages: [] }),
    listSessions: () => [...sessions.values()],
  }
}

function makeEngine(t, { clock } = {}) {
  const { root, defer } = tempDir(t, 'ic-k142-')
  const runtime = makeFakeRuntime()
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime,
    adapters: new Map(),
    log: quiet,
    clock,
    startupRecovery: false,
    drainOnStartup: false,
  })
  defer(() => engine.dispose())
  return { root, runtime, engine, db: engine.db }
}

function memorySnapshot(db) {
  return db.db.prepare('SELECT * FROM memories ORDER BY id').all()
}

test('#142 summarizeMemoryGovernance & staleCandidates: 纯函数口径、无上限计数、边界与受保护项排除', () => {
  const now = Date.UTC(2026, 11, 17, 12, 0, 0)
  assert.deepEqual(VALID_MEMORY_SCOPES, ['global', 'project', 'agent'])
  assert.equal(isValidMemoryScope('global'), true)
  assert.equal(isValidMemoryScope('project'), true)
  assert.equal(isValidMemoryScope('agent'), true)
  for (const bad of ['chief', 'team', '', null, undefined, 'constructor', 'toString']) {
    assert.equal(isValidMemoryScope(bad), false, `invalid scope ${String(bad)}`)
  }

  const empty = summarizeMemoryGovernance([], { now })
  assert.deepEqual(empty, {
    total: 0,
    approved: 0,
    pending: 0,
    archived: 0,
    duplicateGroups: 0,
    duplicateEntries: 0,
    staleCandidates: 0,
    invalidScopes: 0,
    staleDays: STALE_MEMORY_DAYS,
  })
  assert.deepEqual(summarizeMemoryGovernance(null, { now }), empty)

  const staleTs = now - 95 * DAY
  const boundaryTs = now - STALE_MEMORY_DAYS * DAY
  const freshTs = now - 5 * DAY
  const rows = [
    // 2 exact duplicate groups: 2 + 3 = 5 entries
    { id: 'd1', scope: 'global', scopeId: '', category: 'general', title: 'Dup A', content: 'same body A', status: 'approved', archivedAt: 0, updatedAt: freshTs, createdAt: freshTs },
    { id: 'd2', scope: 'global', scopeId: '', category: 'general', title: 'Dup A', content: 'same body A', status: 'approved', archivedAt: 0, updatedAt: freshTs, createdAt: freshTs },
    { id: 'd3', scope: 'project', scopeId: 'p1', category: 'convention', title: 'Dup B', content: 'same body B', status: 'approved', archivedAt: 0, updatedAt: freshTs, createdAt: freshTs },
    { id: 'd4', scope: 'project', scopeId: 'p1', category: 'convention', title: 'Dup B', content: 'same body B', status: 'approved', archivedAt: 0, updatedAt: freshTs, createdAt: freshTs },
    { id: 'd5', scope: 'project', scopeId: 'p1', category: 'convention', title: 'Dup B', content: 'same body B', status: 'approved', archivedAt: 0, updatedAt: freshTs, createdAt: freshTs },
    // Protected duplicates must be excluded (matches duplicateGroups)
    { id: 'p1', scope: 'global', scopeId: '', category: 'decision', title: '铁律', content: '严禁直接改主分支', status: 'approved', archivedAt: 0, updatedAt: staleTs, createdAt: staleTs },
    { id: 'p2', scope: 'global', scopeId: '', category: 'decision', title: '铁律', content: '严禁直接改主分支', status: 'approved', archivedAt: 0, updatedAt: staleTs, createdAt: staleTs },
    // 7 stale candidates (exceeds default limit=5 of staleCandidates)
    ...Array.from({ length: 7 }, (_, i) => ({
      id: `s${i + 1}`, scope: 'global', scopeId: '', category: 'general',
      title: `Stale ${i + 1}`, content: `old note ${i + 1}`, status: 'approved', archivedAt: 0,
      updatedAt: staleTs - i * 1000, createdAt: staleTs - i * 1000,
    })),
    // Exact 90d boundary is NOT stale (< cutoff)
    { id: 'b1', scope: 'global', scopeId: '', category: 'general', title: 'Boundary', content: 'exact 90d', status: 'approved', archivedAt: 0, updatedAt: boundaryTs, createdAt: boundaryTs },
    // Archived & pending & rejected stale rows are NOT stale candidates
    { id: 'a1', scope: 'global', scopeId: '', category: 'general', title: 'Archived', content: 'old archived', status: 'approved', archivedAt: freshTs, updatedAt: staleTs, createdAt: staleTs },
    { id: 'q1', scope: 'global', scopeId: '', category: 'general', title: 'Pending', content: 'old pending', status: 'pending', archivedAt: 0, updatedAt: staleTs, createdAt: staleTs },
    { id: 'r1', scope: 'global', scopeId: '', category: 'general', title: 'Rejected', content: 'old rejected', status: 'rejected', archivedAt: 0, updatedAt: staleTs, createdAt: staleTs },
    // Invalid scopes: 2 active (chief + team) + 1 pending (unknown); archived/rejected excluded
    { id: 'i1', scope: 'chief', scopeId: '', category: 'general', title: 'Legacy chief', content: 'chief body', status: 'approved', archivedAt: 0, updatedAt: freshTs, createdAt: freshTs },
    { id: 'i2', scope: 'team', scopeId: 't1', category: 'general', title: 'Unknown team', content: 'team body', status: 'approved', archivedAt: 0, updatedAt: freshTs, createdAt: freshTs },
    { id: 'i3', scope: 'unknown_x', scopeId: '', category: 'general', title: 'Pending unknown', content: 'pending bad scope', status: 'pending', archivedAt: 0, updatedAt: freshTs, createdAt: freshTs },
    { id: 'i4', scope: 'chief', scopeId: '', category: 'general', title: 'Archived chief', content: 'archived bad scope', status: 'approved', archivedAt: freshTs, updatedAt: freshTs, createdAt: freshTs },
    { id: 'i5', scope: 'broken', scopeId: '', category: 'general', title: 'Rejected bad', content: 'rejected bad scope', status: 'rejected', archivedAt: 0, updatedAt: freshTs, createdAt: freshTs },
  ]

  // Default limit=5 remains backward compatible for db.memoryGovernance()
  assert.equal(staleCandidates(rows, now).length, 5)
  assert.equal(staleCandidates(rows, now, { limit: Infinity }).length, 7)
  assert.equal(duplicateGroups(rows).length, 2)

  const stats = summarizeMemoryGovernance(rows, { now })
  assert.deepEqual(stats, {
    total: rows.length,
    approved: 17,
    pending: 2,
    archived: 2,
    duplicateGroups: 2,
    duplicateEntries: 5,
    staleCandidates: 7,
    invalidScopes: 3,
    staleDays: 90,
  })
  for (const [k, v] of Object.entries(stats)) {
    assert.equal(typeof v, 'number', `report field ${k} must be numeric (no body/text leakage)`)
  }
})

test('#142 tickMaintenance 隔离 DB 回归：重复/陈旧/非法作用域统计、不改任何记忆、不唤醒总管、脱敏与 24h 节流', async t => {
  let now = Date.UTC(2026, 11, 17, 9, 0, 0)
  const { engine, db, runtime } = makeEngine(t, { clock: () => now })
  const proj = db.createProject({ name: 'demo-proj', displayName: '示例项目' })
  const canaryBody = 'canary-sensitive-memory-body-must-not-appear-in-report'
  const setUpdatedAt = (id, ts) => db.db.prepare('UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?').run(ts, ts, id)

  // Normal fresh valid-scope rows (global / project / agent)
  const n1 = db.saveMemory({ scope: 'global', category: 'preference', title: '正常全局记忆', content: canaryBody })
  const n2 = db.saveMemory({ scope: 'project', scopeId: proj.id, category: 'convention', title: '正常项目规范', content: '改动须跑全量测试' })
  const n3 = db.saveMemory({ scope: 'agent', scopeId: 'agent-builder', category: 'pitfall', title: '正常执行者记忆', content: '检查端口占用' })
  for (const m of [n1, n2, n3]) setUpdatedAt(m.id, now - 2 * DAY)

  // Duplicate group 1 (2 global approved rows) + group 2 (3 project approved rows)
  const g1a = db.saveMemory({ scope: 'global', category: 'general', title: '重复项一', content: '相同正文 A' })
  const g1b = db.saveMemory({ scope: 'global', category: 'general', title: '重复项一', content: '相同正文 A' })
  const g2a = db.saveMemory({ scope: 'project', scopeId: proj.id, category: 'pitfall', title: '重复项二', content: '相同正文 B' })
  const g2b = db.saveMemory({ scope: 'project', scopeId: proj.id, category: 'pitfall', title: '重复项二', content: '相同正文 B' })
  const g2c = db.saveMemory({ scope: 'project', scopeId: proj.id, category: 'pitfall', title: '重复项二', content: '相同正文 B' })
  for (const m of [g1a, g1b, g2a, g2b, g2c]) setUpdatedAt(m.id, now - 3 * DAY)

  // Protected duplicates (should NOT be counted)
  const prot1 = db.saveMemory({ scope: 'global', category: 'decision', title: '受保护重复', content: '[keep] 保留此规则' })
  const prot2 = db.saveMemory({ scope: 'global', category: 'decision', title: '受保护重复', content: '[keep] 保留此规则' })
  for (const m of [prot1, prot2]) setUpdatedAt(m.id, now - 120 * DAY)

  // 6 stale approved non-protected rows (>90d; verifies uncapped count > 5)
  for (let i = 0; i < 6; i += 1) {
    const s = db.saveMemory({ scope: 'global', category: 'general', title: `陈旧记忆-${i}`, content: `旧经验正文 ${i}` })
    setUpdatedAt(s.id, now - (92 + i) * DAY)
  }

  // Archived stale + pending stale (must NOT count as stale candidates)
  const archStale = db.saveMemory({ scope: 'global', category: 'general', title: '已归档旧记忆', content: '已归档内容' })
  setUpdatedAt(archStale.id, now - 130 * DAY)
  db.setMemoryArchived(archStale.id, true)
  const pendStale = db.saveMemory({ scope: 'global', category: 'general', title: '待审旧记忆', content: '待审核内容', status: 'pending' })
  setUpdatedAt(pendStale.id, now - 130 * DAY)

  // Invalid scopes inserted directly (simulating legacy deferred 'chief' and unknown scopes after boot)
  const insertRaw = (id, scope, status = 'approved', archivedAt = 0) => {
    db.db.prepare(`
      INSERT INTO memories (
        id, scope, scope_id, category, title, content, status,
        source_todo_id, source_topic_id, author_agent_id, author_role, review_note,
        created_at, updated_at, created_revision, archived_at, merged_from_json
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, scope, '', 'general', `非法作用域-${id}`, `body-${id}`, status,
      '', '', '', 'legacy', '',
      now - DAY, now - DAY, 1, archivedAt, '',
    )
  }
  insertRaw('mem-bad-chief', 'chief', 'approved', 0)
  insertRaw('mem-bad-team', 'team', 'approved', 0)
  insertRaw('mem-bad-pending', 'legacy_org', 'pending', 0)
  insertRaw('mem-bad-archived', 'chief', 'approved', now - DAY)
  insertRaw('mem-bad-rejected', 'broken', 'rejected', 0)

  const beforeMemories = memorySnapshot(db)
  const beforeHistory = Number(db.db.prepare('SELECT COUNT(*) AS n FROM memory_history').get().n)
  const beforeDigests = Number(db.db.prepare('SELECT COUNT(*) AS n FROM memory_digests').get().n)
  const beforeTopics = db.listTopics({ includeArchived: true }).length
  const beforeTodos = db.listTodos({ includeArchived: true }).length

  const tick = await engine.orchestrator.tickMaintenance(now)
  assert.equal(tick.ran, true)
  const expectedStats = {
    total: beforeMemories.length,
    approved: 18,
    pending: 2,
    archived: 2,
    duplicateGroups: 2,
    duplicateEntries: 5,
    staleCandidates: 6,
    invalidScopes: 3,
    staleDays: 90,
  }
  assert.deepEqual(tick.memoryGovernance, expectedStats)

  // Persisted in kv_state['maintenance.daily'] and visible via get-diagnostics & get-storage-stats
  const kv = db.getKv('maintenance.daily', null)
  assert.deepEqual(kv.memoryGovernance, expectedStats)
  const diag = await engine.dispatchRpc('get-diagnostics', {})
  assert.deepEqual(diag.load.maintenance.memoryGovernance, expectedStats)
  const storageStats = await engine.dispatchRpc('get-storage-stats', {})
  assert.deepEqual(storageStats.load.maintenance.memoryGovernance, expectedStats)

  // Zero sensitive content or titles leaked into report / KV / diagnostics maintenance payload
  for (const blob of [JSON.stringify(tick), JSON.stringify(kv), JSON.stringify(diag.load.maintenance)]) {
    assert.ok(!blob.includes(canaryBody), 'report must not contain memory body')
    assert.ok(!blob.includes('重复项一'), 'report must not contain memory title')
    assert.ok(!blob.includes('mem-bad-chief'), 'report must not contain memory IDs')
  }

  // Zero mutations to memories / history / digests / topics / todos, and zero lead/runtime wakes
  assert.deepEqual(memorySnapshot(db), beforeMemories, 'tickMaintenance must never modify any memories row')
  assert.equal(Number(db.db.prepare('SELECT COUNT(*) AS n FROM memory_history').get().n), beforeHistory)
  assert.equal(Number(db.db.prepare('SELECT COUNT(*) AS n FROM memory_digests').get().n), beforeDigests)
  assert.equal(db.listTopics({ includeArchived: true }).length, beforeTopics, 'must not create any topic')
  assert.equal(db.listTodos({ includeArchived: true }).length, beforeTodos, 'must not create any todo')
  assert.equal(runtime.runs.length, 0, 'must not wake lead or run any session')
  assert.equal(runtime.listSessions().length, 0, 'must not open any engine session')

  // Throttling: respects MAINTENANCE_EVERY_MS (24h)
  const throttled1 = await engine.orchestrator.tickMaintenance(now + 1000)
  assert.deepEqual(throttled1, { ran: false, lastAt: now })
  const throttled2 = await engine.orchestrator.tickMaintenance(now + DAY - 1)
  assert.deepEqual(throttled2, { ran: false, lastAt: now })

  // Next day runs again and reflects updated counts
  now += DAY
  insertRaw('mem-bad-extra', 'workspace', 'approved', 0)
  const tick2 = await engine.orchestrator.tickMaintenance(now)
  assert.equal(tick2.ran, true)
  assert.equal(tick2.memoryGovernance.invalidScopes, 4)
  assert.equal(tick2.memoryGovernance.total, beforeMemories.length + 1)
  assert.equal(db.getKv('maintenance.daily', null).memoryGovernance.invalidScopes, 4)
  assert.equal(runtime.runs.length, 0)
})

test('#142 tickMaintenance 空库稳定返回全 0，且记忆统计异常不阻断其他每日维护项', async t => {
  let now = Date.UTC(2026, 11, 17, 10, 0, 0)
  const { engine, db, runtime } = makeEngine(t, { clock: () => now })

  assert.equal(db.listMemories({ archived: 'include' }).length, 0)
  const tick = await engine.orchestrator.tickMaintenance(now)
  assert.equal(tick.ran, true)
  assert.deepEqual(tick.memoryGovernance, {
    total: 0,
    approved: 0,
    pending: 0,
    archived: 0,
    duplicateGroups: 0,
    duplicateEntries: 0,
    staleCandidates: 0,
    invalidScopes: 0,
    staleDays: 90,
  })
  assert.equal(runtime.runs.length, 0)

  // Failure in memoryGovernanceStats is isolated into report.memoryGovernance.error without aborting maintenance
  const orig = db.memoryGovernanceStats
  db.memoryGovernanceStats = () => { throw new Error('simulated stats failure') }
  try {
    now += DAY
    const tickErr = await engine.orchestrator.tickMaintenance(now)
    assert.equal(tickErr.ran, true)
    assert.deepEqual(tickErr.memoryGovernance, { error: 'simulated stats failure' })
    assert.equal(db.getKv('maintenance.daily', null).memoryGovernance.error, 'simulated stats failure')
    assert.ok(tickErr.retention && !tickErr.retention.error, 'retention still ran')
  } finally {
    db.memoryGovernanceStats = orig
  }
})

test('#142 i18n 中英文词条完整且插值无残留', () => {
  const keys = [
    ['diagnostics.memoryGovernanceDaily', {}],
    ['diagnostics.memoryGovernanceHealthy', {}],
    ['diagnostics.memoryGovernanceAttention', {}],
    ['diagnostics.memoryGovernanceError', {}],
    ['diagnostics.memoryGovernanceErrorDetail', { error: 'boom' }],
    ['diagnostics.memoryGovernanceLastRun', { time: '2026-12-17 16:00' }],
    ['diagnostics.memoryGovernanceTotals', { approved: 8, total: 10 }],
    ['diagnostics.memoryGovernanceDuplicates', { groups: 2, entries: 5 }],
    ['diagnostics.memoryGovernanceStale', { count: 3, days: 90 }],
    ['diagnostics.memoryGovernanceInvalidScopes', { count: 1 }],
    ['diagnostics.memoryGovernanceReadOnlyHint', {}],
    ['diagnostics.noMemoryGovernanceReportYet', {}],
    ['settings.memoryGovernanceStats', {}],
    ['settings.memoryGovernanceStatsError', { error: 'boom' }],
    ['settings.memoryGovernanceSummary', { approved: 8, total: 10, groups: 2, entries: 5, stale: 3, invalidScopes: 1 }],
  ]
  const store = (() => {
    const map = new Map()
    return { getItem: k => map.get(k), setItem: (k, v) => map.set(k, v) }
  })()
  try {
    for (const locale of ['zh', 'en']) {
      writeLocale(locale, store)
      for (const [key, vars] of keys) {
        assert.ok(zh[key] && en[key], `missing i18n key ${key}`)
        const rendered = t(key, vars)
        assert.ok(rendered && !/\{\w+\}/.test(rendered), `${locale} ${key} left placeholder: ${rendered}`)
        if (locale === 'en') assert.doesNotMatch(rendered, /\p{Script=Han}/u, `en ${key} contains Han: ${rendered}`)
      }
    }
  } finally {
    writeLocale('zh', store)
  }
})

const binary = findChromium()
const evidence = process.env.IC_K142_EVIDENCE === '1' && evidenceOut('k142-memory-gov')

renderTest('#142 真渲染：诊断页与设置存储页展示每日记忆治理统计（1440×900 与 390×844，中英 × 明暗，含异常与健康态）', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-k142-ui-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const now = Date.now()
    const canaryText = 'secret-render-canary-must-not-show'
    // Seed via real engine + real tickMaintenance so the persisted KV comes from production code
    const seedEngine = createCoreEngine({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      runtime: makeFakeRuntime(),
      adapters: new Map(),
      log: quiet,
      clock: () => now,
      startupRecovery: false,
      drainOnStartup: false,
    })
    try {
      const db = seedEngine.db
      db.updateSettings({ onboardingCompleted: true })
      const proj = db.createProject({ name: 'demo-proj', displayName: '示例项目' })
      db.saveMemory({ scope: 'global', category: 'preference', title: '正常记忆', content: canaryText })
      db.saveMemory({ scope: 'project', scopeId: proj.id, category: 'convention', title: '重复一', content: '相同内容 A' })
      db.saveMemory({ scope: 'project', scopeId: proj.id, category: 'convention', title: '重复一', content: '相同内容 A' })
      const old1 = db.saveMemory({ scope: 'global', category: 'general', title: '陈旧一', content: '超过九十天 1' })
      const old2 = db.saveMemory({ scope: 'global', category: 'general', title: '陈旧二', content: '超过九十天 2' })
      db.db.prepare('UPDATE memories SET created_at = ?, updated_at = ? WHERE id IN (?, ?)').run(now - 100 * DAY, now - 100 * DAY, old1.id, old2.id)
      db.db.prepare(`
        INSERT INTO memories (
          id, scope, scope_id, category, title, content, status,
          source_todo_id, source_topic_id, author_agent_id, author_role, review_note,
          created_at, updated_at, created_revision, archived_at, merged_from_json
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run('mem-ui-bad-scope', 'team', '', 'general', '非法作用域样本', 'team-only', 'approved', '', '', '', 'legacy', '', now - DAY, now - DAY, 1, 0, '')

      const tick = await seedEngine.orchestrator.tickMaintenance(now)
      assert.equal(tick.ran, true)
      assert.equal(tick.memoryGovernance.duplicateGroups, 1)
      assert.equal(tick.memoryGovernance.duplicateEntries, 2)
      assert.equal(tick.memoryGovernance.staleCandidates, 2)
      assert.equal(tick.memoryGovernance.invalidScopes, 1)
    } finally {
      seedEngine.dispose()
    }

    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 10000, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__k142Errors = []
        const origErr = console.error.bind(console)
        console.error = (...args) => { window.__k142Errors.push('console:' + args.map(String).join(' ')); origErr(...args) }
        window.addEventListener('error', e => window.__k142Errors.push('pageerror:' + (e.message || String(e.error || ''))))
        window.addEventListener('unhandledrejection', e => window.__k142Errors.push('rejection:' + String(e.reason || '')))
      })()`,
    })
    if (evidence) mkdirSync(evidence, { recursive: true })

    const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: width <= 860 ? 2 : 1, mobile: width <= 860,
    })
    const shot = async name => {
      if (!evidence) return
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const report = { cases: [] }

    const combos = [
      {
        locale: 'zh', theme: 'light', width: 1440, height: 900,
        setNav: '设置', storageHeading: '容量与负载',
        statusText: '需关注', dupText: '疑似重复 1 组（2 条）', staleText: '陈旧候选 2 条（>90 天）', badText: '非法作用域 1 条',
        storageText: '疑似重复 1 组（2 条） · 陈旧候选 2 条 · 非法作用域 1 条',
      },
      {
        locale: 'en', theme: 'dark', width: 1440, height: 900,
        setNav: 'Settings', storageHeading: 'Storage & load',
        statusText: 'Needs attention', dupText: 'Duplicates 1 (2)', staleText: 'Stale 2 (>90d)', badText: 'Invalid scopes 1',
        storageText: '1 duplicate groups (2 entries) · 2 stale candidates · 1 invalid scopes',
      },
      {
        locale: 'zh', theme: 'dark', width: 390, height: 844,
        setNav: '设置', storageHeading: '容量与负载',
        statusText: '需关注', dupText: '疑似重复 1 组（2 条）', staleText: '陈旧候选 2 条（>90 天）', badText: '非法作用域 1 条',
        storageText: '疑似重复 1 组（2 条） · 陈旧候选 2 条 · 非法作用域 1 条',
      },
    ]

    for (const c of combos) {
      await viewport(c.width, c.height)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${c.theme}&welcome=0` })
      await waitFor(() => evaluate('!!document.body && !!document.querySelector(".ic-topbar")'), 10000, 'shell')
      await evaluate(`localStorage.setItem('infinite-code:locale', '${c.locale}'); true`)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${c.theme}&welcome=0` })
      await waitFor(() => evaluate(`document.documentElement.dataset.theme === '${c.theme}' && document.documentElement.lang.startsWith('${c.locale}')`), 10000, 'theme/locale')

      if (c.width <= 860) {
        await waitFor(() => evaluate('!!document.querySelector(".ic-mobile-menu-btn") && window.innerWidth <= 860'), 10000, 'mobile menu btn')
        await evaluate('if (!document.querySelector(".ic-sidebar.open")) document.querySelector(".ic-mobile-menu-btn")?.click(); true')
        await waitFor(() => evaluate('!!document.querySelector(".ic-sidebar.open")'), 10000, 'mobile drawer')
      }
      await waitFor(() => evaluate(`!!document.querySelector('nav.ic-sb-foot button[aria-label="${c.setNav}"]')`), 10000, `nav ${c.setNav}`)
      await evaluate(`document.querySelector('nav.ic-sb-foot button[aria-label="${c.setNav}"]').click(); true`)
      await waitFor(() => evaluate('!!document.querySelector(".ic-settings-adv-tab")'), 10000, 'settings adv tab')
      await evaluate('document.querySelector(".ic-settings-adv-tab").click(); true')

      // 1. DiagnosticsView card (defaultOpen in Settings -> Advanced)
      await waitFor(() => evaluate(`!!document.querySelector("[data-testid=memory-governance-stats]") && document.querySelector("[data-testid=memory-gov-status]")?.textContent?.includes(${JSON.stringify(c.statusText)})`), 10000, `diag card ${c.locale}`)
      const cardInfo = await evaluate(`(() => {
        const card = document.querySelector('[data-testid="memory-governance-stats"]')
        const cardRect = card.getBoundingClientRect()
        const badges = [...card.querySelectorAll('.ic-badge')].map(el => {
          const r = el.getBoundingClientRect()
          return { text: el.textContent, rightOverflow: Math.max(0, r.right - cardRect.right) }
        })
        return {
          text: card.innerText,
          statusClass: document.querySelector('[data-testid="memory-gov-status"]')?.className || '',
          badges,
          bodyHasCanary: document.body.innerText.includes(${JSON.stringify(canaryText)}),
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          errors: Array.isArray(window.__k142Errors) ? [...window.__k142Errors] : [],
        }
      })()`)
      assert.deepEqual(cardInfo.errors, [], `runtime errors ${c.locale}: ${cardInfo.errors.join('; ')}`)
      assert.ok(cardInfo.text.includes(c.dupText), `${c.locale} dup text: ${cardInfo.text}`)
      assert.ok(cardInfo.text.includes(c.staleText), `${c.locale} stale text: ${cardInfo.text}`)
      assert.ok(cardInfo.text.includes(c.badText), `${c.locale} invalid scope text: ${cardInfo.text}`)
      assert.match(cardInfo.statusClass, /\bwarn\b/, 'issues state uses warn badge')
      assert.equal(cardInfo.bodyHasCanary, false, 'sensitive memory body never rendered in diagnostics/settings')
      assert.ok(cardInfo.overflowX <= 1, `overflowX ${c.locale} ${c.width}: ${cardInfo.overflowX}`)
      for (const b of cardInfo.badges) {
        assert.ok(b.rightOverflow <= 1, `badge right edge overflow (${b.text}): ${b.rightOverflow}`)
      }
      await evaluate('document.querySelector("[data-testid=memory-governance-stats]")?.scrollIntoView({ block: "center" }); true')
      await shot(`diagnostics-memory-gov-${c.width}-${c.locale}-${c.theme}`)

      // 2. Settings -> Advanced -> Storage & load row
      await waitFor(() => evaluate(`!![...document.querySelectorAll("button")].find(b => b.textContent?.includes(${JSON.stringify(c.storageHeading)}))`), 10000, `storage toggle ${c.locale}`)
      await evaluate(`(() => { const b = [...document.querySelectorAll("button")].find(x => x.textContent?.includes(${JSON.stringify(c.storageHeading)})); b?.click(); return Boolean(b) })()`)
      await waitFor(() => evaluate(`!!document.querySelector("[data-testid=storage-memory-governance]") && document.querySelector("[data-testid=storage-memory-governance]").innerText.includes(${JSON.stringify(c.storageText)})`), 10000, `storage row ${c.locale}`)
      const storageCheck = await evaluate('({ overflowX: document.documentElement.scrollWidth - window.innerWidth, errors: Array.isArray(window.__k142Errors) ? [...window.__k142Errors] : [] })')
      assert.deepEqual(storageCheck.errors, [], `storage errors ${c.locale}: ${storageCheck.errors.join('; ')}`)
      assert.ok(storageCheck.overflowX <= 1, `storage overflow ${c.locale} ${c.width}: ${storageCheck.overflowX}`)
      await evaluate('document.querySelector("[data-testid=storage-memory-governance]")?.scrollIntoView({ block: "center" }); true')
      await shot(`storage-memory-gov-${c.width}-${c.locale}-${c.theme}`)

      report.cases.push({ ...c, overflowX: cardInfo.overflowX, storageOverflow: storageCheck.overflowX, badges: cardInfo.badges })
    }

    // 3. Also verify healthy (0 issues -> success badge) on an isolated empty-memory kernel
    await stop(kernel.proc)
    kernel = null
    const cleanRoot = makeTempRoot('ic-k142-clean-')
    try {
      const cleanSeed = createCoreEngine({
        dataDir: join(cleanRoot, 'data'),
        workspaceDir: join(cleanRoot, 'ws'),
        runtime: makeFakeRuntime(),
        adapters: new Map(),
        log: quiet,
        clock: () => now,
        startupRecovery: false,
        drainOnStartup: false,
      })
      try {
        cleanSeed.db.updateSettings({ onboardingCompleted: true })
        await cleanSeed.orchestrator.tickMaintenance(now)
      } finally {
        cleanSeed.dispose()
      }
      kernel = startKernel({ repo, root: cleanRoot, port, mcpPort })
      await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 10000, 'clean kernel')
      await viewport(1440, 900)
      await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
      await waitFor(() => evaluate('!!document.body && !!document.querySelector(".ic-topbar")'), 10000, 'clean shell')
      await evaluate("localStorage.setItem('infinite-code:locale', 'zh'); true")
      await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
      await waitFor(() => evaluate('document.documentElement.lang.startsWith("zh")'), 10000, 'clean zh')
      await waitFor(() => evaluate('!!document.querySelector(\'nav.ic-sb-foot button[aria-label="设置"]\')'), 10000, 'clean nav')
      await evaluate('document.querySelector(\'nav.ic-sb-foot button[aria-label="设置"]\').click(); true')
      await waitFor(() => evaluate('!!document.querySelector(".ic-settings-adv-tab")'), 10000, 'clean adv tab')
      await evaluate('document.querySelector(".ic-settings-adv-tab").click(); true')
      await waitFor(() => evaluate('!!document.querySelector("[data-testid=memory-gov-status]") && document.querySelector("[data-testid=memory-gov-status]").textContent.includes("状态正常")'), 10000, 'healthy badge')
      const healthy = await evaluate(`({
        statusClass: document.querySelector('[data-testid="memory-gov-status"]')?.className || '',
        text: document.querySelector('[data-testid="memory-governance-stats"]')?.innerText || '',
        errors: Array.isArray(window.__k142Errors) ? [...window.__k142Errors] : [],
      })`)
      assert.deepEqual(healthy.errors, [])
      assert.match(healthy.statusClass, /\bsuccess\b/, 'healthy state uses success badge')
      assert.ok(healthy.text.includes('疑似重复 0 组（0 条）'))
      assert.ok(healthy.text.includes('陈旧候选 0 条（>90 天）'))
      assert.ok(healthy.text.includes('非法作用域 0 条'))
      await evaluate('document.querySelector("[data-testid=memory-governance-stats]")?.scrollIntoView({ block: "center" }); true')
      await shot('diagnostics-memory-gov-healthy-1440-zh-light')
      report.healthyVerified = true
    } finally {
      if (kernel?.proc) { await stop(kernel.proc); kernel = null }
      removeTempRoot(cleanRoot)
    }

    if (evidence) writeFileSync(join(evidence, 'render-report.json'), JSON.stringify(report, null, 2) + '\n')
  } finally {
    unwatch()
    if (page) page.close()
    await Promise.allSettled([
      browser?.proc ? stop(browser.proc) : Promise.resolve(),
      kernel?.proc ? stop(kernel.proc) : Promise.resolve(),
    ])
    removeTempRoot(root)
  }
})
