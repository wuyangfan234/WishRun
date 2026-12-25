// @tier render @area ops topics
// #377 The in-app update in a real browser against a real kernel on a real port. Only the deployment scripts are played
// by the test: it says what they report, stops the kernel and starts the next one, as the watchdog and launchd do.
// K377_SHOTS=<dir> keeps a picture of every state (evidence/k377-visual).
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { VERSION } from '../src/shared/version.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const [OLD, NEW] = ['1a', '2b'].map(c => c.repeat(20))
const [major, minor, patch] = VERSION.split('.')
const NEXT = `${major}.${minor}.${Number.parseInt(patch, 10) + 1}`
const release = { tag_name: `v${NEXT}`, name: `v${NEXT}`, published_at: '2026-12-24T00:00:00Z', html_url: `https://github.com/wuyangfan234/WishRun/releases/tag/v${NEXT}` }
const FAKE_TOKEN = 'ghp' + '_' + 'Zx9'.repeat(12)

renderTest('#377 应用内更新：点一次开始，进度、等待、重启、恢复、回滚、命令和发给总管都按真实状态显示',
  { skip: binary ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 120_000 },
  async signal => {
    const root = makeTempRoot('ic-k377-render-')
    const releases = join(root, 'releases')
    const dataDir = join(root, 'data')
    mkdirSync(join(releases, 'reports'), { recursive: true })
    const runs = []
    const work = { cards: 0, topics: 0 }
    const prompts = []
    let core, server, port, browser, page
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    const runtime = {
      createSession: async () => ({ id: `s-${prompts.length}` }), getSession: id => ({ id }), isRunning: () => false, listSessions: () => [],
      async run(_id, content) { prompts.push(String(content)); return { runId: `run-${prompts.length}` } }, async stop() { return { ok: true } },
    }
    async function startKernel(commit, on = 0) {
      core = createCoreEngine({
        dataDir, workspaceDir: join(root, 'workspace'), runtime, log: { info() {}, warn() {}, error() {}, debug() {} }, updateFetch: async () => Response.json(release),
        selfUpdate: {
          layout: { releases, commit }, platform: 'darwin', restartArgs: () => ['--label', 'ai.infinite-code.kernel'], inFlight: () => ({ ...work }), idlePollMs: 20,
          probeUp: async () => ({ pid: process.pid, sha: commit }),
          deploy({ args, onStep }) {
            const run = { args, step: (step, detail) => onStep({ step, ...detail }) }
            const done = new Promise((ok, fail) => Object.assign(run, { ok, fail }))
            done.catch(() => {})
            runs.push(run)
            return { pid: process.pid, done, kill() { run.fail(new Error('killed')) } }
          },
        },
      })
      server = createStandaloneServer({ core })
      port = (await server.listen(on)).port
    }
    async function stopKernel() {
      const closing = server.close()
      server.server.closeAllConnections()
      await closing
      await core.dispose()
    }
    const element = id => `document.querySelector('[data-testid="${id}"]')`
    const text = id => page.evaluate(`${element(id)}?.innerText`)
    const has = id => page.evaluate(`!!${element(id)}`)
    const click = async id => {
      await waitFor(() => page.evaluate(`!!${element(id)} && !${element(id)}.disabled`), `${id} can be clicked`)
      await page.evaluate(`${element(id)}.click()`)
    }
    const shows = (id, pattern, what) => waitFor(async () => pattern.test(await text(id) ?? ''), what ?? `${id} ${pattern}`)
    const bar = () => page.evaluate(`(() => { const b = ${element('self-update-bar')}; return b && [b.getAttribute('aria-valuenow'), b.getAttribute('aria-valuetext'), b.querySelector('.is-now i')?.style.width ?? ''] })()`)
    async function shot(name) {
      const dir = process.env.K377_SHOTS
      if (!dir) return
      await waitFor(() => page.evaluate('!document.querySelector(".ic-toast") && document.getAnimations().every(a => a.playState !== "running" || a.effect.getTiming().iterations === Infinity)'), 'nothing moves')
      await page.evaluate(`${element('settings-updates')}?.scrollIntoView({ block: 'start' })`)
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const report = join(releases, 'reports', 'r.json')
    const plan = () => ({
      from: OLD, to: NEW, startedAt: new Date().toISOString(), releases, dataDir, port, watchdogPid: process.pid, errLog: join(root, 'kernel.err.log'),
      restart: ['/bin/launchctl', 'kickstart', '-k', 'gui/501/ai.infinite-code.kernel'], delayMs: 2000, windowMs: 120_000,
    })
    const say = patch => writeFileSync(report, JSON.stringify(Object.assign(say.plan, patch)))
    const run = n => waitUntil(() => runs[n], { label: `deployment ${n + 1}`, signal })
    const built = { to: NEW, source: { url: 'https://github.com/x', tree: 'c'.repeat(40), archiveSha256: 'd4'.repeat(32), officialSha256: null } }
    try {
      await startKernel(OLD)
      await core.dispatchRpc('save-settings', { onboardingCompleted: true })
      browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
      await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/?welcome=0` })
      await waitFor(() => page.evaluate('!!document.querySelector(".ic-sb-foot")'), 'the page')
      assert.equal(await has('sidebar-update'), false, 'nothing is offered before the check')
      await core.updateChecker.checkNow()
      await page.evaluate("window.dispatchEvent(new Event('focus'))")
      await shows('sidebar-update', new RegExp(`^立即更新 v${NEXT}$`))
      assert.equal(await page.evaluate(`${element('sidebar-update')}.tagName`), 'BUTTON')

      // The offer in the settings, then one click on the sidebar.
      await page.evaluate(`document.querySelector('.ic-sb-foot button[aria-label="设置"]').click()`)
      await shows('self-update-panel', /自动下载、核对内容、构建并重启/)
      assert.equal(await text('self-update-start'), `立即更新到 v${NEXT}`)
      await shot('after-available')
      await page.evaluate(`document.querySelector('.ic-sb-foot .ic-rail-btn').click()`)
      await waitFor(async () => !await has('settings-updates'), 'another page')
      await click('sidebar-update')
      await shows('self-update-phase', new RegExp(`^正在下载 v${NEXT}$`))
      assert.equal((await run(0)).args[1], `v${NEXT}`)

      runs[0].step('download', { received: 2_400_000, total: null, elapsedMs: 2000 })
      await shows('self-update-size', /^已下载 2\.3 MB（GitHub 没有给出总大小） · 1\.1 MB\/s$/)
      assert.deepEqual(await bar(), ['0', `正在下载 v${NEXT}`, ''], 'no made-up part of an unknown total')
      assert.equal(await text('sidebar-update'), `正在下载 v${NEXT}`)
      runs[0].step('download', { received: 3_145_728, total: 6_291_456, elapsedMs: 3000 })
      await shows('self-update-size', /^3\.0 MB \/ 6\.0 MB · 1\.0 MB\/s$/)
      assert.deepEqual(await bar(), ['0', `正在下载 v${NEXT}`, '50%'])
      assert.equal(await text('sidebar-update'), `正在下载 v${NEXT} 50%`)
      await shot('after-downloading')
      runs[0].step('build')
      await shows('self-update-phase', /^正在构建$/)
      assert.deepEqual(await bar(), ['2', '正在构建', ''])

      // Tasks have started meanwhile: it waits and says for what.
      Object.assign(work, { cards: 2, topics: 1 })
      runs[0].ok(built)
      await shows('self-update-phase', /^已准备好，等任务结束后重启$/)
      assert.match(await text('self-update-note'), /还有 2 张任务卡、1 个对话在运行/)
      await shot('after-waiting')
      await click('self-update-cancel')
      await shows('sidebar-update', /^立即更新/)
      assert.equal(await has('self-update-phase'), false)

      // Asked first when tasks are running already.
      await click('self-update-start')
      await shows('self-update-ask', /有 2 张任务卡、1 个对话正在运行/)
      assert.equal(runs.length, 1, 'nothing has started')
      await shot('after-ask')
      await click('self-update-wait')
      ;(await run(1)).ok(built)
      await shows('self-update-phase', /^已准备好/)
      Object.assign(work, { cards: 0, topics: 0 })
      const switching = await run(2)
      await shows('self-update-phase', /^正在备份数据并切换版本$/)
      assert.equal(await has('self-update-cancel'), false)
      say.plan = plan()
      say({ status: 'waiting' })
      switching.ok({ ...say.plan, report })

      // The kernel goes away and the next one answers on the same port. The page is not reloaded.
      await page.evaluate('window.samePage = true')
      const address = port
      say({ status: 'observing' })
      await stopKernel()
      await shows('self-update-note', /内核会短暂没有应答/)
      assert.equal(await text('self-update-phase'), '正在重启内核并等待健康检查')
      await shot('after-restarting')
      say({ restartedAt: new Date().toISOString() })
      await startKernel(NEW, address)
      await shows('self-update-phase', /^新版本已启动，正在做健康检查$/)
      say({ status: 'deployed' })
      await shows('self-update-panel', new RegExp(`已更新到 v${NEXT}`))
      assert.equal(await page.evaluate('window.samePage'), true)
      assert.match(await text('self-update-panel'), /发布方没有提供官方校验值/)
      assert.equal(await text('sidebar-update'), '已更新，点击刷新页面')
      await click('self-update-reload')
      await waitFor(() => page.evaluate(`!window.samePage && !!document.querySelector('.ic-sb-foot')`), 'the page was loaded again')
      await waitFor(async () => (await text('sidebar-update')) !== '已更新，点击刷新页面', 'a page of the new version asks for no reload')

      // Another attempt that is rolled back.
      await stopKernel()
      rmSync(join(dataDir, 'self-update.json'))
      await startKernel(OLD, address)
      await shows('sidebar-update', /^立即更新/)
      await click('sidebar-update')
      ;(await run(3)).ok(built)
      const second = await run(4)
      writeFileSync(join(root, 'kernel.err.log'), `Error: Cannot find module './missing.mjs'\nGITHUB_TOKEN=${FAKE_TOKEN}\n`)
      say.plan = plan()
      say({ status: 'rolling_back' })
      second.ok({ ...say.plan, report })
      await shows('self-update-phase', /^新版本没有通过检查，正在回滚$/)
      say({
        status: 'rolled_back', failure: { reason: 'exited', detail: '进程 4242 应答后又退出', errLogRange: [0, 200] },
        database: { restoreRequired: true, note: '新版做了不可逆迁移', restoreCommand: "node 'restore-backup.mjs' --group 'deploy-1' --in-place --confirm-restore" },
      })
      await shows('self-update-panel', new RegExp(`更新失败，已自动回滚到 v${VERSION.replaceAll('.', '\\.')}`))
      assert.equal(await text('sidebar-update'), '更新失败，已回滚')
      assert.match(await text('self-update-panel'), /失败阶段：检查，退出码 3/)
      assert.equal(await text('self-update-reason'), '进程 4242 应答后又退出')
      const shown = await page.evaluate(`[...document.querySelectorAll('[data-testid^="self-update-command-"]')].map(e => e.dataset.testid.slice(20))`)
      assert.deepEqual(shown, ['retry', 'restart', 'restore', 'status', 'report', 'log'])
      assert.equal(await page.evaluate(`${element('self-update-more')}.open`), false, 'what only looks something up is folded')
      assert.match(await text('self-update-command-retry'), new RegExp(`--tag v${NEXT.replaceAll('.', '\\.')} --releases '${releases}'`))
      assert.equal((await page.evaluate('document.body.innerHTML')).includes(FAKE_TOKEN), false)
      await shot('after-rolled-back')

      // What is copied is what the kernel wrote for it. A page that is not in front cannot use the clipboard, so look at the call.
      await page.evaluate(`navigator.clipboard.writeText = async text => { window.copied = text }`)
      await click('self-update-copy-diagnostics')
      await waitFor(() => page.evaluate('!!window.copied'), 'the diagnostics are copied')
      const copied = await page.evaluate('window.copied')
      assert.match(copied, /退出码：3[\s\S]*Cannot find module/)
      assert.equal(copied.includes(FAKE_TOKEN), false)

      await click('self-update-report')
      await shows('self-update-report-error', /^没有发送：没有可用的总管话题/)
      assert.equal(await has('self-update-reported'), false)
      assert.equal(prompts.length, 0)
      const topic = core.orchestrator.db.createTopic({ title: '日常维护' })
      await click('self-update-report')
      await shows('self-update-reported', /已发到总管话题「日常维护」/)
      assert.equal(await has('self-update-report'), false)
      assert.match(prompts[0], /应用内更新失败了[\s\S]*Cannot find module/)
      assert.equal(prompts[0].includes(FAKE_TOKEN), false)
      assert.equal(core.orchestrator.db.listTopicMessages(topic.id).messages.filter(m => m.role === 'user').length, 1)
      await shot('after-reported')
      await page.evaluate(`${element('self-update-more')}.querySelector('summary').click()`)
      await shows('self-update-more', /查看部署报告[\s\S]*Cannot find module[\s\S]*GITHUB_TOKEN=/)

      // A phone: everything can be reached and tapped, nothing is cut off.
      await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
      await waitFor(() => page.evaluate('innerWidth === 390'), 'the phone size')
      const phone = await page.evaluate(`(() => {
        const panel = ${element('self-update-panel')}
        const buttons = [...panel.querySelectorAll('button, summary')]
        return {
          buttons: buttons.length, small: buttons.filter(b => b.getBoundingClientRect().height < 40).map(b => b.innerText || b.ariaLabel),
          outside: [...panel.querySelectorAll('*')].filter(e => e.getBoundingClientRect().right > innerWidth).length,
        }
      })()`)
      assert.ok(phone.buttons >= 11, `${phone.buttons} buttons`)
      assert.deepEqual([phone.small, phone.outside], [[], 0])
      await shot('after-rolled-back-phone')
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
      await click('locale-en')
      await shows('self-update-panel', /The update failed\. Rolled back to/)
      const english = await page.evaluate(`(() => { const p = ${element('self-update-panel')}.cloneNode(true); p.querySelectorAll('pre, code').forEach(e => e.remove()); return p.innerText })()`)
      assert.doesNotMatch(english.replace('日常维护', ''), /\p{Script=Han}/u)
      assert.equal(await text('self-update-reason'), 'Process 4242 answered and then exited')
      await click('self-update-dismiss')
      await shows('sidebar-update', new RegExp(`^Update to v${NEXT}$`))
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await stopKernel()
      rmSync(root, { recursive: true, force: true })
    }
  })
