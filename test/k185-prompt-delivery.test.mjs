// @tier integration @area topics
// #185 提示词送达口径：存得进库的角色指令与任务规格，执行者和独立审查官都拿到全文。
// 改前：库里上限 20000 字，拼提示词时角色指令再截到 4000（审查官 3000）、审查官的任务规格再截到 6000，
// 只留一个「…」，尾部的验收与边界条款执行者看得到、审查官看不到。
// 送达上限 = 存储上限（MAX_SYSTEM_PROMPT_CHARS / MAX_SPEC_CHARS），不再有第二道更小的静默截断。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { MAX_SPEC_CHARS, MAX_SYSTEM_PROMPT_CHARS, buildReviewPrompt, buildWorkerPrompt, createCoreEngine } from '../src/core/index.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const filler = (n, word = '背景说明') => { let s = ''; while (s.length < n) s += `${word}；`; return s.slice(0, n) }
const sectionOf = (prompt, heading) => {
  const start = prompt.indexOf(`\n## ${heading}\n`)
  assert.ok(start >= 0, `prompt has a ${heading} section`)
  const body = prompt.slice(start + heading.length + 5)
  // The next section starts with a blank line and a heading; in the review prompt the memory rule follows directly.
  const end = body.search(/\n\n## |\n- 记忆：/)
  return end >= 0 ? body.slice(0, end) : body
}

const TAIL_ACCEPTANCE = '【尾部验收】门禁必须 rc=0，且不得改版本号、不得 push。'
const TAIL_REDLINE = '【尾部红线】不动生产数据，不碰其他项目仓库。'
const todo = { id: 'td-k185', number: 185, title: '长规格卡', kind: 'code', worktreePath: '/wt', branchName: 'b', baseBranch: 'main' }
const project = { id: 'p-1', name: 'P', repoPath: '/repo' }

test('#185 审查官拿到的任务规格与执行者逐字相同：超过 6000 字的尾部验收条款不再被截掉', () => {
  for (const size of [5000, 6000, 6001, 11481, MAX_SPEC_CHARS - TAIL_ACCEPTANCE.length]) {
    const spec = filler(size) + TAIL_ACCEPTANCE
    const worker = buildWorkerPrompt({ todo: { ...todo, spec }, project })
    const review = buildReviewPrompt({ todo: { ...todo, spec }, project, headSha: 'abc' })
    assert.equal(sectionOf(review, '任务规格'), spec, `reviewer gets the whole ${spec.length}-char spec`)
    assert.equal(sectionOf(review, '任务规格'), sectionOf(worker, '任务规格'), 'same spec text for worker and reviewer')
    assert.ok(review.includes(TAIL_ACCEPTANCE))
  }
})

test('#185 角色指令送达上限 = 存储上限：4000 / 3000 字之后的尾部红线执行者与审查官都能看到', () => {
  for (const size of [2990, 3000, 3990, 4000, 4600, MAX_SYSTEM_PROMPT_CHARS - TAIL_REDLINE.length]) {
    const systemPrompt = filler(size, '角色背景') + TAIL_REDLINE
    const agent = { id: 'agent-x', name: '架构师', systemPrompt }
    assert.equal(sectionOf(buildWorkerPrompt({ todo, project, agent }), '角色指令'), systemPrompt, `worker, ${systemPrompt.length} chars`)
    assert.equal(sectionOf(buildReviewPrompt({ todo, project, agent, headSha: 'abc' }), '审查角色指令'), systemPrompt, `reviewer, ${systemPrompt.length} chars`)
  }
  // An object that did not come through the store is still bounded by the same cap.
  const huge = { id: 'agent-y', name: '超长', systemPrompt: filler(MAX_SYSTEM_PROMPT_CHARS + 500, '超长') }
  for (const section of [
    sectionOf(buildWorkerPrompt({ todo, project, agent: huge }), '角色指令'),
    sectionOf(buildReviewPrompt({ todo, project, agent: huge, headSha: 'abc' }), '审查角色指令'),
  ]) {
    assert.equal(section.length, MAX_SYSTEM_PROMPT_CHARS)
    assert.ok(section.endsWith('…'), 'a cut is marked')
  }
})

test('#185 走真实存储与派工链路：存下的长角色指令和长规格，原样出现在发给执行者的提示词与审查提示词里', async t => {
  const { root, defer } = tempDir(t, 'ic-k185p-')
  const runs = []
  const sessions = new Map()
  let seq = 0
  const runtime = {
    createSession() { seq += 1; const id = `sess-${seq}`; sessions.set(id, { id, running: false, messages: [] }); return { id } },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(id, prompt) { sessions.get(id).running = true; seq += 1; runs.push({ sessionId: id, prompt: String(prompt) }); return { run_id: `run-${seq}` } },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()].map(s => ({ ...s, is_running: s.running })),
  }
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), log: quiet })
  defer(() => engine.dispose())
  await engine.startupRecovery
  const { db, orchestrator: o } = engine

  const rolePrompt = filler(4600, '角色背景') + TAIL_REDLINE
  const worker = db.saveAgent({ name: '长指令主程', role: 'builder', systemPrompt: rolePrompt })
  const reviewer = db.saveAgent({ name: '长指令审查官', role: 'reviewer', systemPrompt: rolePrompt })
  assert.equal(db.getAgent(worker.id).systemPrompt, rolePrompt, 'the store keeps the whole role prompt')
  // #191 Over the storage cap: rejected explicitly at save time rather than silently clamped.
  assert.throws(
    () => db.saveAgent({ name: '超限', role: 'builder', systemPrompt: filler(MAX_SYSTEM_PROMPT_CHARS + 300) }),
    /systemPrompt 超过 20000 字符上限（当前 20300 字符），未保存/,
  )
  assert.equal(db.findAgentByRef('超限'), null, 'rejected agent must not be written')

  const proj = db.createProject({ name: '星图', ownerAgentId: worker.id, autoDispatch: false })
  const spec = filler(9000) + TAIL_ACCEPTANCE
  const { id } = db.createTodo({ projectId: proj.id, title: '长规格调研', kind: 'research', spec })
  assert.equal(db.getTodo(id).spec, spec)

  await o.startBuild({ todoId: id })
  const sent = runs.at(-1).prompt
  assert.equal(sectionOf(sent, '角色指令'), rolePrompt)
  assert.equal(sectionOf(sent, '任务规格'), spec)

  const review = buildReviewPrompt({ todo: db.getTodo(id), project: proj, agent: db.getAgent(reviewer.id), headSha: 'abc' })
  assert.equal(sectionOf(review, '审查角色指令'), rolePrompt)
  assert.equal(sectionOf(review, '任务规格'), spec)
})
