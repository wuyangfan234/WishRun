// @tier integration @area knowledge todos
// #66 能力天花板：worker prompt 明确授权写记忆/技能/工具 + 全局技能库（pending→approved）+ workspace（无 git）落点
// + `.agents/tools` 脚本索引 + 三段独立预算（仓库技能优先）+ 名称/路径穿越拒绝 + 两个评审 RPC。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import { buildWorkerPrompt, SELF_SERVE_RULE_TITLE, SKILL_WRITE_RULE } from '../src/core/prompts.mjs'
import {
  createSkillLibrary,
  formatGlobalSkillIndex,
  GLOBAL_SKILL_INDEX_HEADING,
  GLOBAL_SKILL_INDEX_MAX_CHARS,
} from '../src/core/skill-library.mjs'
import {
  formatSkillIndex,
  formatToolIndex,
  isGitRepoPath,
  listAgentTools,
  listTeamSkills,
  parseToolDescription,
  SKILL_INDEX_HEADING,
  SKILL_INDEX_MAX_CHARS,
  skillsChangedBetween,
  TOOL_INDEX_HEADING,
  TOOL_INDEX_MAX_CHARS,
} from '../src/core/skill-ledger.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function createFakeRuntime() {
  const sessions = new Map()
  const runs = []
  let seq = 0
  const ensure = (id, agent = 'hermes') => {
    if (!sessions.has(id)) sessions.set(id, { id, agent, running: false, messages: [] })
    return sessions.get(id)
  }
  return {
    runs,
    createSession({ agent = 'hermes' } = {}) { seq += 1; const id = `sess-${seq}`; ensure(id, agent); return { id } },
    getSession: id => sessions.get(id) || null,
    setSessionModelConfig() {},
    run(sessionId, prompt) { ensure(sessionId).running = true; seq += 1; runs.push({ sessionId, prompt: String(prompt) }); return { run_id: `run-${seq}` } },
    isRunning: id => Boolean(sessions.get(id)?.running),
    async stop(id) { const s = sessions.get(id); if (s) s.running = false; return { ok: true } },
    messages: id => ({ messages: sessions.get(id)?.messages || [] }),
    listSessions: () => [...sessions.values()],
  }
}

const skillMd = (name, desc) => `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n\nbody\n`

test('#66 worker prompt authorises memory + skill + tool writes (worktree mode keeps the legacy skill rule)', () => {
  const todo = { id: 'td-x', number: 1, title: 'Demo', kind: 'code', worktreePath: '/wt', branchName: 'b' }
  const prompt = buildWorkerPrompt({ todo, project: { name: 'p', repoPath: '/repo' }, memoryToken: 'mct.demo' })
  const discipline = prompt.slice(prompt.indexOf('## 执行纪律'))
  assert.ok(discipline.includes(SELF_SERVE_RULE_TITLE), 'authorisation sits inside the discipline list')
  assert.ok(discipline.includes(SKILL_WRITE_RULE))
  for (const needle of ['manage_memory', 'memory_token', 'pending', 'scope=project', 'scope=agent', '.agents/skills/<name>/SKILL.md', '.agents/tools/<name>', '合入基准分支后成为团队技能']) {
    assert.ok(discipline.includes(needle), `missing ${needle}`)
  }
  // The authorisation comes after the existing brief note (numbering/order of older rules untouched).
  const briefIdx = discipline.indexOf('话题简报由总管维护')
  assert.ok(briefIdx >= 0 && briefIdx < discipline.indexOf(SELF_SERVE_RULE_TITLE))

  const ws = buildWorkerPrompt({
    todo: { ...todo, worktreePath: '', kind: 'research' },
    project: { name: 'p', repoPath: '/plain' },
    memoryToken: 'mct.demo',
    selfServe: { mode: 'workspace', inboxDir: '/data/skills/.inbox/td-x', toolsDir: '/plain/.agents/tools' },
  })
  assert.ok(!ws.includes(SKILL_WRITE_RULE), 'no worktree → no instruction to write into .agents/skills of the repo')
  assert.ok(ws.includes('/data/skills/.inbox/td-x/<name>/SKILL.md'))
  assert.ok(ws.includes('/plain/.agents/tools/<name>'))
  assert.ok(ws.includes('review-global-skill'))
  assert.ok(ws.includes('项目目录（workspace 模式，无 git，本卡在此工作）: /plain'), 'workspace dir is not labelled read-only')
  assert.ok(!ws.includes('只读参考'))

  const noToken = buildWorkerPrompt({ todo, project: { name: 'p' } })
  assert.ok(noToken.includes('本轮没有记忆令牌'))
})

test('#66 global skill library: pending → approved, hash-bound approval, approved not overwritable, reject', () => {
  const root = makeTempRoot('ic-k66-lib-')
  try {
    const lib = createSkillLibrary({ dataDir: root })
    assert.deepEqual(lib.listGlobalSkills(), [])
    assert.equal(lib.readIndex(), '')

    const w = lib.writeGlobalSkill({ name: 'csv-clean', description: 'Clean CSV exports', content: '# CSV\nsteps', projectId: 'p1', sourceTodoId: 'td-1', authorAgentId: 'a1' })
    assert.equal(w.status, 'pending')
    const meta = JSON.parse(readFileSync(join(root, 'skills', 'csv-clean', 'meta.json'), 'utf8'))
    assert.equal(meta.status, 'pending')
    assert.equal(meta.projectId, 'p1')
    assert.equal(meta.sourceTodoId, 'td-1')
    assert.equal(meta.authorAgentId, 'a1')
    assert.ok(meta.createdAt > 0)
    assert.match(readFileSync(w.path, 'utf8'), /^---\nname: csv-clean\ndescription: Clean CSV exports\n---/)
    assert.equal(lib.readIndex(), '', 'pending skills never reach the prompt index')

    assert.equal(lib.reviewGlobalSkill({ name: 'csv-clean', status: 'approved' }).status, 'approved')
    assert.match(lib.readIndex().replaceAll('\\', '/'), /- csv-clean: Clean CSV exports \(.*skills\/csv-clean\/SKILL\.md\)/)

    assert.throws(() => lib.writeGlobalSkill({ name: 'csv-clean', description: 'x', content: 'y' }), /已审核通过，不允许覆盖/)

    // Editing the approved file on disk drops it back to pending until reviewed again.
    writeFileSync(w.path, skillMd('csv-clean', 'tampered'))
    assert.equal(lib.getGlobalSkill('csv-clean').status, 'pending')
    assert.equal(lib.getGlobalSkill('csv-clean').modifiedSinceApproval, true)
    assert.equal(lib.readIndex(), '')

    lib.reviewGlobalSkill({ name: 'csv-clean', status: 'rejected' })
    assert.equal(lib.listGlobalSkills({ status: 'rejected' }).length, 1)
    assert.equal(lib.readIndex(), '')
    assert.throws(() => lib.reviewGlobalSkill({ name: 'csv-clean', status: 'bogus' }), /未知技能状态/)
    assert.throws(() => lib.reviewGlobalSkill({ name: 'nope', status: 'approved' }), /不存在/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#66 illegal names and path traversal are refused; symlinked entries are ignored', () => {
  const root = makeTempRoot('ic-k66-bad-')
  try {
    const lib = createSkillLibrary({ dataDir: root })
    for (const bad of ['../evil', 'a/b', '.inbox', 'Upper', '-lead', '', 'a'.repeat(65), 'x\u0000y', '..']) {
      assert.throws(() => lib.writeGlobalSkill({ name: bad, description: 'd', content: 'c' }), /非法技能名称/, `name ${JSON.stringify(bad)}`)
      assert.throws(() => lib.reviewGlobalSkill({ name: bad, status: 'approved' }), /非法技能名称/)
    }
    assert.throws(() => lib.inboxDirFor('../td'), /非法 todoId/)
    assert.equal(existsSync(join(root, 'evil')), false)

    // A symlinked skill directory pointing outside the library is never listed.
    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'SKILL.md'), skillMd('linked', 'outside'))
    writeFileSync(join(outside, 'meta.json'), JSON.stringify({ status: 'approved' }))
    mkdirSync(lib.root, { recursive: true })
    symlinkSync(outside, join(lib.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.deepEqual(lib.listGlobalSkills(), [])

    // Inbox drops: illegal names / unknown cards / symlinks are rejected and left alone.
    const inbox = lib.inboxDirFor('td-known')
    mkdirSync(join(inbox, 'Bad_Name'), { recursive: true })
    writeFileSync(join(inbox, 'Bad_Name', 'SKILL.md'), skillMd('Bad_Name', 'x'))
    mkdirSync(join(inbox, 'via-link'), { recursive: true })
    symlinkSync(join(outside, 'SKILL.md'), join(inbox, 'via-link', 'SKILL.md'))
    mkdirSync(join(lib.inboxDirFor('td-ghost'), 'ghost-skill'), { recursive: true })
    writeFileSync(join(lib.inboxDirFor('td-ghost'), 'ghost-skill', 'SKILL.md'), skillMd('ghost-skill', 'x'))
    const res = lib.ingestInbox({ resolveTodo: id => (id === 'td-known' ? { projectId: 'p', agentId: 'a' } : null) })
    assert.deepEqual(res.ingested, [])
    assert.deepEqual(res.rejected.map(r => `${r.todoId}/${r.name}`).sort(), ['td-ghost/ghost-skill', 'td-known/Bad_Name', 'td-known/via-link'])
    assert.deepEqual(lib.listGlobalSkills(), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#66 tools index: name + first comment, symlinks/non-scripts skipped, hard length cap', () => {
  const root = makeTempRoot('ic-k66-tools-')
  try {
    const dir = join(root, '.agents', 'tools')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'count-lines'), '#!/bin/sh\n# Count lines of tracked files\nwc -l "$@"\n')
    chmodSync(join(dir, 'count-lines'), 0o755)
    writeFileSync(join(dir, 'py-tool.py'), '#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\n# Summarise JSON logs\n')
    writeFileSync(join(dir, 'notes.txt'), 'just text, not a tool\n')
    symlinkSync(process.execPath, join(dir, 'linked-ls'))
    mkdirSync(join(dir, 'subdir'))
    const { tools } = listAgentTools(root)
    assert.deepEqual(tools.map(t => t.name), ['count-lines', 'py-tool.py'])
    assert.equal(tools[0].description, 'Count lines of tracked files')
    assert.equal(tools[0].executable, process.platform !== 'win32')
    assert.equal(tools[1].description, 'Summarise JSON logs')
    assert.equal(tools[1].executable, false)
    const idx = formatToolIndex(tools)
    const instructions = tools[0].executable ? './.agents/tools/count-lines' : 'chmod +x ./.agents/tools/count-lines'
    assert.ok(idx.includes('- count-lines: Count lines of tracked files → ' + instructions))
    assert.match(idx, /chmod \+x \.\/\.agents\/tools\/py-tool\.py/)
    assert.equal(parseToolDescription('#!/bin/sh\n\n// js style\n'), 'js style')
    assert.equal(parseToolDescription('echo hi\n'), '')

    const many = Array.from({ length: 50 }, (_, i) => ({ name: `tool-${i}`, description: 'x'.repeat(150), path: `.agents/tools/tool-${i}`, executable: true }))
    const capped = formatToolIndex(many)
    assert.ok(capped.length <= TOOL_INDEX_MAX_CHARS, `${capped.length} > ${TOOL_INDEX_MAX_CHARS}`)
    assert.match(capped, /另有 \d+ 个脚本因索引上限 800 字未列出/)
    assert.deepEqual(listAgentTools(join(root, 'missing')).tools, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#66 budgets are independent: repo skills keep their 1600-char index, same-name global skill is dropped', () => {
  const repoSkills = Array.from({ length: 6 }, (_, i) => ({ dir: `repo-${i}`, name: `repo-${i}`, description: 'r'.repeat(120) }))
  const globals = [
    { name: 'repo-0', description: 'shadowed global', path: '/d/skills/repo-0/SKILL.md' },
    ...Array.from({ length: 40 }, (_, i) => ({ name: `glob-${i}`, description: 'g'.repeat(180), path: `/d/skills/glob-${i}/SKILL.md` })),
  ]
  const tools = Array.from({ length: 30 }, (_, i) => ({ name: `t-${i}`, description: 't'.repeat(100), path: `.agents/tools/t-${i}`, executable: true }))
  const todo = { id: 'td-b', number: 2, title: 'B', kind: 'code', worktreePath: '/wt' }
  const withAll = buildWorkerPrompt({ todo, project: { name: 'p' }, skills: repoSkills, globalSkills: globals, tools })
  const repoOnly = buildWorkerPrompt({ todo, project: { name: 'p' }, skills: repoSkills })
  const section = (text, heading) => {
    const start = text.indexOf(`## ${heading}`)
    if (start < 0) return ''
    const end = text.indexOf('\n## ', start + 3)
    return text.slice(start, end < 0 ? undefined : end)
  }
  // The repository section is byte-identical with or without 40 global skills + 30 tools.
  assert.equal(section(withAll, SKILL_INDEX_HEADING), section(repoOnly, SKILL_INDEX_HEADING))
  assert.ok(section(withAll, SKILL_INDEX_HEADING).includes('repo-5'))
  const globalBody = formatGlobalSkillIndex(globals.slice(1))
  assert.ok(globalBody.length <= GLOBAL_SKILL_INDEX_MAX_CHARS)
  assert.ok(section(withAll, GLOBAL_SKILL_INDEX_HEADING).includes(globalBody))
  assert.ok(!withAll.includes('shadowed global'), 'repository skill wins over a same-name global skill')
  assert.ok(withAll.indexOf(SKILL_INDEX_HEADING) < withAll.indexOf(GLOBAL_SKILL_INDEX_HEADING))
  assert.ok(withAll.indexOf(GLOBAL_SKILL_INDEX_HEADING) < withAll.indexOf(TOOL_INDEX_HEADING))
  assert.ok(formatSkillIndex(repoSkills).length <= SKILL_INDEX_MAX_CHARS)
  assert.ok(formatToolIndex(tools).length <= TOOL_INDEX_MAX_CHARS)
})

test('#66 skill-ledger degrades on a non-git directory instead of throwing', async () => {
  const root = makeTempRoot('ic-k66-nogit-')
  try {
    assert.equal(await isGitRepoPath(root), false)
    assert.equal(await isGitRepoPath(join(root, 'missing')), false)
    assert.equal(await isGitRepoPath(''), false)
    const team = await listTeamSkills(root, 'main')
    assert.deepEqual({ skills: team.skills, error: team.error, workspace: team.workspace }, { skills: [], error: '', workspace: true })
    assert.deepEqual(await skillsChangedBetween(root, 'a'.repeat(40), 'b'.repeat(40)), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('#66 workspace project end-to-end: card A writes memory + inbox skill + tool; card B prompt sees the approved ones only', async () => {
  const root = makeTempRoot('ic-k66-e2e-')
  const runtime = createFakeRuntime()
  const dataDir = join(root, 'data')
  const plain = join(root, 'plain-project')
  mkdirSync(plain, { recursive: true })
  const engine = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), runtime, adapters: new Map(), defaultHarness: 'hermes-acp', log: quiet })
  try {
    assert.equal(NATIVE_MCP_TOOL_NAMES.length, 53, 'expected native MCP tool count')
    engine.db.updateSettings({ maxConcurrentBuilds: 5 })
    const { project } = await engine.dispatchRpc('add-project', { name: 'plain', repoPath: plain, ownerAgentId: 'agent-builder' })
    const { todo: a } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'A', kind: 'code', spec: 'A' })
    await engine.orchestrator.startBuild({ todoId: a.id })
    const promptA = runtime.runs.at(-1).prompt
    const inbox = join(dataDir, 'skills', '.inbox', a.id)
    assert.ok(promptA.includes(SELF_SERVE_RULE_TITLE))
    assert.ok(promptA.includes(`${inbox}/<name>/SKILL.md`), 'workspace card is pointed at the global inbox')
    assert.ok(promptA.includes(`${join(plain, '.agents', 'tools')}/<name>`))
    assert.ok(!promptA.includes(GLOBAL_SKILL_INDEX_HEADING))
    const token = promptA.match(/本轮记忆令牌（[^）]*）：(\S+)/)[1]

    // What card A's agent does: memory via the MCP tool with its token, a skill into the inbox, a script into the project dir.
    const manage = engine.orchestrator.tools.get('manage_memory')
    const mem = await manage.execute({ action: 'create', memory_token: token, category: 'pitfall', title: 'K66 approved memory', content: 'approved body' }, { identity: {} })
    const mem2 = await manage.execute({ action: 'create', memory_token: token, category: 'pitfall', title: 'K66 pending memory', content: 'pending body' }, { identity: {} })
    const memId = mem.data.memory.id
    assert.equal(mem.data.memory.status, 'pending')
    mkdirSync(join(inbox, 'plain-report'), { recursive: true })
    writeFileSync(join(inbox, 'plain-report', 'SKILL.md'), skillMd('plain-report', 'Build the weekly plain report'))
    mkdirSync(join(plain, '.agents', 'tools'), { recursive: true })
    writeFileSync(join(plain, '.agents', 'tools', 'report-stats'), '#!/bin/sh\n# Print report stats for the plain project\necho ok\n')
    chmodSync(join(plain, '.agents', 'tools', 'report-stats'), 0o755)

    const listed = await engine.dispatchRpc('list-global-skills', {})
    assert.deepEqual(listed.ingest.ingested, [{ todoId: a.id, name: 'plain-report', status: 'pending' }])
    assert.equal(listed.skills[0].projectId, project.id)
    assert.equal(listed.skills[0].sourceTodoId, a.id)
    assert.equal(existsSync(join(inbox, 'plain-report')), false, 'consumed drop removed')
    await assert.rejects(engine.dispatchRpc('review-global-skill', { name: '../x', status: 'approved' }), /非法技能名称/)
    const reviewed = await engine.dispatchRpc('review-global-skill', { name: 'plain-report', status: 'approved' })
    assert.equal(reviewed.skill.status, 'approved')
    engine.db.saveMemory({ id: memId, status: 'approved' })

    const { todo: b } = await engine.orchestrator.createTodo({ projectId: project.id, title: 'B', kind: 'code', spec: 'B' })
    await engine.orchestrator.startBuild({ todoId: b.id })
    const promptB = runtime.runs.at(-1).prompt
    assert.ok(promptB.includes(GLOBAL_SKILL_INDEX_HEADING))
    assert.ok(promptB.includes('- plain-report: Build the weekly plain report'))
    assert.ok(promptB.includes(TOOL_INDEX_HEADING))
    assert.ok(promptB.includes('- report-stats: Print report stats for the plain project'))
    assert.ok(promptB.includes('K66 approved memory'))
    assert.ok(!promptB.includes('K66 pending memory'), 'unreviewed memory is not injected')
    assert.equal(mem2.data.memory.status, 'pending')

    // A second project (different repo) also sees the approved global skill.
    const other = join(root, 'other-project')
    mkdirSync(other)
    const { project: p2 } = await engine.dispatchRpc('add-project', { name: 'other', repoPath: other, ownerAgentId: 'agent-builder' })
    const { todo: c } = await engine.orchestrator.createTodo({ projectId: p2.id, title: 'C', kind: 'code', spec: 'C' })
    await engine.orchestrator.startBuild({ todoId: c.id })
    const promptC = runtime.runs.at(-1).prompt
    assert.ok(promptC.includes('- plain-report: Build the weekly plain report'))
    assert.ok(!promptC.includes('report-stats'), 'project tools stay with their project')
  } finally {
    engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
