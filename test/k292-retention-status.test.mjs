// @tier render @area ops knowledge
// IC_K292_CAPTURE=before|after with the corresponding revision built. No maintenance tick or manual cleanup.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { settleFrames, waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const at = Date.UTC(2026, 11, 19, 19, 20)
const retention = {
  cutoff: Date.UTC(2026, 10, 19, 19, 20),
  documentsDeleted: 8, documentsBytesFreed: 12800, documentsSkipped: 21,
  documentsSkippedReasons: { meta_unreadable: 1, pinned: 6, manual_note: 3, active_todo: 4, active_topic: 2, referenced: 5 },
}

function fixture(t) {
  const { root, defer } = tempDir(t, 'ic-k292-retention-')
  const core = createCoreEngine({ dataDir: root, workspaceDir: root, startupRecovery: false, drainOnStartup: false, log: {} })
  defer(() => core.dispose())
  const { db } = core
  db.updateSettings({ onboardingCompleted: true, retentionDays: 45 })
  const cleanup = t.mock.method(db, 'runRetentionCleanup', () => assert.fail('status must never trigger cleanup'))
  return { core, db, cleanup, root, defer }
}

test('#292 status returns only the last daily document aggregates across the workspace, without writes', async t => {
  const { core, db, cleanup } = fixture(t)
  const project = db.createProject({ name: 'Atlas' })
  db.saveDocument({ title: 'Global', content: 'One' })
  db.saveDocument({ projectId: project.id, title: 'Project', content: 'Two' })
  const report = {
    at, memoryGovernance: { error: 'private details' },
    retention: { ...retention, wakeDeleted: 4, documentsSkippedReasons: { ...retention.documentsSkippedReasons, extra: 9 } },
  }
  db.setKv('maintenance.daily', report)
  const status = await core.dispatchRpc('get-retention-status', { projectId: project.id, retentionDays: 1, now: at + 1 })
  assert.equal(status.documentCount, 2)
  assert.equal(status.retentionDays, 45)
  assert.deepEqual(status.lastDailyRetention, { at, scope: 'workspace_expired_documents', ...retention })
  assert.doesNotMatch(JSON.stringify(status), /private details|Global|Project/)
  assert.deepEqual(db.getKv('maintenance.daily'), report)
  assert.equal(cleanup.mock.callCount(), 0)
})

test('#292 absent, legacy and failed maintenance retain unknown fields and distinguish recorded zeros', async t => {
  const { core, db, cleanup } = fixture(t)
  const read = async () => (await core.dispatchRpc('get-retention-status')).lastDailyRetention
  assert.equal(await read(), null)
  const unknown = {
    at, scope: 'workspace_expired_documents', cutoff: null, documentsDeleted: null,
    documentsBytesFreed: null, documentsSkipped: null, documentsSkippedReasons: null,
  }
  for (const report of [{ at }, { at, retention: { error: 'private details' } }]) {
    db.setKv('maintenance.daily', report)
    assert.deepEqual(await read(), unknown)
  }
  db.setKv('maintenance.daily', { retention: { documentsDeleted: 0, documentsSkipped: -1, documentsBytesFreed: '' } })
  assert.deepEqual(await read(), { ...unknown, at: null, documentsDeleted: 0 })
  db.setKv('maintenance.daily', { at, retention: { documentsSkipped: 2, documentsSkippedReasons: { pinned: 2, manual_note: null } } })
  assert.deepEqual(await read(), { ...unknown, documentsSkipped: 2, documentsSkippedReasons: { pinned: 2 } })
  db.setKv('maintenance.daily', { at, retention: { documentsBytesFreed: 0, documentsSkipped: 0, documentsSkippedReasons: {} } })
  assert.deepEqual(await read(), { ...unknown, documentsBytesFreed: 0, documentsSkipped: 0, documentsSkippedReasons: {} })
  assert.equal(cleanup.mock.callCount(), 0)
})

test('#292 maintenance counts stay behind the existing workbench login gate', async t => {
  const { core, db, defer } = fixture(t)
  db.setKv('maintenance.daily', { at, retention })
  db.updateAuthConfig({ enabled: true })
  const web = createStandaloneServer({ core })
  defer(() => web.close())
  const { port } = await web.listen(0)
  const response = await fetchBounded(`http://127.0.0.1:${port}/api/rpc/get-retention-status`, { method: 'POST' })
  assert.equal(response.status, 401)
  assert.equal((await response.json()).code, 'AUTH_REQUIRED')
})

const capture = process.env.IC_K292_CAPTURE || ''
assert.ok(['', 'before', 'after'].includes(capture))
const binary = findChromium()
renderTest('#292 Chromium · daily document retention in Settings, read-only across locales, themes and screen sizes', {
  skip: !binary && !capture && '未找到 Chromium 或 Chrome',
}, async (signal, t) => {
  const { root, defer, core, db, cleanup } = fixture(t)
  for (let i = 1; i <= 38; i++) db.saveDocument({ title: `Atlas ${i}`, content: 'Observation' })
  const web = createStandaloneServer({ core })
  defer(() => web.close())
  const { port } = await web.listen(0)
  const [debugPort] = await freePorts(1)
  const browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
  defer(killOnAbort(signal, () => [browser.proc]))
  defer(() => stop(browser.proc))
  const page = await openPage(debugPort)
  defer(() => page.close())
  const { evaluate, send } = page
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('infinite-code:locale', new URLSearchParams(location.search).get('lang'))
    window.q = selector => document.querySelector(selector)
  ` })
  const wait = expr => waitUntil(() => evaluate(`Boolean(${expr})`), { signal, label: expr })
  const cases = [
    ['reasons', 'zh', 'light', 1440, { at, retention }],
    ['empty', 'zh', 'light', 1440, null],
    ['legacy', 'zh', 'light', 1440, { at, retention: { documentsDeleted: 3 } }],
    ['english', 'en', 'dark', 1440, { at, retention }],
    ['phone', 'zh', 'dark', 390, { at, retention }],
    ['narrow', 'en', 'light', 360, { at, retention }],
    ['zero', 'en', 'dark', 390, { at, retention: { documentsDeleted: 0, documentsBytesFreed: 0, documentsSkipped: 0, documentsSkippedReasons: {} } }],
    ['partial', 'zh', 'light', 390, { retention: { documentsSkipped: 8, documentsSkippedReasons: { pinned: 2 } } }],
  ]
  for (const [name, lang, theme, width, report] of cases) {
    if (report) db.setKv('maintenance.daily', report)
    else db.deleteKv('maintenance.daily')
    const zh = lang === 'zh'
    const mobile = width < 860
    await send('Emulation.setDeviceMetricsOverride', { width, height: mobile ? 844 : 1152, deviceScaleFactor: 1, mobile })
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?lang=${lang}&theme=${theme}&welcome=0&case=${name}` })
    await wait(`location.search.endsWith('case=${name}') && document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${lang}') && innerWidth === ${width} && q('.ic-topbar')`)
    if (mobile) {
      await evaluate("q('.ic-mobile-menu-btn').click()")
      await wait("q('.ic-sidebar.open')")
    }
    await evaluate(`q('nav.ic-sb-foot button[aria-label="${zh ? '设置' : 'Settings'}"]').click()`)
    await wait("q('[data-testid=settings-tab-security]')")
    await evaluate("q('[data-testid=settings-tab-security]').click()")
    await waitCssSettled(evaluate, '[data-settings-panel=security]', {
      signal, extraExpr: `document.body.innerText.includes('${zh ? '38 篇文档' : '38 documents'}')`,
    })
    await evaluate(`window.section = q('[data-testid=btn-retention-cleanup]').closest('section')
      if (innerWidth < 860) section.scrollIntoView({ block: 'start', behavior: 'instant' })
      document.fonts.ready.then(() => true)`)
    await settleFrames(evaluate)
    if (capture && !['zero', 'partial'].includes(name)) {
      const dir = evidenceOut('k292-visual')
      mkdirSync(dir, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(dir, '..', `k292-${capture}-${name}.png`), Buffer.from(data, 'base64'))
      const clip = await evaluate(`(() => {
        const r = section.getBoundingClientRect()
        return { x: r.x - 16, y: r.y - 2, width: r.width + 32, height: 480, scale: 1.5 }
      })()`)
      const image = mobile ? data : (await send('Page.captureScreenshot', { format: 'png', clip })).data
      writeFileSync(join(dir, `${capture}-${name}.png`), Buffer.from(image, 'base64'))
    }
    const result = await evaluate("section.querySelector('[data-testid=last-daily-retention]')?.innerText ?? null")
    assert.equal(cleanup.mock.callCount(), 0)
    assert.deepEqual(db.getKv('maintenance.daily'), report)
    if (capture === 'before') {
      assert.equal(result, null)
      continue
    }
    assert.ok(result, name)
    // Mobile hint buttons deliberately extend their touch areas. Check actual rendered content against the panel.
    assert.deepEqual(await evaluate(`(() => {
      const row = section.querySelector('[data-testid=last-daily-retention]')
      const box = row.getBoundingClientRect()
      return [row, ...row.querySelectorAll('*')].filter(el => {
        const r = el.getBoundingClientRect()
        return r.left < Math.max(0, box.left) - 1 || r.right > Math.min(innerWidth, box.right) + 1
      }).map(el => [el.tagName, el.className])
    })()`), [], name)
    const values = await evaluate(`[...section.querySelectorAll('[data-testid=last-daily-retention] dd')].map(el => el.innerText.trim())`)
    if (!report) {
      assert.match(result, /暂无记录/)
      assert.doesNotMatch(result, /\d/)
    } else if (name === 'legacy') {
      assert.deepEqual(values, ['3', '暂无记录', '暂无记录'])
      assert.match(result, /未记录截止时间/)
      assert.match(result, /未记录跳过原因/)
    } else if (name === 'zero') {
      assert.deepEqual(values, ['0', '0 B', '0'])
      assert.doesNotMatch(result, /skip reasons/i)
    } else if (name === 'partial') {
      assert.deepEqual(values, ['暂无记录', '暂无记录', '8', '2'])
      assert.match(result, /未记录时间/)
      assert.match(result, /其余文档未记录跳过原因/)
      await evaluate("q('.ic-settings-adv-tab').click()")
      await wait("q('[data-testid=adv-nav-storage]')")
      await evaluate("q('[data-testid=adv-nav-storage]').click()")
      await wait("q('[data-testid=settings-storage]')?.innerText.includes('文档清理暂无记录')")
      assert.equal(cleanup.mock.callCount(), 0)
    } else {
      assert.match(result, /12\.5 KB/)
      assert.match(result, zh ? /2026\/12\/20 03:20/ : /12\/20\/2026, 03:20/)
      assert.match(result, zh ? /2026\/11\/20/ : /11\/20\/2026/)
      assert.match(result, zh ? /全工作区.*手动清理/ : /workspace.*manual/i)
      assert.match(result, zh ? /首个/ : /first match/i)
      assert.doesNotMatch(result, /meta_unreadable|active_todo|active_topic|manual_note/)
      const counts = await evaluate(`[...section.querySelectorAll('[data-testid=last-daily-retention] dl > div')]
        .map(el => [el.querySelector('dt').innerText, el.querySelector('dd').innerText.trim()])`)
      assert.deepEqual(Object.fromEntries(counts), zh ? {
        '已删除': '8', '释放空间': '12.5 KB', '已跳过': '21',
        '元数据异常': '1', '置顶保护': '6', '手写笔记': '3', '活跃任务卡': '4', '活跃话题': '2', '仍被引用': '5',
      } : {
        Deleted: '8', 'Space freed': '12.5 KB', Skipped: '21',
        'Unreadable metadata': '1', Pinned: '6', 'Manual notes': '3', 'Active tasks': '4', 'Active topics': '2', 'Still referenced': '5',
      })
      await evaluate("section.querySelector('.ic-field-hint-btn').click()")
      await waitCssSettled(evaluate, '[data-testid=last-daily-retention] [role=tooltip]', { signal })
      assert.equal(await evaluate(`(() => {
        const tip = section.querySelector('[role=tooltip]')
        const r = tip.getBoundingClientRect()
        const bounds = section.getBoundingClientRect()
        return tip.innerText.includes('12,800') && tip.innerText.includes('UTF-8')
          && r.left >= bounds.left && r.right <= bounds.right && r.bottom <= Math.min(innerHeight, bounds.bottom)
      })()`), true, name)
      await evaluate("section.querySelector('.ic-field-hint-btn').click()")
      await wait("!section.querySelector('[role=tooltip]')")
      assert.equal(cleanup.mock.callCount(), 0)
    }
  }
})
