// @tier integration @area board
// #188 看板状态增量同步（SSE 事件不再触发整份 get-state）：
// 1. 摘要：内核对象与经 JSON 往返后的行摘要一致；卡片摘要含看板渲染的活动字段，不含活动与停滞的纯时钟字段。
// 2. 内核 get-state { delta }：任意视图、任意随机改动序列下（一个事件都不需要），「本地快照 + 增量」逐步等于
//    「此刻的全量快照」，合并后再问必为空；格式不对的请求回全量；全量被预算裁剪时增量以裁剪后的为准；
//    updatedAt 严格递增。
// 3. 前端合并与事件分类：未变的行保持对象身份；答案对不上本地快照时返回 null（调用方取全量）。
// 4. 同步控制器：一个窗口一次请求、同时只飞一个、底稿被换则丢弃重问、不认识的事件 / 出错 / 旧内核 / 周期对账走
//    全量；两个标签页在重复、乱序、丢帧下每一步都收敛到内核的全量快照。
// 断言打真实入口：真 createCoreEngine + dispatchRpc，前端模块直接 import；真渲染见 test/k188-state-sync-render.test.mjs。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { SNAPSHOT_BUDGET, byteLen } from '../src/core/diff-budget.mjs'
import {
  STATE_DELTA_MAX_IDS, STATE_DELTA_ROW_KEYS, STATE_DELTA_VERSION, buildStateDelta, cardDigest, readStateDeltaRequest, stateDigest,
} from '../src/shared/state-delta.mjs'
import {
  STATE_SYNC_DEBOUNCE_MS, buildDeltaRequest, classifyWorkbenchEvent, createStateSync, mergeStateDelta, patchLiveActivity,
  stateSyncMerged,
} from '../frontend/src/lib/state-sync.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
// What HTTP does to every answer and request.
const wire = value => JSON.parse(JSON.stringify(value))
const terminal = t => t.phase === 'done' || t.phase === 'closed'
const sectionsOf = snap => Object.fromEntries(Object.entries(snap).filter(([key]) => !STATE_DELTA_ROW_KEYS.includes(key)))
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise(resolve => setImmediate(resolve)) }

async function withCore(fn) {
  const dir = makeTempRoot('ic-k188-')
  const core = createCoreEngine({
    dataDir: join(dir, 'data'), workspaceDir: join(dir, 'ws'), log: quiet,
    startupRecovery: false, drainOnStartup: false, emitEvent() {},
  })
  try {
    return await fn(core)
  } finally {
    await core.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}

function prng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function seedBoard(db, { finished = 0 } = {}) {
  const projects = [db.createProject({ name: '星图', autoDispatch: false }), db.createProject({ name: '潮汐', autoDispatch: false })]
  const topics = []
  for (let i = 0; i < 7; i += 1) {
    const tp = db.createTopic({ title: `话题 ${i}`, projectId: i % 3 ? projects[i % 2].id : '', autopilot: false })
    for (let m = 0; m < 3; m += 1) db.appendTopicMessage(tp.id, { role: m % 2 ? 'assistant' : 'user', content: `消息 ${i}-${m} ✓ "引号" \\ 反斜杠` })
    topics.push(tp.id)
  }
  const phases = ['todo', 'building', 'review', 'failed', 'done', 'done', 'closed', 'done']
  for (let i = 0; i < 14; i += 1) {
    const { id } = db.createTodo({ projectId: projects[i % 2].id, topicId: i % 4 ? topics[i % topics.length] : '', title: `卡 ${i}`, kind: 'research' })
    db.updateTodo(id, { phase: phases[i % phases.length] })
  }
  // A done lane longer than one page (most of it in the first project).
  for (let i = 0; i < finished; i += 1) {
    const { id } = db.createTodo({ projectId: projects[i % 9 ? 0 : 1].id, topicId: i % 5 ? '' : topics[i % topics.length], title: `已完成 ${i}`, kind: 'research' })
    db.updateTodo(id, { phase: i % 7 ? 'done' : 'closed' })
  }
  return { projects, topics }
}

const PHASES = ['todo', 'building', 'review', 'failed', 'done', 'closed']

// One random change written straight to the database: no event is emitted and none is needed.
function mutate(db, rand, { projects }) {
  const pick = list => list[Math.floor(rand() * list.length)]
  const cards = db.listTodos({ includeArchived: true })
  const shown = cards.filter(c => !c.archived)
  const live = shown.filter(c => !terminal(c))
  // A card to change: more often a live one, as on a working board.
  const target = () => (live.length && rand() < 0.6 ? pick(live) : pick(shown))
  const topics = db.listTopics({ includeArchived: true })
  const out = { todoIds: [], topicIds: [] }
  const op = Math.floor(rand() * 12)
  if (op === 0 || !shown.length) {
    const tp = rand() < 0.7 ? pick(topics) : null
    const { id } = db.createTodo({ projectId: pick(projects).id, topicId: tp?.id || '', title: `新卡 ${Math.floor(rand() * 1e6)}`, kind: 'research' })
    // Half of the new cards are born finished (a card another tab closed at once): only the done page shows them.
    if (rand() < 0.5) db.updateTodo(id, { phase: rand() < 0.5 ? 'done' : 'closed' })
    out.todoIds.push(id)
  } else if (op <= 3) {
    const c = target()
    db.updateTodo(c.id, { phase: pick(PHASES.filter(p => p !== c.phase)) })
    out.todoIds.push(c.id)
  } else if (op === 4) {
    const c = target()
    db.updateTodo(c.id, { title: `${c.title} 改` })
    out.todoIds.push(c.id)
  } else if (op === 5) {
    const c = target()
    if (rand() < 0.5) db.deleteTodo(c.id)
    else db.updateTodo(c.id, { archived: true })
    out.todoIds.push(c.id)
  } else if (op === 6) {
    const c = pick(cards.filter(x => x.archived))
    if (c) {
      db.updateTodo(c.id, { archived: false })
      out.todoIds.push(c.id)
    }
  } else if (op <= 8) {
    const tp = pick(topics)
    db.appendTopicMessage(tp.id, { role: rand() < 0.5 ? 'user' : 'assistant', content: `新消息 ${Math.floor(rand() * 1e6)}` })
    out.topicIds.push(tp.id)
  } else if (op === 9) {
    out.topicIds.push(db.createTopic({ title: `新话题 ${Math.floor(rand() * 1e6)}`, projectId: rand() < 0.5 ? pick(projects).id : '', autopilot: false }).id)
  } else if (op === 10) {
    const tp = pick(topics)
    const kind = Math.floor(rand() * 3)
    if (kind === 0) db.setTopicArchived(tp.id, !tp.archived)
    else if (kind === 1) db.setTopicPinned(tp.id, !tp.pinned)
    else db.updateTopic(tp.id, { title: `${tp.title} 改` })
    out.topicIds.push(tp.id)
  } else if (rand() < 0.5) {
    db.updateSettings({ contextWarnPercent: 50 + Math.floor(rand() * 40) })
  } else {
    db.createProject({ name: `项目 ${Math.floor(rand() * 1e6)}`, autoDispatch: false })
  }
  return out
}

// A snapshot as the page compares it: what travelled as JSON, without the stamp of the answer.
const plain = snap => wire({ ...snap, updatedAt: 0 })

function assertQuiet(res, label) {
  assert.deepEqual(res.delta, { v: STATE_DELTA_VERSION, todoOrder: null, topicOrder: null, gone: [] }, `${label}: a delta answer that changes nothing`)
  assert.deepEqual(res.todos, [], `${label}: no card travels`)
  assert.deepEqual(res.topics, [], `${label}: no topic travels`)
  assert.deepEqual(Object.keys(sectionsOf(res)), [], `${label}: no section travels`)
}

// ── 摘要 ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('#188 摘要：经 JSON 往返的值摘要不变；值不同摘要不同；卡片摘要含活动行各字段、suspicious 与工具，不含活动与停滞的时钟', () => {
  const row = { b: 1, 10: 'x', 2: 'y', gone: undefined, nested: { list: [1.5, -0, 1e21, null, '中文 ✓   "q"'], at: new Date(0) }, big: 'a'.repeat(5000) }
  assert.equal(stateDigest(row), stateDigest(wire(row)))
  assert.equal(stateDigest(wire(row)), stateDigest(wire(wire(row))))
  assert.notEqual(stateDigest(row), stateDigest({ ...row, b: 2 }))
  assert.notEqual(stateDigest({ a: 'ab', b: '' }), stateDigest({ a: 'a', b: 'b' }))
  assert.equal(stateDigest(undefined), stateDigest(undefined))
  assert.notEqual(stateDigest(null), stateDigest(undefined))
  // Same length, different text.
  assert.notEqual(stateDigest({ title: '卡 12' }), stateDigest({ title: '卡 21' }))

  const card = {
    id: 'td-1', phase: 'building', title: '构建', updatedAt: 5,
    stall: { silentMs: 1200, suspicious: false, since: 77, openTools: 1, activeTools: ['bash'] },
    liveActivity: { stage: 'building', startedAt: 40, updatedAt: 50, toolCalls: 3, activeTool: 'bash', lastTool: 'bash', currentCommand: 'npm test', thinking: false },
  }
  const base = cardDigest(card)
  assert.equal(cardDigest(wire(card)), base)
  assert.deepEqual(card.liveActivity.updatedAt, 50, 'the card itself is not touched')
  assert.equal(cardDigest({ ...card, liveActivity: { ...card.liveActivity, updatedAt: 999 } }), base, 'the activity clock moves with every engine delta')
  // Everything the activity line of the board shows.
  for (const shown of [{ stage: 'gate' }, { startedAt: 41 }, { toolCalls: 4 }, { activeTool: '' }, { lastTool: 'rg' }, { currentCommand: 'npm run build' }, { thinking: true }]) {
    assert.notEqual(cardDigest({ ...card, liveActivity: { ...card.liveActivity, ...shown } }), base, JSON.stringify(shown))
  }
  // No activity: the frame that ends it patches null in, the kernel's card has no such key.
  const { liveActivity: _ended, ...idle } = card
  assert.notEqual(cardDigest(idle), base)
  assert.equal(cardDigest({ ...card, liveActivity: null }), cardDigest(idle))
  assert.equal(cardDigest({ ...card, liveActivity: undefined }), cardDigest(idle))
  assert.equal(cardDigest({ ...card, stall: { ...card.stall, silentMs: 999999, since: 1 } }), base, 'stall timers follow the clock')
  assert.notEqual(cardDigest({ ...card, stall: { ...card.stall, suspicious: true } }), base)
  assert.notEqual(cardDigest({ ...card, stall: { ...card.stall, openTools: 2 } }), base)
  assert.notEqual(cardDigest({ ...card, stall: { ...card.stall, activeTools: ['bash', 'rg'] } }), base)
  assert.notEqual(cardDigest({ ...card, stall: null }), base)
  assert.notEqual(cardDigest({ ...card, title: '构建 2' }), base)
  assert.notEqual(cardDigest({ ...card, phase: 'review' }), base)
})

test('#188 增量请求解析：格式不对或超出上限的请求不被当作增量', () => {
  const ok = readStateDeltaRequest({ known: { todos: [['a', 'd1']], topics: [['t', 'd2'], ['u', 7]], sections: { settings: 'd3' } } })
  assert.deepEqual([...ok.todos], [['a', 'd1']])
  assert.deepEqual([...ok.topics], [['t', 'd2'], ['u', '']], 'a digest that is not a string never matches')
  assert.deepEqual(ok.sections, { settings: 'd3' })
  const empty = readStateDeltaRequest({})
  assert.deepEqual([[...empty.todos], [...empty.topics], empty.sections], [[], [], {}], 'an empty request is a client that holds nothing')
  for (const bad of [
    null, undefined, 'x', 1, true, [],
    { known: { todos: {} } }, { known: { todos: 'a' } }, { known: { todos: ['a'] } },
    { known: { topics: [['', 'd']] } }, { known: { topics: [[5, 'd']] } },
    // An id twice is no list order.
    { known: { todos: [['a', 'd'], ['b', 'd'], ['a', 'd']] } },
  ]) {
    assert.equal(readStateDeltaRequest(bad), null, JSON.stringify(bad))
  }
  const many = Array.from({ length: STATE_DELTA_MAX_IDS + 1 }, (_, i) => [`id-${i}`, 'd'])
  assert.equal(readStateDeltaRequest({ known: { todos: many } }), null)
  assert.equal(readStateDeltaRequest({ known: { topics: many } }), null)
  assert.equal(readStateDeltaRequest({ known: { sections: Object.fromEntries(many) } }), null)
  assert.ok(readStateDeltaRequest({ known: { todos: many.slice(1), topics: many.slice(1), sections: Object.fromEntries(many.slice(1)) } }))
})

test('#188 增量构造：行与栏目按摘要取舍，顺序只在与对方不同才发；列表说不成 id 顺序时返回 null（内核改回全量）', () => {
  const snap = {
    todos: [{ id: 'a', phase: 'building', liveActivity: { activeTool: 'bash', updatedAt: 5 } }, { id: 'b', phase: 'done' }],
    topics: [{ id: 't', title: 'T' }], settings: { rev: 1 }, absent: undefined, page: { mode: 'page' }, updatedAt: 9,
  }
  const knownOf = raw => readStateDeltaRequest({ known: raw })
  const same = buildStateDelta(snap, knownOf({
    // The tab's copy of card a was patched from an older frame of the same activity.
    todos: [['a', cardDigest({ id: 'a', phase: 'building', liveActivity: { activeTool: 'bash', updatedAt: 1 } })], ['b', cardDigest(snap.todos[1])]],
    topics: [['t', stateDigest(snap.topics[0])]], sections: { settings: stateDigest(snap.settings) },
  }))
  assert.deepEqual(same, { delta: { v: STATE_DELTA_VERSION, todoOrder: null, topicOrder: null, gone: [] }, todos: [], topics: [], page: snap.page, updatedAt: 9 })
  // The other order, one stale card, a section the snapshot no longer carries and one the client never had.
  const res = buildStateDelta(snap, knownOf({
    todos: [['b', 'stale'], ['a', cardDigest(snap.todos[0])]], topics: [['t', stateDigest(snap.topics[0])], ['u', 'x']],
    sections: { old: 'x', absent: 'x' },
  }))
  assert.deepEqual(res.delta, { v: STATE_DELTA_VERSION, todoOrder: ['a', 'b'], topicOrder: ['t'], gone: ['old', 'absent'] })
  assert.deepEqual(res.todos, [snap.todos[1]])
  assert.deepEqual(res.topics, [])
  assert.deepEqual(res.settings, snap.settings)
  // A client that holds nothing gets everything.
  const all = buildStateDelta(snap, knownOf({}))
  assert.deepEqual([all.todos, all.topics, all.settings, all.delta.todoOrder], [snap.todos, snap.topics, snap.settings, ['a', 'b']])
  for (const [label, broken] of [
    ['an id twice', { ...snap, todos: [...snap.todos, { id: 'a' }] }],
    ['a row without an id', { ...snap, topics: [{ title: 'x' }] }],
    ['a row that is not an object', { ...snap, topics: [null] }],
    ['no list', { ...snap, todos: undefined }],
  ]) {
    assert.equal(buildStateDelta(broken, knownOf({})), null, label)
  }
})

// ── 内核：本地快照 + 增量 == 全量 ───────────────────────────────────────────────────────────────────────────────

// Every shape get-state has: the paged workbench, the board scoped to a project (with and without a page smaller than
// the 100 recent finished cards it adds), archived topics shown, the defaults, one phase page, the whole database.
const VIEWS = [
  ['工作台', {}, ({ topics }) => ({ topicLimit: 4, todoLimit: 3, activeTopicId: topics[5] })],
  ['按项目', { finished: 130 }, ({ topics, projects }) => ({ topicLimit: 3, todoLimit: 100, activeTopicId: topics[0], projectId: projects[0].id })],
  ['按项目小页', { finished: 30 }, ({ projects }) => ({ topicLimit: 2, todoLimit: 2, projectId: projects[1].id })],
  ['含已归档话题', {}, ({ topics }) => ({ topicLimit: 5, todoLimit: 4, activeTopicId: topics[2], includeArchivedTopics: true })],
  ['默认', {}, () => ({})],
  ['单列分页', { finished: 12 }, () => ({ todoLimit: 5, phase: 'done' })],
  ['整库', {}, () => ({ full: true, includeArchived: true })],
]

for (const [name, seedOptions, viewOf] of VIEWS) {
  test(`#188 内核增量（${name}视图）：随机改动、不发任何事件，逐步合并出的快照等于同一时刻的全量快照，随后的增量为空`, async () => {
    for (const seed of [188, 20261217]) {
      await withCore(async core => {
        const rand = prng(seed)
        const made = seedBoard(core.db, seedOptions)
        const view = viewOf(made)
        const get = async input => wire(await core.dispatchRpc('get-state', { ...view, ...input }))
        let held = await get({})
        assert.equal(held.delta, undefined)
        assertQuiet(await get({ delta: wire(buildDeltaRequest(held)) }), `${name}/${seed}: nothing changed`)
        let fullBytes = 0
        let deltaBytes = 0
        for (let step = 0; step < 45; step += 1) {
          for (let i = 1 + Math.floor(rand() * 3); i > 0; i -= 1) mutate(core.db, rand, made)
          const label = `${name}/${seed}/${step}`
          const request = buildDeltaRequest(held)
          assert.ok(request, `${label}: the held snapshot can be the base of a delta`)
          const res = await get({ delta: wire(request) })
          assert.equal(res.delta?.v, STATE_DELTA_VERSION, `${label}: answered as a delta`)
          const merged = mergeStateDelta(held, res)
          assert.ok(merged, `${label}: the answer fits the held snapshot`)
          const full = await get({})
          assert.deepEqual(plain(merged), plain(full), `${label}: held + delta is the full snapshot`)
          assert.ok(res.updatedAt < full.updatedAt, `${label}: the later answer carries the later stamp`)
          assertQuiet(await get({ delta: wire(buildDeltaRequest(merged)) }), `${label}: after the merge`)
          fullBytes += byteLen(full)
          deltaBytes += byteLen(res) + byteLen(request)
          // Never resynchronised: 45 merges on top of each other.
          held = merged
        }
        assert.ok(deltaBytes < fullBytes * 0.6, `${name}/${seed}: delta requests + answers ${deltaBytes} B against ${fullBytes} B of full snapshots`)
      })
    }
  })
}

test('#188 内核增量：视图在两次请求之间变化（换话题、换项目、翻页、显示已归档）时，对着旧视图的快照问出的增量仍合并成新视图的全量', async () => {
  for (const seed of [7, 42, 20261218]) {
    await withCore(async core => {
      const rand = prng(seed)
      const made = seedBoard(core.db, { finished: 40 })
      const views = VIEWS.map(([, , viewOf]) => viewOf(made))
      let view = views[0]
      const get = async input => wire(await core.dispatchRpc('get-state', { ...view, ...input }))
      let held = await get({})
      let switches = 0
      for (let step = 0; step < 60; step += 1) {
        for (let i = Math.floor(rand() * 3); i > 0; i -= 1) mutate(core.db, rand, made)
        if (rand() < 0.4) {
          view = views[Math.floor(rand() * views.length)]
          switches += 1
        }
        const res = await get({ delta: wire(buildDeltaRequest(held)) })
        const merged = mergeStateDelta(held, res)
        assert.ok(merged, `${seed}/${step}: the answer fits`)
        assert.deepEqual(plain(merged), plain(await get({})), `${seed}/${step}: held + delta is the full snapshot of the view asked for`)
        held = merged
      }
      assert.ok(switches >= 12, `${seed}: ${switches} view changes`)
    })
  }
})

test('#188 内核增量：请求在 input 里才回答增量（信封视图里的不算），格式不对一律回全量；不持有任何行的客户端拿到全部', async () => {
  await withCore(async core => {
    const made = seedBoard(core.db)
    const view = { topicLimit: 4, todoLimit: 3, activeTopicId: made.topics[0] }
    const held = wire(await core.dispatchRpc('get-state', view))
    const delta = wire(buildDeltaRequest(held))
    const isFull = snap => snap.delta === undefined && snap.todos.length === held.todos.length && snap.topics.length === held.topics.length && 'settings' in snap
    assertQuiet(wire(await core.dispatchRpc('get-state', { ...view, delta })), 'delta in the input')
    // The view of the HTTP envelope rides along with the delta request (that is how the web client sends it).
    assertQuiet(wire(await core.dispatchRpc('get-state', { delta }, { view })), 'view in the envelope')
    for (const [label, input, opts] of [
      ['no delta', view],
      ['delta in the envelope view', {}, { view: { ...view, delta } }],
      ['delta: string', { ...view, delta: 'yes' }],
      ['delta: array', { ...view, delta: [] }],
      ['delta: bad known', { ...view, delta: { known: { todos: 'x' } } }],
      ['delta: an id twice', { ...view, delta: { known: { todos: [...delta.known.todos, delta.known.todos[0]] } } }],
      ['delta: too many ids', { ...view, delta: { known: { todos: Array.from({ length: STATE_DELTA_MAX_IDS + 1 }, (_, i) => [`x${i}`, 'd']) } } }],
      ['delta: null', { ...view, delta: null }],
    ]) {
      assert.ok(isFull(await core.dispatchRpc('get-state', input, opts)), label)
    }
    // The answer is the caller's own copy, like the full snapshot: whatever is done to it, the kernel's rows stay.
    const before = plain(await core.dispatchRpc('get-state', view))
    const mine = await core.dispatchRpc('get-state', { ...view, delta: {} })
    const scribble = value => {
      if (!value || typeof value !== 'object') return
      for (const child of Object.values(value)) scribble(child)
      if (Array.isArray(value)) value.push('scribble')
      else value.scribble = true
    }
    scribble(mine)
    assert.deepEqual(plain(await core.dispatchRpc('get-state', view)), before)
    // A client that holds nothing: every row and section travels, and merges into the full snapshot.
    const cold = wire(await core.dispatchRpc('get-state', { ...view, delta: {} }))
    assert.equal(cold.delta.v, STATE_DELTA_VERSION)
    assert.deepEqual(cold.delta.todoOrder, held.todos.map(t => t.id))
    assert.deepEqual(plain(mergeStateDelta({ todos: [], topics: [] }, cold)), plain(held))
    // Stale digests: the rows and the one section travel, the order (which the tab has right) does not.
    const stale = {
      known: {
        todos: delta.known.todos.map(([id]) => [id, 'x']), topics: delta.known.topics.map(([id]) => [id, 'x']),
        sections: { ...delta.known.sections, settings: 'x', nope: 'x' },
      },
    }
    const refreshed = wire(await core.dispatchRpc('get-state', { ...view, delta: stale }))
    assert.deepEqual([refreshed.delta.todoOrder, refreshed.delta.topicOrder, refreshed.delta.gone], [null, null, ['nope']])
    assert.deepEqual([refreshed.todos, refreshed.topics, refreshed.settings], [held.todos, held.topics, held.settings])
    assert.equal(refreshed.projects, undefined, 'a section whose digest matches stays home')
    // A section the tab does not name is one it does not hold.
    const { projects: _dropped, ...fewer } = delta.known.sections
    const partial = wire(await core.dispatchRpc('get-state', { ...view, delta: { known: { ...delta.known, sections: fewer } } }))
    assert.deepEqual(Object.keys(sectionsOf(partial)), ['projects'])
    assert.deepEqual(partial.projects, held.projects)
  })
})

test('#188 内核增量：全量被预算裁剪时，增量以裁剪后的快照为准（不把裁掉的内容又送回来）；updatedAt 在同一内核内严格递增', async () => {
  await withCore(async core => {
    const db = core.db
    // The active topic alone fits the budget, the whole snapshot does not: the full answer caps its messages.
    const big = '长'.repeat(20_000)
    const topic = db.createTopic({ title: '长消息', autopilot: false })
    for (let i = 0; i < 20; i += 1) db.appendTopicMessage(topic.id, { role: i % 2 ? 'assistant' : 'user', content: big })
    assert.ok(20 * Buffer.byteLength(big) < SNAPSHOT_BUDGET * 0.85)
    for (let i = 0; i < 40; i += 1) {
      const other = db.createTopic({ title: `旁支 ${i}`, autopilot: false })
      db.appendTopicMessage(other.id, { role: 'user', content: '旁'.repeat(4_000) })
    }
    const view = { activeTopicId: topic.id }
    const get = async input => wire(await core.dispatchRpc('get-state', { ...view, ...input }))
    const held = await get({})
    const active = snap => snap.topics.find(t => t.id === topic.id)
    assert.equal(active(held).messages.length, 10, 'the full snapshot was cut to its budget')
    assert.equal(active(held).messagesOmitted, 10)
    assert.ok(byteLen(held) <= SNAPSHOT_BUDGET)
    assertQuiet(await get({ delta: wire(buildDeltaRequest(held)) }), 'the cut rows are the rows the tab holds')
    db.appendTopicMessage(topic.id, { role: 'user', content: '新的一条' })
    const res = await get({ delta: wire(buildDeltaRequest(held)) })
    assert.deepEqual(res.topics.map(t => t.id), [topic.id])
    assert.equal(res.topics[0].messages.length, 10, 'the row that travels is the cut one')
    assert.equal(res.topics[0].messages.at(-1).content, '新的一条')
    assert.deepEqual(plain(mergeStateDelta(held, res)), plain(await get({})))
  })
  await withCore(async core => {
    seedBoard(core.db)
    const held = wire(await core.dispatchRpc('get-state', {}))
    const delta = wire(buildDeltaRequest(held))
    // Far more answers than one millisecond holds, deltas and full snapshots mixed.
    let last = held.updatedAt
    for (let i = 0; i < 400; i += 1) {
      const snap = await core.dispatchRpc('get-state', i % 2 ? { delta } : i % 4 ? { full: true } : {})
      assert.equal(Boolean(snap.delta), i % 2 === 1)
      assert.ok(snap.updatedAt > last, `call ${i}: ${snap.updatedAt} > ${last}`)
      last = snap.updatedAt
    }
  })
})

// ── 前端：事件分类 / 请求 / 合并 ───────────────────────────────────────────────────────────────────────────────

test('#188 事件分类：core.todo.* 与 core.topic.*（及点名的几类）只是「该问一次增量」，其余一律走全量', () => {
  for (const evt of [
    { type: 'core.todo.updated', data: { todoId: 'a' } },
    { type: 'core.todo.created', data: { todo: { id: 'a', topicId: 't' } } },
    { type: 'core.todo.completed', data: { todoId: 'a', topicId: 't' } },
    { type: 'core.todo.model.applied', data: { todoId: 'a', model: 'x' } },
    // Nothing is read from the payload: a frame without ids asks for the same delta.
    { type: 'core.todo.reordered', data: { count: 3 } },
    { type: 'core.todo.updated' },
    { type: 'core.topic.message', data: { topicId: 't', message: { id: 'm' } } },
    { type: 'core.topic.archived', data: { topicIds: ['t', 'u'] } },
    { type: 'core.wake', data: { topicId: 't', todoId: 'a' } },
    { type: 'core.memory.injection', data: {} },
    { type: 'core.document.injection', data: {} },
    { type: 'core.context.threshold.warn', data: { todoId: 'a' } },
    { type: 'core.failure.quota_probe', data: {} },
  ]) {
    assert.deepEqual(classifyWorkbenchEvent(evt), { kind: 'delta' }, evt.type)
  }
  for (const evt of [
    { type: 'core.project.updated', data: { projectId: 'p' } },
    { type: 'core.schedule.fired', data: { todoId: 'a' } },
    { type: 'core.quota.updated', data: {} },
    { type: 'core.maintenance.stop.confirmed', data: {} },
    { type: 'core.todoX.updated', data: { todoId: 'a' } },
    { type: 'core.wake.up', data: {} },
    { type: 'xcore.todo.updated', data: { todoId: 'a' } },
    { type: 'something.new', data: { todoId: 'a', topicId: 't' } },
    { type: '', data: { todoId: 'a' } },
    { type: 7 },
    {},
    null,
  ]) {
    assert.deepEqual(classifyWorkbenchEvent(evt), { kind: 'full', reason: 'unrecognised-event' }, JSON.stringify(evt))
  }
})

let stamp = 1000
const card = (id, phase = 'building', extra = {}) => ({ id, phase, title: id, projectId: 'p1', topicId: '', updatedAt: (stamp += 1), ...extra })
const topicRow = (id, extra = {}) => ({ id, title: id, messages: [], ...extra })
const pageOf = ({ activeTopicId = '', limit = 200, projectId = '', ...rest } = {}) => ({
  mode: 'page', topics: { activeTopicId }, todos: { limit, projectId, phase: '', liveTruncated: false, ...rest },
})
const snapshot = ({ todos = [], topics = [], page = {}, ...sections } = {}) => ({
  todos, topics, settings: { rev: 1 }, projects: [{ id: 'p1' }],
  page: pageOf({ activeTopicId: topics[0]?.id || '', returned: todos.length, hasMore: false, nextCursor: '', ...page }),
  updatedAt: (stamp += 1), ...sections,
})
const answer = ({ todos = [], topics = [], todoOrder = null, topicOrder = null, gone = [], page = {}, v = STATE_DELTA_VERSION, ...sections } = {}) => ({
  delta: { v, todoOrder, topicOrder, gone }, todos, topics, page: pageOf(page), updatedAt: (stamp += 1), ...sections,
})

test('#188 增量请求：按列表顺序列出每张卡片（含已完成）与每个话题行（含页外行）的摘要，其余栏目各一个摘要；说不成列表则为 null', () => {
  const base = snapshot({
    todos: [card('a'), card('b', 'review'), card('d1', 'done'), card('c1', 'closed')],
    topics: [topicRow('t1'), topicRow('t2'), topicRow('x1', { outOfPage: true })],
  })
  const req = buildDeltaRequest(base)
  assert.deepEqual(Object.keys(req), ['known'])
  assert.deepEqual(req.known.todos, base.todos.map(t => [t.id, cardDigest(t)]))
  assert.deepEqual(req.known.topics, base.topics.map(t => [t.id, stateDigest(t)]))
  assert.deepEqual(req.known.sections, { settings: stateDigest(base.settings), projects: stateDigest(base.projects) })
  assert.ok(readStateDeltaRequest(wire(req)), 'what the kernel accepts')
  // The same rows again are not hashed again, a changed row is.
  const again = buildDeltaRequest({ ...base, todos: [{ ...base.todos[0], title: 'a 改' }, ...base.todos.slice(1)] })
  assert.notEqual(again.known.todos[0][1], req.known.todos[0][1])
  assert.deepEqual(again.known.todos.slice(1), req.known.todos.slice(1))
  // Any view can be the base: a phase page, the whole database.
  assert.ok(buildDeltaRequest({ ...base, page: { mode: 'full' } }))
  assert.ok(buildDeltaRequest({ ...base, page: pageOf({ phase: 'done' }) }))
  assert.equal(buildDeltaRequest(null), null)
  assert.equal(buildDeltaRequest({ ...base, todos: undefined }), null)
  assert.equal(buildDeltaRequest({ ...base, topics: 'x' }), null)
  assert.equal(buildDeltaRequest({ ...base, todos: [card('a'), { title: 'no id' }] }), null)
  assert.equal(buildDeltaRequest({ ...base, todos: [card('a'), null] }), null)
  assert.equal(buildDeltaRequest({ ...base, topics: [topicRow('t1'), topicRow('t1')] }), null, 'an id twice')
  const crowd = Array.from({ length: STATE_DELTA_MAX_IDS + 1 }, (_, i) => card(`n${i}`))
  assert.equal(buildDeltaRequest({ ...base, todos: crowd }), null, 'more rows than a request may list')
  assert.ok(buildDeltaRequest({ ...base, todos: crowd.slice(1) }))
})

test('#188 合并：没有随答案来的行与数组保持对象身份；来的行替换，列表按内核给的顺序重排，没了的栏目移除', () => {
  const [a, b, c] = [card('a'), card('b', 'review'), card('c', 'todo')]
  const [d1, d2] = [card('d1', 'done'), card('d2', 'done')]
  const base = snapshot({
    todos: [c, b, a, d2, d1],
    topics: [topicRow('t1'), topicRow('t2'), topicRow('x1', { outOfPage: true })],
    page: { limit: 2 }, legacy: { on: true },
  })
  const mark = Symbol('request-scoped mark')

  // Nothing travelled.
  const same = mergeStateDelta(base, answer({ page: { activeTopicId: 't1', limit: 2 } }))
  assert.equal(same.todos, base.todos)
  assert.equal(same.topics, base.topics)
  assert.equal(same.settings, base.settings)
  assert.equal(same[stateSyncMerged], true)
  assert.equal(base[stateSyncMerged], undefined, 'the held snapshot is not touched')
  assert.ok(same.updatedAt > base.updatedAt)

  // Rows changed in place: the order held stays (the kernel sent none).
  const a2 = { ...a, title: 'a 改' }
  const t2 = topicRow('t2', { title: 't2 改' })
  const res = answer({ todos: [a2], topics: [t2], settings: { rev: 2 }, gone: ['legacy', 'todos', 'page'], page: { activeTopicId: 't1', limit: 2, hasMore: true } })
  res[mark] = 'kept'
  const out = mergeStateDelta(base, res)
  assert.deepEqual(out.todos.map(t => t.id), ['c', 'b', 'a', 'd2', 'd1'])
  assert.equal(out.todos[2], a2)
  assert.equal(out.todos[1], b, 'an untouched card is the same object')
  assert.deepEqual(out.topics.map(t => t.id), ['t1', 't2', 'x1'])
  assert.equal(out.topics[0], base.topics[0])
  assert.equal(out.topics[1], t2)
  assert.deepEqual(out.settings, { rev: 2 })
  assert.equal(out.projects, base.projects)
  assert.equal('legacy' in out, false, 'a section the kernel no longer sends is gone')
  assert.ok(Array.isArray(out.todos) && out.page, 'the lists and the page are never dropped as sections')
  assert.equal(out.page, res.page)
  assert.equal(out.updatedAt, res.updatedAt)
  assert.equal(out[mark], 'kept')
  assert.equal(out.delta, undefined, 'a merged snapshot is a snapshot')
  assert.deepEqual(base.todos.map(t => t.id), ['c', 'b', 'a', 'd2', 'd1'], 'the held snapshot is not touched')
  assert.equal(base.legacy.on, true)

  // The kernel's order: a new card first, one moved to the done page, one gone; a new topic and one that left.
  const n = card('n', 'todo')
  const c2 = { ...c, phase: 'done' }
  const t3 = topicRow('t3')
  const moved = mergeStateDelta(out, answer({
    todos: [n, c2], todoOrder: ['n', 'b', 'a', 'c', 'd2'], topics: [t3], topicOrder: ['t3', 't1', 'x1'], page: { activeTopicId: 't3', limit: 2 },
  }))
  assert.deepEqual(moved.todos.map(t => t.id), ['n', 'b', 'a', 'c', 'd2'])
  assert.equal(moved.todos[0], n)
  assert.equal(moved.todos[1], b)
  assert.equal(moved.todos[2], a2)
  assert.equal(moved.todos[3], c2)
  assert.deepEqual(moved.topics.map(t => t.id), ['t3', 't1', 'x1'])
  assert.equal(moved.page.topics.activeTopicId, 't3')
  // Only the order changed (nothing travelled), and an order equal to the one held keeps the array.
  const reordered = mergeStateDelta(moved, answer({ todoOrder: ['a', 'b', 'n'], page: { activeTopicId: 't3' } }))
  assert.deepEqual(reordered.todos, [a2, b, n])
  assert.equal(reordered.topics, moved.topics)
  assert.equal(mergeStateDelta(moved, answer({ todoOrder: ['n', 'b', 'a', 'c', 'd2'], page: {} })).todos, moved.todos)
  // The first answer to a tab that holds nothing.
  const cold = mergeStateDelta({ todos: [], topics: [] }, answer({ todos: [a, b], todoOrder: ['a', 'b'], topics: [t3], topicOrder: ['t3'], settings: { rev: 3 } }))
  assert.deepEqual([cold.todos, cold.topics, cold.settings], [[a, b], [t3], { rev: 3 }])
})

test('#188 合并：答案对不上本地快照（版本、缺行、重复、多余的行）时返回 null，由调用方取全量', () => {
  const base = snapshot({ todos: [card('a'), card('b')], topics: [topicRow('t1'), topicRow('x1', { outOfPage: true })] })
  const ok = { page: { activeTopicId: 't1' } }
  assert.ok(mergeStateDelta(base, answer(ok)))
  assert.equal(mergeStateDelta(null, answer(ok)), null)
  assert.equal(mergeStateDelta(base, null), null)
  assert.equal(mergeStateDelta(base, snapshot({ todos: [card('a')], topics: [topicRow('t1')] })), null, 'a full snapshot is not a delta')
  assert.equal(mergeStateDelta(base, answer({ ...ok, v: 2 })), null, 'a delta version this client does not know')
  assert.equal(mergeStateDelta(base, answer({ ...ok, topicOrder: ['t1', 't-unknown'] })), null, 'a listed topic without a row')
  assert.equal(mergeStateDelta(base, answer({ ...ok, todoOrder: ['a', 'zz'] })), null, 'a listed card without a row')
  assert.equal(mergeStateDelta(base, answer({ ...ok, todoOrder: ['a', 'b', 'a'] })), null, 'an id twice in the order')
  assert.equal(mergeStateDelta(base, answer({ ...ok, todos: [card('zz')] })), null, 'a card that travelled but is in no list')
  assert.equal(mergeStateDelta(base, answer({ ...ok, todos: [card('zz')], todoOrder: ['a', 'b'] })), null)
  assert.equal(mergeStateDelta(base, answer({ ...ok, todos: [card('a'), card('a')] })), null, 'a card that travelled twice')
  assert.equal(mergeStateDelta(base, answer({ ...ok, topics: [{ title: 'no id' }] })), null)
  assert.equal(mergeStateDelta(base, { ...answer(ok), todos: undefined }), null)
  assert.equal(mergeStateDelta(base, { ...answer(ok), page: undefined }), null)
  assert.equal(mergeStateDelta({ ...base, topics: undefined }, answer(ok)), null)
})

test('#188 活动遥测：补进本地快照的 liveActivity 进入卡片摘要，由内核对照自己此刻的活动状态；没随答案来的卡片补丁仍在', () => {
  const base = snapshot({ todos: [card('a'), card('b')], topics: [topicRow('t1')] })
  const before = buildDeltaRequest(base).known.todos
  const activity = { stage: 'building', startedAt: 5, updatedAt: 9, toolCalls: 3, activeTool: 'bash', lastTool: 'bash', currentCommand: 'npm test', thinking: false }
  const patched = patchLiveActivity(base, 'a', activity)
  assert.notEqual(patched, base)
  assert.equal(patched.todos[1], base.todos[1])
  assert.equal(patched.todos[0].liveActivity, activity)
  assert.equal(base.todos[0].liveActivity, undefined, 'the snapshot patched is not touched')
  assert.equal(patchLiveActivity(patched, 'a', undefined).todos[0].liveActivity, null)
  assert.equal(patchLiveActivity(base, 'nope', {}), base, 'a card the snapshot does not hold')
  assert.equal(patchLiveActivity(null, 'a', {}), null)
  const told = buildDeltaRequest(patched).known.todos
  assert.notEqual(told[0][1], before[0][1], 'the kernel is told what the tab shows')
  assert.deepEqual(told[1], before[1])
  assert.equal(buildDeltaRequest(patchLiveActivity(patched, 'a', null)).known.todos[0][1], before[0][1], 'an activity that ended is a card without one')

  // What the kernel answers, as it holds the cards at that moment.
  const kernel = cards => ({ ...base, todos: cards })
  const ask = cards => wire(buildStateDelta(kernel(cards), readStateDeltaRequest(wire(buildDeltaRequest(patched)))))
  // The same activity a moment later (only its clock moved): the card stays home, the patched row stays in the tab.
  const quiet = ask([{ ...base.todos[0], liveActivity: { ...activity, updatedAt: 77 } }, base.todos[1]])
  assert.deepEqual(quiet.todos, [])
  assert.equal(mergeStateDelta(patched, quiet).todos[0], patched.todos[0])
  // The kernel is further on (a change whose frame was throttled away): its card travels.
  const thinking = { ...activity, activeTool: '', currentCommand: '', thinking: true, updatedAt: 80 }
  const ahead = ask([{ ...base.todos[0], liveActivity: thinking }, base.todos[1]])
  assert.deepEqual(ahead.todos.map(t => t.id), ['a'])
  assert.deepEqual(mergeStateDelta(patched, ahead).todos[0].liveActivity, thinking)
  // The activity ended and its last frame never arrived: the card comes back without one.
  const ended = ask(base.todos)
  assert.deepEqual(ended.todos.map(t => t.id), ['a'])
  assert.equal(mergeStateDelta(patched, ended).todos[0].liveActivity, undefined)
  // Another card changed: the patch is still there after the merge.
  const b2 = { ...base.todos[1], title: 'b 改' }
  const merged = mergeStateDelta(patched, answer({ todos: [b2], page: { activeTopicId: 't1' } }))
  assert.equal(merged.todos.find(t => t.id === 'a').liveActivity, activity)
  assert.equal(merged.todos.find(t => t.id === 'b'), b2)
})

// ── 同步控制器 ────────────────────────────────────────────────────────────────────────────────────────────────

const todoEvt = (id, type = 'core.todo.updated') => ({ type, data: { todoId: id } })
const topicEvt = (id, type = 'core.topic.message') => ({ type, data: { topicId: id } })
const knownIds = call => call.input.delta.known.todos.map(pair => pair[0])

// The controller with hand-driven timers and a kernel whose answers the test gives one by one.
function rig(options = {}) {
  const timers = new Map()
  const repeats = new Map()
  const calls = []
  const applied = []
  const errors = []
  const log = { armed: 0, cleared: 0, ok: 0 }
  let seq = 0
  const sync = createStateSync({
    fetchState: input => new Promise((resolve, reject) => {
      calls.push({ input, give: resolve, fail: reject })
    }),
    // What applySnapshot does with a snapshot it takes.
    apply: snap => {
      applied.push(snap)
      sync.accept(snap)
    },
    onOk: () => { log.ok += 1 },
    onError: err => errors.push(err),
    setTimer: (fn, ms) => {
      log.armed += 1
      timers.set((seq += 1), { fn, ms })
      return seq
    },
    clearTimer: id => {
      log.cleared += 1
      timers.delete(id)
    },
    setRepeat: (fn, ms) => {
      repeats.set((seq += 1), { fn, ms })
      return seq
    },
    clearRepeat: id => repeats.delete(id),
    ...options,
  })
  const fire = async () => {
    const [id, timer] = [...timers][0] || []
    assert.ok(timer, 'a debounce timer is armed')
    timers.delete(id)
    timer.fn()
    await settle()
  }
  const give = async (value, index = calls.length - 1) => {
    calls[index].give(value)
    await settle()
  }
  const reconcile = async () => {
    for (const r of [...repeats.values()]) r.fn()
    await settle()
  }
  // First load: the workbench asks for the full snapshot.
  const boot = async snap => {
    sync.start()
    const done = sync.requestFull()
    await settle()
    await give(snap)
    await done
  }
  // A snapshot that reaches applySnapshot from elsewhere (the `state` an action RPC returned).
  const external = snap => {
    applied.push(snap)
    sync.accept(snap)
  }
  return { sync, timers, repeats, calls, applied, errors, log, fire, give, reconcile, boot, external }
}

test('#188 同步控制器：一个 180 ms 窗口内的事件合成一次增量请求；首次加载之后没有全量', async () => {
  const r = rig()
  await r.boot(snapshot({ todos: [card('a'), card('b'), card('d', 'done')], topics: [topicRow('t1'), topicRow('t2')] }))
  assert.deepEqual(r.calls[0].input, {}, 'first load asks for the full snapshot')
  assert.deepEqual(r.sync.stats.fullReasons, { requested: 1 })

  for (let i = 0; i < 40; i += 1) r.sync.noteEvent(i % 2 ? todoEvt(i % 4 === 1 ? 'a' : 'b', 'core.todo.model.applied') : topicEvt('t2'))
  assert.equal(r.timers.size, 1)
  assert.equal([...r.timers.values()][0].ms, STATE_SYNC_DEBOUNCE_MS)
  assert.equal(STATE_SYNC_DEBOUNCE_MS, 180)
  assert.deepEqual([r.log.armed, r.log.cleared], [1, 0], 'the window is armed once and never pushed back by later frames')
  assert.equal(r.calls.length, 1, 'nothing is fetched before the window ends')
  await r.fire()
  assert.equal(r.calls.length, 2)
  const { delta } = r.calls[1].input
  assert.deepEqual(Object.keys(r.calls[1].input), ['delta'])
  assert.deepEqual(delta, buildDeltaRequest(r.applied[0]), 'the digests of everything the tab holds, whatever the frames named')
  assert.deepEqual(knownIds(r.calls[1]), ['a', 'b', 'd'])
  assert.deepEqual(delta.known.topics.map(pair => pair[0]), ['t1', 't2'])
  const a2 = { ...r.applied[0].todos[0], title: 'a 改', updatedAt: (stamp += 1) }
  await r.give(answer({ todos: [a2], page: { activeTopicId: 't1' } }))
  assert.equal(r.applied.length, 2)
  assert.equal(r.applied[1][stateSyncMerged], true)
  assert.equal(r.applied[1].todos.find(t => t.id === 'a'), a2)
  assert.equal(r.applied[1].todos.find(t => t.id === 'b'), r.applied[0].todos[1])
  assert.equal(r.sync.base(), r.applied[1])
  assert.deepEqual({ ...r.sync.stats, fullReasons: undefined }, { full: 1, delta: 1, discarded: 0, errors: 0, events: 40, fullReasons: undefined })
  assert.equal(r.log.ok, 2)

  // Ten windows of frames: ten delta requests, still one full snapshot.
  for (let w = 0; w < 10; w += 1) {
    for (let i = 0; i < 5; i += 1) r.sync.noteEvent(todoEvt('a'))
    await r.fire()
    await r.give(answer({ page: { activeTopicId: 't1' } }))
  }
  assert.equal(r.calls.length, 12)
  assert.ok(r.calls.slice(1).every(call => call.input.delta), 'every request after the first load is a delta')
  assert.deepEqual([r.sync.stats.full, r.sync.stats.delta], [1, 11])
  assert.equal(r.log.cleared, 0)
})

test('#188 同步控制器：同时只有一个请求在途；在途期间到的事件等自己的窗口，不叠加请求', async () => {
  const r = rig()
  await r.boot(snapshot({ todos: [card('a'), card('b')], topics: [topicRow('t1')] }))
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.equal(r.calls.length, 2)
  // Frames during the flight: their window is armed, its end does not start a second request.
  r.sync.noteEvent(todoEvt('b'))
  r.sync.noteEvent(topicEvt('t1'))
  assert.equal(r.timers.size, 1)
  await r.fire()
  assert.equal(r.calls.length, 2, 'the request in flight is alone')
  const n = card('n')
  await r.give(answer({ todos: [n], todoOrder: ['n', 'a', 'b'], page: { activeTopicId: 't1' } }), 1)
  assert.equal(r.calls.length, 3, 'the waiting window goes as soon as the first answer is in')
  assert.deepEqual(knownIds(r.calls[2]), ['n', 'a', 'b'], 'asked against the snapshot the first answer left')
  // Frames whose window has not ended when the answer comes keep waiting for it.
  r.sync.noteEvent(todoEvt('a'))
  await r.give(answer({ page: { activeTopicId: 't1' } }), 2)
  assert.equal(r.calls.length, 3)
  assert.equal(r.timers.size, 1)
  await r.fire()
  assert.equal(r.calls.length, 4)
  assert.ok(r.calls[3].input.delta)
  // No frame, no request.
  await r.give(answer({ page: { activeTopicId: 't1' } }), 3)
  assert.equal(r.timers.size, 0)
  assert.equal(r.calls.length, 4)
})

test('#188 同步控制器：答案在途时本地快照被换（如操作返回的 state）→ 丢弃并对着新快照重问；连续两次则取全量', async () => {
  const r = rig()
  const first = snapshot({ todos: [card('a'), card('b')], topics: [topicRow('t1')] })
  await r.boot(first)
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  const asked = r.calls[1].input.delta.known.todos
  // An action RPC returned `state`: card b changed, the delta in flight was compared against the old b.
  const second = snapshot({ todos: [first.todos[0], { ...first.todos[1], title: 'b 改', updatedAt: (stamp += 1) }], topics: first.topics })
  r.external(second)
  await r.give(answer({ todos: [{ ...first.todos[0], title: 'a 旧答案' }], page: { activeTopicId: 't1' } }), 1)
  assert.equal(r.sync.stats.discarded, 1)
  assert.equal(r.applied.at(-1), second, 'the late answer is not merged')
  assert.equal(r.calls.length, 3, 'asked again at once')
  assert.deepEqual(r.calls[2].input.delta, buildDeltaRequest(second), 'against the snapshot held now')
  assert.notDeepEqual(r.calls[2].input.delta.known.todos, asked)
  // The same again during the second try: no third delta, the full snapshot.
  r.external(snapshot({ todos: second.todos, topics: first.topics }))
  await r.give(answer({ page: { activeTopicId: 't1' } }), 2)
  assert.equal(r.sync.stats.discarded, 2)
  assert.equal(r.calls.length, 4)
  assert.deepEqual(r.calls[3].input, {})
  const third = snapshot({ todos: second.todos, topics: first.topics })
  await r.give(third, 3)
  assert.equal(r.applied.at(-1), third)
  assert.equal(r.sync.stats.fullReasons['base-moved'], 1)
  assert.equal(r.sync.stats.delta, 0)
  // And deltas again afterwards.
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.ok(r.calls[4].input.delta)
})

test('#188 同步控制器：活动遥测补进底稿（patchBase）不算换底稿：在途答案照常合并，补丁在合并结果里', async () => {
  const r = rig()
  await r.boot(snapshot({ todos: [card('a'), card('b')], topics: [topicRow('t1')] }))
  r.sync.noteEvent(todoEvt('b'))
  await r.fire()
  const asked = r.calls[1].input.delta.known.todos
  // A core.todo.activity frame arrives while the delta is on its way.
  const activity = { activeTool: 'bash', currentCommand: 'npm test' }
  r.sync.patchBase(base => patchLiveActivity(base, 'a', activity))
  assert.deepEqual(r.sync.base().todos[0].liveActivity, activity)
  r.sync.patchBase(() => null)
  assert.deepEqual(r.sync.base().todos[0].liveActivity, activity, 'a patch that returns nothing keeps the base')
  const b2 = { ...r.applied[0].todos[1], title: 'b 改', updatedAt: (stamp += 1) }
  await r.give(answer({ todos: [b2], page: { activeTopicId: 't1' } }), 1)
  assert.equal(r.sync.stats.discarded, 0, 'the answer was compared against the same rows')
  assert.equal(r.applied.length, 2)
  assert.deepEqual(r.applied[1].todos.find(t => t.id === 'a').liveActivity, activity, 'the merge did not undo the patch')
  assert.equal(r.applied[1].todos.find(t => t.id === 'b'), b2)
  r.sync.noteEvent(todoEvt('b'))
  await r.fire()
  const told = r.calls[2].input.delta.known.todos.find(pair => pair[0] === 'a')
  assert.notDeepEqual(told, asked.find(pair => pair[0] === 'a'))
  assert.deepEqual(told, ['a', cardDigest({ ...r.applied[0].todos[0], liveActivity: activity })], 'the next request tells the kernel the activity the tab shows')
})

test('#188 同步控制器：不认识的事件、尚无快照、本地快照说不成列表 → 全量', async () => {
  const cold = rig()
  cold.sync.start()
  cold.sync.noteEvent(todoEvt('a'))
  await cold.fire()
  assert.deepEqual(cold.calls[0].input, {})
  assert.deepEqual(cold.sync.stats.fullReasons, { 'no-snapshot-yet': 1 })

  const r = rig()
  await r.boot(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  const full = async (evt, reason, count = 1) => {
    const before = r.calls.length
    r.sync.noteEvent(evt)
    await r.fire()
    assert.equal(r.calls.length, before + 1)
    assert.deepEqual(r.calls.at(-1).input, {}, reason)
    await r.give(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
    assert.equal(r.sync.stats.fullReasons[reason], count, reason)
    assert.equal(r.applied.at(-1)[stateSyncMerged], undefined)
  }
  await full({ type: 'core.project.updated', data: { projectId: 'p1' } }, 'unrecognised-event')
  await full({ type: 'core.quota.updated', data: {} }, 'unrecognised-event', 2)
  // One frame the sync cannot place makes the whole window a full snapshot.
  r.sync.noteEvent(todoEvt('a'))
  r.sync.noteEvent({ type: 'core.future.thing', data: {} })
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.deepEqual(r.calls.at(-1).input, {})
  await r.give(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  assert.equal(r.sync.stats.fullReasons['unrecognised-event'], 3)
  // A recognised frame afterwards: a delta again.
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.ok(r.calls.at(-1).input.delta)
  await r.give(answer({ page: { activeTopicId: 't1' } }))
  assert.equal(r.sync.stats.delta, 1)
  // A snapshot whose rows cannot be listed (an id twice) is no base for a delta.
  r.external(snapshot({ todos: [card('a'), card('a')], topics: [topicRow('t1')] }))
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.deepEqual(r.calls.at(-1).input, {})
  await r.give(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  assert.equal(r.sync.stats.fullReasons['no-delta-base'], 1)
})

test('#188 同步控制器：旧内核（答案不是增量）→ 当全量用并暂不再问增量，周期对账或 SSE 重连后再试；答案合不上 → 全量', async () => {
  const r = rig()
  await r.boot(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.ok(r.calls[1].input.delta)
  // A kernel that does not know `delta` ignores it and answers get-state as it always did.
  const old = snapshot({ todos: [card('a'), card('n')], topics: [topicRow('t1')] })
  await r.give(old, 1)
  assert.equal(r.applied.at(-1), old)
  assert.equal(r.sync.stats.fullReasons['kernel-sent-full'], 1)
  assert.equal(r.sync.stats.delta, 0)
  for (let i = 0; i < 3; i += 1) {
    r.sync.noteEvent(todoEvt('a'))
    await r.fire()
    assert.deepEqual(r.calls.at(-1).input, {}, 'full snapshots from now on')
    await r.give(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  }
  assert.equal(r.sync.stats.fullReasons['kernel-without-delta'], 3)
  // The reconcile tick tries a delta again (the kernel may have been replaced without the stream noticing).
  const beforeTick = r.calls.length
  await r.reconcile()
  assert.equal(r.calls.length, beforeTick, 'nothing was merged since the last full snapshot: the tick itself fetches nothing')
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.ok(r.calls.at(-1).input.delta)
  await r.give(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  assert.equal(r.sync.stats.fullReasons['kernel-sent-full'], 2, 'still the old kernel')
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.deepEqual(r.calls.at(-1).input, {})
  await r.give(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  r.sync.noteConnected()
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.ok(r.calls.at(-1).input.delta, 'a new connection may be a new kernel')
  // An answer that lists a topic the tab has no row for cannot be merged.
  await r.give(answer({ topicOrder: ['t1', 't-unknown'], page: { activeTopicId: 't1' } }))
  assert.deepEqual(r.calls.at(-1).input, {})
  const healed = snapshot({ todos: [card('a')], topics: [topicRow('t1'), topicRow('t-unknown')] })
  await r.give(healed)
  assert.equal(r.applied.at(-1), healed)
  assert.equal(r.sync.stats.fullReasons['answer-does-not-fit'], 1)
  assert.equal(r.sync.stats.delta, 0)
  assert.equal(r.errors.length, 0)
  // That was one bad answer, not a kernel without deltas.
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.ok(r.calls.at(-1).input.delta)
})

test('#188 同步控制器：请求失败 → 报错、不热重试，下一次同步取全量；周期对账只在合并过增量后取全量', async () => {
  const r = rig()
  await r.boot(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  r.calls[1].fail(new Error('kernel is restarting'))
  await settle()
  assert.equal(r.errors.length, 1)
  assert.equal(r.errors[0].message, 'kernel is restarting')
  assert.equal(r.sync.stats.errors, 1)
  assert.equal(r.calls.length, 2, 'no retry loop')
  assert.equal(r.timers.size, 0)
  // The next frame: whatever the failed request was about is unknown, so the full snapshot.
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  assert.deepEqual(r.calls[2].input, {})
  await r.give(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  assert.equal(r.sync.stats.fullReasons['after-error'], 1)
  assert.equal(r.log.ok, 2)

  // Reconcile timer: nothing merged since the last full snapshot → nothing to do.
  assert.equal(r.repeats.size, 1)
  assert.equal([...r.repeats.values()][0].ms, 60_000)
  await r.reconcile()
  assert.equal(r.calls.length, 3)
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  await r.give(answer({ page: { activeTopicId: 't1' } }))
  assert.equal(r.sync.stats.delta, 1)
  await r.reconcile()
  assert.equal(r.calls.length, 5)
  assert.deepEqual(r.calls[4].input, {})
  await r.give(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  assert.equal(r.sync.stats.fullReasons.reconcile, 1)
  await r.reconcile()
  assert.equal(r.calls.length, 5, 'the full snapshot reset the count')
  // A failed request is also picked up by the reconcile timer when no frame follows.
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  r.calls[5].fail(new Error('again'))
  await settle()
  await r.reconcile()
  assert.deepEqual(r.calls[6].input, {})
})

test('#188 同步控制器：requestFull 在快照应用后兑现；排在在途请求之后；stop 之后不再应用任何答案', async () => {
  const r = rig()
  await r.boot(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  r.sync.noteEvent(todoEvt('a'))
  await r.fire()
  let done = 0
  // Also used as an onClick handler: a DOM event is not a reason.
  const p1 = r.sync.requestFull({ type: 'click' }).then(() => { done += 1 })
  const p2 = r.sync.requestFull('view').then(() => { done += 1 })
  await settle()
  assert.equal(r.calls.length, 2, 'the delta in flight goes first')
  assert.equal(done, 0)
  await r.give(answer({ page: { activeTopicId: 't1' } }), 1)
  assert.equal(r.calls.length, 3)
  assert.deepEqual(r.calls[2].input, {})
  assert.equal(done, 0)
  const full = snapshot({ todos: [card('a')], topics: [topicRow('t1')] })
  await r.give(full, 2)
  await Promise.all([p1, p2])
  assert.equal(done, 2)
  assert.equal(r.applied.at(-1), full)
  assert.equal(r.sync.stats.fullReasons.requested, 2, 'boot + the two calls answered by one snapshot')
  assert.equal(r.calls.length, 3)

  // A failing full snapshot still settles the promise (the caller shows bootError through onError).
  const p3 = r.sync.requestFull()
  await settle()
  r.calls[3].fail(new Error('down'))
  await p3
  assert.equal(r.errors.length, 1)

  // stop() with a delta on its way: its answer is dropped as well.
  const d = rig()
  await d.boot(snapshot({ todos: [card('a')], topics: [topicRow('t1')] }))
  d.sync.noteEvent(todoEvt('a'))
  await d.fire()
  assert.ok(d.calls[1].input.delta)
  d.sync.stop()
  await d.give(answer({ todos: [card('a')], page: { activeTopicId: 't1' } }), 1)
  assert.equal(d.applied.length, 1, 'a delta answer that arrives after stop is dropped')
  assert.equal(d.sync.stats.delta, 0)

  r.sync.noteEvent(todoEvt('a'))
  const p4 = r.sync.requestFull()
  await settle()
  const before = r.applied.length
  r.sync.stop()
  assert.equal(r.timers.size, 0)
  assert.equal(r.repeats.size, 0)
  await r.give(snapshot({ todos: [card('zz')], topics: [topicRow('t1')] }))
  await p4
  assert.equal(r.applied.length, before, 'an answer that arrives after stop is dropped')
  r.sync.noteEvent(todoEvt('a'))
  assert.equal(r.timers.size, 0)
  await r.sync.requestFull()
  assert.equal(r.calls.length, 5)
})

// ── 控制器 + 真内核：两个标签页 ────────────────────────────────────────────────────────────────────────────────

// One browser tab: its own controller and snapshot against the shared kernel, timers fired by the test.
function tab(get) {
  const timers = []
  const self = { state: null, repeat: null }
  self.sync = createStateSync({
    fetchState: input => get(input),
    apply: snap => {
      if (self.state && snap.updatedAt < self.state.updatedAt) return
      self.state = snap
      self.sync.accept(snap)
    },
    onError: err => { throw err },
    setTimer: fn => timers.push(fn), clearTimer() {},
    setRepeat: fn => { self.repeat = fn; return 1 }, clearRepeat() {},
  })
  self.sync.start()
  self.drain = async () => {
    while (timers.length) {
      timers.shift()()
      await settle()
    }
  }
  self.reconcile = async () => {
    self.repeat()
    await settle()
  }
  return self
}

test('#188 两个标签页：一个按序收全部事件，另一个收到重复、乱序且丢掉大半的事件，二者每一步都等于内核此刻的全量快照', async () => {
  await withCore(async core => {
    const rand = prng(42)
    const made = seedBoard(core.db, { finished: 20 })
    const view = { topicLimit: 4, todoLimit: 12, activeTopicId: made.topics[3] }
    const get = async input => wire(await core.dispatchRpc('get-state', { ...view, ...input }))
    const [a, b] = [tab(get), tab(get)]
    await Promise.all([a.sync.requestFull(), b.sync.requestFull()])
    let dropped = 0
    let kept = 0
    for (let step = 0; step < 60; step += 1) {
      const frames = []
      for (let i = 1 + Math.floor(rand() * 3); i > 0; i -= 1) {
        const m = mutate(core.db, rand, made)
        for (const id of m.todoIds) frames.push(todoEvt(id))
        for (const id of m.topicIds) frames.push(topicEvt(id, 'core.topic.updated'))
      }
      // Whatever else happened, some card or topic frame reaches each tab in every step (a model switch, a heartbeat).
      const beat = todoEvt('td-anything', 'core.todo.model.applied')
      for (const f of [...frames, beat]) a.sync.noteEvent(f)
      // Tab b: every frame twice, newest first, three quarters of them lost.
      for (const f of [...frames, ...frames].reverse()) {
        if (rand() < 0.75) dropped += 1
        else {
          kept += 1
          b.sync.noteEvent(f)
        }
      }
      b.sync.noteEvent(beat)
      await a.drain()
      await b.drain()
      const full = plain(await get({}))
      assert.deepEqual(plain(a.state), full, `step ${step}: the tab with every frame`)
      assert.deepEqual(plain(b.state), full, `step ${step}: the tab with repeated, reordered and lost frames`)
    }
    assert.ok(dropped >= 100 && kept >= 20, `${dropped} frames dropped, ${kept} delivered out of order`)
    assert.equal(a.sync.stats.full + b.sync.stats.full, 2, 'one full snapshot per tab: its first load')
    assert.deepEqual([a.sync.stats.delta, b.sync.stats.delta], [60, 60], 'one delta per step and tab')
    assert.deepEqual([a.sync.stats.discarded, b.sync.stats.errors], [0, 0])
    // The periodic reconciliation replaces the merged snapshot by the kernel's own.
    assert.equal(a.state[stateSyncMerged], true)
    await a.reconcile()
    assert.equal(a.state[stateSyncMerged], undefined)
    assert.equal(a.sync.stats.fullReasons.reconcile, 1)
    assert.deepEqual(plain(a.state), plain(await get({})))
  })
})

test('#188 丢事件：没有任何帧点名的改动（已完成页的新卡与改名、删除、话题、设置、项目）都由下一次增量补回', async () => {
  await withCore(async core => {
    const db = core.db
    const project = db.createProject({ name: '星图', autoDispatch: false })
    const topic = db.createTopic({ title: '离线地图', autopilot: false })
    const other = db.createTopic({ title: '另一个话题', autopilot: false })
    const live = db.createTodo({ projectId: project.id, topicId: topic.id, title: '进行中', kind: 'research' }).id
    db.updateTodo(live, { phase: 'building' })
    const quietLive = db.createTodo({ projectId: project.id, title: '另一张进行中', kind: 'research' }).id
    const done = db.createTodo({ projectId: project.id, title: '已完成', kind: 'research' }).id
    db.updateTodo(done, { phase: 'done' })
    const get = async input => wire(await core.dispatchRpc('get-state', { activeTopicId: topic.id, ...input }))
    const t = tab(get)
    await t.sync.requestFull()
    const cardOf = id => t.state.todos.find(c => c.id === id)

    // Changes whose frames never arrive: live and finished cards, ten cards closed elsewhere, a topic, settings, a
    // project. Then one frame about an unrelated topic.
    db.updateTodo(quietLive, { title: '另一张进行中（改）' })
    db.updateTodo(done, { title: '已完成（改）' })
    const closed = []
    for (let i = 0; i < 10; i += 1) {
      const { id } = db.createTodo({ projectId: project.id, title: `别处关闭 ${i}`, kind: 'research' })
      db.updateTodo(id, { phase: 'closed' })
      closed.push(id)
    }
    const gone = db.createTodo({ projectId: project.id, title: '会被删除', kind: 'research' }).id
    db.appendTopicMessage(other.id, { role: 'user', content: '没有事件的消息' })
    db.updateSettings({ contextWarnPercent: 61 })
    const added = db.createProject({ name: '潮汐', autoDispatch: false })
    t.sync.noteEvent(topicEvt('tp-unrelated', 'core.topic.archived'))
    await t.drain()
    assert.equal(t.sync.stats.delta, 1)
    assert.equal(cardOf(quietLive).title, '另一张进行中（改）')
    assert.equal(cardOf(done).title, '已完成（改）', 'a finished card nobody named')
    for (const id of closed) assert.equal(cardOf(id)?.phase, 'closed', 'a card created and closed without a frame')
    assert.ok(cardOf(gone))
    assert.equal(t.state.topics.find(x => x.id === other.id).messages.at(-1).content, '没有事件的消息')
    assert.equal(t.state.settings.contextWarnPercent, 61)
    assert.ok(t.state.projects.some(p => p.id === added.id))
    assert.deepEqual(plain(t.state), plain(await get({})))

    // Deleted, archived and finished without frames.
    db.deleteTodo(gone)
    db.updateTodo(closed[0], { archived: true })
    db.updateTodo(quietLive, { phase: 'done' })
    db.setTopicArchived(other.id, true)
    t.sync.noteEvent(todoEvt(live))
    await t.drain()
    assert.equal(cardOf(gone), undefined)
    assert.equal(cardOf(closed[0]), undefined)
    assert.equal(cardOf(quietLive).phase, 'done')
    assert.equal(t.state.topics.some(x => x.id === other.id), false)
    assert.deepEqual(plain(t.state), plain(await get({})))
    assert.deepEqual([t.sync.stats.full, t.sync.stats.delta], [1, 2], 'no full snapshot after the first load')
  })
})

// ── 接线 ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('#188 接线：SSE 事件交给同步控制器（不再定时整份重取），重连与视图变化取全量，applySnapshot 登记本地快照', () => {
  const app = readFileSync(new URL('../frontend/src/App.jsx', import.meta.url), 'utf8')
  const handler = app.slice(app.indexOf('const closeSse = openWorkbenchStream('), app.indexOf('return () => {\n      active = false'))
  assert.ok(handler.length > 500, 'the SSE handler was found')
  assert.match(handler, /if \(type === 'core\.todo\.runlog\.appended'\) return\n[\s\S]{0,400}sync\.noteEvent\(evt\)\n/)
  assert.doesNotMatch(handler, /setTimeout\(/, 'no timer of its own')
  assert.doesNotMatch(handler, /rpc\('get-state'/)
  assert.equal(handler.match(/refreshState\(\)/g)?.length, 1, 'the only full snapshot the stream asks for itself:')
  assert.match(handler, /sync\.noteConnected\(\)\n\s+if \(reconnecting\) \{\n[^\n]*\n\s+refreshState\(\)/, 'the one after a reconnect')
  assert.match(handler, /setState\(prev => patchLiveActivity\(prev, tid, liveActivity\)\)\n[^\n]*\n\s+sync\.patchBase\(base => patchLiveActivity\(base, tid, liveActivity\)\)/)
  assert.match(app, /const refreshState = useCallback\(\(\) => stateSyncRef\.current\.requestFull\(\), \[\]\)/)
  assert.match(app, /setRpcView\(JSON\.parse\(viewKey\)\)\n[\s\S]{0,160}refreshState\(\)\n\s+\}, \[viewKey, refreshState\]\)/, 'a view change asks for the full snapshot')
  assert.match(app, /if \(snap\.updatedAt\) latestSnapshotAt\.current = snap\.updatedAt\n\s+stateSyncRef\.current\.accept\(snap\)\n/, 'only a snapshot that passed the staleness check becomes the base')
  assert.match(app, /fetchState: input => rpc\('get-state', input\),\n\s+apply: snap => applySnapshotRef\.current\?\.\(snap\),\n/)
  assert.equal(app.match(/rpc\('get-state'/g)?.length, 2, 'the first load and the sync controller are the only callers of get-state')
})
