// @tier render @area projects shell
// #71 首启向导真渲染：一台「没有任何引擎」的机器能从向导走到看板。
//
// 夹具：真实 main.mjs --no-engine，PATH 只含 node 本身、HOME 指向临时目录，固定系统目录里真装的引擎命令对
// 该内核不可见，所以 get-diagnostics 报告的每个引擎都是由 src/harness/status.mjs 真实判定的 not-installed（不是注入的假数据）。系统 Chromium 走 CDP 点击：
// 第 0 步给出安装命令并允许「稍后配置」→ 第 1 步「跳过，先用示例项目」→ SSE 刷新不重置进行中的向导 →
// 第 3 步确认摘要（引擎/模型/项目/四角色）→ 一键完成 → 看板出现示例卡、onboardingCompleted=true。
// 只有本机找不到 Chromium / Chrome 时跳过（并写明原因）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DETECT_SPECS } from '../src/harness/detect-specs.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, sleep, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const CHROMIUM = findChromium()
const SHOTS = process.env.K71_SHOTS || ''
const HOST_ENGINES = Object.values(DETECT_SPECS).flatMap(spec => [
  ...['/opt/homebrew/bin', '/usr/local/bin'].flatMap(dir => spec.commands.map(command => join(dir, command))),
  ...spec.desktopCopies,
])

function startEnginelessKernel(root, port, mcpPort, { testContext = true } = {}) {
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true })
  if (process.platform === 'win32') copyFileSync(process.execPath, join(bin, 'node.exe'))
  else symlinkSync(process.execPath, join(bin, 'node'))
  const dataDir = join(root, 'data')
  // Intercept before main imports the checker. Even a broken test guard must never reach GitHub.
  const fetchLog = join(root, 'fetch.log')
  // The CLI lookup also searches fixed host directories, which PATH and HOME cannot redirect: an engine really installed
  // there (or a desktop copy) is hidden from this kernel only.
  const mock = 'data:text/javascript,' + encodeURIComponent(`
    import fs, { appendFileSync } from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const hidden = new Set(${JSON.stringify(HOST_ENGINES)})
    const { statSync } = fs
    fs.statSync = (path, ...args) => statSync(hidden.has(path) ? ${JSON.stringify(join(root, 'not-installed'))} : path, ...args)
    syncBuiltinESMExports()
    globalThis.fetch = async url => {
      appendFileSync(${JSON.stringify(fetchLog)}, process.uptime() + '\\n')
      if (url !== 'https://api.github.com/repos/wuyangfan234/WishRun/releases/latest') throw new Error('unexpected request')
      return Response.json({ tag_name: 'v99.10.0' })
    }
  `)
  const proc = spawn(process.execPath, ['--import', mock, 'main.mjs', '--no-engine', '--port', String(port), '--mcp-port', String(mcpPort),
    '--data-dir', dataDir, '--workspace', join(root, 'ws')], {
    cwd: REPO,
    stdio: 'ignore',
    env: {
      PATH: bin, HOME: home, USERPROFILE: home, HERMES_HOME: join(root, 'hermes'), INFINITE_CODE_SKIP_WEB_BUILD: '1', TMPDIR: tmpdir(),
      NODE_TEST_CONTEXT: testContext ? process.env.NODE_TEST_CONTEXT || 'child-v8' : undefined,
    },
  })
  return { proc, dataDir, fetchLog, base: `http://127.0.0.1:${port}` }
}

test('#108 kernel startup schedules one delayed check while the onboarding fixture stays offline', async () => {
  const root = makeTempRoot('ic-check-startup-')
  const [port, mcp, otherPort, otherMcp] = await freePorts(4)
  const fixture = startEnginelessKernel(join(root, 'fixture'), port, mcp)
  const normal = startEnginelessKernel(join(root, 'normal'), otherPort, otherMcp, { testContext: false })
  const status = async kernel => (await fetchBounded(kernel.base + '/api/update-check')).json()
  try {
    for (const kernel of [fixture, normal]) {
      await waitFor(async () => (await status(kernel)).enabled, 'kernel ready')
    }
    await sleep(10_500)
    assert.equal(existsSync(fixture.fetchLog), false, 'test kernel attempted an outbound fetch')
    assert.equal((await status(fixture)).checkedAt, null)
    assert.equal(existsSync(join(fixture.dataDir, 'update-check.json')), false)
    await waitFor(async () => (await status(normal)).latestTag === 'v99.10.0', 5000, 'scheduled release check')
    const times = readFileSync(normal.fetchLog, 'utf8').trim().split('\n').map(Number)
    assert.equal(times.length, 1)
    assert.ok(times[0] >= 10, 'startup check ran too early')
  } finally {
    await Promise.all([stop(fixture.proc), stop(normal.proc)])
    rmSync(root, { recursive: true, force: true })
  }
})

renderTest('#71 engineless machine: first-launch wizard → demo project → board',
  { skip: CHROMIUM ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 90000 },
  async signal => {
    const root = makeTempRoot('ic-k71-render-')
    const [port, mcpPort, debugPort] = await freePorts(3)
    const { proc: kernel, base } = startEnginelessKernel(root, port, mcpPort)
    let browser = null
    let page = null
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel])
    const shot = async name => {
      if (!SHOTS) return
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
      mkdirSync(SHOTS, { recursive: true })
      writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'))
    }
    try {
      await waitFor(async () => (await fetchBounded(`${base}/api/system/info`, {}, 3000)).ok, 'kernel')
      const diag = (await rpc(base, 'get-diagnostics', {})).result
      const states = [...new Set(diag.harnesses.map(h => h.status?.state))]
      assert.deepEqual(states, ['not-installed'], 'fixture: every registered engine is really not installed')

      browser = await launchChromium({ binary: CHROMIUM, debugPort, userDataDir: join(root, 'chrome') })
      page = await openPage(debugPort)
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      const errors = []
      await page.send('Runtime.enable')
      const q = sel => JSON.stringify(sel)
      const exists = sel => page.evaluate(`Boolean(document.querySelector(${q(sel)}))`)
      const text = sel => page.evaluate(`document.querySelector(${q(sel)})?.innerText || ''`)
      const click = sel => page.evaluate(`(() => { const el = document.querySelector(${q(sel)}); if (!el) throw new Error('missing ' + ${q(sel)}); el.click(); return true })()`)
      const currentStep = () => page.evaluate(`[...document.querySelectorAll('[data-testid^="guide-step-"].current')].map(e => e.dataset.testid).join(',')`)

      // English first: every wizard string on step 0 is translated.
      await page.send('Page.navigate', { url: `${base}/` })
      await waitFor(() => exists('[data-testid="onboarding-guide"]'), 'wizard')
      await page.evaluate(`localStorage.setItem('infinite-code:locale', 'en'); true`)
      await page.send('Page.reload')
      await waitFor(() => exists('[data-testid="guide-engine-missing"]'), 'engine check (en)')
      const en = await text('[data-testid="onboarding-guide"]')
      assert.doesNotMatch(en, /\p{Script=Han}/u, `english wizard has no Chinese text:\n${en}`)
      await shot('step0-en')
      await page.evaluate(`localStorage.setItem('infinite-code:locale', 'zh'); true`)
      await page.send('Page.reload')

      // Step 0: engine check → install commands for the two recommended engines, "configure later".
      await waitFor(() => exists('[data-testid="guide-engine-missing"]'), 'engine check (zh)')
      assert.equal(await currentStep(), 'guide-step-0')
      assert.match(await text('[data-testid="guide-engine-count"]'), /可用 0 \/ 共 \d+/)
      assert.equal(await text('[data-testid="guide-install-codex-acp"]'), 'npm install -g @agentclientprotocol/codex-acp@2.14.1')
      assert.equal(await text('[data-testid="guide-login-codex-acp"]'), 'codex login')
      assert.match(await text('[data-testid="guide-install-dsh-acp"]'), /^npm install -g @deepseek-ai\/dsh@/)
      assert.match(await text('[data-testid="guide-next-0"]'), /稍后配置，先进界面/)
      // Every space-separated word of a command (e.g. the pinned package) renders on a single line.
      const words = await page.evaluate(`[...document.querySelectorAll('[data-testid^="guide-install-"],[data-testid^="guide-login-"]')].flatMap(c => {
        return [...c.querySelectorAll('.ic-guide-cmd-seg')].map(span => {
          const r = document.createRange(); r.selectNodeContents(span)
          return { w: span.textContent, lines: new Set([...r.getClientRects()].map(x => Math.round(x.top))).size }
        })
      })`)
      assert.ok(words.length >= 8, 'commands rendered')
      assert.deepEqual(words.filter(x => x.lines !== 1), [], 'no segment of a command wraps (only after "/" or a space)')
      assert.equal(await page.evaluate(`document.querySelector('[data-testid="guide-install-codex-acp"]').textContent`), 'npm install -g @agentclientprotocol/codex-acp@2.14.1')
      const clipped = await page.evaluate(`[...document.querySelectorAll('[data-testid^="guide-install-"],[data-testid^="guide-login-"]')].filter(c => c.scrollWidth > c.clientWidth + 1).map(c => c.dataset.testid)`)
      assert.deepEqual(clipped, [], 'no command is cut off sideways')
      await shot('step0-zh')
      await click('[data-testid="guide-next-0"]')

      // Step 1: skip with the demo project.
      await waitFor(async () => (await currentStep()) === 'guide-step-1', 'step 1')
      await click('[data-testid="guide-use-demo"]')
      await waitFor(async () => (await currentStep()) === 'guide-step-2', 'step 2 after demo')
      const projects = (await rpc(base, 'get-state', {})).result.projects
      assert.equal(projects.length, 1)
      assert.equal(projects[0].mode, 'workspace')

      // An SSE refresh while the wizard is open must not reset it.
      await rpc(base, 'create-topic', { title: 'k71 sse refresh' })
      await waitFor(() => page.evaluate(`document.body.innerText.includes('k71 sse refresh')`), 'sse refresh reached the page')
      await sleep(200)
      assert.equal(await currentStep(), 'guide-step-2', 'SSE refresh kept the wizard on step 2')

      // Step 2 → 3: summary of engine / model / project / four roles.
      await click('[data-testid="guide-next-2"]')
      await waitFor(async () => (await currentStep()) === 'guide-step-3', 'step 3')
      assert.match(await text('[data-testid="guide-summary-engine"]'), /未就绪，派工前需安装或登录/)
      assert.match(await text('[data-testid="guide-step-head-0"]'), /稍后配置/, 'a skipped engine check is not shown as completed')
      assert.equal(await exists('[data-testid="guide-step-head-0"] .ic-step-num.done'), false)
      // The opened last step is scrolled into view: the finish button and the last role row are visible.
      const visible = await page.evaluate(`(() => {
        const body = document.querySelector('.ic-guide-body').getBoundingClientRect()
        const last = document.querySelector('[data-testid="guide-summary-roles"] li:last-child').getBoundingClientRect()
        const fin = document.querySelector('[data-testid="guide-finish"]').getBoundingClientRect()
        return { lastInBody: last.top >= body.top && last.bottom <= body.bottom, finishShown: fin.width > 0 && fin.bottom <= innerHeight }
      })()`)
      assert.deepEqual(visible, { lastInBody: true, finishShown: true })
      // Install commands never wrap inside a package name.

      assert.match(await text('[data-testid="guide-summary-project"]'), /示例项目（示例）/)
      const roleIds = await page.evaluate(`[...document.querySelectorAll('[data-testid="guide-summary-roles"] li')].map(li => li.dataset.agentId)`)
      assert.deepEqual(roleIds, ['agent-chief', 'agent-builder', 'agent-reviewer', 'agent-assistant'])
      assert.match(await text('[data-testid="guide-summary-roles"]'), /日常助理/)
      await shot('step3-zh')
      if (SHOTS) {
        await page.evaluate(`document.documentElement.dataset.theme = 'dark'; document.documentElement.classList.add('dark'); true`)
        await sleep(150)
        await shot('step3-zh-dark')
        await page.evaluate(`document.documentElement.dataset.theme = 'light'; document.documentElement.classList.remove('dark'); true`)
      }

      // Finish → board with the demo card; onboardingCompleted persisted.
      await click('[data-testid="guide-finish"]')
      await waitFor(async () => !(await exists('[data-testid="onboarding-guide"]')), 'wizard closed')
      const after = (await rpc(base, 'get-state', {})).result
      assert.equal(after.settings.onboardingCompleted, true)
      const card = after.todos.find(t => t.projectId === projects[0].id)
      assert.ok(card, 'demo card exists')
      await waitFor(() => page.evaluate(`document.body.innerText.includes(${q(card.title)})`), 'demo card on the board')
      await shot('board-zh')

      // Reload: the wizard stays closed.
      await page.send('Page.reload')
      await waitFor(() => page.evaluate(`document.body.innerText.includes(${q(card.title)})`), 'board after reload')
      assert.equal(await exists('[data-testid="onboarding-guide"]'), false)
      assert.deepEqual(errors, [])
    } finally {
      unwatch()
      page?.close()
      if (browser) await stop(browser.proc)
      await stop(kernel)
      rmSync(root, { recursive: true, force: true })
    }
  })
