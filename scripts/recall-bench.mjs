// P0-2. Read-only, deterministic replay. No writes, wall clock, model calls or learned parameters.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sha256Hex } from '../src/core/memory-ops.mjs'
import { actors, clock, documents, memories, questions } from '../test/fixtures/recall.mjs'
import { extraQuestions } from '../test/fixtures/recall-query.mjs'
import { memoryCli } from './recall-memory.mjs'
import { replay } from './recall-replay.mjs'

const channels = ['baseline', 'compact', 'search']

export function score(q, previews, originals) {
  const ids = [...previews.keys()]
  const relevant = ids.filter(id => q.relevant.includes(id))
  // Never credit a snippet with the hidden body of a record, or a get with an undiscovered ID.
  const first = matches => ids.findIndex(id => relevant.includes(id) && matches(id)) + 1
  return {
    top5: ids.slice(0, 5),
    matched5: ids.slice(0, 5).filter(id => relevant.includes(id)),
    rank: first(() => true),
    answerRank: first(id => previews.get(id).includes(q.evidence[id])),
    getRank: first(id => originals.get(id)?.includes(q.evidence[id])),
  }
}

const at5 = rank => rank > 0 && rank <= 5
const ratio = (n, d) => ({ n, d, value: d ? Number((n / d).toFixed(6)) : null })

export function metrics(results, keys = channels) {
  const positives = results.filter(r => r.relevant.length)
  const negatives = results.filter(r => r.group === 'none')
  const summarize = key => {
    const scores = positives.map(r => r[key])
    const count = predicate => ratio(scores.filter(predicate).length, scores.length)
    const sum = fn => scores.reduce((total, item) => total + fn(item), 0)
    return {
      hit5: count(s => at5(s.rank)),
      recall5: ratio(sum(s => s.matched5.length), positives.reduce((n, r) => n + r.relevant.length, 0)),
      mrr: ratio(sum(s => s.rank ? 1 / s.rank : 0), scores.length),
      answer5: count(s => at5(s.answerRank)),
      withGet5: count(s => at5(s.getRank)),
      entryAny: count(s => s.rank > 0),
      answerAny: count(s => s.answerRank > 0),
      withGetAny: count(s => s.getRank > 0),
    }
  }
  return {
    questions: results.length,
    ...Object.fromEntries(keys.map(key => [key, summarize(key)])),
    rejection: ratio(negatives.filter(r => !r.search.top5.length).length, negatives.length),
  }
}

export function regressions(results) {
  const losses = []
  for (const { id, text, actor, split, baseline, compact } of results) {
    const changes = {}
    for (const field of ['rank', 'answerRank', 'getRank']) {
      if (baseline[field] && (!compact[field] || compact[field] > baseline[field])) {
        changes[field] = [baseline[field], compact[field]]
      }
    }
    const lost = baseline.matched5.filter(key => !compact.matched5.includes(key))
    if (lost.length) changes.lostAt5 = lost
    if (Object.keys(changes).length) losses.push({ id, text, actor, split, changes })
  }
  return losses
}

export async function benchmark({ trainOnly = false, details = false, ranking = 'literal', cases = questions } = {}) {
  const probes = cases.filter(q => !trainOnly || q.split === 'train')
  const snapshot = { clock, documents, memories }
  const results = []
  const indexes = {}
  const checks = { comparisons: 0, deniedGets: 0, recoveredLinks: 0, leaks: { id: 0, title: 0, summary: 0, count: 0 } }
  let budgets
  for (const [name, actor] of Object.entries(actors)) {
    const run = await replay(snapshot, actor, probes.filter(q => q.actor === name), ranking)
    indexes[name] = run.index
    checks.comparisons += run.checks
    if (ranking !== 'literal') checks.checkedSnippets = (checks.checkedSnippets || 0) + run.checkedSnippets
    checks.deniedGets += run.denied
    checks.recoveredLinks += run.index.recovered.length
    for (const key of Object.keys(checks.leaks)) checks.leaks[key] += run.promptLeaks[key] + run.readLeaks[key]
    budgets = { documents: run.budget, memories: run.memoryBudget }
    for (const row of run.cases) {
      const { q } = row
      assert.ok(q.text.includes(q.query) && q.query)
      for (const id of q.relevant) {
        assert.ok(actor.allowed.includes(id) && q.evidence[id] && row.originals.get(id)?.includes(q.evidence[id]), q.id)
      }
      const scores = channels.map(key => [key, score(q, row[key], row.originals)])
      results.push({ ...q, ...Object.fromEntries(scores) })
    }
  }
  assert.equal(results.length, probes.length)
  const forSplit = split => metrics(results.filter(r => r.split === split))
  return {
    version: 1,
    snapshot: sha256Hex(JSON.stringify({ ...snapshot, actors, probes, budgets })),
    clock: new Date(clock).toISOString(), budgets, indexes, checks,
    train: forSplit('train'),
    ...(!trainOnly && { holdout: forSplit('holdout'), all: metrics(results) }),
    regressions: regressions(results),
    searchMisses: results.filter(r => r.relevant.length && !at5(r.search.rank)).map(r => r.id),
    falsePositives: results.filter(r => r.group === 'none' && r.search.top5.length).map(r => r.id),
    ...(details && { results }),
  }
}

// The training comparison chose lexical. Do not switch to a different candidate on the holdout.
export function queryGate({ combined, original }) {
  const nondecreasing = ({ lexical, literal }) => ['hit5', 'mrr', 'rejection'].every(key =>
    lexical[key].d === literal[key].d && literal[key].d > 0 && lexical[key].n >= literal[key].n)
  const { lexical, literal } = combined
  const gained = lexical.hit5.n - literal.hit5.n
  return {
    candidate: 'lexical', hit5Gain: ratio(gained, literal.hit5.d),
    passed: gained * 10 >= literal.hit5.d && nondecreasing(combined) && nondecreasing(original),
  }
}

// #293. Reuse the same tool handlers, counterfactual scope checks and scoring as the frozen #291 run.
export async function compareQueries({ trainOnly = false, details = false } = {}) {
  const modes = ['literal', 'lexical', 'bm25']
  const cases = [...questions, ...extraQuestions]
  const runs = {}
  for (const ranking of modes) {
    const run = await benchmark({ trainOnly, details: true, ranking, cases })
    if (runs.literal) assert.equal(run.snapshot, runs.literal.snapshot)
    runs[ranking] = run
  }
  const results = runs.literal.results.map(({ baseline, compact, search, ...q }, i) => {
    const variants = modes.map(key => {
      const row = runs[key].results[i]
      assert.equal(q.id, row.id)
      return [key, row.search]
    })
    return { ...q, ...Object.fromEntries(variants) }
  })
  const summarize = rows => Object.fromEntries(modes.map(key => {
    const { search, rejection } = metrics(rows.map(r => ({ ...r, search: r[key] })), ['search'])
    return [key, { ...search, rejection }]
  }))
  const split = name => {
    const rows = results.filter(q => q.split === name)
    const original = new Set(questions.map(q => q.id))
    return {
      combined: summarize(rows),
      original: summarize(rows.filter(q => original.has(q.id))),
      extra: summarize(rows.filter(q => !original.has(q.id))),
    }
  }
  const changes = key => ({
    regressions: regressions(results.map(r => ({ ...r, baseline: r.literal, compact: r[key] }))),
    lostRejections: results.filter(r => r.group === 'none' && !r.literal.top5.length && r[key].top5.length).map(r => r.id),
    gainsAt5: results.filter(r => !at5(r.literal.rank) && at5(r[key].rank)).map(r => r.id),
    misses: results.filter(r => r.relevant.length && !at5(r[key].rank)).map(r => r.id),
  })
  const holdout = trainOnly ? null : split('holdout')
  return {
    version: 2, snapshot: runs.literal.snapshot,
    checks: Object.fromEntries(modes.map(key => [key, runs[key].checks])),
    train: split('train'), ...(holdout && { holdout, gate: queryGate(holdout) }),
    lexical: changes('lexical'), bm25: changes('bm25'),
    ...(details && { results }),
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2)
  if (args[0] === '--memory') {
    console.log(JSON.stringify(memoryCli(args.slice(1)), null, 2)) // #298 memory home by task relevance
  } else {
    assert.ok(args.every(arg => ['--train', '--details', '--query'].includes(arg)), 'usage: recall-bench [--query] [--train] [--details] | --memory [--train] [--details] | --memory --sweep')
    const run = args.includes('--query') ? compareQueries : benchmark
    const report = await run({ trainOnly: args.includes('--train'), details: args.includes('--details') })
    console.log(JSON.stringify(report, null, 2))
  }
}
