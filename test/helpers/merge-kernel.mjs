// A kernel for merge tests (#331, #365): real Git repository, real SQLite, real child-process gates. Only the engine is
// fake: a build turn writes one file, a review turn answers with one verdict line. The repository's select.cjs and
// full.cjs take their exit code and whether to wait from files under ctl/, and log every run to ctl/runs.log.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../../src/core/index.mjs'
import { createSessionRuntime } from '../../src/session-runtime.mjs'
import { waitUntil } from './deterministic.mjs'
import { tempDir } from './temp-dir.mjs'

export const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
export const head = (cwd, ref = 'HEAD') => git(cwd, 'rev-parse', ref)
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

export const SUBSET = { schema: 'fake', fallback: false, reason: '', files: ['test/a.test.mjs'], total: 3 }

// `node select.cjs --base <sha> [--json|--list]`: the project's affected-test entry. With --json or --list it only
// reports, exits 0 like the real one, and logs its arguments to ctl/previews.log.
const SELECT_SCRIPT = `
const fs = require('node:fs'), { join } = require('node:path'), { execFileSync } = require('node:child_process')
const ctl = fs.readFileSync(join(__dirname, 'ctl.path'), 'utf8')
const read = (name, fallback) => { try { return fs.readFileSync(join(ctl, name), 'utf8') } catch { return fallback } }
if (process.argv.includes('--json') || process.argv.includes('--list')) {
  fs.appendFileSync(join(ctl, 'previews.log'), process.argv.slice(2).join(' ') + '\\n')
  process.stdout.write(read('select.out', ${JSON.stringify(JSON.stringify(SUBSET))}))
  process.exit(Number(read('select.rc', '0')))
}
fs.appendFileSync(join(ctl, 'runs.log'), 'affected ' + execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }))
process.exit(Number(read('affected.rc', '0')))
`

// The project's full testCommand; its arguments go into the log too. While ctl/full.hold exists it
// waits; ctl/full.commit names a repo to commit a new file into; ctl/full.fails is how many more runs fail, printing
// ctl/full.says. Each line of ctl/full.bad is a comma-separated list of files: a tree that has all files of one line fails.
const FULL_SCRIPT = `
const fs = require('node:fs'), { join } = require('node:path'), { execFileSync } = require('node:child_process')
const ctl = fs.readFileSync(join(__dirname, 'ctl.path'), 'utf8')
const read = (name, fallback) => { try { return fs.readFileSync(join(ctl, name), 'utf8') } catch { return fallback } }
const cwd = read('full.commit', '')
if (cwd) {
  const name = 'moved-' + process.pid + '.txt'
  fs.writeFileSync(join(cwd, name), name)
  execFileSync('git', ['add', name], { cwd })
  execFileSync('git', ['commit', '-m', 'moved during the gate'], { cwd })
}
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
fs.appendFileSync(join(ctl, 'runs.log'), ['full', sha, ...process.argv.slice(2)].join(' ') + '\\n')
const until = Date.now() + 60000
const timer = setInterval(() => {
  if (fs.existsSync(join(ctl, 'full.hold')) && Date.now() < until) return
  clearInterval(timer)
  const fails = Number(read('full.fails', '0'))
  if (fails) {
    fs.writeFileSync(join(ctl, 'full.fails'), String(fails - 1))
    fs.writeSync(1, read('full.says', ''))
    process.exit(9)
  }
  const bad = read('full.bad', '').split('\\n').filter(Boolean)
  if (bad.some(files => files.split(',').every(file => fs.existsSync(join(__dirname, file))))) process.exit(9)
  process.exit(Number(read('full.rc', '0')))
}, 10)
`

function makeRepo(root) {
  const repo = join(root, 'repo')
  const ctlDir = join(root, 'ctl')
  mkdirSync(repo)
  mkdirSync(ctlDir)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.org')
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { 'test:affected': 'node select.cjs' } }))
  writeFileSync(join(repo, 'select.cjs'), SELECT_SCRIPT)
  writeFileSync(join(repo, 'full.cjs'), FULL_SCRIPT)
  mkdirSync(join(repo, 'scripts'))
  writeFileSync(join(repo, 'scripts', 'test-affected.mjs'), "import '../select.cjs'\n")
  writeFileSync(join(repo, 'ctl.path'), ctlDir)
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'init')
  const lines = name => (existsSync(join(ctlDir, name)) ? readFileSync(join(ctlDir, name), 'utf8').trim().split('\n') : [])
  const runs = () => lines('runs.log')
  return {
    repo,
    ctl: {
      set: (name, value = '') => writeFileSync(join(ctlDir, name), String(value)),
      clear: name => rmSync(join(ctlDir, name), { force: true }),
      runs,
      // Previews run as somebody's test command. The kernel's own question to the selector names its --base.
      previewsAsGate: () => lines('previews.log').filter(line => !line.includes('--base')).length,
      fullRuns: () => runs().filter(line => line.startsWith('full ')).length,
      // Wait until the nth full run has started (it logs itself before it waits on full.hold).
      fullStarted: n => waitUntil(() => runs().filter(line => line.startsWith('full ')).length >= n, { label: `full run ${n} started`, timeoutMs: 20_000 }),
    },
  }
}

// One kernel over `root`. A build turn writes one file named after the card (`page.css` stays `page.css`, else .txt);
// a review turn approves unless ctl/review.changes exists. `createAdapter()` brings an engine of the test's own instead.
function boot(root, { coreOptions = {}, createAdapter = null } = {}) {
  const listeners = new Set()
  const cwds = new Map()
  const events = []
  let core = null
  const adapter = createAdapter?.() || {
    id: 'fake-k331',
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession({ sessionId, cwd }) { cwds.set(sessionId, cwd); return { sessionId, cwd } },
    async prompt(sessionId) {
      const cwd = cwds.get(sessionId)
      const todo = core.db.listTodos({}).find(t => t.worktreePath === cwd)
      let text = '已完成'
      if (todo?.phase === 'reviewing') {
        text = existsSync(join(root, 'ctl', 'review.changes')) ? '还有问题。\nVERDICT: CHANGES_REQUESTED' : '核对无误。\nVERDICT: APPROVED'
      } else if (todo) writeFileSync(join(cwd, todo.title.includes('.') ? todo.title : `${todo.title}.txt`), `${todo.title}\n`)
      for (const fn of listeners) fn({ sessionId, type: 'text.delta', text })
      return { stopReason: 'end_turn' }
    },
    async cancel() { return { ok: true } },
    async close() {},
  }
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  mkdirSync(workspaceDir, { recursive: true })
  const runtime = createSessionRuntime({
    dataDir, adapter, log: quiet, emitPluginEvent: (type, data) => { void core?.handleRuntimeEvent({ type, data }) },
  })
  core = createCoreEngine({
    dataDir, workspaceDir, runtime, log: quiet, drainOnStartup: false,
    wrappedFailureProbe: { probe: async () => null },
    emitEvent: (type, data) => events.push({ type, data }),
    ...coreOptions,
  })
  let closed = false
  return {
    core, runtime, db: core.db, o: core.orchestrator, events,
    close() {
      if (closed) return
      closed = true
      core.dispose()
      runtime.close()
    },
  }
}

// #350 The user merges on the delivery card. While it is open, the direct action is refused and names it. The card's facts
// may have changed since it was written; then the first click is refused and the renewed card is clicked.
export async function clickMerge(env, todoId) {
  const card = env.openCard(todoId)
  await assert.rejects(env.core.dispatchRpc('todo-action', { todoId, action: 'approve_merge' }), err => (
    err.code === 'CARD_GATE_PENDING' && err.status === 409 && err.cardId === card.id
  ))
  const click = ({ id, offerId }) => env.core.dispatchRpc('resolve-card', { cardId: id, offerId, action: 'approve_merge' })
  return click(card).catch(err => {
    if (err.code !== 'CARD_STALE_OFFER') throw err
    return click(env.openCard(todoId))
  })
}

export async function setup(t, { autoMerge = true, coreOptions = {}, createAdapter = null } = {}) {
  const { root, defer } = tempDir(t, 'ic-k331-')
  const { repo, ctl } = makeRepo(root)
  const env = { repo, ctl, worktreesRoot: join(root, 'data', 'worktrees') }
  const attach = kernel => Object.assign(env, kernel)
  attach(boot(root, { coreOptions, createAdapter }))
  defer(() => env.close())
  await env.core.startupRecovery
  const builder = env.db.saveAgent({ id: 'ag-k331-b', name: '主程', role: 'builder', harness: 'hermes-acp', provider: 'acme', model: 'a' })
  const reviewer = env.db.saveAgent({ id: 'ag-k331-r', name: '审查官', role: 'reviewer', harness: 'hermes-acp', provider: 'acme', model: 'b' })
  const project = env.db.createProject({
    name: 'demo', repoPath: repo, defaultBranch: 'main', testCommand: `"${process.execPath}" full.cjs`,
    ownerAgentId: builder.id, reviewerAgentId: reviewer.id, autoMergeAfterReview: autoMerge,
  })
  const topic = env.db.createTopic({ title: '话题', projectId: project.id, autopilot: false })
  return Object.assign(env, {
    project,
    todo: id => env.db.getTodo(id),
    // Every wake of the card so far, oldest first, as [trigger, detail].
    wakes: id => env.db.listWakeLog(500, { todoId: id }).reverse().map(w => [w.trigger, w.summary]),
    triggers: id => env.db.listWakeLog(500, { todoId: id }).reverse().map(w => w.trigger),
    marks: id => env.db.getTodo(id).timeline.filter(e => String(e.kind || '').startsWith('merge.')).map(e => e.kind),
    async build(title) {
      const { todo } = await env.o.createTodo({ projectId: project.id, topicId: topic.id, title, kind: 'code', agentId: builder.id })
      await env.o.startBuild({ todoId: todo.id })
      await waitUntil(() => ['review', 'failed'].includes(env.db.getTodo(todo.id).phase), { label: `${title} built`, timeoutMs: 20_000 })
      return env.db.getTodo(todo.id)
    },
    async review(id, verdict = 'APPROVED') {
      if (verdict === 'APPROVED') ctl.clear('review.changes')
      else ctl.set('review.changes')
      await env.o.runIndependentReview({ todoId: id, reviewerAgentId: reviewer.id })
      await waitUntil(() => env.db.getTodo(id).review?.verdict === verdict, { label: verdict, timeoutMs: 20_000 })
    },
    // A card built and approved, waiting in review for somebody to merge it (the project must not auto-merge).
    async approved(title) {
      const built = await env.build(title)
      await env.review(built.id)
      await env.phase(built.id, 'review')
      return built
    },
    commit(cwd, name, content = `${name}\n`) {
      writeFileSync(join(cwd, name), content)
      git(cwd, 'add', name)
      git(cwd, 'commit', '-m', name)
      return head(cwd)
    },
    set: patch => env.db.updateProject(project.id, patch),
    // What the delivery snapshot says about merging this card right now.
    async readiness(id) {
      const { deliveryState } = (await env.o.getDeliverySnapshot({ todoId: id })).snapshot
      return { ready: deliveryState.readyToMerge, blockers: deliveryState.blockingReasons, check: deliveryState.mergeCheck }
    },
    // The mark an approved card carries while its auto-merge waits for its turn.
    queueAutoMerge: id => env.db.appendTodoTimeline(id, '已排队自动合入', { kind: 'merge.queued', headSha: env.db.getTodo(id).reviewSha }),
    openCard: id => env.db.listCards({ todoId: id, kind: 'delivery' }).cards.find(c => c.status === 'open') || null,
    phase: (id, phase) => waitUntil(() => env.db.getTodo(id).phase === phase, { label: `phase ${phase}`, timeoutMs: 20_000 }),
    // Kill the kernel without a chance to settle, then start a new one on the same data directory.
    async restart(options = {}) {
      env.close()
      attach(boot(root, { coreOptions: { ...coreOptions, drainOnStartup: true, ...options }, createAdapter }))
    },
  })
}
