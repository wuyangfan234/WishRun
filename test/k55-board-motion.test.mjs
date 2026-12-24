// @tier unit
// #55 Board motion rules (pure) + the source / CSS invariants of the run effects and the confetti gate.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  MAX_FX_CARDS, advanceSeen, completionKey, detectCompletions, pickFxCards, planLaneMove,
} from '../frontend/src/lib/card-motion.js'

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const rect = (left, top, w = 260, h = 100) => ({ left, top, width: w, height: h, right: left + w, bottom: top + h })

test('#55 planLaneMove: visible hops fly at any distance, missing cards start at their old lane head', () => {
  const viewport = { width: 1440, height: 900 }
  assert.deepEqual(planLaneMove(rect(300, 200), rect(600, 120)), { mode: 'flip', dx: -300, dy: 80 })
  assert.deepEqual(planLaneMove(null, rect(600, 120), { laneRect: rect(300, 60, 44, 700), viewport }),
    { mode: 'flip', dx: -408, dy: -60 })
  assert.equal(planLaneMove(null, rect(600, 120)).mode, 'fade', 'no visible origin or lane')
  assert.equal(planLaneMove(rect(0, 0), rect(1100, 0), { viewport }).mode, 'flip')
  assert.equal(planLaneMove(rect(0, -400), rect(300, 100), { viewport }).mode, 'fade')
  assert.equal(planLaneMove(rect(0, 0), rect(1440, 100), { viewport }).mode, 'fade')
  assert.equal(planLaneMove(rect(10, 10), rect(10, 10)).mode, 'none')
})

test('#55 detectCompletions: only a seen card going non-done → done; first paint, stale snapshots and repeats do not fire', () => {
  const s0 = [{ id: 'a', phase: 'merging', updatedAt: 10 }, { id: 'b', phase: 'done', updatedAt: 5 }]
  assert.deepEqual(detectCompletions(null, s0), [], 'first paint is a baseline')
  let seen = advanceSeen(null, s0)
  const s1 = [{ id: 'a', phase: 'done', updatedAt: 20 }, { id: 'b', phase: 'done', updatedAt: 5 }, { id: 'c', phase: 'done', updatedAt: 1 }]
  assert.deepEqual(detectCompletions(seen, s1).map(c => c.id), ['a'], 'b was already done, c never seen')
  seen = advanceSeen(seen, s1)
  assert.deepEqual(detectCompletions(seen, s1), [], 're-render of the same snapshot: nothing')
  // Out-of-order older snapshot (a still merging @15) must not look like a new transition afterwards.
  const stale = [{ id: 'a', phase: 'merging', updatedAt: 15 }]
  assert.deepEqual(detectCompletions(seen, stale), [])
  seen = advanceSeen(seen, stale)
  assert.equal(seen.get('a').phase, 'done', 'the high-water view keeps the newer done state')
  assert.deepEqual(detectCompletions(seen, s1), [])
  assert.equal(completionKey({ id: 'a', updatedAt: 20 }), 'done:a:20')
  // Two cards finishing in the same snapshot each get their own key.
  const pair = detectCompletions(advanceSeen(null, [{ id: 'x', phase: 'building', updatedAt: 1 }, { id: 'y', phase: 'reviewing', updatedAt: 1 }]),
    [{ id: 'x', phase: 'done', updatedAt: 2 }, { id: 'y', phase: 'done', updatedAt: 3 }])
  assert.deepEqual(pair.map(completionKey), ['done:x:2', 'done:y:3'])
})

test('#55 pickFxCards: run effects only on building/reviewing/merging, at most 6', () => {
  const cards = [
    ...Array.from({ length: 9 }, (_, i) => ({ id: `r${i}`, phase: ['building', 'reviewing', 'merging'][i % 3] })),
    { id: 'q', phase: 'queued' }, { id: 'd', phase: 'done' },
  ]
  const ids = pickFxCards(cards)
  assert.equal(ids.size, MAX_FX_CARDS)
  assert.ok(!ids.has('q') && !ids.has('d'))
})

test('#55 confetti: once-per-key gate, global particle cap, canvas self-destroys, reduced motion = static highlight', () => {
  const src = read('frontend/src/lib/confetti.js')
  assert.match(src, /export function shouldCelebrate\(key\)/)
  assert.match(src, /CONFETTI_MAX_PARTICLES = \d+/)
  assert.match(src, /else unmount\(\)/, 'canvas removed when the last particle dies')
  assert.match(src, /is-celebrated/)
  const board = read('frontend/src/components/KanbanBoard.jsx')
  assert.match(board, /useLayoutEffect\(/)
  assert.match(board, /detectCompletions\(prevSeen, todos\)/, 'trigger is the observed data transition')
  assert.match(board, /shouldCelebrate\(completionKey\(card\)\)/)
  assert.match(board, /anim\.finished\.then\(fire, fire\)/, 'burst after the card reached its final rect')
  assert.doesNotMatch(board.split('useLayoutEffect(')[0], /burstAt\(/, 'never fired from render')
})

test('#55 CSS: effects are token-only, compositor-only loops, reduced-motion fallbacks, block sits before #81', () => {
  const css = read('frontend/src/styles/app.css')
  const at = css.indexOf('#55 Run log tab, running-card effects')
  assert.ok(at > 0 && at < css.indexOf('#81 Mobile touch targets'))
  const block = css.slice(at, css.indexOf('#81 Mobile touch targets'))
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(/)
  for (const sel of ['.ic-card-beam', '.ic-card-orb', '.ic-confetti-canvas', '.ic-runlog-row', '.ic-runlog-alert', '.ic-todo-card.is-celebrated']) {
    assert.ok(block.includes(sel), sel)
  }
  const keyframes = [...block.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n\}/g)].map(m => m[1])
  assert.ok(keyframes.length >= 2)
  for (const k of keyframes) assert.doesNotMatch(k, /\b(width|height|top|left|background|border)\b\s*:/, 'loops animate transform/opacity only')
  assert.match(block, /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none/)
  assert.match(block, /var\(--text-accent\)/)
})
