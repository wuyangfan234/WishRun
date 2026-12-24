// @tier integration @area cards merge
// #255 (OPT-1 Slice 3 + D3A) Integration & Guard Verification:
// - Auto-synthesized pending-approval delivery cards: UI confirmation, manual merge, confirmUnreviewedMerge, deploy redline
// - Auto-merge pure backend cards remain uninterrupted & produce non-blocking read-only result summary cards
// - Plan cards auto-enter the deck & support one-click Critique (independent read-only reviewer + no-engine fallback) without breaking confirm_plan
// - Host-authoritative facts bar, stale offerId rejection (409), privilege rejection (403), deploy/review/gate redlines never bypassed
// - Persistence across kernel restart, SSE synchronization, and frontend pure selector guards
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  createCoreEngine,
  gitExec,
  hasUiDiffChanges,
  extractUiChangedPaths,
  pairBeforeAfterImages,
} from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { ERROR_CODES } from '../src/shared/errors.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import {
  isReadOnlySummaryCard,
  listPendingCards,
  resolveCardActionButtons,
  summarizeHostFacts,
} from '../frontend/src/lib/card-deck.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function makeTinyPng(r = 32, g = 140, b = 120) {
  const crc32 = buf => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const tag = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
    return Buffer.concat([len, tag, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(4, 0)
  ihdr.writeUInt32BE(4, 4)
  ihdr[8] = 8; ihdr[9] = 6
  const raw = Buffer.alloc(4 * (1 + 4 * 4))
  for (let y = 0; y < 4; y += 1) {
    const off = y * (1 + 16)
    raw[off] = 0
    for (let x = 0; x < 4; x += 1) {
      const p = off + 1 + x * 4
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b; raw[p + 3] = 255
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function seedImageAttachment(db, dataDir, id, originalName, buf = makeTinyPng()) {
  const dir = join(dataDir, 'attachments')
  mkdirSync(dir, { recursive: true })
  const relPath = `${id}-${originalName}`
  writeFileSync(join(dir, relPath), buf)
  const sha256 = createHash('sha256').update(buf).update(id).digest('hex')
  return db.createAttachment({
    id,
    originalName,
    mime: 'image/png',
    size: buf.length,
    sha256,
    width: 4,
    height: 4,
    relPath,
    scope: 'todo',
  })
}

async function initTempGitRepo(baseDir, name = 'repo') {
  const repoDir = join(baseDir, name)
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  mkdirSync(join(repoDir, 'frontend', 'src', 'components'), { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'ci@example.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Test CI'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'src', 'service.mjs'), 'export const version = 1\n')
  writeFileSync(join(repoDir, 'frontend', 'src', 'components', 'Banner.jsx'), 'export default function Banner() { return "old" }\n')
  writeFileSync(join(repoDir, 'check.mjs'), 'process.exit(0)\n')
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'init repo'], { cwd: repoDir })
  return repoDir
}

function createScriptedAdapter(onPrompt, getRuntime = () => null) {
  const listeners = new Set()
  const sessions = new Map()
  return {
    sessions,
    onUpdate(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async createSession({ sessionId, cwd }) {
      sessions.set(sessionId, { sessionId, cwd, prompts: [] })
      return { sessionId }
    },
    async prompt(sessionId, text) {
      const rt = getRuntime()
      const rtSession = rt?.getSession?.(sessionId) || null
      const stored = sessions.get(sessionId) || { sessionId, cwd: '', prompts: [] }
      const meta = {
        ...stored,
        cwd: stored.cwd || rtSession?.cwd || '',
        title: rtSession?.title || '',
        role: rtSession?.role || '',
      }
      stored.prompts.push(String(text || ''))
      const reply = await onPrompt({ sessionId, text: String(text || ''), meta })
      if (reply !== undefined) {
        for (const fn of listeners) {
          fn({ sessionId, type: 'text.delta', text: String(reply) })
        }
      }
      return { finishReason: 'stop' }
    },
    async cancel() { return { ok: true } },
    async close() {},
  }
}

async function rpcPost(baseUrl, name, input = {}) {
  const res = await fetch(`${baseUrl}/api/rpc/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
  })
  return { status: res.status, body: await res.json() }
}

test('#255-1 UI 改动/截图待确认自动入栈、确认 UI 驱动独立审查、未确认阻断自动合入、门禁与陈旧/越权拒绝', async t => {
  const { root } = tempDir(t, 'ic-k255-ui-confirm-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)
  const cardEvents = []
  let buildRound = 0
  let reviewCount = 0

  let engine
  let runtime
  const adapter = createScriptedAdapter(async ({ meta, text }) => {
    if (meta.title?.startsWith('Build #')) {
      buildRound += 1
      writeFileSync(
        join(meta.cwd, 'frontend', 'src', 'components', 'Banner.jsx'),
        `export default function Banner() { return "updated-r${buildRound}" }\n`,
      )
      return `UI 改版第 ${buildRound} 轮完成`
    }
    if (meta.title?.startsWith('Review #')) {
      reviewCount += 1
      return `独立审查第 ${reviewCount} 轮通过，组件改动清晰。\nVERDICT: APPROVED`
    }
    return `总管已收到：${text.slice(0, 40)}`
  }, () => runtime)
  runtime = createSessionRuntime({
    dataDir,
    adapter,
    log: quiet,
    emitPluginEvent: (type, data) => { void engine?.handleRuntimeEvent({ type, data }) },
  })
  engine = createCoreEngine({
    dataDir,
    workspaceDir: root,
    runtime,
    log: quiet,
    emitEvent: (type, data) => {
      if (type.startsWith('core.card.')) cardEvents.push({ type, cardId: data?.card?.id, kind: data?.card?.kind, status: data?.card?.status })
    },
  })
  const web = createStandaloneServer({ core: engine, runtime, log: quiet })
  t.after(async () => {
    await web.close()
    await engine.dispose()
    runtime.close()
  })
  const { port } = await web.listen(0)
  const baseUrl = `http://127.0.0.1:${port}`

  const { project } = await engine.dispatchRpc('add-project', {
    name: 'ui-auto-proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node check.mjs',
    autoMergeAfterReview: true,
    requireHumanForDeploy: true,
    requireUiConfirm: true,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  const { topic } = await engine.dispatchRpc('create-topic', { title: 'UI 确认闭环', projectId: project.id })

  // Case A: UI diff triggers auto delivery card on build_completed; confirming UI launches real independent review -> APPROVED -> auto-merge + summary card!
  const { todo: uiTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '横幅组件 UI 升级',
    kind: 'code',
  })
  await engine.orchestrator.startBuild({ todoId: uiTodo.id })
  await waitUntil(() => engine.db.getTodo(uiTodo.id)?.phase === 'review', { label: 'UI build settles into review' })

  const openAfterBuild = engine.db.listCards({ todoId: uiTodo.id, kind: 'delivery' }).cards
  assert.equal(openAfterBuild.length, 1, 'UI code card automatically synthesizes 1 pending delivery card on review entry')
  const dlvCard1 = openAfterBuild[0]
  assert.equal(dlvCard1.status, 'open')
  assert.equal(dlvCard1.facts.deliveryState.hasUiChanges, true)
  assert.equal(dlvCard1.facts.deliveryState.uiConfirmPending, true)
  assert.ok(dlvCard1.facts.deliveryState.reasons.includes('ui_confirmation'))
  assert.deepEqual(dlvCard1.actions.map(a => a.id), ['confirm_ui', 'request_changes'])
  assert.equal(dlvCard1.facts.testGate.executed, true)
  assert.equal(dlvCard1.facts.testGate.exitCode, 0)
  assert.ok(cardEvents.some(e => e.type === 'core.card.created' && e.cardId === dlvCard1.id))

  // Adding a report document with before/after screenshots refreshes the delivery card with paired before_after evidence & rotates offerId!
  const beforeAtt = seedImageAttachment(engine.db, dataDir, 'att-uibef01', 'banner-before.png', makeTinyPng(180, 180, 190))
  const afterAtt = seedImageAttachment(engine.db, dataDir, 'att-uiaft01', 'banner-after.png', makeTinyPng(20, 130, 110))
  await rpcPost(baseUrl, 'save-document', {
    projectId: project.id,
    topicId: topic.id,
    todoId: uiTodo.id,
    title: '横幅渲染截图报告',
    kind: 'report',
    content: `![before](/api/attachments/${beforeAtt.id})\n![after](/api/attachments/${afterAtt.id})`,
  })
  const revisedDlv = engine.db.getCard(dlvCard1.id)
  assert.equal(revisedDlv.lifecycleId, dlvCard1.lifecycleId, 'same lifecycleId preserved on revision')
  assert.notEqual(revisedDlv.offerId, dlvCard1.offerId, 'adding visual evidence rotates offer_id')
  assert.equal(revisedDlv.evidence.length, 1)
  assert.equal(revisedDlv.evidence[0].kind, 'before_after')
  assert.equal(revisedDlv.evidence[0].before.attachmentId, beforeAtt.id)
  assert.equal(revisedDlv.evidence[0].after.attachmentId, afterAtt.id)

  // Stale offerId MUST be rejected with 409 CARD_STALE_OFFER and MUST NOT launch review!
  const staleRes = await rpcPost(baseUrl, 'resolve-card', {
    cardId: dlvCard1.id,
    offerId: dlvCard1.offerId,
    action: 'confirm_ui',
  })
  assert.equal(staleRes.status, 409)
  assert.equal(staleRes.body.code, ERROR_CODES.CARD_STALE_OFFER)
  assert.equal(reviewCount, 0, 'stale confirm_ui must not trigger review')
  assert.equal(engine.db.getTodo(uiTodo.id).uiConfirmedAt, 0)

  // Non-user privilege escalation MUST fail closed with 403 CARD_FORBIDDEN!
  await assert.rejects(
    () => engine.orchestrator.resolveCard({ cardId: revisedDlv.id, offerId: revisedDlv.offerId, action: 'confirm_ui', caller: 'chief' }),
    err => err?.code === ERROR_CODES.CARD_FORBIDDEN && err?.status === 403,
  )

  // Test gate skipped MUST block confirm_ui (gate redline never bypassed)!
  const curBeforeGateCheck = engine.db.getTodo(uiTodo.id)
  const savedGate = curBeforeGateCheck.testGate
  engine.db.updateTodo(uiTodo.id, { testGate: { ...savedGate, executed: false, summary: 'Skipped' } })
  const skippedDrift = await rpcPost(baseUrl, 'resolve-card', {
    cardId: revisedDlv.id,
    offerId: revisedDlv.offerId,
    action: 'confirm_ui',
  })
  assert.equal(skippedDrift.status, 409, 'drifted testGate rejects old offerId first')
  const refreshedAfterSkip = engine.db.getCard(revisedDlv.id)
  const blockedSkip = await rpcPost(baseUrl, 'resolve-card', {
    cardId: refreshedAfterSkip.id,
    offerId: refreshedAfterSkip.offerId,
    action: 'confirm_ui',
  })
  assert.equal(blockedSkip.status, 400, 'confirm_ui rejects skipped testGate even with fresh offerId')
  assert.equal(reviewCount, 0)

  // Restore passed gate and sync card so offerId matches real passed state.
  engine.db.updateTodo(uiTodo.id, { testGate: savedGate })
  await engine.orchestrator.syncTodoDeliveryCard(uiTodo.id, { trigger: 'gate_restored' })
  const readyCard = engine.db.getCard(revisedDlv.id)

  // Valid human confirm_ui -> persists uiConfirmedAt/uiConfirmedSha & triggers real independent review -> APPROVED -> autoMerge + summary note!
  const confirmRes = await rpcPost(baseUrl, 'resolve-card', {
    cardId: readyCard.id,
    offerId: readyCard.offerId,
    action: 'confirm_ui',
    note: '视觉间距与配色确认 OK',
  })
  assert.equal(confirmRes.status, 200, JSON.stringify(confirmRes.body))
  assert.equal(confirmRes.body.result.card.status, 'resolved')
  assert.equal(confirmRes.body.result.resolution.action, 'confirm_ui')
  assert.equal(confirmRes.body.result.resolution.reviewLaunched, true)

  await waitUntil(() => engine.db.getTodo(uiTodo.id)?.phase === 'done', { label: 'UI-confirmed card auto-merges after APPROVED review' })
  const doneUiTodo = engine.db.getTodo(uiTodo.id)
  assert.ok(doneUiTodo.uiConfirmedAt > 0)
  assert.ok(doneUiTodo.uiConfirmedSha)
  assert.ok(doneUiTodo.mergeCommitSha, 'auto-merged after UI confirmation + APPROVED review')
  assert.equal(reviewCount, 1)

  const summaryNotes = engine.db.listCards({ todoId: uiTodo.id, kind: 'note', includeClosed: true }).cards
  assert.equal(summaryNotes.length, 1, 'auto-merged card receives a read-only summary note')
  assert.equal(summaryNotes[0].facts.todo.mergeCommitSha, doneUiTodo.mergeCommitSha)

  // Case B: Unconfirmed UI card reviewed APPROVED on an autoMergeAfterReview=true project MUST NOT auto-merge silently!
  const { todo: uiUnconfirmed } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '未确认 UI 不得静默自动合入',
    kind: 'code',
  })
  await engine.orchestrator.startBuild({ todoId: uiUnconfirmed.id })
  await waitUntil(() => engine.db.getTodo(uiUnconfirmed.id)?.phase === 'review', { label: 'unconfirmed UI card enters review' })

  await engine.orchestrator.runIndependentReview({ todoId: uiUnconfirmed.id, caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(uiUnconfirmed.id)?.review?.verdict === 'APPROVED', { label: 'unconfirmed UI card review APPROVED' })
  const parkedUnconfirmed = engine.db.getTodo(uiUnconfirmed.id)
  assert.equal(parkedUnconfirmed.phase, 'review', 'unconfirmed UI card must stay in review and NEVER silently auto-merge')
  assert.equal(parkedUnconfirmed.mergeCommitSha, '')
  const parkedCard = engine.db.findActiveCard({ todoId: uiUnconfirmed.id, kind: 'delivery' })
  assert.ok(parkedCard, 'delivery card stays open on deck awaiting human UI sign-off + merge')
  assert.equal(parkedCard.facts.review.approved, true)
  assert.equal(parkedCard.facts.deliveryState.uiConfirmPending, true)
  assert.deepEqual(parkedCard.actions.map(a => a.id), ['approve_merge', 'request_changes'])

  // Human approves merge on the delivery card -> merges cleanly and records uiConfirmedAt!
  const mergeAfterUi = await rpcPost(baseUrl, 'resolve-card', {
    cardId: parkedCard.id,
    offerId: parkedCard.offerId,
    action: 'approve_merge',
    note: '审图无误，确认合入',
  })
  assert.equal(mergeAfterUi.status, 200, JSON.stringify(mergeAfterUi.body))
  assert.equal(engine.db.getTodo(uiUnconfirmed.id).phase, 'done')
  assert.ok(engine.db.getTodo(uiUnconfirmed.id).mergeCommitSha)
  assert.ok(engine.db.getTodo(uiUnconfirmed.id).uiConfirmedAt > 0)
})

test('#255-2 手动合入（关闭 autoMergeAfterReview + confirmUnreviewedMerge）自动入栈、漂移拦截与真实合入', async t => {
  const { root } = tempDir(t, 'ic-k255-manual-merge-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)

  let engine
  let runtime
  const adapter = createScriptedAdapter(async ({ meta }) => {
    if (meta.title?.startsWith('Build #')) {
      writeFileSync(join(meta.cwd, 'src', 'service.mjs'), `export const version = ${Date.now()}\n`)
      return '纯后端改动完成'
    }
    if (meta.title?.startsWith('Review #')) {
      return '纯后端审查通过。\nVERDICT: APPROVED'
    }
    return '收到'
  }, () => runtime)
  runtime = createSessionRuntime({
    dataDir,
    adapter,
    log: quiet,
    emitPluginEvent: (type, data) => { void engine?.handleRuntimeEvent({ type, data }) },
  })
  engine = createCoreEngine({ dataDir, workspaceDir: root, runtime, log: quiet })
  const web = createStandaloneServer({ core: engine, runtime, log: quiet })
  t.after(async () => {
    await web.close()
    await engine.dispose()
    runtime.close()
  })
  const { port } = await web.listen(0)
  const baseUrl = `http://127.0.0.1:${port}`

  const { project } = await engine.dispatchRpc('add-project', {
    name: 'manual-proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node check.mjs',
    autoMergeAfterReview: false,
    requireHumanForDeploy: true,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '手动合入测试', projectId: project.id })

  // 1) autoMergeAfterReview=false -> APPROVED auto-synthesizes manual-merge delivery card!
  const { todo: manualTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '后端服务手动合入',
    kind: 'code',
  })
  await engine.orchestrator.startBuild({ todoId: manualTodo.id })
  await waitUntil(() => engine.db.getTodo(manualTodo.id)?.phase === 'review', { label: 'manual build finishes' })
  // Pure backend card before review should NOT spam a premature UI delivery card.
  assert.equal(engine.db.listCards({ todoId: manualTodo.id, kind: 'delivery' }).cards.length, 0)

  await engine.orchestrator.runIndependentReview({ todoId: manualTodo.id, caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(manualTodo.id)?.review?.verdict === 'APPROVED', { label: 'manual review approved' })
  const dlv = engine.db.findActiveCard({ todoId: manualTodo.id, kind: 'delivery' })
  assert.ok(dlv, 'APPROVED review with autoMergeAfterReview=false auto-synthesizes manual-merge delivery card')
  assert.ok(dlv.facts.deliveryState.reasons.includes('manual_merge'))
  assert.equal(dlv.facts.deliveryState.readyToMerge, true)
  assert.deepEqual(dlv.actions.map(a => a.id), ['approve_merge', 'request_changes'])

  // Dirty worktree after card offer -> stale offer 409 rejects merge and rotates offerId!
  const wtPath = engine.db.getTodo(manualTodo.id).worktreePath
  writeFileSync(join(wtPath, 'src', 'service.mjs'), 'export const version = 999999 // dirty!\n')
  const driftedMerge = await rpcPost(baseUrl, 'resolve-card', {
    cardId: dlv.id,
    offerId: dlv.offerId,
    action: 'approve_merge',
  })
  assert.equal(driftedMerge.status, 409)
  assert.equal(driftedMerge.body.code, ERROR_CODES.CARD_STALE_OFFER)
  assert.equal(engine.db.getTodo(manualTodo.id).phase, 'review')

  // Clean worktree back to reviewed commit, refresh card, and approve merge -> real merge to main!
  await gitExec(['checkout', '--', 'src/service.mjs'], { cwd: wtPath })
  await engine.orchestrator.syncTodoDeliveryCard(manualTodo.id, { trigger: 'cleaned' })
  const freshDlv = engine.db.getCard(dlv.id)
  const mergedRes = await rpcPost(baseUrl, 'resolve-card', {
    cardId: freshDlv.id,
    offerId: freshDlv.offerId,
    action: 'approve_merge',
    note: '核验无误合入主干',
  })
  assert.equal(mergedRes.status, 200, JSON.stringify(mergedRes.body))
  assert.equal(mergedRes.body.result.card.status, 'resolved')
  const doneManual = engine.db.getTodo(manualTodo.id)
  assert.equal(doneManual.phase, 'done')
  assert.ok(doneManual.mergeCommitSha)

  // 2) confirmUnreviewedMerge path: first user merge attempt on unreviewed code card synthesizes unreviewed_merge delivery card!
  const { todo: unrevTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '未审合入二次确认卡',
    kind: 'code',
  })
  await engine.orchestrator.startBuild({ todoId: unrevTodo.id })
  await waitUntil(() => engine.db.getTodo(unrevTodo.id)?.phase === 'review', { label: 'unreviewed build finishes' })

  await assert.rejects(
    () => engine.orchestrator.mergeBuild({ todoId: unrevTodo.id, caller: 'user', confirmUnreviewed: false }),
    /confirmUnreviewed/,
  )
  const unrevCard = engine.db.findActiveCard({ todoId: unrevTodo.id, kind: 'delivery' })
  assert.ok(unrevCard, 'confirmUnreviewedMerge automatically synthesizes unreviewed_merge delivery card')
  assert.equal(unrevCard.facts.deliveryState.unreviewedMergePending, true)
  assert.ok(unrevCard.facts.deliveryState.reasons.includes('unreviewed_merge'))

  // Chief still cannot bypass unreviewed merge!
  await assert.rejects(
    () => engine.orchestrator.mergeBuild({ todoId: unrevTodo.id, caller: 'chief', confirmUnreviewed: true }),
    /confirmUnreviewedMerge/,
  )

  // Human explicitly confirms via delivery card with current offerId -> succeeds!
  const confirmUnrev = await rpcPost(baseUrl, 'resolve-card', {
    cardId: unrevCard.id,
    offerId: unrevCard.offerId,
    action: 'approve_merge',
    confirmUnreviewed: true,
    note: '紧急热修人工确认未审合入',
  })
  assert.equal(confirmUnrev.status, 200, JSON.stringify(confirmUnrev.body))
  assert.equal(engine.db.getTodo(unrevTodo.id).phase, 'done')
  assert.ok(engine.db.getTodo(unrevTodo.id).mergeCommitSha)
})

test('#255-3 部署红线（deploy 卡）自动入栈、禁止绕过红线与放行后流转 + 旧入口自动收敛', async t => {
  const { root } = tempDir(t, 'ic-k255-deploy-redline-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)

  const engine = createCoreEngine({ dataDir, workspaceDir: root, runtime: null, log: quiet })
  const web = createStandaloneServer({ core: engine, runtime: null, log: quiet })
  t.after(async () => {
    await web.close()
    await engine.dispose()
  })
  const { port } = await web.listen(0)
  const baseUrl = `http://127.0.0.1:${port}`

  const { project } = await engine.dispatchRpc('add-project', {
    name: 'deploy-proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    autoMergeAfterReview: true,
    requireHumanForDeploy: true,
  })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '部署红线测试', projectId: project.id })

  const { todo: depTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '发布生产服务',
    kind: 'deploy',
  })
  const depCard = engine.db.findActiveCard({ todoId: depTodo.id, kind: 'delivery' })
  assert.ok(depCard, 'creating a deploy card with requireHumanForDeploy=true auto-synthesizes a deploy delivery card')
  assert.equal(depCard.facts.deliveryState.deployPending, true)
  assert.ok(depCard.facts.deliveryState.reasons.includes('deploy_redline'))
  assert.deepEqual(depCard.actions.map(a => a.id), ['approve_deploy'])

  // Attempt to bypass deploy redline via approve_merge / complete / confirm_ui MUST fail closed with 403 CARD_FORBIDDEN!
  for (const bypassAction of ['approve_merge', 'complete', 'confirm_ui']) {
    const bypassRes = await rpcPost(baseUrl, 'resolve-card', {
      cardId: depCard.id,
      offerId: depCard.offerId,
      action: bypassAction,
      force: true,
    })
    assert.equal(bypassRes.status, 403, `${bypassAction} must be blocked by deploy redline`)
    assert.equal(bypassRes.body.code, ERROR_CODES.CARD_FORBIDDEN)
    assert.equal(engine.db.getTodo(depTodo.id).deployApprovedAt, 0)
  }

  // Human approves deploy redline via delivery card -> sets deployApprovedAt & resolves card!
  const approveRes = await rpcPost(baseUrl, 'resolve-card', {
    cardId: depCard.id,
    offerId: depCard.offerId,
    action: 'approve_deploy',
    note: '窗口期已确认，准予部署',
  })
  assert.equal(approveRes.status, 200, JSON.stringify(approveRes.body))
  assert.equal(approveRes.body.result.card.status, 'resolved')
  assert.ok(engine.db.getTodo(depTodo.id).deployApprovedAt > 0)

  // #350 The direct approve_deploy is refused while the card is open and names it; approving without the page settles it.
  const { todo: depTodo2 } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '旧入口放行部署同步收敛测试',
    kind: 'deploy',
  })
  const depCard2 = engine.db.findActiveCard({ todoId: depTodo2.id, kind: 'delivery' })
  assert.ok(depCard2)
  const legacyRes = await rpcPost(baseUrl, 'todo-action', { todoId: depTodo2.id, action: 'approve_deploy', note: '旧入口放行' })
  assert.equal(legacyRes.status, 409)
  assert.equal(legacyRes.body.code, ERROR_CODES.CARD_GATE_PENDING)
  assert.equal(legacyRes.body.cardId, depCard2.id)
  assert.equal(engine.db.getTodo(depTodo2.id).deployApprovedAt, 0)
  assert.equal(engine.db.getCard(depCard2.id).status, 'open')
  await engine.orchestrator.approveDeploy({ todoId: depTodo2.id, note: '内核放行' })
  assert.equal(engine.db.getCard(depCard2.id).status, 'resolved', 'approveDeploy converges the open delivery card')
})

test('#255-4 自动合入纯后端卡无打扰自动合入 + 只读结果摘要卡（不阻断）+ 重启恢复', async t => {
  const { root } = tempDir(t, 'ic-k255-automerge-restart-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)

  let engine
  let runtime
  const adapter = createScriptedAdapter(async ({ meta }) => {
    if (meta.title?.startsWith('Build #')) {
      writeFileSync(join(meta.cwd, 'src', 'service.mjs'), 'export const version = 2\nexport const backendOnly = true\n')
      return '纯后端重构完成'
    }
    if (meta.title?.startsWith('Review #')) {
      return '后端逻辑严谨，零问题。\nVERDICT: APPROVED'
    }
    return '收到'
  }, () => runtime)
  runtime = createSessionRuntime({
    dataDir,
    adapter,
    log: quiet,
    emitPluginEvent: (type, data) => { void engine?.handleRuntimeEvent({ type, data }) },
  })
  engine = createCoreEngine({ dataDir, workspaceDir: root, runtime, log: quiet })

  const { project } = await engine.dispatchRpc('add-project', {
    name: 'backend-auto-proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node check.mjs',
    autoMergeAfterReview: true,
    requireHumanForDeploy: true,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '纯后端自动合入', projectId: project.id })
  const { todo: backendTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '纯后端逻辑优化',
    kind: 'code',
  })

  await engine.orchestrator.startBuild({ todoId: backendTodo.id })
  await waitUntil(() => engine.db.getTodo(backendTodo.id)?.phase === 'review', { label: 'backend build settles' })
  // Pure backend card has NO blocking delivery card before review!
  assert.equal(engine.db.listCards({ todoId: backendTodo.id, includeClosed: true }).cards.length, 0)

  await engine.orchestrator.runIndependentReview({ todoId: backendTodo.id, caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(backendTodo.id)?.phase === 'done', { label: 'backend card auto-merges cleanly' })

  const doneTodo = engine.db.getTodo(backendTodo.id)
  assert.ok(doneTodo.mergeCommitSha)
  const allCards = engine.db.listCards({ todoId: backendTodo.id, includeClosed: true }).cards
  assert.equal(allCards.length, 1, 'auto-merged backend card produces exactly 1 read-only summary card')
  const summaryCard = allCards[0]
  assert.equal(summaryCard.kind, 'note')
  assert.equal(summaryCard.status, 'open')
  assert.equal(isReadOnlySummaryCard(summaryCard), true)
  assert.deepEqual(summaryCard.actions.map(a => a.id), ['acknowledge'])
  assert.equal(summaryCard.facts.todo.mergeCommitSha, doneTodo.mergeCommitSha)
  assert.equal(summaryCard.facts.testGate.passed, true)
  assert.equal(summaryCard.facts.review.approved, true)
  assert.ok(summaryCard.facts.diff.nonGeneratedFiles >= 1)
  assert.match(summaryCard.body, new RegExp(doneTodo.mergeCommitSha.slice(0, 8)))

  // Simulate full kernel restart: dispose & reopen on same dataDir -> summary card & observations survive intact!
  await engine.dispose()
  runtime.close()

  const restarted = createCoreEngine({ dataDir, workspaceDir: root, runtime: null, log: quiet })
  t.after(async () => { await restarted.dispose() })
  const recovered = restarted.db.getCard(summaryCard.id)
  assert.ok(recovered, 'card persists across kernel restart')
  assert.equal(recovered.offerId, summaryCard.offerId)
  assert.equal(recovered.facts.todo.mergeCommitSha, doneTodo.mergeCommitSha)
  assert.equal(restarted.db.listCardObservations(summaryCard.id).length, 1)

  // Acknowledge summary card -> transitions to resolved!
  const ackRes = await restarted.orchestrator.resolveCard({
    cardId: recovered.id,
    offerId: recovered.offerId,
    action: 'acknowledge',
    caller: 'user',
  })
  assert.equal(ackRes.card.status, 'resolved')
})

test('#255-5 Plan 卡自动入栈 + 一键 Critique（独立审查官隔离上下文 + 无引擎模板降级 + 陈旧/越权拒绝）且不破坏 confirm_plan', async t => {
  const { root } = tempDir(t, 'ic-k255-plan-critique-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)
  const critiquePromptsSeen = []
  let executedAfterConfirm = false

  let engine
  let runtime
  const adapter = createScriptedAdapter(async ({ meta, text }) => {
    if (meta.title?.startsWith('Plan Critique #')) {
      critiquePromptsSeen.push(text)
      return '建议补充后再执行。\n1. 边界检查：请在回滚路径补齐事务保护。\n2. 测试建议：增加并发锁单测。'
    }
    if (meta.title?.startsWith('Build #')) {
      if (text.includes('方案已确认')) {
        executedAfterConfirm = true
        writeFileSync(join(meta.cwd, 'src', 'service.mjs'), 'export const version = 100\n')
        return '已按确认方案完成实施'
      }
      return '### 实施方案\n1. 修改 `src/service.mjs` 新增版本号常量。\n2. 跑通 `node check.mjs` 门禁。'
    }
    return '收到'
  }, () => runtime)
  runtime = createSessionRuntime({
    dataDir,
    adapter,
    log: quiet,
    emitPluginEvent: (type, data) => { void engine?.handleRuntimeEvent({ type, data }) },
  })
  engine = createCoreEngine({ dataDir, workspaceDir: root, runtime, log: quiet })
  const web = createStandaloneServer({ core: engine, runtime, log: quiet })
  t.after(async () => {
    await web.close()
    await engine.dispose()
    runtime.close()
  })
  const { port } = await web.listen(0)
  const baseUrl = `http://127.0.0.1:${port}`

  const { project } = await engine.dispatchRpc('add-project', {
    name: 'plan-proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node check.mjs',
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  const { topic } = await engine.dispatchRpc('create-topic', { title: 'Plan 方案评审', projectId: project.id })
  const { todo: planTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '状态机升级方案',
    spec: '必须保证回滚原子性与零数据丢失',
    kind: 'code',
    withPlan: true,
  })
  // Seed a noisy builder chat message to verify Plan Critique stays isolated from builder chat history!
  engine.db.appendTodoChat(planTodo.id, { role: 'assistant', text: 'SECRET_BUILDER_CHAT_NOISE_XYZ' })

  await engine.orchestrator.startBuild({ todoId: planTodo.id, withPlan: true })
  await waitUntil(() => engine.db.getTodo(planTodo.id)?.phase === 'confirm', { label: 'plan ready parks in confirm' })

  const planCard = engine.db.findActiveCard({ todoId: planTodo.id, kind: 'plan' })
  assert.ok(planCard, 'PLAN_READY automatically synthesizes a plan card on the deck')
  assert.match(planCard.body, /实施方案/)
  assert.deepEqual(planCard.actions.map(a => a.id), ['confirm_plan', 'request_changes'])

  // Non-user privilege check on critiqueCard
  await assert.rejects(
    () => engine.orchestrator.critiqueCard({ cardId: planCard.id, offerId: planCard.offerId, caller: 'chief' }),
    err => err?.code === ERROR_CODES.CARD_FORBIDDEN && err?.status === 403,
  )

  // Stale offerId check on critique-card RPC
  const staleCritique = await rpcPost(baseUrl, 'critique-card', {
    cardId: planCard.id,
    offerId: 'ofr-stale-invalid',
  })
  assert.equal(staleCritique.status, 409)
  assert.equal(staleCritique.body.code, ERROR_CODES.CARD_STALE_OFFER)

  // Valid Critique click -> launches read-only independent reviewer, isolates builder chat, revises plan card & posts thread reply!
  const beforeSessionId = engine.db.getTodo(planTodo.id).sessionId
  const critiqueRes = await rpcPost(baseUrl, 'critique-card', {
    cardId: planCard.id,
    offerId: planCard.offerId,
    focus: '重点看回滚与并发锁风险',
  })
  assert.equal(critiqueRes.status, 200, JSON.stringify(critiqueRes.body))
  assert.equal(critiqueRes.body.result.mode, 'reviewer')
  assert.equal(engine.db.getTodo(planTodo.id).phase, 'confirm', 'Critique keeps todo in confirm')
  assert.equal(engine.db.getTodo(planTodo.id).sessionId, beforeSessionId, 'Critique preserves original planner sessionId')

  await waitUntil(() => engine.db.getCard(planCard.id)?.revision >= 2, { label: 'Critique revises plan card with findings' })
  assert.equal(critiquePromptsSeen.length, 1)
  assert.match(critiquePromptsSeen[0], /必须保证回滚原子性与零数据丢失/)
  assert.match(critiquePromptsSeen[0], /重点看回滚与并发锁风险/)
  assert.equal(critiquePromptsSeen[0].includes('SECRET_BUILDER_CHAT_NOISE_XYZ'), false, 'Critique must not leak planner chat history')

  const revisedPlan = engine.db.getCard(planCard.id)
  assert.notEqual(revisedPlan.offerId, planCard.offerId)
  assert.match(revisedPlan.body, /独立方案批判（Critique）/)
  assert.match(revisedPlan.body, /回滚路径补齐事务保护/)
  const obsKinds = engine.db.listCardObservations(planCard.id).map(o => o.eventKind)
  assert.ok(obsKinds.includes('critique_requested'))
  assert.ok(obsKinds.includes('critique_completed'))
  const topicMsgs = engine.db.listTopicMessages(topic.id, { limit: 30 }).messages
  assert.ok(topicMsgs.some(m => m.meta?.cardId === planCard.id && m.meta?.cardCritique === true && m.role === 'assistant'))

  // Execute existing confirm_plan flow with latest offerId -> seamlessly resumes original planner session!
  const confirmRes = await rpcPost(baseUrl, 'resolve-card', {
    cardId: revisedPlan.id,
    offerId: revisedPlan.offerId,
    action: 'confirm_plan',
    note: '按批判建议补上回滚保护后执行',
  })
  assert.equal(confirmRes.status, 200, JSON.stringify(confirmRes.body))
  assert.equal(confirmRes.body.result.card.status, 'resolved')
  await waitUntil(() => engine.db.getTodo(planTodo.id)?.phase === 'review', { label: 'confirmed plan executes to review' })
  assert.equal(executedAfterConfirm, true, 'confirm_plan cleanly resumed original execute-plan flow')

  // Fallback check: --no-engine mode still persists default Critique template into topic thread!
  const enginelessDir = join(root, 'data-no-engine')
  const noEngine = createCoreEngine({ dataDir: enginelessDir, workspaceDir: root, runtime: null, log: quiet })
  t.after(async () => { await noEngine.dispose() })
  const { project: p2 } = await noEngine.dispatchRpc('add-project', { name: 'noeng', repoPath: repoDir })
  const { topic: t2 } = await noEngine.dispatchRpc('create-topic', { title: '无引擎批判', projectId: p2.id })
  const { todo: td2 } = await noEngine.orchestrator.createTodo({ projectId: p2.id, topicId: t2.id, title: '降级方案卡', kind: 'code', withPlan: true })
  noEngine.db.updateTodo(td2.id, { phase: 'confirm', plan: { text: '1. 步骤一\n2. 步骤二', proposedAt: Date.now() } })
  const { card: c2 } = await noEngine.orchestrator.syncTodoPlanCard(td2.id)
  const fbRes = await noEngine.orchestrator.critiqueCard({ cardId: c2.id, offerId: c2.offerId, caller: 'user' })
  assert.equal(fbRes.ok, true)
  assert.equal(fbRes.mode, 'template')
  assert.ok(noEngine.db.listTopicMessages(t2.id, { limit: 10 }).messages.some(m => m.meta?.cardId === c2.id && m.meta?.cardCritique === true))
})

test('#255-6 纯逻辑与前端卡片叠守卫：UI 路径检测、Before/After 自动配对、部署阻断、只读摘要卡、顶栏去重', () => {
  // UI diff path detection ignores backend, generated bundles/lockfiles, and test files
  assert.equal(hasUiDiffChanges([
    { path: 'src/core/orchestrator.mjs', additions: 10, deletions: 2 },
    { path: 'package-lock.json', additions: 500, deletions: 100, generated: true },
    { path: 'web/dist/app.css', additions: 300, deletions: 50, generated: true },
    { path: 'assets/theme.min.css', additions: 200, deletions: 0 },
    { path: 'test/k255-render.test.mjs', additions: 50, deletions: 0 },
  ]), false)
  assert.deepEqual(extractUiChangedPaths([
    { path: 'src/core/cards.mjs' },
    { path: 'frontend/src/components/CardDeckStage.jsx' },
    { path: 'frontend/src/styles/app.css' },
    { path: 'frontend/src/components/Card.test.jsx' },
  ]), ['frontend/src/components/CardDeckStage.jsx', 'frontend/src/styles/app.css'])

  // Before/After pairing from host-verified images
  const pairs = pairBeforeAfterImages([
    { kind: 'attachment', attachmentId: 'att-b1', originalName: 'stage-before.png' },
    { kind: 'attachment', attachmentId: 'att-a1', originalName: 'stage-after.png' },
    { kind: 'attachment', attachmentId: 'att-misc', originalName: 'diagram.png' },
  ])
  assert.equal(pairs.length, 1)
  assert.equal(pairs[0].before.attachmentId, 'att-b1')
  assert.equal(pairs[0].after.attachmentId, 'att-a1')

  // Frontend resolveCardActionButtons blocks approve_merge / complete / confirm_ui while deployPending=true
  const deployBlockedCard = {
    id: 'c-dep',
    kind: 'delivery',
    status: 'open',
    actions: [{ id: 'approve_deploy' }, { id: 'approve_merge' }],
    facts: {
      deliveryState: { deployPending: true, requiresMerge: true, readyToMerge: false },
      testGate: { configured: true, executed: true, passed: true, exitCode: 0 },
      review: { approved: false },
    },
  }
  const depBtns = resolveCardActionButtons(deployBlockedCard)
  assert.equal(depBtns.find(b => b.id === 'approve_deploy').blocked, false)
  assert.equal(depBtns.find(b => b.id === 'approve_merge').blocked, true)
  assert.equal(depBtns.find(b => b.id === 'approve_merge').confirmUnreviewed, false, 'deployPending never turns into unreviewed bypass')

  // confirm_ui blocked when testGate is skipped
  const uiSkippedCard = {
    id: 'c-ui',
    kind: 'delivery',
    status: 'open',
    actions: [{ id: 'confirm_ui' }, { id: 'request_changes' }],
    facts: {
      deliveryState: { uiConfirmPending: true, requiresMerge: true },
      testGate: { configured: true, executed: false, passed: false, exitCode: null },
    },
  }
  const uiBtns = resolveCardActionButtons(uiSkippedCard)
  assert.equal(uiBtns.find(b => b.id === 'confirm_ui').blocked, true)
  assert.equal(uiBtns.find(b => b.id === 'request_changes').blocked, false)

  // Read-only summary note identification & summarizeHostFacts mapping
  const summaryNote = {
    id: 'c-sum',
    kind: 'note',
    status: 'open',
    facts: {
      todo: { mergeCommitSha: 'abcdef1234567890' },
      deliveryState: { reasons: ['completed'], uiConfirmed: true, uiConfirmPending: false },
      testGate: { configured: true, executed: true, exitCode: 0, durationMs: 1200 },
      review: { present: true, approved: true, verdict: 'APPROVED', reviewSha: 'abcdef1234567890' },
      diff: { files: 2, additions: 20, deletions: 4, nonGeneratedFiles: 2, nonGeneratedAdditions: 20, nonGeneratedDeletions: 4 },
    },
  }
  assert.equal(isReadOnlySummaryCard(summaryNote), true)
  const sumFacts = summarizeHostFacts(summaryNote)
  assert.equal(sumFacts.todo.mergeCommitSha, 'abcdef1234567890')
  assert.equal(sumFacts.deliveryState.uiConfirmed, true)

  // #346 Every open delivery card counts as pending; the auto-merge summary note does not.
  const cards = [
    { id: 'cd-1', kind: 'delivery', status: 'open', todoId: 'td-dep' },
    { id: 'cd-2', kind: 'delivery', status: 'open', todoId: 'td-ui' },
    { id: 'cd-3', kind: 'note', status: 'open', todoId: 'td-done' },
  ]
  assert.deepEqual(listPendingCards(cards).map(c => c.id).sort(), ['cd-1', 'cd-2'])
})
