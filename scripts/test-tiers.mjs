// #367 The three tiers of the test suite and the smoke set. No test file is listed here: each one says what it is on
// its first line, so two cards that add tests never edit the same place.
//
//   // @tier unit
//   // @tier integration @area merge todos
//   // @tier render @area cards
//
//   unit         pure logic: no child process, no listening port, no browser, nothing that imports the kernel. A private
//                SQLite file is fine. A file takes well under UNIT_FILE_BUDGET_MS.
//   integration  kernel, SQLite, HTTP, MCP, gates, Git and CLI child processes, fake agents. No real browser.
//   render       a real Chromium, through renderTest() or any other way.
//
// `@area` names the subsystems a test is about (scripts/test-areas.mjs). It is required where the test reaches a hub.
//
// The line is a claim, checked twice. auditTiers() reads the sources (test/k367-test-tiers.test.mjs fails and says what
// to write), and test/helpers/tier-guard.mjs stops a unit or integration test that does at run time what its tier
// rules out. A file without a valid line still runs, in the most careful tier that fits its source.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { AREAS, HUBS } from './test-areas.mjs'

export const TIERS = Object.freeze(['unit', 'integration', 'render'])
export const RENDER_MARKER = 'renderTest('
// A unit file is a process of its own, about 60 ms of it Node itself. The slowest one measured took 0.6 s alone.
export const UNIT_FILE_BUDGET_MS = 2000

// The smoke set: one look at every path a broken kernel or page would fail on. Passing it says that the change did not
// break the basics. It is never a full run and never lets anything merge.
export const SMOKE_TESTS = Object.freeze([
  // merge queue, two-stage gate and the Git side of a merge
  'test/k365-changelog-merge.test.mjs',
  'test/k51-complete-gate.test.mjs',
  'test/k64-merge-consistency.test.mjs',
  // dispatch, state machine and settlement
  'test/core-orchestrator-mcp.test.mjs',
  'test/k53-concurrency-admission.test.mjs',
  'test/k304-settlement-helpers.test.mjs',
  // database start, migration and lock
  'test/core-state-db-budget.test.mjs',
  'test/k357-database-startup.test.mjs',
  // HTTP, login, MCP tools and the session contract
  'test/k72-auth.test.mjs',
  'test/kernel.test.mjs',
  'test/contracts/run.test.mjs',
  // the page: bundle, texts, then the real thing
  'test/k36-i18n.test.mjs',
  'test/server-frontend.test.mjs',
  'test/k275-board-render.test.mjs',
  'test/k309-sidebar-head-project-active.test.mjs',
  'test/topic-unread.test.mjs',
])

const MARKER = /^\/\/ @tier (\S+)(?: @area (.+))?$/

/** The first line of a test file: { tier, areas }, or { problem } when it is absent or not valid. */
export function parseTierMarker(source) {
  const line = String(source).split('\n', 1)[0].trimEnd()
  const match = MARKER.exec(line)
  if (!match) return { problem: 'no tier' }
  const areas = (match[2] || '').split(/\s+/).filter(Boolean)
  if (!TIERS.includes(match[1])) return { problem: `unknown tier ${match[1]}` }
  const unknown = areas.find(area => !AREAS.includes(area))
  if (unknown) return { problem: `unknown area ${unknown}` }
  if (new Set(areas).size !== areas.length) return { problem: 'an area is named twice' }
  return { tier: match[1], areas }
}

/** Tier of a source. Without a valid line: render when it calls renderTest(), otherwise integration. */
export function tierOfSource(source) {
  const marker = parseTierMarker(source)
  if (marker.tier && !(marker.tier !== 'render' && callsRenderTest(source))) return marker.tier
  return callsRenderTest(source) ? 'render' : 'integration'
}

/** Whether a source calls renderTest(). The runner's own tests spell the name in strings, always split. */
export const callsRenderTest = source => String(source).includes(RENDER_MARKER)

const IMPORT = /\b(?:import|export)\s+(?:[\w*{}\s,$]+\s+from\s+)?(['"])([^'"\n]+)\1|\bimport\s*\(\s*(['"`])([^'"`\n]+)\3/g
const SUFFIXES = ['', '.mjs', '.js', '.jsx', '/index.js', '/index.jsx']

/** Repository files a module loads by itself, transitively: static imports and import() of a plain string. */
export function importClosure(root, entry, cache = new Map()) {
  const imports = file => {
    if (cache.has(file)) return cache.get(file)
    const found = new Set()
    for (const match of readFileSync(join(root, file), 'utf8').matchAll(IMPORT)) {
      const spec = (match[2] || match[4]).split('?')[0]
      if (!spec.startsWith('.')) continue
      const target = posix.join(posix.dirname(file), spec)
      const path = SUFFIXES.map(suffix => target + suffix)
        .find(path => existsSync(join(root, path)) && statSync(join(root, path)).isFile())
      if (path) found.add(path)
    }
    cache.set(file, found)
    return found
  }
  const seen = new Set([entry])
  for (const file of seen) if (/\.(?:[cm]?js|jsx)$/.test(file)) for (const next of imports(file)) seen.add(next)
  return seen
}

// Importing one of these brings the kernel in.
const KERNEL = ['main.mjs', 'src/server.mjs', 'src/session-runtime.mjs', 'src/core/index.mjs', 'src/core/orchestrator.mjs']
const RENDER_FIXTURE = 'test/helpers/real-render.mjs'
const PROCESS_USE = /from ['"](?:node:)?(?:child_process|cluster|worker_threads)['"]/
const LISTEN_USE = /\.listen\s*\(/
const PAGE_USE = /web\/dist|frontend\/build\.mjs/

/**
 * What the tier lines get wrong, one sentence each, with the line to write. Reads sources only, so it knows nothing of
 * what a test does through a helper or a script; the runtime guard does.
 */
export function auditTiers(root, files) {
  const problems = []
  const cache = new Map()
  for (const file of files) {
    const source = readFileSync(join(root, file), 'utf8')
    const marker = parseTierMarker(source)
    const render = callsRenderTest(source)
    const say = text => problems.push(`${file}: ${text}`)
    if (marker.problem) {
      say(`${marker.problem}. First line must be "// @tier ${render ? 'render' : 'unit|integration'}`
        + ` @area <${AREAS.join('|')}>", see scripts/test-tiers.mjs`)
      continue
    }
    const { tier, areas } = marker
    if (render && tier !== 'render') say('calls renderTest(), so its tier is render')
    const closure = importClosure(root, file, cache)
    if (tier === 'unit') {
      const kernel = KERNEL.find(path => closure.has(path))
      if (kernel) say(`imports ${kernel}, so its tier is integration`)
      if (PROCESS_USE.test(source)) say('starts child processes, so its tier is integration')
      if (LISTEN_USE.test(source)) say('listens on a port, so its tier is integration')
    }
    if (tier === 'render' && !closure.has(RENDER_FIXTURE)) say(`never loads ${RENDER_FIXTURE}, so its tier is not render`)
    const hub = tier !== 'unit' && ([...HUBS].find(path => closure.has(path)) || (PAGE_USE.test(source) && 'the page bundle'))
    if (hub && !areas.length) say(`reaches ${hub}: name the subsystems it is about, "// @tier ${tier} @area <${AREAS.join('|')}>"`)
  }
  return problems
}
