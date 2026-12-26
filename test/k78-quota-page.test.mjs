// @tier render @area quota
// #78 额度与用量 is its own primary-nav page: every click on the workbench quota strip lands there (not in
// Settings), the page owns the full provider / refresh / edit / usage feature set, and Settings → 运行环境 only
// keeps a one-line summary + link. Static wiring checks, pure helper checks, and one real render over CDP
// (shared harness test/helpers/real-render.mjs, same as k84: --no-engine kernel on a temp data dir + system
// Chromium; skips only without Chromium).
import { zhSource } from './helpers/zh-source.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import {
  QUOTA_VIEW_ID,
  describeQuotaProvider,
  providerFormFromRow,
  quotaOverviewText,
  quotaRemainingText,
  quotaResetAt,
  summarizeQuotaOverview,
  toSavePayload,
  usageBreakdown,
} from '../frontend/src/lib/quota-view.js'
import { classifyHarnessFailure } from '../src/shared/failure-classifier.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const read = rel => zhSource(readFileSync(join(REPO, rel), 'utf8'))

test('#78 nav: quota is a primary nav item (after 知识库, before 设置) with a shortLabel', () => {
  assert.equal(QUOTA_VIEW_ID, 'quota')
  const app = read('frontend/src/App.jsx')
  const nav = app.match(/const PRIMARY_NAV = \[([\s\S]*?)\n\]/)
  assert.ok(nav, 'PRIMARY_NAV block exists')
  const ids = [...nav[1].matchAll(/\{\s*id:\s*([^,]+),/g)].map(m => m[1].trim())
  assert.deepEqual(ids, ["'workbench'", "'agents'", "'schedules'", "'knowledge'", 'QUOTA_VIEW_ID'])
  const quotaItem = nav[1].match(/\{\s*id:\s*QUOTA_VIEW_ID[^}]*\}/)[0]
  assert.match(quotaItem, /label:\s*'额度与用量'/)
  assert.match(quotaItem, /shortLabel:\s*'额度'/)
  assert.match(quotaItem, /icon:\s*OrbitQuotaIcon/)
  assert.match(app, /import \{ QUOTA_VIEW_ID \} from '\.\/lib\/quota-view\.js'/)
  assert.match(app, /view === QUOTA_VIEW_ID \? \(\s*<QuotaView\b/)
  assert.match(app, /const SETTINGS_NAV = \{ id: 'settings'/)
  // ⌘K reaches it too.
  assert.match(read('frontend/src/components/CommandPalette.jsx'), /\{ id: 'quota', view: 'quota', label: '前往额度与用量' \}/)
})

test('#78 jump targets: quota strip and pause banner open the quota page, never settings/diagnostics', () => {
  const app = read('frontend/src/App.jsx')
  assert.doesNotMatch(app, /onOpenDiagnostics/)
  const strip = app.match(/<QuotaStrip\b[\s\S]*?\/>/)[0]
  const banner = app.match(/<QuotaPauseBanner\b[\s\S]*?\/>/)[0]
  for (const block of [strip, banner]) {
    assert.match(block, /onOpenQuota=\{\(\) => handleNavigate\(QUOTA_VIEW_ID\)\}/)
    assert.doesNotMatch(block, /settings|diagnostics/)
  }
  const qs = read('frontend/src/components/QuotaStrip.jsx')
  assert.doesNotMatch(qs, /onOpenDiagnostics|设置/)
  const clicks = [...qs.matchAll(/onClick=\{(\w+)\}/g)].map(m => m[1])
  // lead + empty + chip + more-count + detail = 5 navigation clicks; the refresh button is the only other one.
  assert.deepEqual(clicks.filter(c => c === 'onOpenQuota').length, 5)
  assert.deepEqual(clicks.filter(c => c !== 'onOpenQuota'), ['onRefreshAll'])
  const pb = read('frontend/src/components/QuotaPauseBanner.jsx')
  assert.match(pb, /onClick=\{onOpenQuota\}/)
  assert.doesNotMatch(pb, /onOpenSettings|去设置/)
})

test('#78 settings no longer renders the full quota view; the quota page owns every quota RPC', () => {
  const settings = read('frontend/src/components/SettingsView.jsx')
  const diag = read('frontend/src/components/DiagnosticsView.jsx')
  const quota = read('frontend/src/components/QuotaView.jsx')
  assert.equal(existsSync(join(REPO, 'frontend/src/components/DiagnosticsQuotaView.jsx')), false)
  assert.doesNotMatch(settings, /<QuotaView\b|QuotaProviderModal|DiagnosticsQuotaView/)
  assert.match(settings, /<QuotaSummaryRow onOpen=\{\(\) => onNavigate\?\.\(QUOTA_VIEW_ID\)\} \/>/)
  assert.match(settings, /data-testid="settings-open-quota"/)
  assert.match(settings, /打开额度与用量/)
  // Settings reads only the provider list (for the summary); writes / probes / usage live on the quota page.
  for (const rpc of ['save-quota-provider', 'delete-quota-provider', 'refresh-quota-provider', 'refresh-all-quotas', 'get-token-usage']) {
    assert.ok(!settings.includes(`'${rpc}'`), `settings must not call ${rpc}`)
    assert.ok(!diag.includes(`'${rpc}'`), `diagnostics must not call ${rpc}`)
    assert.ok(quota.includes(`'${rpc}'`), `quota page calls ${rpc}`)
  }
  assert.ok(!diag.includes("'list-quota-providers'"))
  assert.ok(quota.includes("'list-quota-providers'"))
  assert.doesNotMatch(diag, /QuotaGateCard|quota-gate-card|Token 消耗明细/)
  assert.match(quota, /function QuotaGateCard\b/)
  assert.match(quota, /function QuotaProviderModal\b/)
  // Diagnostics keep their own features (nothing deleted, just split).
  for (const marker of ['环境自检报告 (--doctor)', '团队技能账本', '近期唤醒日志', 'chief-reply-stats', '核心运行时与存储']) {
    assert.ok(diag.includes(marker), `diagnostics keeps ${marker}`)
  }
})

test('#78 helpers: rows, remedies, reset time, summary line, edit payload', () => {
  const now = 1765400000000
  const err = describeQuotaProvider({ id: 'g', provider: 'gemini', label: 'Gemini CLI', enabled: true, status: { status: 'error', error: 'HTTP 401 Unauthorized: invalid api key', checkedAt: now } })
  assert.equal(err.tone, 'danger')
  assert.equal(err.problem.reason, 'HTTP 401 Unauthorized: invalid api key')
  assert.equal(err.problem.remedy, classifyHarnessFailure('HTTP 401 Unauthorized: invalid api key').remedy)
  assert.ok(err.problem.remedy.length > 0)
  assert.equal(err.checkedAt, now)

  const unconf = describeQuotaProvider({ id: 'c', provider: 'claude', enabled: false, status: { configured: false, status: 'unconfigured', checkedAt: now } })
  assert.equal(unconf.statusLabel, '未配置')
  assert.equal(unconf.problem.reason, '未检测到凭据')
  assert.match(unconf.problem.remedy, /编辑/)

  const ready = describeQuotaProvider({ id: 'h', provider: 'hermes', label: 'Hermes CLI', status: { configured: true, status: 'ready', source: 'credential_file', checkedAt: now } })
  assert.equal(ready.problem, null)
  assert.equal(ready.remainingText, '未读取余额（仅凭据探活）', 'native probe never invents a balance')

  const win = { status: 'ok', windows: [{ name: '5h', remainingPct: 12, resetAt: now + 3600e3 }, { name: '周', usedPct: 40, resetAt: now + 86400e3 }] }
  assert.equal(quotaRemainingText(win), '5h 剩余 12% · 周 剩余 60%')
  assert.equal(quotaResetAt(win), now + 3600e3)
  assert.equal(quotaRemainingText({ status: 'ok', balance: '¥10.17' }), '余额 ¥10.17')
  assert.equal(quotaRemainingText({ available: 30, limit: 100, unit: 'USD' }), '剩余 30 / 上限 100 USD')
  assert.equal(quotaResetAt({ resetAt: now }), now)
  assert.equal(describeQuotaProvider({ id: 'x', provider: 'kimi' }).remainingText, '—')

  const failed = describeQuotaProvider({ id: 'h', provider: 'hermes', status: { status: 'ready', configured: true } }, null, 'fetch failed')
  assert.equal(failed.tone, 'danger')
  assert.equal(failed.statusLabel, '刷新失败')
  assert.match(failed.problem.reason, /^刷新失败：fetch failed$/)
  assert.ok(failed.problem.remedy)
  // A newer probe overrides the stored status.
  assert.equal(describeQuotaProvider({ id: 'c', provider: 'claude', status: { status: 'unconfigured', configured: false } }, { status: 'ready', configured: true }).problem, null)

  const ov = summarizeQuotaOverview([
    { id: 'a', enabled: true, status: { status: 'error', error: 'x' } },
    { id: 'b', enabled: true, status: { status: 'unconfigured', configured: false } },
    { id: 'c', enabled: false, status: { status: 'ready', configured: true } },
    { id: 'd', enabled: false },
  ])
  assert.deepEqual(ov, { total: 4, enabled: 2, abnormal: 1, unconfigured: 1 })
  assert.equal(quotaOverviewText(ov), '额度：4 个 provider，1 个异常，1 个未配置')
  assert.equal(quotaOverviewText({ total: 2, abnormal: 0, unconfigured: 0 }), '额度：2 个 provider，0 个异常')
  assert.equal(quotaOverviewText(summarizeQuotaOverview([])), '额度：尚未添加监控源')

  const row = { id: 'qp-1', provider: 'kimi', label: 'Kimi', harness: '', authMode: 'custom', credentialPath: '/x', baseUrl: 'https://b', enabled: false }
  assert.deepEqual(toSavePayload({ ...providerFormFromRow(row), label: 'Kimi 2' }),
    { id: 'qp-1', provider: 'kimi', label: 'Kimi 2', harness: '', authMode: 'custom', credentialPath: '/x', baseUrl: 'https://b', enabled: false })
  const fresh = toSavePayload(providerFormFromRow(null))
  assert.equal(fresh.id, undefined, 'add mode never sends an id')
  assert.equal(fresh.enabled, true)
  assert.deepEqual(usageBreakdown({ a: 1, b: 5, c: 0 }), [['b', 5], ['a', 1]])
})

// ── real render ────────────────────────────────────────────────────────────────────────────────────────────
const CHROMIUM = findChromium()
const ON_QUOTA = `!!document.querySelector('[data-testid="quota-view"]') && !document.querySelector('.ic-set-section') && document.querySelector('.ic-topbar-title, .ic-phone-head-title')?.textContent.trim() === '额度与用量'`

renderTest('#78 real render: every strip target, the rail, the phone tab and the settings link open 额度与用量',
  { skip: CHROMIUM ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 120000 },
  async signal => {
    const root = makeTempRoot('ic-k78-')
    const [port, mcpPort] = await freePorts(2)
    const { proc: kernel, dataDir, base } = startKernel({ repo: REPO, root, port, mcpPort })
    let browser = null
    let page = null
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel])
    try {
      await waitFor(async () => (await fetchBounded(`${base}/api/system/info`, {}, 3000)).ok, 'kernel')
      await rpc(base, 'save-settings', { onboardingCompleted: true })
      const db = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
      const now = Date.now()
      const ins = db.prepare(`INSERT INTO quota_providers (id, provider, label, harness, auth_mode, credential_path, api_key, base_url, enabled, status_json, last_checked_at, created_at, updated_at)
        VALUES (?, ?, ?, '', 'native', '', '', '', ?, ?, ?, ?, ?)`)
      const rows = [
        ['kimi', 'Kimi 订阅', 1, { status: 'ok', windows: [{ name: '5h', remainingPct: 77, resetAt: now + 3600e3 }], checkedAt: now }],
        ['grok', 'Grok 订阅', 1, { status: 'ok', windows: [{ name: '日', remainingPct: 9 }], checkedAt: now }],
        ['deepseek', 'DeepSeek 余额', 1, { status: 'ok', balance: '¥10.17', checkedAt: now }],
        ['gemini', 'Gemini CLI', 1, { status: 'error', error: 'HTTP 401 Unauthorized', checkedAt: now }],
        ['claude', 'Claude Code CLI', 1, { configured: false, status: 'unconfigured', checkedAt: now }],
      ]
      rows.forEach(([id, label, en, st], i) => ins.run(id, id, label, en, JSON.stringify(st), now, now + i, now + i))
      db.close()

      browser = await launchChromium({ binary: CHROMIUM, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)

      const openWorkbench = async (width, rail = '0') => {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
        await page.send('Page.navigate', { url: `${base}/?k78=${width}-${Math.random()}` })
        await waitFor(() => page.evaluate(`document.querySelector('[data-ic-ready="true"]') !== null`), 'app ready')
        await page.evaluate(`localStorage.setItem('infinite-code:sidebar-rail', '${rail}'), true`)
        await page.send('Page.reload', {})
        // #423 A phone starts on the topic list, which has no strip; the board does.
        if (width <= 860) {
          await waitFor(() => page.evaluate(`!!document.querySelector('[data-testid="mobile-tab-board"]')`), 'tab bar')
          await page.evaluate(`document.querySelector('[data-testid="mobile-tab-board"]').click(), true`)
        }
        await waitFor(() => page.evaluate(`document.querySelectorAll('[data-testid^="quota-strip-chip-"]').length > 0`), `strip @${width}`)
      }
      const clickAndExpectQuota = async (selector, label) => {
        const clicked = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true })()`)
        assert.ok(clicked, `${label}: ${selector} not found`)
        await waitFor(() => page.evaluate(ON_QUOTA), `${label} → 额度与用量`)
      }

      // 1) every strip target (5 enabled > limit 4 → the "+1" more-count exists)
      for (const [sel, label] of [
        ['[data-testid="quota-strip-open"]', 'lead'],
        ['[data-testid="quota-strip-chip-kimi"]', 'chip'],
        ['[data-testid="quota-strip-more-count"]', 'more-count'],
        ['[data-testid="quota-strip-detail"]', 'detail'],
      ]) {
        await openWorkbench(1440)
        await clickAndExpectQuota(sel, label)
      }
      // The page shows the providers with status, remaining, reset, last-check, problem + remedy.
      await waitFor(() => page.evaluate(`document.querySelectorAll('[data-testid^="quota-provider-status-"]').length === 5`), 'provider cards')
      const facts = await page.evaluate(`(() => ({
        kimi: document.querySelector('[data-testid="quota-provider-kimi"]').innerText,
        gemini: document.querySelector('[data-testid="quota-provider-problem-gemini"]')?.innerText || '',
        claude: document.querySelector('[data-testid="quota-provider-problem-claude"]')?.innerText || '',
        usage: !!document.querySelector('[data-testid="quota-usage-card"]'),
        gate: !!document.querySelector('[data-testid="quota-gate-card"]'),
        add: !!document.querySelector('[data-testid="quota-add-provider"]'),
        refreshAll: !!document.querySelector('[data-testid="quota-refresh-all"]'),
        edits: document.querySelectorAll('[data-testid^="quota-provider-edit-"]').length,
        refreshes: document.querySelectorAll('[data-testid^="quota-provider-refresh-"]').length,
      }))()`)
      assert.match(facts.kimi, /5h 剩余 77%/)
      assert.match(facts.kimi, /重置时间/)
      assert.match(facts.kimi, /最后检测/)
      assert.match(facts.gemini, /HTTP 401 Unauthorized/)
      assert.match(facts.gemini, /建议：/)
      assert.match(facts.claude, /未检测到凭据/)
      assert.deepEqual([facts.usage, facts.gate, facts.add, facts.refreshAll, facts.edits, facts.refreshes], [true, true, true, true, 5, 5])

      // Edit through the page: rename a provider and read it back from the kernel.
      await page.evaluate(`document.querySelector('[data-testid="quota-provider-edit-kimi"]').click(), true`)
      await waitFor(() => page.evaluate(`!!document.querySelector('[data-testid="quota-provider-modal"]')`), 'edit modal')
      assert.equal(await page.evaluate(`document.querySelector('[data-testid="quota-form-label"]').value`), 'Kimi 订阅')
      await page.evaluate(`(() => {
        const el = document.querySelector('[data-testid="quota-form-label"]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'Kimi 改名')
        el.dispatchEvent(new Event('input', { bubbles: true }))
        document.querySelector('[data-testid="quota-form-save"]').click()
        return true
      })()`)
      await waitFor(async () => (await rpc(base, 'list-quota-providers', {})).result.providers.find(p => p.id === 'kimi')?.label === 'Kimi 改名', 'edit saved')
      const kimi = (await rpc(base, 'list-quota-providers', {})).result.providers.find(p => p.id === 'kimi')
      assert.equal(kimi.enabled, true, 'editing keeps the strip toggle')

      // 2) settings → 运行环境 shows only the summary + link (no provider cards), and the link opens the page.
      await page.evaluate(`document.querySelector('.ic-rail-btn[aria-label="设置"]').click(), true`)
      await waitFor(() => page.evaluate(`!!document.querySelector('[data-testid="settings-tab-diagnostics"]')`), 'settings')
      await page.evaluate(`document.querySelector('[data-testid="settings-tab-diagnostics"]').click(), true`)
      await waitFor(() => page.evaluate(`/5 个 provider/.test(document.querySelector('[data-testid="settings-quota-summary-row"]')?.innerText || '')`), 'summary row')
      const inSettings = await page.evaluate(`(() => ({
        summary: document.querySelector('[data-testid="settings-quota-summary-row"]').innerText,
        cards: document.querySelectorAll('[data-testid^="quota-provider-"]').length,
        usage: !!document.querySelector('[data-testid="quota-usage-card"]'),
        gate: !!document.querySelector('[data-testid="quota-gate-card"]'),
        diag: !!document.querySelector('[data-testid="diagnostics-view"]'),
      }))()`)
      assert.match(inSettings.summary, /额度：5 个 provider，2 个异常，1 个未配置/)
      assert.deepEqual([inSettings.cards, inSettings.usage, inSettings.gate, inSettings.diag], [0, false, false, true])
      await clickAndExpectQuota('[data-testid="settings-open-quota"]', 'settings link')

      // 3) 68px rail: the nav row exists and opens the page.
      await openWorkbench(1440, '1')
      assert.equal(await page.evaluate(`Math.round(document.querySelector('.ic-sidebar').getBoundingClientRect().width)`), 68)
      await clickAndExpectQuota('.ic-rail-btn[aria-label="额度与用量"]', 'rail nav')

      // 4) phone (390): the quota tab, and the strip on the board.
      for (const [sel, label] of [['[data-testid="mobile-tab-quota"]', 'quota tab'], ['[data-testid="quota-strip-open"]', 'strip on the phone board']]) {
        await openWorkbench(390)
        await clickAndExpectQuota(sel, label)
      }
      assert.equal(await page.evaluate(`document.querySelector('[data-testid="mobile-tab-quota"]').getAttribute('aria-current')`), 'page')

      // 5) empty strip ("未开启监控源 · 去配置") also lands on the quota page.
      const db2 = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
      db2.exec('UPDATE quota_providers SET enabled = 0')
      db2.close()
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await page.send('Page.navigate', { url: `${base}/?k78=empty` })
      await waitFor(() => page.evaluate(`!!document.querySelector('[data-testid="quota-strip-empty"]')`), 'empty strip')
      await clickAndExpectQuota('[data-testid="quota-strip-empty"]', 'empty strip')
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await stop(kernel, 'SIGTERM')
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })
