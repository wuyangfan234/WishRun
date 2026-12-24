// @tier integration @area projects
// #71 首启向导：引擎体检纯函数（真实诊断形状）、示例项目种子（真内核 RPC）、组件不变量。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { DEMO_AGENT_ID, seedDemoProject } from '../src/shared/demo-seed.mjs'
import {
  BUILTIN_ROLE_IDS,
  RECOMMENDED_ENGINE_IDS,
  followsLead,
  pickOnboardingHarness,
  previewRoles,
  retargetPrimary,
  summarizeEngines,
} from '../frontend/src/lib/onboarding.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const h = (id, state, extra = {}) => ({ id, engine: id.replace(/-acp$/, ''), name: id, status: { state, installed: state !== 'not-installed', install: `npm i -g ${id}`, login: `${id} login`, ...extra } })

test('推荐引擎就是 harnesses/README.md「当前接入方式」里能 npm 安装的两个，且清单真有安装/登录命令', () => {
  const readme = readFileSync(join(REPO, 'harnesses/README.md'), 'utf8')
  const section = readme.slice(readme.indexOf('## 当前接入方式'), readme.indexOf('## 一、'))
  assert.match(section, /npx -y @agentclientprotocol\/codex-acp@/)
  assert.match(section, /\| DeepSeek Harness \| `dsh --profile acp`/)
  assert.deepEqual([...RECOMMENDED_ENGINE_IDS], ['codex-acp', 'dsh-acp'])
  for (const id of RECOMMENDED_ENGINE_IDS) {
    const manifest = JSON.parse(readFileSync(join(REPO, 'harnesses', id, 'harness.json'), 'utf8'))
    assert.ok(manifest.distribution?.npx?.package, `${id} is npm-installable`)
  }
})

test('空引擎环境：ready=false，推荐两个引擎带安装与登录命令，不选中任何引擎', () => {
  const harnesses = ['hermes-acp', 'codex-acp', 'dsh-acp', 'claude-acp'].map(id => h(id, 'not-installed'))
  const s = summarizeEngines(harnesses)
  assert.equal(s.ready, false)
  assert.equal(s.usable.length, 0)
  assert.equal(s.total, 4)
  assert.deepEqual(s.recommended.map(r => [r.id, r.installed, r.install, r.login]), [
    ['codex-acp', false, 'npm i -g codex-acp', 'codex-acp login'],
    ['dsh-acp', false, 'npm i -g dsh-acp', 'dsh-acp login'],
  ])
  assert.equal(pickOnboardingHarness(harnesses, 'hermes-acp'), '', 'nothing usable: do not invent one')
  assert.equal(summarizeEngines(undefined).ready, false)
})

test('已装引擎自动选中：保留可用的当前值；否则按 available > unknown、推荐优先；needs-auth 列入待登录', () => {
  const list = [h('hermes-acp', 'not-installed'), h('claude-acp', 'unknown'), h('dsh-acp', 'needs-auth'), h('codex-acp', 'available')]
  assert.equal(pickOnboardingHarness(list, 'hermes-acp'), 'codex-acp', 'hard-coded hermes-acp is not kept when missing')
  assert.equal(pickOnboardingHarness(list, 'claude-acp'), 'claude-acp', 'usable current value is kept')
  assert.equal(pickOnboardingHarness(list, 'claude'), 'claude-acp', 'engine name matches too')
  const s = summarizeEngines(list)
  assert.equal(s.ready, true)
  assert.deepEqual(s.usable.map(x => x.id), ['claude-acp', 'codex-acp'])
  assert.deepEqual(s.blocked.map(b => [b.id, b.state, b.login]), [['dsh-acp', 'needs-auth', 'dsh-acp login']])
  // Unknown-only machine (--no-engine): unknown engines are still selectable; recommended first.
  assert.equal(pickOnboardingHarness([h('kimi-acp', 'unknown'), h('dsh-acp', 'unknown')], ''), 'dsh-acp')
})

test('角色预览按四角色顺序；日常助理跟随总管引擎，被人改过引擎就不再跟随', () => {
  const cfg = harness => [{ id: 'cfg-primary', harness, authMode: 'native', model: '' }]
  const agents = [
    { id: 'agent-assistant', role: 'custom', name: '日常助理', modelConfigs: cfg('hermes-acp') },
    { id: 'agent-reviewer', role: 'reviewer', name: '审查官', modelConfigs: cfg('claude-acp') },
    { id: 'agent-chief', role: 'chief', name: '总管', modelConfigs: cfg('hermes-acp') },
    { id: 'agent-builder', role: 'builder', name: '主程', modelConfigs: cfg('codex-acp') },
  ]
  const rows = previewRoles(agents, { leadId: 'agent-chief', harness: 'dsh-acp' })
  assert.deepEqual(rows.map(r => [r.agent.id, r.harness, r.follows]), [
    ['agent-chief', 'dsh-acp', false],
    ['agent-builder', 'codex-acp', false],
    ['agent-reviewer', 'claude-acp', false],
    ['agent-assistant', 'dsh-acp', true],
  ])
  assert.deepEqual([...BUILTIN_ROLE_IDS], rows.map(r => r.agent.id))
  const moved = { ...agents[0], modelConfigs: cfg('kimi-acp') }
  assert.equal(followsLead(moved, agents[2]), false)
  assert.equal(followsLead(agents[1], agents[2]), false, 'only the assistant follows')
})

test('retargetPrimary：换引擎清掉上个引擎的 provider/effort/endpoint，备选链原样保留', () => {
  const agent = { modelConfigs: [
    { id: 'cfg-primary', harness: 'hermes-acp', provider: 'acme', effort: 'high', baseUrl: 'http://x', model: 'm1', authMode: 'native' },
    { id: 'cfg-fb', harness: 'codex-acp', model: 'gpt' },
  ] }
  const [p, fb] = retargetPrimary(agent, { harness: 'codex-acp', authMode: 'native', model: '' })
  assert.deepEqual([p.harness, p.provider, p.effort, p.baseUrl, p.model], ['codex-acp', '', '', '', ''])
  assert.deepEqual(fb, agent.modelConfigs[1])
  const [same] = retargetPrimary(agent, { harness: 'hermes-acp', model: 'm2' })
  assert.deepEqual([same.provider, same.effort, same.model], ['acme', 'high', 'm2'], 'same engine keeps its tuning')
})

test('示例项目种子：真内核 RPC 建出 workspace 空目录 + 一张 question 卡（交给日常助理），delete-project 一键删干净', async () => {
  const root = makeTempRoot('ic-k71-demo-')
  let engine = null
  try {
    engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), adapters: new Map(), log: quiet, drainOnStartup: false })
    const calls = []
    const call = async (name, input) => { calls.push(name); return engine.dispatchRpc(name, input) }
    const { project, todo } = await seedDemoProject(call, { name: 'Demo', title: '示例卡', spec: 'hello', agentId: DEMO_AGENT_ID })
    assert.deepEqual(calls, ['import-github-project', 'create-todo'], 'public RPCs only')
    assert.equal(project.mode, 'workspace')
    assert.equal(project.autoDispatch, false)
    assert.ok(existsSync(project.repoPath), 'local folder exists')
    assert.deepEqual(readdirSync(project.repoPath).filter(f => f !== '.git'), [], 'folder is empty')
    assert.equal(existsSync(join(project.repoPath, '.git')), false, 'workspace mode does not git init')
    assert.equal(todo.kind, 'question')
    assert.equal(todo.agentId, DEMO_AGENT_ID)
    assert.equal(todo.projectId, project.id)
    assert.equal(todo.phase, 'todo', 'waits for the user; nothing dispatched')

    const res = await engine.dispatchRpc('delete-project', { id: project.id })
    assert.equal(res.deleted, true)
    assert.ok(!engine.db.getTodo(todo.id), 'card removed with the project')
    assert.equal(engine.db.listProjects().length, 0)

    await assert.rejects(seedDemoProject(call, { name: '', title: 'x' }), /name and title/)
  } finally {
    if (engine?.dispose) await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('OnboardingModal 不变量：不再写死 hermes-acp；[open] 初始化；示例项目走共享种子；新文案全走 i18n', () => {
  const src = readFileSync(join(REPO, 'frontend/src/components/OnboardingModal.jsx'), 'utf8')
  assert.doesNotMatch(src, /setChiefHarness\('hermes-acp'\)/)
  assert.doesNotMatch(src, /'hermes-acp'/, 'no hard-coded engine id left')
  assert.match(src, /\}, \[open\]\)/)
  assert.match(src, /if \(wasOpenRef\.current\) return undefined/)
  assert.match(src, /from '\.\.\/\.\.\/\.\.\/src\/shared\/demo-seed\.mjs'/)
  assert.match(src, /rpc\('get-diagnostics'/)
  assert.match(src, /save-settings', \{ onboardingCompleted: true \}/)
  // demo-seed is bundled by the frontend: it must stay free of node: imports.
  assert.doesNotMatch(readFileSync(join(REPO, 'src/shared/demo-seed.mjs'), 'utf8'), /from 'node:/)
})
