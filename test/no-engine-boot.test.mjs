// @tier integration @area engine ops
// #71 开箱即用：真实 `main.mjs --no-engine` + 临时 dataDir。
// 首屏 RPC 正常、能浏览、能建卡（含示例项目种子），派工不是 500 / 挂起，而是以可读错误码 HARNESS_NOT_INSTALLED 收尾。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEMO_AGENT_ID, seedDemoProject } from '../src/shared/demo-seed.mjs'
import { fetchBounded, freePorts, killOnAbort, sleep, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))

async function call(base, name, input = {}) {
  const started = Date.now()
  const res = await fetchBounded(`${base}/api/rpc/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ input }),
  }, 10000)
  return { status: res.status, ms: Date.now() - started, body: await res.json() }
}

test('#71 main.mjs --no-engine: browse, create cards, dispatch fails with a readable error code', { timeout: 60000 }, async t => {
  const root = makeTempRoot('ic-k71-noengine-')
  const [port, mcpPort] = await freePorts(2)
  const { proc: kernel, base } = startKernel({ repo: REPO, root, port, mcpPort })
  const unwatch = killOnAbort(t.signal, () => [kernel])
  try {
    await waitFor(async () => (await fetchBounded(`${base}/api/system/info`, {}, 3000)).ok, 'kernel')

    // First screen: shell + get-state + get-diagnostics.
    const shell = await fetchBounded(`${base}/`, {}, 5000)
    assert.equal(shell.status, 200)
    assert.match(await shell.text(), /<div id="root">|id="root"/)
    const state = await call(base, 'get-state')
    assert.equal(state.status, 200)
    assert.equal(state.body.ok, true)
    const snap = state.body.result
    assert.equal(snap.settings.onboardingCompleted, false, 'fresh data dir opens the wizard')
    assert.deepEqual(snap.agents.map(a => a.id).sort(), ['agent-assistant', 'agent-builder', 'agent-chief', 'agent-reviewer'])
    const diag = await call(base, 'get-diagnostics')
    assert.equal(diag.status, 200)
    assert.ok(diag.body.result.harnesses.length > 0)
    assert.equal(diag.body.result.harnesses.filter(h => h.status?.state === 'available').length, 0,
      'no engine is reported available without a real check')

    // Create: the demo project through the same seed the wizard uses (HTTP RPC), plus a plain card.
    const http = async (name, input) => {
      const r = await call(base, name, input)
      assert.equal(r.status, 200, `${name} -> ${JSON.stringify(r.body).slice(0, 200)}`)
      return r.body.result
    }
    const { project, todo } = await seedDemoProject(http, { name: 'Demo', title: 'Demo card', spec: 'x', agentId: DEMO_AGENT_ID })
    assert.equal(project.mode, 'workspace')
    assert.equal(todo.kind, 'question')
    const after = await http('get-state', {})
    assert.ok(after.todos.some(x => x.id === todo.id), 'card shows on the board')

    // Dispatch: answered quickly (no 500, no hang), then the card ends failed with HARNESS_NOT_INSTALLED.
    const dispatched = await call(base, 'todo-action', { todoId: todo.id, action: 'start_build' })
    assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body).slice(0, 300))
    assert.ok(dispatched.ms < 5000, `start_build answered in ${dispatched.ms}ms`)
    let detail = null
    await waitFor(async () => {
      detail = (await http('get-todo-detail', { todoId: todo.id })).todo
      return detail?.phase === 'failed'
    }, 'card fails without an engine')
    assert.match(detail.lastError, /^HARNESS_NOT_INSTALLED: /)
    const failure = (detail.timeline || []).find(e => e.kind === 'run.failed')
    assert.ok(failure, 'timeline records run.failed')
    assert.equal(failure.errorCode, 'HARNESS_NOT_INSTALLED')
    assert.ok(String(failure.remedy || '').trim(), 'failure carries a remedy for the user')

    // The kernel keeps serving afterwards.
    await sleep(100)
    assert.equal((await call(base, 'get-state')).status, 200)
  } finally {
    unwatch()
    await stop(kernel)
    rmSync(root, { recursive: true, force: true })
  }
})
