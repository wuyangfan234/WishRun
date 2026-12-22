// #298. Offline comparison of the memory home: category and recency order against task relevance.
// Read-only and deterministic. Scores come from the in-process statistics, which the SQLite FTS5 path
// reproduces exactly (test/k298-memory-relevance.test.mjs), so this needs no database.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { memoryInScope } from '../src/core/knowledge-scope.mjs'
import { memoryTaskContext, scoreMemories, taskTerms, tokenizedStats } from '../src/core/memory-fts.mjs'
import { buildMemoryHome } from '../src/core/memory-home.mjs'
import { isGuardrailMemory, sha256Hex } from '../src/core/memory-ops.mjs'
import { actors, clock, memories, profiles, tasks } from '../test/fixtures/recall-memory.mjs'

const ratio = (n, d) => ({ n, d, value: d ? Number((n / d).toFixed(6)) : null })
const conventionIds = new Set(memories.filter(m => m.category === 'convention').map(m => m.id))
const open = id => !conventionIds.has(id)

// db.listInjectableMemories applies exactly this filter in SQL before anything is ranked.
function candidates(rows, actor) {
  return rows.filter(m => m.status === 'approved' && !m.archivedAt && memoryInScope(m, actor))
}

export function select(rows, actor, task, { scoring, ...options } = {}) {
  const scoped = candidates(rows, actor)
  const context = task && memoryTaskContext({ todo: task })
  const terms = context ? taskTerms(context) : []
  const relevance = terms.length ? scoreMemories(tokenizedStats(scoped, terms), terms, scoring) : null
  return buildMemoryHome(scoped, { ...actor, env: {}, relevance, ...options })
}

function evaluate(rows, task, options) {
  const actor = actors[task.actor]
  const visible = rows.filter(m => actor.inject.includes(m.id))
  assert.deepEqual(candidates(rows, actor).map(m => m.id).sort(), visible.map(m => m.id).sort(), 'scope labels')
  const before = select(rows, actor, null)
  const after = select(rows, actor, task, options)
  // Counterfactual: with every row this identity may not inject removed, nothing may change.
  assert.ok(isDeepStrictEqual(after, select(visible, actor, task, options)), task.id + ' changed with forbidden rows present')
  for (const home of [before, after]) {
    assert.ok(home.text.length <= home.stats.budget.maxChars && home.stats.injected <= home.stats.budget.maxItems)
    assert.equal(new Set(home.stats.injectedIds).size, home.stats.injected)
    assert.equal(home.stats.injected + home.stats.omitted, visible.length)
    assert.equal(home.text.split('\n').filter(line => line.startsWith('- [') && !line.startsWith('- [budget]')).length, home.stats.injected)
    for (const m of rows) assert.equal(home.text.includes(m.id + ' '), home.stats.injectedIds.includes(m.id), m.id)
  }
  const conventions = visible.filter(m => m.category === 'convention').map(m => m.id)
  const kept = home => conventions.filter(id => home.stats.injectedIds.includes(id))
  const relevant = task.relevant.filter(id => visible.some(m => m.id === id))
  const found = home => relevant.filter(id => home.stats.injectedIds.includes(id))
  const required = before.memories.filter(m => m.category === 'convention' || isGuardrailMemory(m))
  for (const m of required) assert.ok(after.stats.injectedIds.includes(m.id), `${task.id} displaced ${m.id}`)
  const start = kept(after).length + after.stats.guardrails
  const taskIds = after.stats.injectedIds.slice(start, start + after.stats.taskInjected)
  const section = after.text.split('\n【任务相关】')[1]?.split('\n【')[0] || ''
  assert.deepEqual([...section.matchAll(/^- \[[^\]]+\]\([^)]+\) (\S+) /gm)].map(m => m[1]), taskIds)
  return {
    id: task.id, group: task.group, split: task.split, actor: task.actor, relevant,
    conventions: { total: conventions.length, before: kept(before).length, after: kept(after).length,
      lost: kept(before).filter(id => !kept(after).includes(id)) },
    found: { before: found(before), after: found(after) },
    items: { before: before.stats.injected, after: after.stats.injected },
    chars: { before: before.text.length, after: after.text.length },
    task: { matched: after.stats.taskMatched, injected: taskIds, offTopic: taskIds.filter(id => !relevant.includes(id)) },
    displaced: before.stats.injectedIds.filter(id => !after.stats.injectedIds.includes(id)),
  }
}

export function summarize(results) {
  const scored = results.filter(r => r.relevant.length && r.group !== 'guard')
  const none = results.filter(r => r.group === 'none')
  const sum = (rows, fn) => rows.reduce((n, r) => n + fn(r), 0)
  const side = key => ({
    hit: ratio(scored.filter(r => r.found[key].length).length, scored.length),
    recall: ratio(sum(scored, r => r.found[key].length), sum(scored, r => r.relevant.length)),
    complete: ratio(scored.filter(r => r.found[key].length === r.relevant.length).length, scored.length),
    // Conventions are always present, so this is the part the task section can change.
    openRecall: ratio(sum(scored, r => r.found[key].filter(open).length), sum(scored, r => r.relevant.filter(open).length)),
    conventions: ratio(sum(results, r => r.conventions[key]), sum(results, r => r.conventions.total)),
    items: ratio(sum(results, r => r.items[key]), results.length),
  })
  return {
    tasks: results.length, before: side('before'), after: side('after'),
    lostConventions: results.filter(r => r.conventions.lost.length).map(r => r.id),
    lostAnswers: scored.filter(r => r.found.before.some(id => !r.found.after.includes(id))).map(r => r.id),
    gained: scored.filter(r => r.found.after.length > r.found.before.length).map(r => r.id),
    missed: scored.filter(r => r.found.after.length < r.relevant.length).map(r => r.id),
    // Rows shown as task matches although nothing in the snapshot is about the task.
    offTopic: { tasks: none.filter(r => r.task.injected.length).map(r => r.id), rows: ratio(sum(none, r => r.task.injected.length), none.length) },
    taskSection: ratio(sum(scored, r => r.task.injected.length - r.task.offTopic.length), sum(scored, r => r.task.injected.length)),
  }
}

// Frozen with the candidate before the held-out tasks were scored. Per profile, on held-out tasks:
// every convention the old order injects is still injected, no task loses an answer it had, tasks
// with an answer in the home rise by at least a tenth of the scored tasks (or reach all of them),
// recall does not fall, and unrelated tasks receive at most one task-section row each on average.
export function relevanceGate({ before, after, lostConventions, lostAnswers, offTopic }) {
  return !lostConventions.length && !lostAnswers.length
    && after.conventions.n === before.conventions.n
    && ((after.hit.n - before.hit.n) * 10 >= before.hit.d || after.hit.n === after.hit.d)
    && after.recall.n >= before.recall.n
    && offTopic.rows.n <= offTopic.rows.d
}

export function compareMemoryHome({ trainOnly = false, details = false, options = {} } = {}) {
  const probes = tasks.filter(task => !trainOnly || task.split === 'train')
  const report = { version: 1, snapshot: sha256Hex(JSON.stringify({ clock, memories, actors, probes })), profiles: {} }
  for (const [name, keep] of Object.entries(profiles)) {
    const rows = memories.filter(keep)
    const results = probes.map(task => evaluate(rows, task, options))
    const split = key => summarize(results.filter(r => r.split === key))
    const holdout = trainOnly ? null : split('holdout')
    report.profiles[name] = {
      memories: rows.length, train: split('train'),
      ...(holdout && { holdout, all: summarize(results), gate: { passed: relevanceGate(holdout) } }),
      ...(details && { results }),
    }
  }
  if (!trainOnly) report.passed = Object.values(report.profiles).every(profile => profile.gate.passed)
  return report
}

// The candidates compared on the training tasks before the constants were frozen. Never run on held-out tasks.
export function sweep() {
  const cell = ({ before, after, missed, offTopic, taskSection }) => ({
    hit: `${before.hit.n}/${before.hit.d} -> ${after.hit.n}/${after.hit.d}`,
    openRecall: `${before.openRecall.n}/${before.openRecall.d} -> ${after.openRecall.n}/${after.openRecall.d}`,
    missed, offTopic: offTopic.tasks, taskSection: `${taskSection.n}/${taskSection.d}`,
  })
  const rows = []
  for (const minTerms of [1, 2, 3]) for (const codeWeight of [1, 3]) for (const relevanceFloor of [0, 0.2, 0.35]) {
    const { profiles } = compareMemoryHome({ trainOnly: true, options: { relevanceFloor, scoring: { minTerms, codeWeight } } })
    rows.push({ minTerms, codeWeight, relevanceFloor, dense: cell(profiles.dense.train), lean: cell(profiles.lean.train) })
  }
  return { version: 1, split: 'train', candidates: rows }
}

export function memoryCli(args) {
  assert.ok(args.every(arg => ['--train', '--details', '--sweep'].includes(arg)), 'usage: recall-memory [--train] [--details] | --sweep')
  return args.includes('--sweep') ? sweep()
    : compareMemoryHome({ trainOnly: args.includes('--train'), details: args.includes('--details') })
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  console.log(JSON.stringify(memoryCli(process.argv.slice(2)), null, 2))
}
