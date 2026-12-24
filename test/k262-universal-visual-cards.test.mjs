// @tier integration @area cards files
// #262 Unit & Kernel Integration Verification:
// - Default non-blocking workflow (`requireUiConfirm=false` default):
//     * Non-UI card with worktree evidence screenshots/flowcharts: uiConfirmPending=false, no blocking card, auto-merges, visual evidence mounted on read-only summary card
//     * UI card editing frontend JSX/CSS + worktree screenshots: uiConfirmPending=false, no blocking card, auto-merges, visual evidence mounted on read-only summary card
// - Explicit opt-in project policy (`requireUiConfirm=true`):
//     * Non-UI card with evidence images STILL never triggers uiConfirmPending
//     * UI source edits trigger uiConfirmPending and block auto-merge until human confirms UI
//     * Rework touching ONLY non-UI files preserves uiConfirmedSha without duplicate UI confirmation (while keeping dirty/gate/review safety valves)
//     * Rework touching UI files invalidates uiConfirmed and requires re-confirmation
//     * Chief `configure_project` cannot toggle `require_ui_confirm` (human-only policy switch)
// - Universal visual evidence across ALL pending-decision card kinds:
//     * `plan` cards auto-mount worktree/document/plan-text diagrams & refresh on save_document
//     * `decision` cards (todo-bound `ask_user` & topic-bound `ask_user` with doc refs & `create_card`) auto-mount worktree/doc diagrams + before/after pairs
//     * `deploy` redline, manual merge, and `confirmUnreviewedMerge` still block and display visual evidence
//     * Backend `buildAutoVisualEvidence` & `mergeAutoVisualEvidence` pair standalone before/after images across all card kinds; baseline `collectCardEvidence` consumes them cleanly
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  buildAutoVisualEvidence,
  buildRepoAssetUrl,
  createCoreEngine,
  gitExec,
  mergeAutoVisualEvidence,
  normalizeCardInput,
} from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createDeferredGate, waitUntil } from './helpers/deterministic.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import {
  collectCardEvidence,
  isReadOnlySummaryCard,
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
    scope: 'document',
  })
}

async function initTempGitRepo(baseDir, name = 'repo') {
  const repoDir = join(baseDir, name)
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  mkdirSync(join(repoDir, 'frontend', 'src', 'components'), { recursive: true })
  mkdirSync(join(repoDir, 'docs'), { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'ci@example.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Test CI'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'src', 'service.mjs'), 'export const version = 1\n')
  writeFileSync(join(repoDir, 'frontend', 'src', 'components', 'DeskCard.jsx'), 'export default function DeskCard() { return "v1" }\n')
  writeFileSync(join(repoDir, 'docs', 'topic-arch.png'), makeTinyPng(42, 112, 198))
  writeFileSync(join(repoDir, 'check.mjs'), 'process.exit(0)\n')
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'init repo'], { cwd: repoDir })
  return repoDir
}

function createScriptedAdapter(onPrompt, getRuntime = () => null) {
  const listeners = new Set()
  const sessions = new Map()
  return {
    onUpdate(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async createSession({ sessionId, cwd }) {
      sessions.set(sessionId, { sessionId, cwd })
      return { sessionId }
    },
    async prompt(sessionId, text) {
      const rt = getRuntime()
      const rtSession = rt?.getSession?.(sessionId) || null
      const stored = sessions.get(sessionId) || { sessionId, cwd: '' }
      const meta = {
        ...stored,
        cwd: stored.cwd || rtSession?.cwd || '',
        title: rtSession?.title || '',
      }
      const reply = await onPrompt({ sessionId, text: String(text || ''), meta })
      if (reply !== undefined) {
        for (const fn of listeners) fn({ sessionId, type: 'text.delta', text: String(reply) })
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

test('#262-1 默认不阻断：非 UI 卡带流程图/截图、以及改 UI 源码卡均不触发 uiConfirmPending，审查 APPROVED 后自动合入且只读摘要卡展示图形证据', async t => {
  const { root } = tempDir(t, 'ic-k262-default-nonblock-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)
  const beforePng = makeTinyPng(180, 185, 192)
  const afterPng = makeTinyPng(28, 146, 118)
  const flowPng = makeTinyPng(72, 110, 212)
  const worktrees = new Map()

  let engine
  let runtime
  const adapter = createScriptedAdapter(async ({ meta }) => {
    if (meta.title?.startsWith('Build #')) {
      const num = Number(/Build #(\d+)/.exec(meta.title)?.[1] || 1)
      worktrees.set(num, meta.cwd)
      if (meta.title.includes('后端')) {
        writeFileSync(join(meta.cwd, 'src', 'service.mjs'), 'export const version = 2\nexport const pipelined = true\n')
        const evDir = join(meta.cwd, 'evidence', `k${num}-flow`)
        mkdirSync(evDir, { recursive: true })
        writeFileSync(join(evDir, '01-state-flow.png'), flowPng)
        writeFileSync(join(evDir, '02-before-latency.png'), beforePng)
        writeFileSync(join(evDir, '03-after-latency.png'), afterPng)
        return '纯后端重构完成，附状态流程图与延迟对比图。'
      }
      writeFileSync(join(meta.cwd, 'frontend', 'src', 'components', 'DeskCard.jsx'), 'export default function DeskCard() { return "v2-default" }\n')
      const evDir = join(meta.cwd, 'evidence', `k${num}-visual`)
      mkdirSync(evDir, { recursive: true })
      writeFileSync(join(evDir, '01-before-card.png'), beforePng)
      writeFileSync(join(evDir, '02-after-card.png'), afterPng)
      return '前端组件更新完成，附改前/改后真渲染截图。'
    }
    if (meta.title?.startsWith('Review #')) {
      return '只读独立审查通过。\nVERDICT: APPROVED'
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

  // Default project: requireUiConfirm is omitted (defaults to false!)
  const { project } = await engine.dispatchRpc('add-project', {
    name: 'default-open-repo',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node check.mjs',
    autoMergeAfterReview: true,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  assert.equal(project.requireUiConfirm, false, 'requireUiConfirm must default to false')

  const { topic } = await engine.dispatchRpc('create-topic', { title: '默认不阻断流转', projectId: project.id })

  // A) Non-UI backend card WITH worktree flowchart + before/after screenshots
  const { todo: backendTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '后端队列优化（带流程图）',
    kind: 'code',
  })
  await engine.orchestrator.startBuild({ todoId: backendTodo.id })
  await waitUntil(() => engine.db.getTodo(backendTodo.id)?.phase === 'review', { label: 'backend build settles' })

  const backendSnap = (await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: backendTodo.id })).body.result.snapshot
  assert.equal(backendSnap.deliveryState.hasUiChanges, false)
  assert.equal(backendSnap.deliveryState.hasVisualEvidence, true, 'visual evidence still discovered & exposed')
  assert.equal(backendSnap.deliveryState.requireUiConfirm, false)
  assert.equal(backendSnap.deliveryState.uiConfirmPending, false, 'non-UI card with evidence images must NOT trigger uiConfirmPending')
  assert.equal(backendSnap.deliveryState.reasons.includes('ui_confirmation'), false)
  assert.equal(engine.db.listCards({ todoId: backendTodo.id, kind: 'delivery' }).cards.length, 0, 'no blocking delivery card generated')

  await engine.orchestrator.runIndependentReview({ todoId: backendTodo.id, caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(backendTodo.id)?.phase === 'done', { label: 'backend card with images auto-merges cleanly' })

  const backendNotes = engine.db.listCards({ todoId: backendTodo.id, kind: 'note' }).cards
  assert.equal(backendNotes.length, 1, 'auto-merged backend card produces read-only summary note')
  assert.equal(isReadOnlySummaryCard(backendNotes[0]), true)
  assert.equal(backendNotes[0].evidence.filter(e => e.kind === 'before_after').length, 1, 'summary note mounts paired before/after images')
  assert.equal(backendNotes[0].evidence.filter(e => e.kind === 'repo_image').length, 1, 'summary note mounts standalone flowchart')

  // B) UI code card editing JSX + worktree before/after screenshots on default project (`requireUiConfirm=false`)
  const { todo: uiTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '前端组件视觉微调（默认不阻断）',
    kind: 'code',
  })
  await engine.orchestrator.startBuild({ todoId: uiTodo.id })
  await waitUntil(() => engine.db.getTodo(uiTodo.id)?.phase === 'review', { label: 'UI build settles on default project' })

  const uiSnap = (await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: uiTodo.id })).body.result.snapshot
  assert.equal(uiSnap.deliveryState.hasUiChanges, true)
  assert.equal(uiSnap.deliveryState.hasVisualEvidence, true)
  assert.equal(uiSnap.deliveryState.requireUiConfirm, false)
  assert.equal(uiSnap.deliveryState.uiConfirmPending, false, 'UI edits do NOT block by default when requireUiConfirm=false')
  assert.equal(engine.db.listCards({ todoId: uiTodo.id, kind: 'delivery' }).cards.length, 0, 'no blocking UI confirmation card generated by default')

  await engine.orchestrator.runIndependentReview({ todoId: uiTodo.id, caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(uiTodo.id)?.phase === 'done', { label: 'UI card auto-merges cleanly by default after APPROVED review' })

  const doneUiTodo = engine.db.getTodo(uiTodo.id)
  assert.ok(doneUiTodo.mergeCommitSha)
  const uiNotes = engine.db.listCards({ todoId: uiTodo.id, kind: 'note' }).cards
  assert.equal(uiNotes.length, 1)
  assert.equal(isReadOnlySummaryCard(uiNotes[0]), true)
  assert.equal(uiNotes[0].evidence.filter(e => e.kind === 'before_after').length, 1, 'read-only summary note mounts UI before/after comparison')

  // Even after worktree removal, summary note evidence remains readable via main repo fallback!
  const uiWt = worktrees.get(uiTodo.number)
  if (uiWt) rmSync(uiWt, { recursive: true, force: true })
  const enrichedSummary = (await rpcPost(baseUrl, 'get-card', { cardId: uiNotes[0].id })).body.result.card
  assert.equal(enrichedSummary.evidence[0].after.exists, true)
  const httpAfter = await fetch(`${baseUrl}${enrichedSummary.evidence[0].after.url}`)
  assert.equal(httpAfter.status, 200)
  assert.deepEqual(Buffer.from(await httpAfter.arrayBuffer()), afterPng)
})

test('#262-2 显式开启项目级 opt-in requireUiConfirm：非 UI 带图卡仍不阻断；UI 卡需确认；仅改非 UI 返工不重复要求确认，改 UI 文件必须重确认；总管不可越权关闭', async t => {
  const { root } = tempDir(t, 'ic-k262-optin-rework-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)
  const pngA = makeTinyPng(190, 190, 195)
  const pngB = makeTinyPng(24, 150, 120)
  let nonUiReworkRound = 0
  let uiReworkRound = 0

  let engine
  let runtime
  const adapter = createScriptedAdapter(async ({ meta }) => {
    if (meta.title?.startsWith('Build #')) {
      const num = Number(/Build #(\d+)/.exec(meta.title)?.[1] || 1)
      if (meta.title.includes('纯后端带图')) {
        writeFileSync(join(meta.cwd, 'src', 'service.mjs'), 'export const version = 10\n')
        const evDir = join(meta.cwd, 'evidence', `k${num}-flow`)
        mkdirSync(evDir, { recursive: true })
        writeFileSync(join(evDir, 'before-flow.png'), pngA)
        writeFileSync(join(evDir, 'after-flow.png'), pngB)
        return '后端带图完成'
      }
      if (meta.title.includes('非UI返工免重确认')) {
        nonUiReworkRound += 1
        if (nonUiReworkRound === 1) {
          writeFileSync(join(meta.cwd, 'frontend', 'src', 'components', 'DeskCard.jsx'), 'export default function DeskCard() { return "optin-v1" }\n')
          const evDir = join(meta.cwd, 'evidence', `k${num}-visual`)
          mkdirSync(evDir, { recursive: true })
          writeFileSync(join(evDir, 'before-ui.png'), pngA)
          writeFileSync(join(evDir, 'after-ui.png'), pngB)
          return '首轮 UI 改动完成'
        }
        // Round 2 rework: ONLY touches non-UI backend + evidence file!
        writeFileSync(join(meta.cwd, 'src', 'service.mjs'), `export const version = ${20 + nonUiReworkRound}\n`)
        writeFileSync(join(meta.cwd, 'evidence', `k${num}-visual`, 'extra-note.png'), pngB)
        return '次轮返工仅修改后端与补充图示，未动任何 UI 文件。'
      }
      if (meta.title.includes('改UI返工须重确认')) {
        uiReworkRound += 1
        writeFileSync(join(meta.cwd, 'frontend', 'src', 'components', 'DeskCard.jsx'), `export default function DeskCard() { return "optin-ui-r${uiReworkRound}" }\n`)
        return `UI 第 ${uiReworkRound} 轮修改完成`
      }
    }
    if (meta.title?.startsWith('Review #')) {
      if (meta.title.includes('非UI返工免重确认') && nonUiReworkRound === 1) {
        return '请补充后端版本校验。\nVERDICT: CHANGES_REQUESTED'
      }
      if (meta.title.includes('改UI返工须重确认') && uiReworkRound === 1) {
        return '请调整组件文案。\nVERDICT: CHANGES_REQUESTED'
      }
      return '审查通过。\nVERDICT: APPROVED'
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
    name: 'optin-ui-proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node check.mjs',
    autoMergeAfterReview: true,
    requireUiConfirm: true,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  assert.equal(project.requireUiConfirm, true)

  // Chief configure_project schema must NOT expose require_ui_confirm and cannot silently flip it off
  const cfgProps = engine.tools.get('configure_project').inputSchema.properties
  assert.equal(Object.hasOwn(cfgProps, 'require_ui_confirm'), false, 'configure_project must not allow Chief to alter require_ui_confirm')
  await engine.tools.get('configure_project').execute({ project_id: project.id, require_ui_confirm: false })
  assert.equal(engine.db.getProject(project.id).requireUiConfirm, true, 'requireUiConfirm remains true after MCP configure_project')

  const { topic } = await engine.dispatchRpc('create-topic', { title: 'Opt-in UI 确认与返工粒度', projectId: project.id })

  // 1) Even on requireUiConfirm=true, a pure backend card with worktree before/after screenshots does NOT block!
  const { todo: backendWithImg } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '纯后端带图任务',
    kind: 'code',
  })
  await engine.orchestrator.startBuild({ todoId: backendWithImg.id })
  await waitUntil(() => engine.db.getTodo(backendWithImg.id)?.phase === 'review', { label: 'opt-in backend card builds' })
  const bSnap = (await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: backendWithImg.id })).body.result.snapshot
  assert.equal(bSnap.deliveryState.hasVisualEvidence, true)
  assert.equal(bSnap.deliveryState.hasUiChanges, false)
  assert.equal(bSnap.deliveryState.uiConfirmPending, false, 'pure visual evidence never triggers uiConfirmPending even with requireUiConfirm=true')
  await engine.orchestrator.runIndependentReview({ todoId: backendWithImg.id, caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(backendWithImg.id)?.phase === 'done', { label: 'opt-in backend card with images auto-merges' })

  // 2) UI card: confirm UI at sha1 -> review CHANGES_REQUESTED -> rework touches ONLY non-UI files -> commits sha2 -> NO duplicate UI confirmation!
  const { todo: nonUiReworkTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '非UI返工免重确认卡',
    kind: 'code',
  })
  await engine.orchestrator.startBuild({ todoId: nonUiReworkTodo.id })
  await waitUntil(() => engine.db.getTodo(nonUiReworkTodo.id)?.phase === 'review', { label: 'r1 UI build settles' })

  const uiCard1 = engine.db.findActiveCard({ todoId: nonUiReworkTodo.id, kind: 'delivery' })
  assert.ok(uiCard1, 'opt-in UI card creates confirmation delivery card on r1')
  assert.equal(uiCard1.facts.deliveryState.uiConfirmPending, true)

  const confirm1 = await rpcPost(baseUrl, 'resolve-card', {
    cardId: uiCard1.id,
    offerId: uiCard1.offerId,
    action: 'confirm_ui',
    note: '首轮 UI 效果确认通过',
  })
  assert.equal(confirm1.status, 200, JSON.stringify(confirm1.body))
  await waitUntil(() => engine.db.getTodo(nonUiReworkTodo.id)?.review?.verdict === 'CHANGES_REQUESTED', { label: 'r1 review requests backend fix' })
  const shaAfterConfirm = engine.db.getTodo(nonUiReworkTodo.id).uiConfirmedSha
  assert.ok(shaAfterConfirm, 'uiConfirmedSha recorded on confirm_ui')

  // Trigger rework (touches ONLY src/service.mjs and evidence PNG)
  await engine.orchestrator.requestChanges({ todoId: nonUiReworkTodo.id, note: '请只补后端版本校验', caller: 'chief' })
  await waitUntil(() => nonUiReworkRound === 2 && engine.db.getTodo(nonUiReworkTodo.id)?.phase === 'review', { label: 'r2 non-UI rework settles' })

  const snapAfterNonUiRework = (await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: nonUiReworkTodo.id })).body.result.snapshot
  assert.notEqual(snapAfterNonUiRework.diff.headSha, shaAfterConfirm, 'HEAD advanced to new commit sha2')
  assert.equal(snapAfterNonUiRework.deliveryState.hasUiChanges, true, 'cumulative branch diff still includes UI file')
  assert.equal(snapAfterNonUiRework.deliveryState.uiConfirmed, true, 'non-UI rework preserves UI confirmation')
  assert.equal(snapAfterNonUiRework.deliveryState.uiConfirmPending, false, 'non-UI rework must NOT require duplicate UI confirmation')
  assert.equal(engine.db.findActiveCard({ todoId: nonUiReworkTodo.id, kind: 'delivery' }), null, 'no duplicate UI confirm delivery card created')

  // Safety valve check: dirtying the worktree MUST still invalidate uiConfirmed & readyToMerge!
  const nonUiWt = engine.db.getTodo(nonUiReworkTodo.id).worktreePath
  writeFileSync(join(nonUiWt, 'src', 'service.mjs'), 'export const version = 999 // dirty\n')
  const dirtySnap = (await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: nonUiReworkTodo.id })).body.result.snapshot
  assert.equal(dirtySnap.diff.worktreeClean, false)
  assert.equal(dirtySnap.deliveryState.uiConfirmed, false, 'dirty worktree still invalidates uiConfirmed fail-closed')
  assert.ok(dirtySnap.deliveryState.blockingReasons.includes('worktree_dirty'))
  await gitExec(['checkout', '--', 'src/service.mjs'], { cwd: nonUiWt })

  // Re-review APPROVED at sha2 -> auto-merges cleanly without asking to confirm UI again!
  await engine.orchestrator.runIndependentReview({ todoId: nonUiReworkTodo.id, caller: 'chief' })
  await waitUntil(() => engine.db.getTodo(nonUiReworkTodo.id)?.phase === 'done', { label: 'r2 non-UI rework auto-merges after APPROVED review' })
  assert.ok(engine.db.getTodo(nonUiReworkTodo.id).mergeCommitSha)

  // 3) UI card: confirm UI at shaA -> rework edits UI file DeskCard.jsx -> commits shaB -> MUST require re-confirmation!
  const { todo: uiReworkTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '改UI返工须重确认卡',
    kind: 'code',
  })
  await engine.orchestrator.startBuild({ todoId: uiReworkTodo.id })
  await waitUntil(() => engine.db.getTodo(uiReworkTodo.id)?.phase === 'review', { label: 'r1 UI rework card settles' })

  const uiCardA = engine.db.findActiveCard({ todoId: uiReworkTodo.id, kind: 'delivery' })
  assert.ok(uiCardA)
  const confirmA = await rpcPost(baseUrl, 'resolve-card', {
    cardId: uiCardA.id,
    offerId: uiCardA.offerId,
    action: 'confirm_ui',
  })
  assert.equal(confirmA.status, 200)
  await waitUntil(() => engine.db.getTodo(uiReworkTodo.id)?.review?.verdict === 'CHANGES_REQUESTED', { label: 'r1 review requests UI change' })

  await engine.orchestrator.requestChanges({ todoId: uiReworkTodo.id, note: '请更新组件文案', caller: 'chief' })
  await waitUntil(() => uiReworkRound === 2 && engine.db.getTodo(uiReworkTodo.id)?.phase === 'review', { label: 'r2 UI rework settles' })

  const snapAfterUiRework = (await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: uiReworkTodo.id })).body.result.snapshot
  assert.equal(snapAfterUiRework.deliveryState.uiConfirmed, false, 'editing UI file since uiConfirmedSha MUST invalidate uiConfirmed')
  assert.equal(snapAfterUiRework.deliveryState.uiConfirmPending, true, 'editing UI file MUST require re-confirmation')
  const uiCardB = engine.db.findActiveCard({ todoId: uiReworkTodo.id, kind: 'delivery' })
  assert.ok(uiCardB, 'new UI confirmation delivery card synthesized after UI file changed')
  assert.deepEqual(uiCardB.actions.map(a => a.id), ['confirm_ui', 'request_changes'])

  const confirmB = await rpcPost(baseUrl, 'resolve-card', {
    cardId: uiCardB.id,
    offerId: uiCardB.offerId,
    action: 'confirm_ui',
    note: '二次 UI 确认通过',
  })
  assert.equal(confirmB.status, 200)
  await waitUntil(() => engine.db.getTodo(uiReworkTodo.id)?.phase === 'done', { label: 're-confirmed UI card auto-merges' })
  assert.ok(engine.db.getTodo(uiReworkTodo.id).mergeCommitSha)
})

// #300: real Git worktree, kernel, MCP identity, RPC, gate and review. Park the worker on
// each side of the decision so the test controls exactly which files the user saw.
async function uiDecisionBuild(t, { backend = false, images = 'pair', testCommand = 'node check.mjs', manual = false, shiftBase = false } = {}) {
  const { root, defer } = tempDir(t, 'ic-k300-ui-')
  const dataDir = join(root, 'data')
  const repoPath = await initTempGitRepo(root)
  const asking = createDeferredGate()
  const resumed = createDeferredGate()
  let reviews = 0
  let engine
  const forward = createRuntimeEventForwarder(() => engine)
  const adapter = createScriptedAdapter(async ({ meta }) => {
    if (meta.title.startsWith('Review #')) {
      reviews++
      return '独立核验通过。\nVERDICT: APPROVED'
    }
    if (meta.title.startsWith('Build #')) {
      await (asking.isOpen ? resumed : asking).enter()
    }
    return '已完成构建。'
  }, () => runtime)
  const runtime = createSessionRuntime({ dataDir, adapter, log: quiet, emitPluginEvent: forward.emit })
  engine = createCoreEngine({ dataDir, workspaceDir: root, runtime, log: quiet })
  defer(() => runtime.close())
  defer(() => engine.dispose())
  defer(async () => {
    asking.release()
    resumed.release()
    await forward.drain()
    assert.deepEqual(forward.failures, [])
  })
  const { project } = await engine.dispatchRpc('add-project', {
    name: 'ui-decision', repoPath, testCommand, requireUiConfirm: true,
    autoMergeAfterReview: !manual, ownerAgentId: 'agent-builder', reviewerAgentId: 'agent-reviewer',
  })
  const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, title: '核对界面' })
  const todoId = todo.id
  const read = () => engine.db.getTodo(todoId)
  await engine.orchestrator.startBuild({ todoId })
  await asking.waitEntered()
  const { sessionId, worktreePath: cwd } = read()
  const component = join(cwd, 'frontend/src/components/DeskCard.jsx')
  if (shiftBase) {
    writeFileSync(component, 'export default "intermediate"\n')
    await gitExec(['commit', '-am', 'intermediate UI'], { cwd })
  }
  writeFileSync(backend ? join(cwd, 'src/service.mjs') : component, 'export default "v2"\n')
  const dir = `evidence/k${todo.number}-visual`
  const after = join(cwd, dir, 'after-main.png')
  mkdirSync(join(cwd, dir), { recursive: true })
  if (images === 'ignored') writeFileSync(join(cwd, '.gitignore'), 'evidence/\n')
  if (images !== 'none') {
    writeFileSync(after, images === 'invalid' ? 'not a png' : makeTinyPng(20, 148, 130))
    if (images !== 'after') writeFileSync(join(cwd, dir, 'before-main.png'), makeTinyPng(190, 190, 190))
  }
  await gitExec(['add', '-A'], { cwd })
  await gitExec(['commit', '-m', 'ready for UI confirmation'], { cwd })
  const head = (await gitExec(['rev-parse', 'HEAD'], { cwd })).stdout.trim()
  const tool = engine.tools.get('ask_user')
  const ask = async (extra = {}) => {
    const result = await tool.execute({
      todo_id: todoId, title: '请看图选择', why: '核对布局', recommendation: '保留',
      options: [
        { id: 'keep', label: '保留布局', confirm_ui: true, recommended: true, default: true },
        { id: 'edit', label: '调整' }, { id: 'reject', label: '拒绝' },
      ],
      ...extra,
    }, { identity: { sessionId } })
    assert.equal(result.ok, true, result.error)
    asking.release()
    await waitUntil(() => !runtime.isRunning(sessionId), { label: 'asking turn ended' })
    await forward.drain()
    return result.data.card
  }
  const answer = async (card, payload = { optionId: 'keep' }, legacy = false) => {
    const submission = { offerId: card.offerId, ...payload }
    if (legacy) await engine.dispatchRpc('todo-action', { todoId, action: 'answer_question', ...submission })
    else await engine.dispatchRpc('resolve-card', { cardId: card.id, ...submission })
    await resumed.waitEntered()
  }
  const finish = async () => {
    resumed.release()
    await waitUntil(() => !runtime.isRunning(sessionId), { label: 'resumed build ended' })
    await forward.drain({ isIdle: () => !runtime.isRunning(read().reviewSessionId) })
    return read()
  }
  const deliveries = () => engine.db.listCards({ todoId, kind: 'delivery', includeClosed: true }).cards
  return { engine, dataDir, todoId, cwd, component, after, dir, head, tool, ask, answer, finish, read, deliveries, reviews: () => reviews }
}

test('#300 confirm_ui 是单题单选决策的唯一布尔标记', () => {
  const option = { id: 'keep', label: '采用', confirm_ui: true }
  const question = { prompt: '选择布局', options: [option] }
  for (const input of [
    { options: [{ ...option, confirm_ui: 'true' }] },
    { options: [option, { ...option, id: 'other' }] },
    { questions: [{ ...question, multi_select: true }] },
    { questions: [question, { prompt: '其他', options: ['否'] }] },
  ]) assert.throws(() => normalizeCardInput({ title: '布局', ...input }), /confirm_ui/)
})

test('#300 用户明确确认一次，门禁通过后绑定同一提交并自动独立审查，无第二张确认卡', async t => {
  const run = await uiDecisionBuild(t)
  await assert.rejects(run.engine.orchestrator.askUser({
    todoId: run.todoId, caller: 'chief', title: '界面', options: [{ label: '采用', confirm_ui: true }],
  }), { code: 'CARD_FORBIDDEN' })
  const card = await run.ask({ evidence: [{
    kind: 'before_after', before: { path: `${run.dir}/before-main.png` }, after: { path: `${run.dir}/after-main.png` },
  }] })
  assert.equal(card.questions[0].options[0].confirmUi, true)
  assert.match(card.questions[0].options[0].label, /确认 UI/)
  assert.equal(run.tool.inputSchema.properties.options.items.properties.confirm_ui.type, 'boolean')
  assert.match(run.tool.description, /confirm_ui/)
  const request = { cardId: card.id, offerId: card.offerId }
  await assert.rejects(run.engine.dispatchRpc('resolve-card', request), /必须选择/)
  await assert.rejects(run.engine.orchestrator.resolveCard({ ...request, caller: 'chief', optionId: 'keep' }), { code: 'CARD_FORBIDDEN' })
  await run.answer(card, { answers: [{ questionId: 'q-1', optionId: 'keep' }] })
  const answered = run.read()
  assert.equal(answered.uiConfirmedAt, 0)
  assert.equal(run.reviews(), 0)
  const pending = answered.question.pendingUiConfirmation
  assert.equal(pending.actor, 'user')
  assert.equal(pending.headSha, run.head)
  assert.equal(pending.todoId, run.todoId)
  assert.equal(pending.offerId, card.offerId)
  assert.ok(pending.evidenceDigest)
  const done = await run.finish()
  assert.equal(done.testGate.executed, true)
  assert.equal(done.testGate.exitCode, 0)
  assert.equal(done.testGate.headSha, run.head)
  assert.equal(done.uiConfirmedAt, answered.question.answeredAt)
  assert.equal(done.uiConfirmedSha, run.head)
  assert.ok(!done.question?.pendingUiConfirmation)
  assert.ok(done.timeline.some(row => /复用.*ask_user/.test(row.event)))
  assert.equal(run.reviews(), 1)
  assert.equal(done.reviewSha, run.head)
  assert.equal(done.review.verdict, 'APPROVED')
  assert.equal(done.phase, 'done')
  assert.deepEqual(run.deliveries(), [])
})

test('#300 缺独立审查官时唤醒总管，不能由主程自审或跳过审查', async t => {
  const run = await uiDecisionBuild(t)
  const { db } = run.engine
  const topic = db.createTopic({ projectId: run.read().projectId, autopilot: false })
  db.updateTodo(run.todoId, { topicId: topic.id, reviewerAgentId: run.read().agentId })
  await run.answer(await run.ask())
  const ready = await run.finish()
  assert.equal(ready.phase, 'review')
  assert.equal(ready.uiConfirmedSha, run.head)
  assert.equal(run.reviews(), 0)
  assert.deepEqual(run.deliveries(), [])
  const wakes = db.listWakeLog(10, { todoId: run.todoId }).filter(w => w.trigger === 'ui_confirmed')
  assert.equal(wakes.length, 1)
  assert.match(wakes[0].summary, /run_review/)
})

test('#300 拒绝整个决策卡不恢复构建或复用推荐项', async t => {
  const run = await uiDecisionBuild(t)
  const card = await run.ask()
  assert.ok(run.read().question.uiConfirmOffer)
  await run.engine.dispatchRpc('decline-card', { cardId: card.id, offerId: card.offerId })
  const declined = run.read()
  assert.equal(declined.question.declined, true)
  assert.ok(!declined.question.uiConfirmOffer && !declined.question.pendingUiConfirmation)
  assert.equal(declined.uiConfirmedAt, 0)
  assert.equal(run.reviews(), 0)
})

test('#300 返工时用附件看图确认，选项 ID review 不能误走旧的接管分支', async t => {
  const run = await uiDecisionBuild(t, { images: 'none' })
  const { db } = run.engine
  db.updateTodo(run.todoId, { review: { verdict: 'CHANGES_REQUESTED', summary: '请调整界面' } })
  const before = seedImageAttachment(db, run.dataDir, 'att-pre300', 'before-main.png', makeTinyPng(190, 190, 190))
  const after = seedImageAttachment(db, run.dataDir, 'att-post300', 'after-main.png', makeTinyPng(20, 148, 130))
  await run.engine.dispatchRpc('save-document', {
    projectId: run.read().projectId, todoId: run.todoId, kind: 'report', title: '界面核验',
    content: `![改前](/api/attachments/${before.id}) ![改后](/api/attachments/${after.id})`,
  })
  const card = await run.ask({
    options: [{ id: 'review', label: '采用布局', confirm_ui: true }],
    evidence: [{ kind: 'before_after', before: { attachmentId: before.id }, after: { attachmentId: after.id } }],
  })
  await run.answer(card, { optionId: 'review' })
  const done = await run.finish()
  assert.equal(done.testGate.headSha, run.head)
  assert.equal(done.uiConfirmedSha, run.head)
  assert.equal(run.reviews(), 1)
  assert.equal(done.phase, 'done')
})

test('#300 answer_question 同样校验 offerId，复用后仍须单独拍板手动合入', async t => {
  const run = await uiDecisionBuild(t, { manual: true })
  const first = await run.ask()
  const card = await run.ask({ questions: [{ id: 'layout', prompt: '核对界面', options: [{ id: 'yes', label: '采用', confirm_ui: true }] }] })
  await assert.rejects(run.engine.orchestrator.answerQuestion({ todoId: run.todoId, optionId: 'yes', offerId: first.offerId }), { code: 'CARD_STALE_OFFER' })
  await run.answer(card, { optionId: 'yes' }, true)
  const ready = await run.finish()
  assert.equal(ready.phase, 'review')
  assert.equal(ready.uiConfirmedSha, run.head)
  assert.equal(run.reviews(), 1)
  const [delivery] = run.deliveries()
  assert.equal(run.deliveries().length, 1)
  assert.equal(delivery.facts.deliveryState.uiConfirmPending, false)
  assert.deepEqual(delivery.actions.map(a => a.id), ['approve_merge', 'request_changes'])
  await run.engine.dispatchRpc('resolve-card', { cardId: delivery.id, offerId: delivery.offerId, action: 'approve_merge' })
  assert.equal(run.read().phase, 'done')
})

for (const [name, config] of [
  ['用户选调整', { optionId: 'edit' }],
  ['用户选拒绝', { optionId: 'reject' }],
  ['只手写确认', { customText: '确认 UI' }],
  ['普通决策同名选项', { ordinary: true }],
  ['无截图', { images: 'none' }],
  ['只有改后图', { images: 'after' }],
  ['图片内容无效', { images: 'invalid' }],
  ['非 UI 改动', { backend: true }],
  ['确认前工作树变脏', { dirtyBefore: true }],
  ['确认后 HEAD 不变但截图被替换', { images: 'ignored' }],
  ['确认后 HEAD 不变但 UI 对比基准改变', { shiftBase: true }],
  ['确认后 HEAD 前进但 UI 未变', { advance: true }],
  ['确认后修改 UI 并由内核自动提交', { change: true }],
  ['跳过门禁', { testCommand: '' }],
  ['门禁失败', { testCommand: 'node -e "process.exit(3)"', failed: true }],
]) {
  test(`#300 ${name}不复用确认、不自动送审`, async t => {
    const run = await uiDecisionBuild(t, config)
    const card = await run.ask(config.ordinary ? { options: [{ id: 'keep', label: '确认 UI', recommended: true, default: true }] } : {})
    if (config.dirtyBefore) writeFileSync(run.component, 'export default "dirty"\n')
    const answer = config.customText ? { customText: config.customText } : { optionId: config.optionId || 'keep' }
    await run.answer(card, answer)
    const pending = run.read().question.pendingUiConfirmation
    if (config.advance || config.change || config.shiftBase || config.images === 'ignored' || config.testCommand !== undefined) {
      assert.equal(pending.headSha, run.head)
    } else assert.ok(!pending)
    if (config.dirtyBefore) writeFileSync(run.component, 'export default "v2"\n')
    if (config.images === 'ignored') writeFileSync(run.after, makeTinyPng(160, 80, 20))
    if (config.shiftBase) {
      const baseSha = (await gitExec(['rev-parse', 'HEAD^'], { cwd: run.cwd })).stdout.trim()
      run.engine.db.updateTodo(run.todoId, { baseSha })
    }
    if (config.advance) await gitExec(['commit', '--allow-empty', '-m', 'new head'], { cwd: run.cwd })
    if (config.change) writeFileSync(run.component, 'export default "v3"\n')
    const ready = await run.finish()
    if (config.shiftBase || config.images === 'ignored' || config.dirtyBefore) assert.equal(ready.testGate.headSha, run.head)
    assert.equal(ready.phase, config.failed ? 'failed' : 'review')
    assert.equal(ready.uiConfirmedAt, 0)
    assert.equal(ready.uiConfirmedSha, '')
    assert.ok(!ready.question?.pendingUiConfirmation)
    assert.equal(run.reviews(), 0)
    const cards = run.deliveries()
    assert.equal(cards.length, config.failed || config.backend ? 0 : 1)
    if (cards.length) assert.deepEqual(cards[0].actions.map(a => a.id), ['confirm_ui', 'request_changes'])
  })
}

test('#262-3 视觉化通用化：plan 卡、todo/topic decision 卡（ask_user/create_card）、deploy 红线、手动/未审合入均通用挂载与配对图形证据', async t => {
  const { root } = tempDir(t, 'ic-k262-universal-cards-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)
  const beforePng = makeTinyPng(170, 175, 185)
  const afterPng = makeTinyPng(22, 138, 114)
  const flowPng = makeTinyPng(82, 108, 208)

  let engine
  let runtime
  const adapter = createScriptedAdapter(async ({ meta }) => {
    if (meta.title?.startsWith('Build #')) {
      const num = Number(/Build #(\d+)/.exec(meta.title)?.[1] || 1)
      const evDir = join(meta.cwd, 'evidence', `k${num}-plan`)
      mkdirSync(evDir, { recursive: true })
      writeFileSync(join(evDir, '01-flow-architecture.png'), flowPng)
      writeFileSync(join(evDir, '02-before-pipeline.png'), beforePng)
      writeFileSync(join(evDir, '03-after-pipeline.png'), afterPng)
      return '### 实施方案\n1. 按流程图拆分状态转移。\n2. 详见首屏架构对照图。'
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
    name: 'universal-proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node check.mjs',
    autoMergeAfterReview: false,
    requireHumanForDeploy: true,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '通用视觉化卡片', projectId: project.id })

  // 1) PLAN_READY auto-synthesizes a `plan` card with auto-mounted worktree flowchart + before/after pair!
  const { todo: planTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '状态机改造方案（带图）',
    kind: 'code',
    withPlan: true,
  })
  await engine.orchestrator.startBuild({ todoId: planTodo.id, withPlan: true })
  await waitUntil(() => engine.db.getTodo(planTodo.id)?.phase === 'confirm', { label: 'plan settles to confirm' })

  const planCard = (await rpcPost(baseUrl, 'list-cards', { todoId: planTodo.id, kind: 'plan' })).body.result.cards[0]
  assert.ok(planCard, 'plan card synthesized')
  assert.equal(planCard.evidence.filter(e => e.kind === 'before_after').length, 1, 'plan card auto-mounts before/after pair')
  assert.equal(planCard.evidence.filter(e => e.kind === 'repo_image').length, 1, 'plan card auto-mounts flowchart PNG')
  const planImgHttp = await fetch(`${baseUrl}${planCard.evidence.find(e => e.kind === 'repo_image').url}`)
  assert.equal(planImgHttp.status, 200)
  assert.deepEqual(Buffer.from(await planImgHttp.arrayBuffer()), flowPng)

  // Saving an extra diagram doc while plan is in confirm refreshes the plan card's visual evidence; text-only doc does not churn offerId!
  const extraAtt = seedImageAttachment(engine.db, dataDir, 'att-k262plan', 'plan-extra-seq.png', flowPng)
  const revBeforeDoc = planCard.revision
  await rpcPost(baseUrl, 'save-document', {
    projectId: project.id,
    topicId: topic.id,
    todoId: planTodo.id,
    title: '补充时序图',
    kind: 'report',
    content: `![时序图](/api/attachments/${extraAtt.id})`,
  })
  const planAfterImgDoc = engine.db.getCard(planCard.id)
  assert.ok(planAfterImgDoc.revision > revBeforeDoc, 'saving diagram doc refreshes plan card')
  assert.ok(planAfterImgDoc.evidence.some(e => e.kind === 'attachment' && e.attachmentId === extraAtt.id))
  const offerAfterImgDoc = planAfterImgDoc.offerId
  await rpcPost(baseUrl, 'save-document', {
    projectId: project.id,
    topicId: topic.id,
    todoId: planTodo.id,
    title: '纯文字备忘',
    kind: 'note',
    content: '无新增图片',
  })
  assert.equal(engine.db.getCard(planCard.id).offerId, offerAfterImgDoc, 'text-only doc save does not needlessly churn plan card offerId')

  // 2) Todo-bound `ask_user` decision card auto-discovers worktree `evidence/k<N>-*` diagrams & pairs!
  const { todo: decTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '路由策略取舍',
    kind: 'code',
  })
  const decWt = join(root, 'wt-decision')
  await gitExec(['worktree', 'add', '-b', 'ic/k262-dec', decWt, 'main'], { cwd: repoDir })
  const decEvDir = join(decWt, 'evidence', `k${decTodo.number}-decision`)
  mkdirSync(decEvDir, { recursive: true })
  writeFileSync(join(decEvDir, '01-before-routing.png'), beforePng)
  writeFileSync(join(decEvDir, '02-after-routing.png'), afterPng)
  writeFileSync(join(decEvDir, '03-decision-tree.png'), flowPng)
  engine.db.updateTodo(decTodo.id, { phase: 'building', worktreePath: decWt, branchName: 'ic/k262-dec' })

  const askTodoRes = await engine.orchestrator.askUser({
    todoId: decTodo.id,
    title: '路由策略二选一',
    why: '两种队列模型在延迟与复杂度间存在取舍',
    questions: [
      {
        id: 'q1',
        prompt: '采用哪种路由拓扑？',
        options: [
          { id: 'single', label: '单队列 FIFO', pro: '实现简单', con: '大任务阻塞小任务', recommended: true },
          { id: 'sharded', label: '按仓分片队列', pro: '零跨仓阻塞', con: '需分片锁' },
        ],
      },
    ],
    caller: 'worker',
  })
  assert.equal(askTodoRes.ok, true)
  const decCard = askTodoRes.card
  assert.equal(decCard.evidence.filter(e => e.kind === 'before_after').length, 1, 'ask_user auto-mounts worktree before/after pair')
  assert.equal(decCard.evidence.filter(e => e.kind === 'repo_image').length, 1, 'ask_user auto-mounts worktree decision tree diagram')
  const decImgUrl = decCard.evidence.find(e => e.kind === 'repo_image').url
  assert.ok(decImgUrl.includes(`todoId=${encodeURIComponent(decTodo.id)}`), 'worktree diagram carries canonical todoId')
  assert.equal((await fetch(`${baseUrl}${decImgUrl}`)).status, 200)

  // 3) Topic-level `ask_user` decision card referencing a diagram document auto-hoists verified in-scope repo_image!
  const topicDoc = engine.db.saveDocument({
    projectId: project.id,
    topicId: topic.id,
    title: '话题架构对比文档',
    kind: 'report',
    content: `![话题架构图](/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent('docs/topic-arch.png')})`,
  })
  const askTopicRes = await engine.orchestrator.askUser({
    topicId: topic.id,
    title: '跨模块架构拍板',
    why: '详见架构图后再拍板',
    options: [{ id: 'a', label: '方案 A', recommended: true }, { id: 'b', label: '方案 B' }],
    evidence: [{ kind: 'document', documentId: topicDoc.id, label: '架构对比文档' }],
    caller: 'chief',
  })
  assert.equal(askTopicRes.ok, true)
  assert.equal(askTopicRes.card.evidence[0].kind, 'document', 'preserves caller explicit evidence first')
  assert.ok(askTopicRes.card.evidence.some(e => e.kind === 'repo_image' && e.path === 'docs/topic-arch.png' && e.exists === true), 'hoists verified image from referenced document')

  // 4) Deploy redline still blocks AND can display visual evidence!
  const { todo: depTodo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '生产发布放行',
    kind: 'deploy',
  })
  const depCard = engine.db.findActiveCard({ todoId: depTodo.id, kind: 'delivery' })
  assert.ok(depCard)
  assert.equal(depCard.facts.deliveryState.deployPending, true)
  const depRevised = await engine.orchestrator.createCard({
    cardId: depCard.id,
    kind: 'delivery',
    todoId: depTodo.id,
    title: depCard.title,
    summary: depCard.summary,
    actions: [{ id: 'approve_deploy' }],
    evidence: [{ kind: 'repo_image', path: 'docs/topic-arch.png', label: '发布拓扑图' }],
    caller: 'chief',
  })
  assert.equal(depRevised.card.evidence[0].exists, true)
  assert.equal(depRevised.card.facts.deliveryState.deployPending, true)

  // 5) Backend `buildAutoVisualEvidence` pairs standalone before/after images and baseline `collectCardEvidence` consumes them cleanly across all card kinds!
  const builtEvidence = buildAutoVisualEvidence([
    { kind: 'repo_image', projectId: project.id, todoId: decTodo.id, path: `evidence/k${decTodo.number}-decision/01-before-routing.png`, exists: true },
    { kind: 'repo_image', projectId: project.id, todoId: decTodo.id, path: `evidence/k${decTodo.number}-decision/02-after-routing.png`, exists: true },
    { kind: 'repo_image', projectId: project.id, todoId: decTodo.id, path: `evidence/k${decTodo.number}-decision/03-decision-tree.png`, label: '决策树', exists: true },
  ])
  const collected = collectCardEvidence({
    kind: 'decision',
    projectId: project.id,
    todoId: decTodo.id,
    evidence: builtEvidence,
  })
  assert.equal(collected.comparisons.length, 1, 'auto-paired before/after images on decision cards feed interactive compare cleanly')
  assert.equal(collected.standaloneImages.length, 1)
  assert.equal(collected.standaloneImages[0].label, '决策树')

  // Host snapshot deliveryState exposes requireUiConfirm accurately
  const depSnap = (await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: depTodo.id })).body.result.snapshot
  assert.equal(depSnap.deliveryState.requireUiConfirm, false)

  // mergeAutoVisualEvidence deduplicates already-covered images and preserves caller order
  const merged = mergeAutoVisualEvidence(
    [{ kind: 'repo_image', projectId: 'p1', path: 'evidence/k1/01-flow.png' }],
    [
      { kind: 'repo_image', projectId: 'p1', path: 'evidence/k1/01-flow.png' },
      { kind: 'repo_image', projectId: 'p1', path: 'evidence/k1/02-before.png' },
      { kind: 'repo_image', projectId: 'p1', path: 'evidence/k1/03-after.png' },
    ],
  )
  assert.equal(merged.length, 2)
  assert.equal(merged[0].path, 'evidence/k1/01-flow.png')
  assert.equal(merged[1].kind, 'before_after')
})
