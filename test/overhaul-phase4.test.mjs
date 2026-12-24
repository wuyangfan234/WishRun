// @tier unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import {
  CARD_DRAG_MIME,
  MAX_DRAFT_TOPICS,
  buildComposedPrompt,
  clearComposerDraft,
  formatReferencedCardsPrefix,
  hasDraggedCardType,
  mergeReferencedCard,
  parseDraggedCard,
  readComposerDraft,
  serializeDraggedCard,
  summarizeTopicQueue,
  writeComposerDraft,
} from '../frontend/src/lib/composer-draft.js'
import { formatCardLiveActivity, sortLaneCards } from '../frontend/src/lib/board-view.js'
import { buildPaletteCommands } from '../frontend/src/lib/command-palette.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(REPO, rel), 'utf8')

function memoryStore() {
  const m = new Map()
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: k => m.delete(k),
    map: m,
  }
}

test('phase4 composer drafts: per-topic isolation, attachment/card preservation, clear on send, LRU cap & private-mode safety', () => {
  const store = memoryStore()
  const card = { id: 'td-122', number: 122, title: '系统级任务中心', phase: 'building', projectId: 'p1' }
  const readyAtt = { localId: 'u1', name: 'shot.png', size: 1024, kind: 'image', status: 'ready', progress: 100, attachment: { id: 'att-1', originalName: 'shot.png', size: 1024 } }
  const uploadingAtt = { localId: 'u2', name: 'wip.png', size: 512, kind: 'image', status: 'uploading', progress: 40, attachment: null }

  writeComposerDraft('topic-a', { text: '先检查模型路由', cards: [card], attachments: [readyAtt, uploadingAtt] }, store)
  writeComposerDraft('topic-b', { text: '另一个话题草稿', cards: [], attachments: [] }, store)

  const a = readComposerDraft('topic-a', store)
  assert.equal(a.text, '先检查模型路由')
  assert.equal(a.cards.length, 1)
  assert.equal(a.cards[0].number, 122)
  assert.equal(a.attachments.length, 1, 'only ready attachments persist in draft')
  assert.equal(a.attachments[0].attachment.id, 'att-1')

  const b = readComposerDraft('topic-b', store)
  assert.equal(b.text, '另一个话题草稿')
  assert.deepEqual(b.cards, [])

  clearComposerDraft('topic-a', store)
  assert.equal(readComposerDraft('topic-a', store).text, '')
  assert.equal(readComposerDraft('topic-b', store).text, '另一个话题草稿')

  // LRU cap enforces MAX_DRAFT_TOPICS without throwing
  for (let i = 0; i < MAX_DRAFT_TOPICS + 10; i += 1) {
    writeComposerDraft(`topic-${i}`, { text: `draft ${i}` }, store)
  }
  const raw = JSON.parse(store.map.get('infinite-code:composer-drafts:v1'))
  assert.ok(Object.keys(raw).length <= MAX_DRAFT_TOPICS)

  // Broken storage degrades gracefully
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('quota') }, removeItem() { throw new Error('denied') } }
  assert.equal(readComposerDraft('topic-a', broken).text, '')
  assert.doesNotThrow(() => writeComposerDraft('topic-a', { text: 'ok' }, broken))
})

test('phase4 card -> composer DnD helpers & prompt composition', () => {
  const raw = serializeDraggedCard({ id: 'td-9', number: 9, title: '重构额度引擎', phase: 'review', projectId: 'p1' })
  const dt = {
    types: [CARD_DRAG_MIME, 'text/plain'],
    getData: mime => (mime === CARD_DRAG_MIME ? raw : ''),
  }
  assert.equal(hasDraggedCardType(dt), true)
  const parsed = parseDraggedCard(dt)
  assert.deepEqual(parsed, { id: 'td-9', number: 9, title: '重构额度引擎', phase: 'review', projectId: 'p1' })

  let cards = mergeReferencedCard([], parsed)
  cards = mergeReferencedCard(cards, parsed) // dedupe
  assert.equal(cards.length, 1)
  assert.equal(formatReferencedCardsPrefix(cards), '[参考任务 #9 (td-9): 重构额度引擎]')
  assert.equal(buildComposedPrompt('进度怎么样？', cards), '[参考任务 #9 (td-9): 重构额度引擎]\n\n进度怎么样？')
  assert.match(buildComposedPrompt('', cards), /\[参考任务 #9 \(td-9\): 重构额度引擎\][\s\S]+当前状态/)
})

test('phase4 FIFO pipe lane sorting & live execution telemetry formatting', () => {
  const c1 = { id: 'td-1', number: 1, phase: 'building', createdAt: 100, laneEnteredAt: 200, updatedAt: 999 }
  const c2 = { id: 'td-2', number: 2, phase: 'building', createdAt: 150, laneEnteredAt: 300, updatedAt: 400 }
  const c3 = { id: 'td-3', number: 3, phase: 'building', createdAt: 50, laneEnteredAt: 500, updatedAt: 500 } // re-entered later -> back of pipe!
  assert.deepEqual(sortLaneCards([c3, c2, c1], 'active').map(c => c.id), ['td-1', 'td-2', 'td-3'])

  // Done lane stays newest-first
  const d1 = { id: 'd1', number: 1, phase: 'done', laneEnteredAt: 100, updatedAt: 100 }
  const d2 = { id: 'd2', number: 2, phase: 'done', laneEnteredAt: 500, updatedAt: 500 }
  assert.deepEqual(sortLaneCards([d1, d2], 'done').map(c => c.id), ['d2', 'd1'])

  const now = 1_700_000_134_000
  const tel = formatCardLiveActivity({
    phase: 'building',
    liveActivity: { stage: 'building', activeTool: 'terminal', currentCommand: 'npm test', toolCalls: 12, thinking: false, startedAt: now - 134_000 },
  }, now)
  assert.equal(tel.icon, 'tool')
  assert.equal(tel.label, 'terminal · npm test')
  assert.equal(tel.toolCountText, '12 次工具')
  assert.equal(tel.elapsedText, '02:14')

  const thinking = formatCardLiveActivity({
    phase: 'reviewing',
    liveActivity: { stage: 'reviewing', activeTool: '', currentCommand: '', toolCalls: 3, thinking: true, startedAt: now - 18_000 },
  }, now)
  assert.equal(thinking.icon, 'thinking')
  assert.equal(thinking.label, '思考中…')
  assert.equal(thinking.elapsedText, '00:18')
  assert.equal(formatCardLiveActivity({ phase: 'review' }, now), null)
})

test('phase4 queue summarization collapses 10 automated wakes into 1 line while keeping user messages separate', () => {
  const todosById = new Map()
  const queue = [
    { id: 'u-1', text: '用户指令：优先检查安全边界', meta: {} },
  ]
  for (let i = 1; i <= 10; i += 1) {
    todosById.set(`td-${i}`, { id: `td-${i}`, number: 100 + i, title: `卡 ${i}` })
    queue.push({
      id: `w-${i}`,
      text: `[infinite-code 自动唤醒 | build_completed]\n任务 #${100 + i} (td-${i}): 卡 ${i}`,
      meta: { automatedWake: true, trigger: 'build_completed', todoId: `td-${i}` },
    })
  }
  const sum = summarizeTopicQueue(queue, todosById)
  assert.equal(sum.userItems.length, 1)
  assert.equal(sum.wakeItems.length, 10)
  assert.equal(sum.wakeCount, 10)
  assert.match(sum.collapsedWakeLabel, /#101.*等 10 张卡.*共 10 条/)
})

test('phase4 wiring & invariants: modal SSE guards, memoized board, unified + 新建, SSE singleton & token-only CSS', () => {
  for (const rel of [
    'frontend/src/components/CreateTodoModal.jsx',
    'frontend/src/components/ProjectModal.jsx',
    'frontend/src/components/OnboardingModal.jsx',
  ]) {
    assert.match(read(rel), /wasOpenRef/, `${rel} guards form reset with wasOpenRef against SSE refreshes`)
  }

  const board = read('frontend/src/components/KanbanBoard.jsx')
  assert.match(board, /const KanbanBoard = memo\(/)
  assert.match(board, /sortLaneCards\(/)
  assert.match(board, /formatCardLiveActivity\(/)
  assert.match(board, /draggable/)
  assert.match(board, /CARD_DRAG_MIME/)
  assert.match(board, /\}, \[lanesSignature\]\)/)
  assert.doesNotMatch(board, /上下文 \$\{cardContext\.percent\}/, 'no noisy context % badge on Kanban cards')
  assert.doesNotMatch(board, /模型未生效/, 'no noisy unsupported model badge on Kanban cards')

  const sb = read('frontend/src/components/Sidebar.jsx')
  assert.match(sb, /data-testid="sidebar-new-btn"/)
  assert.match(sb, /data-testid="sidebar-new-menu"/)
  assert.match(sb, /data-testid="new-menu-topic"/)
  assert.match(sb, /data-testid="new-menu-project"/)
  assert.doesNotMatch(sb, /新建总管话题/, 'duplicate topic + buttons consolidated into unified + 新建 menu')

  const wb = read('frontend/src/components/WorkbenchView.jsx')
  assert.match(wb, /readComposerDraft/)
  assert.match(wb, /writeComposerDraft/)
  assert.match(wb, /clearComposerDraft/)
  assert.match(wb, /data-testid="btn-resume-topic-queue"/)
  assert.match(wb, /data-testid="btn-clear-topic-queue"/)
  assert.match(wb, /data-testid="composer-ref-cards"/)
  assert.match(wb, /\{liveRunning \? \(/, 'Stop button tracks liveRunning instead of stale topic.running')

  const runlog = read('frontend/src/components/RunLogPanel.jsx')
  assert.match(runlog, /data-testid="runlog-round-divider"/)
  assert.match(runlog, /data-testid="runlog-live-status"/)

  const app = read('frontend/src/App.jsx')
  assert.match(app, /if \(type === 'core\.todo\.activity'\)/)
  assert.match(app, /if \(type === 'core\.todo\.runlog\.appended'\) return/)
  assert.match(app, /initialFocus=\{knowledgeFocus\}/)

  const api = read('frontend/src/lib/api.js')
  assert.match(api, /wbEventListeners/)

  const cmds = buildPaletteCommands({ projects: [], topics: [] })
  assert.ok(cmds.some(c => c.kind === 'new-project'), 'CommandPalette includes 新建项目 action')

  const css = read('frontend/src/styles/app.css')
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'zero raw hex colors in app.css')
  assert.doesNotMatch(css, /\brgba?\s*\(/, 'zero raw rgb/rgba colors in app.css')
  const iPhase4 = css.indexOf('Overhaul Phase 4:')
  const iMobile = css.indexOf('#81 Mobile touch targets')
  assert.ok(iPhase4 > 0 && iMobile > iPhase4, 'Phase 4 CSS block sits strictly before #81 mobile breakpoint')
})
