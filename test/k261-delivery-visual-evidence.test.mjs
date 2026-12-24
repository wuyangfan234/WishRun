// @tier integration @area cards
// #261 Unit & Kernel Integration Verification:
// - Auto-discovery of card worktree `evidence/k<N>-*/` (PNG/JPG/WebP) without manual card/doc registration
// - Before/After pairing across naming styles (before-/after-, 01-before/02-after, before/ after/ subdirs, old/new)
// - Safe read-only `/api/repo-asset?projectId=...&path=...&todoId=...`: unmerged worktree read + post-merge repo fallback
// - Security fail-closed guards: path traversal (..), non-image/SVG, outside whitelist dir, escaping & intra-worktree symlinks, cross-project todoId
// - Manifest ordering (`report.json`), pair-first priority, hard cap (<= 24), deduplication with card/doc/chat, stable offerId
// - Frontend pure helpers: `resolveSafeCardImageUrl` todoId propagation, `collectCardEvidence` fact-image pairing, `shouldCollapseCardBody`
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  MAX_AUTO_DISCOVERED_EVIDENCE_IMAGES,
  buildAutoDeliveryCardSpec,
  buildRepoAssetUrl,
  createCoreEngine,
  discoverWorktreeEvidenceImages,
  gitExec,
  normalizeCardInput,
  pairBeforeAfterImages,
} from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { ERROR_CODES } from '../src/shared/errors.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import {
  collectCardEvidence,
  resolveSafeCardImageUrl,
  shouldCollapseCardBody,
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

async function initTempGitRepo(baseDir, name = 'repo') {
  const repoDir = join(baseDir, name)
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  mkdirSync(join(repoDir, 'frontend', 'src', 'components'), { recursive: true })
  mkdirSync(join(repoDir, 'evidence', 'k999-other'), { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'ci@example.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Test CI'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'src', 'service.mjs'), 'export const version = 1\n')
  writeFileSync(join(repoDir, 'frontend', 'src', 'components', 'DeskCard.jsx'), 'export default function DeskCard() { return "old" }\n')
  // Historical evidence from an unrelated card must never pollute new cards
  writeFileSync(join(repoDir, 'evidence', 'k999-other', 'before-old.png'), makeTinyPng(100, 100, 100))
  writeFileSync(join(repoDir, 'evidence', 'k999-other', 'after-old.png'), makeTinyPng(120, 120, 120))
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

test('#261-1 主程仅落盘 worktree evidence/k<N>-ui/（未手工登记卡片/文档），内核自动发现、配对 before_after、未合入可读且合入删工作树后仍可读', async t => {
  const { root } = tempDir(t, 'ic-k261-automount-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)
  const beforePng = makeTinyPng(170, 175, 185)
  const afterPng = makeTinyPng(24, 138, 118)
  const flowPng = makeTinyPng(86, 102, 210)
  let capturedWorktree = ''
  let cardNumber = 0

  let engine
  let runtime
  const adapter = createScriptedAdapter(async ({ meta }) => {
    if (meta.title?.startsWith('Build #')) {
      capturedWorktree = meta.cwd
      const numMatch = /Build #(\d+)/.exec(meta.title)
      cardNumber = Number(numMatch?.[1] || 1)
      writeFileSync(join(meta.cwd, 'frontend', 'src', 'components', 'DeskCard.jsx'), 'export default function DeskCard() { return "visual-v2" }\n')
      // Simulate worker only writing images to worktree evidence/k<N>-ui/ without registering any card evidence or doc!
      const evDir = join(meta.cwd, 'evidence', `k${cardNumber}-ui`)
      mkdirSync(join(evDir, 'before'), { recursive: true })
      mkdirSync(join(evDir, 'after'), { recursive: true })
      writeFileSync(join(evDir, '01-before-desktop.png'), beforePng)
      writeFileSync(join(evDir, '02-after-desktop.png'), afterPng)
      writeFileSync(join(evDir, 'before', 'mobile.webp'), beforePng)
      writeFileSync(join(evDir, 'after', 'mobile.webp'), afterPng)
      writeFileSync(join(evDir, '03-flow-diagram.png'), flowPng)
      writeFileSync(join(evDir, 'report.json'), JSON.stringify({
        pairs: [{ before: '01-before-desktop.png', after: '02-after-desktop.png', label: '桌面许愿台改版对比' }],
        shots: [{ fileName: '03-flow-diagram.png', label: '自动挂载流程图' }],
      }))
      // Also drop an ignored tmp file that must never be picked up
      mkdirSync(join(meta.cwd, 'evidence', 'tmp'), { recursive: true })
      writeFileSync(join(meta.cwd, 'evidence', 'tmp', 'ignore-me.png'), beforePng)
      return '已完成组件视觉改版并将对比图与流程图保存至 evidence 目录。'
    }
    if (meta.title?.startsWith('Review #')) {
      return '只读审查通过。\nVERDICT: APPROVED'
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
    name: 'wishdesk-auto',
    repoPath: repoDir,
    defaultBranch: 'main',
    testCommand: 'node check.mjs',
    autoMergeAfterReview: true,
    requireUiConfirm: true,
    ownerAgentId: 'agent-builder',
    reviewerAgentId: 'agent-reviewer',
  })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '视觉交付自动挂载', projectId: project.id })
  const { todo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '许愿台交付卡自动挂载对比图',
    kind: 'code',
  })
  await engine.orchestrator.startBuild({ todoId: todo.id })
  await waitUntil(() => engine.db.getTodo(todo.id)?.phase === 'review', { label: 'build enters review' })

  // 1. Delivery snapshot & direct worktree discovery find all 5 images from evidence/k<N>-ui/ and ignore k999-other & tmp!
  const directDiscovered = discoverWorktreeEvidenceImages({ todo: engine.db.getTodo(todo.id), project })
  assert.equal(directDiscovered.length, 5)
  assert.ok(directDiscovered.every(img => img.source === 'worktree_evidence'))

  const snapRes = await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: todo.id })
  assert.equal(snapRes.status, 200)
  const snap = snapRes.body.result.snapshot
  assert.equal(snap.deliveryState.hasVisualEvidence, true)
  assert.equal(snap.deliveryState.uiConfirmPending, true)
  assert.equal(snap.evidence.images.length, 5)
  assert.ok(snap.evidence.images.every(img => img.source === 'card' || img.source === 'worktree_evidence'))
  assert.equal(snap.evidence.images.some(img => img.path.includes('k999-other') || img.path.includes('evidence/tmp')), false)

  // 2. Auto-synthesized delivery card immediately contains 2 paired before_after entries + 1 standalone flowchart!
  const listRes = await rpcPost(baseUrl, 'list-cards', { todoId: todo.id, kind: 'delivery' })
  assert.equal(listRes.status, 200)
  assert.equal(listRes.body.result.cards.length, 1)
  const dlvCard = listRes.body.result.cards[0]
  assert.equal(dlvCard.facts.snapshotOfferId, snap.snapshotOfferId, 'snapshotOfferId stays stable without spurious drift')
  const pairs = dlvCard.evidence.filter(e => e.kind === 'before_after')
  const standalone = dlvCard.evidence.filter(e => e.kind === 'repo_image')
  assert.equal(pairs.length, 2, 'pairs both 01-before/02-after and before/ after/ subdir shots')
  assert.equal(pairs[0].label, '桌面许愿台改版对比', 'uses manifest label when present')
  assert.equal(pairs[0].before.exists, true)
  assert.equal(pairs[0].after.exists, true)
  assert.ok(pairs[0].before.url.includes(`todoId=${encodeURIComponent(todo.id)}`))
  assert.equal(standalone.length, 1, 'mounts standalone flowchart PNG alongside pairs')
  assert.equal(standalone[0].label, '自动挂载流程图')

  // 3. Before merge: image URLs read cleanly from unmerged worktree (HTTP 200, exact bytes)!
  const beforeHttp = await fetch(`${baseUrl}${pairs[0].before.url}`)
  assert.equal(beforeHttp.status, 200)
  assert.equal(beforeHttp.headers.get('content-type'), 'image/png')
  assert.equal(beforeHttp.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await beforeHttp.arrayBuffer()), beforePng)

  const flowHttp = await fetch(`${baseUrl}${standalone[0].url}`)
  assert.equal(flowHttp.status, 200)
  assert.deepEqual(Buffer.from(await flowHttp.arrayBuffer()), flowPng)

  // 4. Confirming UI with existing offerId succeeds without false 409 conflict -> review APPROVED -> auto-merge!
  const confirmRes = await rpcPost(baseUrl, 'resolve-card', {
    cardId: dlvCard.id,
    offerId: dlvCard.offerId,
    action: 'confirm_ui',
    note: '对比图与流程图清晰，确认送审',
  })
  assert.equal(confirmRes.status, 200, JSON.stringify(confirmRes.body))
  await waitUntil(() => engine.db.getTodo(todo.id)?.phase === 'done', { label: 'auto-merge finishes after UI confirm' })

  // 5. After merge & worktree deletion: SAME image URLs STILL return HTTP 200 via main repo fallback!
  if (capturedWorktree) rmSync(capturedWorktree, { recursive: true, force: true })
  const afterMergeHttp = await fetch(`${baseUrl}${pairs[0].after.url}`)
  assert.equal(afterMergeHttp.status, 200, 'merged evidence image remains readable after worktree cleanup')
  assert.deepEqual(Buffer.from(await afterMergeHttp.arrayBuffer()), afterPng)

  const cardAfterMerge = await rpcPost(baseUrl, 'get-card', { cardId: dlvCard.id })
  assert.equal(cardAfterMerge.status, 200)
  assert.equal(cardAfterMerge.body.result.card.evidence[0].after.exists, true, 'enrichCardForRead resolves merged repo fallback')
})

test('#261-2 安全路径拦截（../、非图片/SVG、非白名单目录、工作树外软链、工作树内越出白名单软链、跨项目 todoId）', async t => {
  const { root } = tempDir(t, 'ic-k261-security-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root, 'repo-a')
  const repoDirB = await initTempGitRepo(root, 'repo-b')
  const outsideDir = join(root, 'outside-secrets')
  mkdirSync(outsideDir, { recursive: true })
  const png = makeTinyPng(10, 20, 30)
  writeFileSync(join(outsideDir, 'leak.png'), png)

  const engine = createCoreEngine({ dataDir, workspaceDir: root, log: quiet })
  const web = createStandaloneServer({ core: engine, log: quiet })
  t.after(async () => {
    await web.close()
    await engine.dispose()
  })
  const { port } = await web.listen(0)
  const baseUrl = `http://127.0.0.1:${port}`

  const { project: projA } = await engine.dispatchRpc('add-project', { name: 'sec-a', repoPath: repoDir })
  const { project: projB } = await engine.dispatchRpc('add-project', { name: 'sec-b', repoPath: repoDirB })
  const { todo: todoA } = await engine.orchestrator.createTodo({ projectId: projA.id, title: '安全校验卡', kind: 'code' })

  const wtDir = join(root, 'wt-sec')
  await gitExec(['worktree', 'add', '-b', 'ic/sec-261', wtDir, 'main'], { cwd: repoDir })
  const cardEvDir = join(wtDir, 'evidence', `k${todoA.number}-ui`)
  mkdirSync(cardEvDir, { recursive: true })
  mkdirSync(join(wtDir, 'secrets'), { recursive: true })
  writeFileSync(join(cardEvDir, 'before-ok.png'), png)
  writeFileSync(join(cardEvDir, 'after-ok.png'), png)
  writeFileSync(join(cardEvDir, 'notes.txt'), 'plain text')
  writeFileSync(join(cardEvDir, 'xss.svg'), '<svg onload="alert(1)"></svg>')
  writeFileSync(join(wtDir, 'secrets', 'token.png'), png)
  symlinkSync(join(outsideDir, 'leak.png'), join(cardEvDir, 'escape.png'))
  symlinkSync(join(wtDir, 'secrets', 'token.png'), join(cardEvDir, 'intra-escape.png'))
  engine.db.updateTodo(todoA.id, { phase: 'review', worktreePath: wtDir, branchName: 'ic/sec-261' })

  // Auto-discovery must ONLY include the 2 valid raster files inside evidence/k<N>-ui/
  const discovered = discoverWorktreeEvidenceImages({ todo: engine.db.getTodo(todoA.id), project: projA })
  assert.deepEqual(
    discovered.map(d => d.path).sort(),
    [`evidence/k${todoA.number}-ui/after-ok.png`, `evidence/k${todoA.number}-ui/before-ok.png`],
  )

  const reqAsset = (pid, rel, tid = todoA.id) => fetch(
    `${baseUrl}/api/repo-asset?projectId=${encodeURIComponent(pid)}&path=${encodeURIComponent(rel)}&todoId=${encodeURIComponent(tid)}`,
  )

  // Valid raster inside whitelisted evidence dir -> 200
  assert.equal((await reqAsset(projA.id, `evidence/k${todoA.number}-ui/before-ok.png`)).status, 200)

  // Path traversal -> 403
  const trav1 = await reqAsset(projA.id, '../outside-secrets/leak.png')
  assert.equal(trav1.status, 403)
  assert.equal((await trav1.json()).code, ERROR_CODES.ATTACHMENT_INVALID)

  const trav2 = await reqAsset(projA.id, `evidence/k${todoA.number}-ui/../../secrets/token.png`)
  assert.equal(trav2.status, 403)

  // Non-image & SVG rejected -> 415
  assert.equal((await reqAsset(projA.id, `evidence/k${todoA.number}-ui/notes.txt`)).status, 415)
  assert.equal((await reqAsset(projA.id, `evidence/k${todoA.number}-ui/xss.svg`)).status, 415)

  // Outside whitelist directory (secrets/ & src/) -> 403
  assert.equal((await reqAsset(projA.id, 'secrets/token.png')).status, 403)
  assert.equal((await reqAsset(projA.id, 'src/service.mjs')).status, 415)

  // Symlink escaping worktree -> 403
  const symOut = await reqAsset(projA.id, `evidence/k${todoA.number}-ui/escape.png`)
  assert.equal(symOut.status, 403)
  assert.equal((await symOut.json()).code, ERROR_CODES.ATTACHMENT_INVALID)

  // Intra-worktree symlink escaping whitelist directory -> 403
  const symIntra = await reqAsset(projA.id, `evidence/k${todoA.number}-ui/intra-escape.png`)
  assert.equal(symIntra.status, 403)
  assert.equal((await symIntra.json()).code, ERROR_CODES.ATTACHMENT_INVALID)

  // Cross-project todoId -> 403
  const crossProj = await reqAsset(projB.id, `evidence/k${todoA.number}-ui/before-ok.png`, todoA.id)
  assert.equal(crossProj.status, 403)
})

test('#261-3 数量上限（≤24）、before/after 成对优先、约定命名兼容与多源去重', async t => {
  const { root } = tempDir(t, 'ic-k261-cap-dedup-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)
  const png = makeTinyPng(40, 120, 90)

  const engine = createCoreEngine({ dataDir, workspaceDir: root, log: quiet })
  t.after(async () => { await engine.dispose() })
  const { project } = await engine.dispatchRpc('add-project', { name: 'cap-proj', repoPath: repoDir })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '上限与去重', projectId: project.id })
  const { todo } = await engine.orchestrator.createTodo({ projectId: project.id, topicId: topic.id, title: '多图上限验证', kind: 'code' })

  const wtDir = join(root, 'wt-cap')
  await gitExec(['worktree', 'add', '-b', 'ic/cap-261', wtDir, 'main'], { cwd: repoDir })
  const evDir = join(wtDir, 'evidence', `k${todo.number}-ui`)
  mkdirSync(evDir, { recursive: true })

  // 20 standalone shots sorting alphabetically BEFORE pairs, plus 10 before/after pairs (20 images) = 40 total!
  for (let i = 1; i <= 20; i += 1) {
    writeFileSync(join(evDir, `00-debug-${String(i).padStart(2, '0')}.png`), png)
  }
  for (let i = 1; i <= 10; i += 1) {
    const idx = String(i).padStart(2, '0')
    writeFileSync(join(evDir, `z-before-screen-${idx}.png`), png)
    writeFileSync(join(evDir, `z-after-screen-${idx}.png`), png)
  }
  // Convention-named root file under evidence/
  writeFileSync(join(wtDir, 'evidence', `k${todo.number}-overview.jpg`), png)

  engine.db.updateTodo(todo.id, { phase: 'review', worktreePath: wtDir, branchName: 'ic/cap-261' })
  const refreshedTodo = engine.db.getTodo(todo.id)

  const discovered = discoverWorktreeEvidenceImages({ todo: refreshedTodo, project })
  assert.equal(discovered.length, MAX_AUTO_DISCOVERED_EVIDENCE_IMAGES, 'capped at 24 images')
  const pairs = pairBeforeAfterImages(discovered)
  assert.equal(pairs.length, 10, 'all 10 before/after pairs prioritized ahead of standalone debug shots')

  // Save a document referencing one of the exact same worktree images -> snapshot must deduplicate cleanly!
  const dupPath = `evidence/k${todo.number}-ui/z-before-screen-01.png`
  engine.db.saveDocument({
    projectId: project.id,
    topicId: topic.id,
    todoId: todo.id,
    title: '重复引用文档',
    kind: 'report',
    content: `![dup](${buildRepoAssetUrl({ projectId: project.id, path: dupPath, todoId: todo.id })})`,
  })
  const { snapshot } = await engine.orchestrator.getDeliverySnapshot({ todoId: todo.id })
  const matching = snapshot.evidence.images.filter(img => img.path === dupPath)
  assert.equal(matching.length, 1, 'same repo image across document and worktree discovery is deduplicated')

  // Non-UI card with worktree evidence images must NOT trigger uiConfirmPending before review approval
  assert.equal(snapshot.deliveryState.uiConfirmPending, false)
  assert.equal(buildAutoDeliveryCardSpec({ todo: refreshedTodo, project, snapshot }), null)

  // Once committed & APPROVED on a manual-merge project, buildAutoDeliveryCardSpec preserves pairs + stays within MAX_CARD_EVIDENCE_ITEMS
  await gitExec(['add', '-A'], { cwd: wtDir })
  await gitExec(['commit', '-m', 'add evidence shots'], { cwd: wtDir })
  const headSha = (await gitExec(['rev-parse', 'HEAD'], { cwd: wtDir })).stdout.trim()
  engine.db.updateTodo(todo.id, {
    reviewSha: headSha,
    review: { verdict: 'APPROVED', explicit: true, summary: 'LGTM', headSha, reviewedAt: Date.now() },
  })
  const approvedTodo = engine.db.getTodo(todo.id)
  const { snapshot: approvedSnap } = await engine.orchestrator.getDeliverySnapshot({ todoId: todo.id })
  const spec = buildAutoDeliveryCardSpec({ todo: approvedTodo, project, snapshot: approvedSnap })
  assert.ok(spec && spec.evidence.filter(e => e.kind === 'before_after').length === 10)
  assert.ok(spec.evidence.length <= 12)
})

test('#261-4 前端纯函数：todoId 安全透传、facts.evidence.images 自动成对配对与正文折叠判定', () => {
  assert.equal(
    resolveSafeCardImageUrl(
      { kind: 'repo_image', projectId: 'proj-00000000', path: 'evidence/k261-ui/after.png', exists: true },
      { fallbackTodoId: 'td-00000000' },
    ),
    '/api/repo-asset?projectId=proj-00000000&path=evidence%2Fk261-ui%2Fafter.png&todoId=td-00000000',
  )
  // Rejects bad todoId while still blocking traversal
  assert.equal(
    resolveSafeCardImageUrl(
      { kind: 'repo_image', projectId: 'proj-00000000', path: '../escape.png', exists: true },
      { fallbackTodoId: 'td-00000000' },
    ),
    '',
  )

  // Legacy/unpaired card with empty card.evidence still pairs facts.evidence.images into interactive comparisons!
  const collected = collectCardEvidence({
    projectId: 'proj-00000000',
    todoId: 'td-261test',
    evidence: [],
    facts: {
      evidence: {
        images: [
          { kind: 'repo_image', projectId: 'proj-00000000', todoId: 'td-261test', path: 'evidence/k261-ui/01-before-deck.png', exists: true },
          { kind: 'repo_image', projectId: 'proj-00000000', todoId: 'td-261test', path: 'evidence/k261-ui/02-after-deck.png', exists: true },
          { kind: 'repo_image', projectId: 'proj-00000000', todoId: 'td-261test', path: 'evidence/k261-ui/03-flow.png', label: '业务流程图', exists: true },
        ],
      },
    },
  })
  assert.equal(collected.comparisons.length, 1)
  assert.equal(collected.comparisons[0].before.src, '/api/repo-asset?projectId=proj-00000000&path=evidence%2Fk261-ui%2F01-before-deck.png&todoId=td-261test')
  assert.equal(collected.comparisons[0].after.src, '/api/repo-asset?projectId=proj-00000000&path=evidence%2Fk261-ui%2F02-after-deck.png&todoId=td-261test')
  assert.equal(collected.standaloneImages.length, 1)
  assert.equal(collected.standaloneImages[0].label, '业务流程图')

  // Body collapse thresholds: long body collapses when visual evidence exists; short body stays open
  assert.equal(shouldCollapseCardBody('短说明', { hasVisualEvidence: true }), false)
  assert.equal(shouldCollapseCardBody('### 为什么需要你拍板\n- 要点 1\n- 要点 2\n- 要点 3\n### 宿主实证要点\n- 项目：Demo\n- 门禁：通过', { hasVisualEvidence: true }), true)
  assert.equal(shouldCollapseCardBody('### 实施方案\n1. 步骤一\n2. 步骤二', { hasVisualEvidence: false }), false)
  assert.equal(shouldCollapseCardBody('长说明行\n'.repeat(30), { hasVisualEvidence: false }), true)
})

test('#261-5 回归：绑定 todo 的白名单外既有主仓 repo_image 不注入 todoId 且返回 200，显式带 todoId 仍 403', async t => {
  const { root } = tempDir(t, 'ic-k261-legacy-repo-img-')
  const dataDir = join(root, 'data')
  const repoDir = await initTempGitRepo(root)
  const ogImg = makeTinyPng(18, 92, 168)
  const wtImg = makeTinyPng(42, 160, 110)

  // Existing main-repo image outside worktree whitelist directories (e.g. `media/legacy-board.jpg`)
  mkdirSync(join(repoDir, 'media'), { recursive: true })
  writeFileSync(join(repoDir, 'media', 'legacy-board.jpg'), ogImg)
  await gitExec(['add', 'media/legacy-board.jpg'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'add legacy media image'], { cwd: repoDir })

  const engine = createCoreEngine({ dataDir, workspaceDir: root, log: quiet })
  const web = createStandaloneServer({ core: engine, log: quiet })
  t.after(async () => {
    await web.close()
    await engine.dispose()
  })
  const { port } = await web.listen(0)
  const baseUrl = `http://127.0.0.1:${port}`

  const { project } = await engine.dispatchRpc('add-project', { name: 'legacy-img-proj', repoPath: repoDir })
  const { topic } = await engine.dispatchRpc('create-topic', { title: '既有仓库图兼容', projectId: project.id })
  const { todo } = await engine.orchestrator.createTodo({
    projectId: project.id,
    topicId: topic.id,
    title: '白名单外主仓图片兼容回归',
    kind: 'code',
  })

  const wtDir = join(root, 'wt-legacy-img')
  await gitExec(['worktree', 'add', '-b', 'ic/k261-legacy-img', wtDir, 'main'], { cwd: repoDir })
  const evDir = join(wtDir, 'evidence', `k${todo.number}-ui`)
  mkdirSync(evDir, { recursive: true })
  writeFileSync(join(evDir, 'after-worktree.png'), wtImg)
  engine.db.updateTodo(todo.id, { phase: 'review', worktreePath: wtDir, branchName: 'ic/k261-legacy-img' })

  const legacyRel = 'media/legacy-board.jpg'
  const wtRel = `evidence/k${todo.number}-ui/after-worktree.png`

  // 1. normalizeCardInput (both standalone repo_image & before_after sub-refs) omits todoId outside whitelist
  const norm = normalizeCardInput({
    kind: 'note',
    title: '规范化回归',
    evidence: [
      { kind: 'repo_image', path: legacyRel, label: '既有主仓示意图' },
      {
        kind: 'before_after',
        label: '新旧对照',
        before: { kind: 'repo_image', path: legacyRel },
        after: { kind: 'repo_image', path: wtRel },
      },
    ],
  }, { defaultProjectId: project.id, defaultTodoId: todo.id })
  assert.equal(norm.evidence[0].todoId, undefined, 'non-whitelist standalone repo_image must not receive todoId')
  assert.equal(norm.evidence[0].url.includes('todoId='), false)
  assert.equal(norm.evidence[1].before.todoId, undefined, 'non-whitelist before_after sub-ref must not receive todoId')
  assert.equal(norm.evidence[1].before.url.includes('todoId='), false)
  assert.equal(norm.evidence[1].after.todoId, todo.id, 'whitelisted worktree evidence sub-ref keeps todoId')
  assert.ok(norm.evidence[1].after.url.includes(`todoId=${encodeURIComponent(todo.id)}`))

  // 2. Document + createCard + getCard (enrichCardForRead) + getDeliverySnapshot (extractVerifiedImages)
  engine.db.saveDocument({
    projectId: project.id,
    topicId: topic.id,
    todoId: todo.id,
    title: '主仓配图文档',
    kind: 'report',
    content: `![legacy](/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent(legacyRel)})`,
  })
  const created = await engine.orchestrator.createCard({
    caller: 'chief',
    kind: 'note',
    projectId: project.id,
    topicId: topic.id,
    todoId: todo.id,
    title: '既有主仓图与工作树图共存',
    evidence: [
      { kind: 'repo_image', path: legacyRel, label: '既有主仓示意图' },
      { kind: 'repo_image', path: wtRel, label: '本卡工作树图' },
    ],
  })
  const fetchedCard = (await rpcPost(baseUrl, 'get-card', { cardId: created.card.id })).body.result.card
  const enrichedLegacy = fetchedCard.evidence[0]
  const enrichedWt = fetchedCard.evidence[1]
  assert.equal(enrichedLegacy.exists, true)
  assert.equal(enrichedLegacy.todoId, undefined)
  assert.equal(enrichedLegacy.url, `/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent(legacyRel)}`)
  assert.equal(enrichedWt.exists, true)
  assert.equal(enrichedWt.todoId, todo.id)
  assert.equal(enrichedWt.url, `/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent(wtRel)}&todoId=${encodeURIComponent(todo.id)}`)

  const snap = (await rpcPost(baseUrl, 'get-delivery-snapshot', { todoId: todo.id })).body.result.snapshot
  const snapLegacy = snap.evidence.images.find(img => img.path === legacyRel)
  const snapWt = snap.evidence.images.find(img => img.path === wtRel)
  assert.ok(snapLegacy, 'legacy repo image present in delivery snapshot')
  assert.equal(snapLegacy.todoId, undefined)
  assert.equal(snapLegacy.url, `/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent(legacyRel)}`)
  assert.ok(snapWt, 'worktree evidence image present in delivery snapshot')
  assert.equal(snapWt.todoId, todo.id)
  assert.ok(snapWt.url.includes(`todoId=${encodeURIComponent(todo.id)}`))

  // 3. Frontend resolveSafeCardImageUrl & collectCardEvidence never inject todoId onto non-whitelist paths
  assert.equal(
    resolveSafeCardImageUrl(
      { kind: 'repo_image', projectId: project.id, path: legacyRel, exists: true },
      { fallbackTodoId: todo.id },
    ),
    `/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent(legacyRel)}`,
  )
  assert.equal(
    resolveSafeCardImageUrl(
      { url: `/api/projects/${encodeURIComponent(project.id)}/image?path=${encodeURIComponent(legacyRel)}` },
      { fallbackTodoId: todo.id },
    ),
    `/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent(legacyRel)}`,
  )
  const uiCollected = collectCardEvidence(fetchedCard, snap)
  const uiLegacy = uiCollected.standaloneImages.find(i => i.path === legacyRel)
  const uiWt = uiCollected.standaloneImages.find(i => i.path === wtRel)
  assert.equal(uiLegacy?.src, `/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent(legacyRel)}`)
  assert.equal(uiWt?.src, `/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent(wtRel)}&todoId=${encodeURIComponent(todo.id)}`)

  // 4. HTTP serving: non-whitelist main-repo URL (no todoId) -> 200; same path with explicit todoId -> 403; worktree evidence -> 200!
  const okLegacyRes = await fetch(`${baseUrl}${uiLegacy.src}`)
  assert.equal(okLegacyRes.status, 200)
  assert.deepEqual(Buffer.from(await okLegacyRes.arrayBuffer()), ogImg)

  const blockedExplicitTodo = await fetch(
    `${baseUrl}/api/repo-asset?projectId=${encodeURIComponent(project.id)}&path=${encodeURIComponent(legacyRel)}&todoId=${encodeURIComponent(todo.id)}`,
  )
  assert.equal(blockedExplicitTodo.status, 403)
  assert.equal((await blockedExplicitTodo.json()).code, ERROR_CODES.ATTACHMENT_INVALID)

  const okWtRes = await fetch(`${baseUrl}${uiWt.src}`)
  assert.equal(okWtRes.status, 200)
  assert.deepEqual(Buffer.from(await okWtRes.arrayBuffer()), wtImg)
})
