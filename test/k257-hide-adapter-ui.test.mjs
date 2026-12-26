// @tier render @area engine settings
// #257 Hide primary UI "适配器 vX / adapter vX" display (moved into Advanced & Diagnostics)
// and rewrite kernel.*Adapter* / update error & remedy copy into engine-oriented wording.
// Set IC_K257_EVIDENCE=1 to save screenshots + report.json to evidence/k257-hide-adapter-ui/.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { harnessStatus } from '../src/harness/status.mjs'
import { createHarnessUpdateService } from '../src/harness/update-service.mjs'
import { getErrorEntry } from '../src/shared/errors.mjs'
import { harnessAdapterLabel, harnessVersionLabel } from '../frontend/src/lib/harness-matrix.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { kernelText } from '../frontend/src/lib/i18n/kernel.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { settleFrames, waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import {
  fetchBounded,
  findChromium,
  freePorts,
  killOnAbort,
  launchChromium,
  openPage,
  renderTest,
  rpc as httpRpc,
  stop,
} from './helpers/real-render.mjs'
import { cleanKernelEnv } from './helpers/spawn-env.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const HARNESSES_DIR = join(ROOT, 'harnesses')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const quiet = { info() {}, warn() {}, error() {} }
const binary = findChromium()
const evidence = process.env.IC_K257_EVIDENCE === '1' && evidenceOut('k257-hide-adapter-ui')

function memStore() {
  const data = new Map()
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)) }
}

function inLocale(locale, fn) {
  const store = memStore()
  writeLocale(locale, store)
  try { return fn() } finally { writeLocale('zh', store) }
}

function writeFakeCli(binDir, name, versionLine) {
  if (process.platform === 'win32') {
    const file = join(binDir, `${name}.cmd`)
    writeFileSync(file, `@echo off\r\nif "%1"=="--version" (\r\n  echo ${versionLine}\r\n  exit /b 0\r\n)\r\nexit /b 1\r\n`, 'utf8')
    return file
  }
  const file = join(binDir, name)
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${JSON.stringify(versionLine)}; exit 0; fi\nexit 1\n`, { mode: 0o755 })
  return file
}

function writeFakePkgCli(pkgsRoot, { name, pkgName, version, versionLine }) {
  const pkgDir = join(pkgsRoot, name)
  mkdirSync(pkgDir, { recursive: true })
  const binName = process.platform === 'win32' ? `${name}.cmd` : name
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, version, bin: { [name]: binName } }, null, 2) + '\n', 'utf8')
  writeFakeCli(pkgDir, name, versionLine || version)
  return pkgDir
}

test('k257 static guard: primary Settings & HarnessMatrix omit harnessAdapterLabel while DiagnosticsView renders it', () => {
  const settingsJsx = read('frontend/src/components/SettingsView.jsx')
  const matrixJsx = read('frontend/src/components/HarnessMatrix.jsx')
  const diagJsx = read('frontend/src/components/DiagnosticsView.jsx')
  const appCss = read('frontend/src/styles/app.css')

  assert.doesNotMatch(settingsJsx, /\bharnessAdapterLabel\b/, 'SettingsView must not import or render harnessAdapterLabel')
  assert.doesNotMatch(settingsJsx, /\badapterVersion\b/, 'SettingsView must not read adapterVersion directly')
  assert.doesNotMatch(matrixJsx, /\bharnessAdapterLabel\b/, 'HarnessMatrix must not import or render harnessAdapterLabel')
  assert.doesNotMatch(matrixJsx, /\badapterVersion\b/, 'HarnessMatrix must not read adapterVersion directly')

  assert.match(diagJsx, /import\s*\{[^}]*\bharnessAdapterLabel\b[^}]*\}\s*from\s*'\.\.\/lib\/harness-matrix\.js'/)
  assert.match(diagJsx, /data-testid=\{`diag-harness-adapter-\$\{h\.id\}`\}/)
  assert.match(appCss, /\.ic-diag-harness-meta\s*\{/)
  assert.match(appCss, /\.ic-diag-harness-adapter,\s*\n\.ic-diag-harness-engine\s*\{/)
})

test('k257 i18n & kernel copy guard: zero adapter jargon in user-visible messages, engine-oriented copy matches src/ and errors.mjs', async () => {
  // 1) Exhaustive scan of zh.js & en.js: only diagnostics-only `harnessMatrix.adapterVersion` may mention 适配器 / adapter.
  const allowedKeys = new Set(['harnessMatrix.adapterVersion'])
  for (const [key, val] of Object.entries(zh)) {
    if (allowedKeys.has(key)) continue
    assert.doesNotMatch(val, /适配器/, `zh[${key}] must not mention 适配器: ${val}`)
  }
  for (const [key, val] of Object.entries(en)) {
    if (allowedKeys.has(key)) continue
    assert.doesNotMatch(val, /\badapter\b/i, `en[${key}] must not mention adapter: ${val}`)
  }

  // 2) Verify actual kernel runtime outputs from status.mjs, update-service.mjs, and errors.mjs match i18n in both ZH and EN.
  const root = makeTempRoot('ic-k257-unit-')
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  try {
    writeFakeCli(bin, 'kimi', 'kimi 1.4.0')
    writeFakeCli(bin, 'claude', '2.1.0 (Claude Code)')
    writeFakeCli(bin, 'npx', '10.9.0')

    const reg = createHarnessRegistry({ dir: HARNESSES_DIR, log: quiet })
    const kimi = reg.get('kimi-acp')
    const claude = reg.get('claude-acp')
    const env = { PATH: process.platform === 'win32' ? `${bin};${process.env.PATH || ''}` : `${bin}:/usr/bin:/bin`, HOME: root }

    // 2a) status.mjs: no adapter (not --no-engine) emits kernel.noAdapter
    const stNoAdapter = harnessStatus({ manifest: kimi, adapter: null, noEngine: false, env, home: root })
    assert.equal(stNoAdapter.reason, zh['kernel.noAdapter'])
    assert.doesNotMatch(stNoAdapter.reason, /适配器/)
    assert.equal(inLocale('en', () => kernelText(stNoAdapter.reason)), en['kernel.noAdapter'])

    // 2b) status.mjs: companion harness still preserves status.adapterVersion API field intact
    const stClaude = harnessStatus({ manifest: claude, adapter: null, noEngine: true, env, home: root })
    assert.equal(stClaude.adapterVersion, claude.version, 'status.adapterVersion field must remain unchanged')
    assert.equal(harnessAdapterLabel({ status: stClaude }), `适配器 v${claude.version}`)
    assert.equal(inLocale('en', () => harnessAdapterLabel({ status: stClaude })), `adapter v${claude.version}`)
    assert.equal(harnessVersionLabel({ ...claude, status: { ...stClaude, installedVersion: '2.1.0' } }), 'v2.1.0')

    // 2c) update-service.mjs: --no-engine manualReason (kernel.updateNoAdapter) & updateHarness rejection (kernelFormat.updateEngineUnavailable)
    const updater = createHarnessUpdateService({
      dataDir: join(root, 'data'),
      registry: reg,
      getAdapter: () => null,
      noEngine: true,
      env,
      home: root,
      log: quiet,
    })
    try {
      const updStatus = updater.statusFor(kimi)
      assert.equal(updStatus.state, 'manual')
      assert.equal(updStatus.canUpdate, false)
      assert.equal(updStatus.manualReason, zh['kernel.updateNoAdapter'])
      assert.doesNotMatch(updStatus.manualReason, /适配器/)
      assert.equal(inLocale('en', () => kernelText(updStatus.manualReason)), en['kernel.updateNoAdapter'])

      let rejected = null
      try {
        await updater.updateHarness({ id: 'kimi-acp' })
      } catch (err) {
        rejected = err
      }
      assert.ok(rejected, 'updateHarness must reject under --no-engine')
      assert.equal(rejected.code, 'HARNESS_UPDATE_UNAVAILABLE')
      assert.equal(rejected.status, 409)
      assert.doesNotMatch(rejected.message, /适配器/)
      const expectedZh = zh['kernelFormat.updateEngineUnavailable'].replace('{name}', kimi.name || kimi.id)
      const expectedEn = en['kernelFormat.updateEngineUnavailable'].replace('{name}', kimi.name || kimi.id)
      assert.equal(rejected.message, expectedZh)
      assert.equal(inLocale('en', () => kernelText(rejected.message)), expectedEn)
    } finally {
      updater.dispose()
    }

    // 2d) update-service.mjs: preflight unsupported copy (kernel.updateAdapterNoPreflight)
    const updateSvcSrc = read('src/harness/update-service.mjs')
    assert.ok(updateSvcSrc.includes(`'${zh['kernel.updateAdapterNoPreflight']}'`), 'update-service.mjs must use updated kernel.updateAdapterNoPreflight literal')
    assert.equal(inLocale('en', () => kernelText(zh['kernel.updateAdapterNoPreflight'])), en['kernel.updateAdapterNoPreflight'])

    // 2e) errors.mjs & docs/errors.md: HARNESS_UPDATE_UNAVAILABLE meaning & remedy
    const entry = getErrorEntry('HARNESS_UPDATE_UNAVAILABLE')
    assert.ok(entry)
    assert.equal(entry.firstSeen, 'src/harness/update-service.mjs#createHarnessUpdateService.updateHarness')
    assert.doesNotMatch(entry.meaning, /适配器/)
    assert.doesNotMatch(entry.remedy, /适配器/)
    assert.equal(entry.remedy, zh['remedy.HARNESS_UPDATE_UNAVAILABLE'])
    assert.equal(inLocale('en', () => kernelText(entry.remedy)), en['remedy.HARNESS_UPDATE_UNAVAILABLE'])

    const docsErrors = read('docs/errors.md')
    assert.ok(docsErrors.includes(`| HARNESS_UPDATE_UNAVAILABLE | HARNESS_UPDATE_UNAVAILABLE | internal | ${entry.meaning} | ${entry.remedy} | ${entry.firstSeen} |`))
  } finally {
    removeTempRoot(root)
  }
})

renderTest('k257 real render: primary Settings engine list & HarnessMatrix hide adapter version; Advanced & Diagnostics exposes adapterVersion (zh/en, light/dark, desktop/mobile)', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120_000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k257-render-')
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const wsDir = join(root, 'ws')
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })

  if (process.platform === 'win32') copyFileSync(process.execPath, join(bin, 'node.exe'))
  else symlinkSync(process.execPath, join(bin, 'node'))

  const pkgsRoot = join(root, 'pkgs')
  const claudeDir = writeFakePkgCli(pkgsRoot, { name: 'claude', pkgName: '@anthropic-ai/claude-code', version: '2.1.0', versionLine: '2.1.0 (Claude Code)' })
  const codexDir = writeFakePkgCli(pkgsRoot, { name: 'codex', pkgName: '@openai/codex', version: '0.45.0', versionLine: 'codex-cli 0.45.0' })
  const kimiDir = writeFakePkgCli(pkgsRoot, { name: 'kimi', pkgName: 'kimi-cli', version: '1.4.0', versionLine: 'kimi 1.4.0' })
  writeFakeCli(bin, 'npx', '10.9.0')
  writeFakeCli(bin, 'npm', '10.9.0')

  const reg = createHarnessRegistry({ dir: HARNESSES_DIR, log: quiet })
  const expectedClaudeAdapter = reg.get('claude-acp').version
  const expectedCodexAdapter = reg.get('codex-acp').version

  const db = openCoreDb({ dataDir, workspaceDir: wsDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
  } finally {
    db.close()
  }

  let kernelProc = null
  let browser = null
  let page = null
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernelProc])

  try {
    const base = `http://127.0.0.1:${port}`
    const sep = process.platform === 'win32' ? ';' : ':'
    const fakePath = [bin, claudeDir, codexDir, kimiDir, process.platform === 'win32' ? (process.env.PATH || '') : '/usr/bin:/bin'].filter(Boolean).join(sep)
    kernelProc = spawn(process.execPath, [
      'main.mjs', '--no-engine',
      '--port', String(port),
      '--mcp-port', String(mcpPort),
      '--data-dir', dataDir,
      '--workspace', wsDir,
    ], {
      cwd: ROOT,
      stdio: 'ignore',
      env: cleanKernelEnv({
        PATH: fakePath,
        HOME: home,
        USERPROFILE: home,
        HERMES_HOME: join(root, 'hermes'),
        INFINITE_CODE_SKIP_WEB_BUILD: '1',
      }),
    })

    await waitUntil(async () => (await fetchBounded(`${base}/api/system/info`)).ok, { timeoutMs: 15_000, label: 'kernel ready', signal })
    // Trigger initial status & wait until async --version reads populate installedVersion for claude, codex, kimi.
    await waitUntil(async () => {
      const res = await httpRpc(base, 'get-state', {})
      const hs = res?.result?.harnesses || []
      const claude = hs.find(h => h.id === 'claude-acp')?.status
      const codex = hs.find(h => h.id === 'codex-acp')?.status
      const kimi = hs.find(h => h.id === 'kimi-acp')?.status
      return claude?.installedVersion === '2.1.0'
        && claude?.adapterVersion === expectedClaudeAdapter
        && codex?.installedVersion === '0.45.0'
        && codex?.adapterVersion === expectedCodexAdapter
        && kimi?.installedVersion === '1.4.0'
        && !('adapterVersion' in kimi)
    }, { timeoutMs: 15_000, intervalMs: 50, label: 'cli versions populated', signal })

    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__k257Errors = []
        const origErr = console.error.bind(console)
        console.error = (...args) => { window.__k257Errors.push('console:' + args.map(String).join(' ')); origErr(...args) }
        window.addEventListener('error', e => window.__k257Errors.push('pageerror:' + (e.message || String(e.error || ''))))
        window.addEventListener('unhandledrejection', e => window.__k257Errors.push('rejection:' + String(e.reason || '')))
      })()`,
    })
    if (evidence) mkdirSync(evidence, { recursive: true })

    const setViewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: width <= 860 ? 2 : 1, mobile: width <= 860,
    })
    const waitExpr = (expr, label) => waitUntil(() => evaluate(expr), { timeoutMs: 12_000, intervalMs: 30, label, signal })
    const snap = async (name, selector = '') => {
      if (!evidence) return
      if (selector) {
        await evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: 'start' }); true`)
        await waitCssSettled(evaluate, selector, { timeoutMs: 5_000, label: `settle ${name}`, signal })
      }
      await settleFrames(evaluate, 2)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }

    const combos = [
      { name: 'desktop-1440-zh-light', width: 1440, height: 900, locale: 'zh', theme: 'light' },
      { name: 'desktop-1440-zh-dark', width: 1440, height: 900, locale: 'zh', theme: 'dark' },
      { name: 'desktop-1440-en-light', width: 1440, height: 900, locale: 'en', theme: 'light' },
      { name: 'mobile-390-zh-light', width: 390, height: 844, locale: 'zh', theme: 'light' },
    ]
    const report = {
      browser: (await send('Browser.getVersion')).product,
      expectedClaudeAdapter,
      expectedCodexAdapter,
      cases: [],
    }

    for (const c of combos) {
      await setViewport(c.width, c.height)
      await send('Page.navigate', { url: `${base}/?theme=${c.theme}&welcome=0` })
      await waitExpr('Boolean(document.querySelector(".ic-topbar"))', `${c.name} topbar`)
      await evaluate(`localStorage.setItem('infinite-code:locale', ${JSON.stringify(c.locale)}); true`)
      await send('Page.navigate', { url: `${base}/?theme=${c.theme}&welcome=0` })
      await waitExpr(`document.documentElement.dataset.theme === ${JSON.stringify(c.theme)} && document.documentElement.lang.startsWith(${JSON.stringify(c.locale)})`, `${c.name} theme+locale`)

      const navLabel = c.locale === 'zh' ? zh['nav.settings'] : en['nav.settings']
      if (c.width <= 860) {
        await waitExpr('Boolean(document.querySelector(".ic-mobile-menu-btn"))', `${c.name} mobile menu`)
        await evaluate('document.querySelector(".ic-mobile-menu-btn").click(); true')
        await waitExpr('Boolean(document.querySelector(".ic-sidebar.open"))', `${c.name} sidebar open`)
      }
      await waitExpr(`Boolean(document.querySelector('nav.ic-sb-foot button[aria-label="${navLabel}"]'))`, `${c.name} settings nav`)
      await evaluate(`document.querySelector('nav.ic-sb-foot button[aria-label="${navLabel}"]').click(); true`)
      await waitExpr('Boolean(document.querySelector("[data-testid=settings-tab-agents]"))', `${c.name} agents tab`)
      await evaluate('document.querySelector("[data-testid=settings-tab-agents]").click(); true')
      await waitExpr('Boolean(document.querySelector("[data-testid=engine-row-claude-acp]")) && Boolean(document.querySelector("[data-testid=engine-row-codex-acp]")) && Boolean(document.querySelector("[data-testid=engine-row-kimi-acp]"))', `${c.name} engine rows`)
      await waitCssSettled(evaluate, '[data-testid="settings-installed-harnesses"]', { timeoutMs: 5_000, label: `${c.name} engines settled`, signal })

      // 1) Audit Settings -> Agents & Engines primary engine list.
      const enginesAudit = await evaluate(`(() => {
        const scroller = document.querySelector('.ic-page-scroll')
        const panel = document.querySelector('[data-settings-panel="agents"]')
        const section = document.querySelector('[data-testid="settings-installed-harnesses"]')
        const rowText = id => (document.querySelector('[data-testid="engine-row-' + id + '"]')?.innerText || '').replace(/\\s+/g, ' ').trim()
        const verText = id => (document.querySelector('[data-testid="engine-row-' + id + '"] .ic-engine-ver')?.innerText || '').trim()
        const noteText = id => (document.querySelector('[data-testid="engine-update-note-' + id + '"]')?.innerText || '').replace(/\\s+/g, ' ').trim()
        return {
          panelText: (panel?.innerText || '').replace(/\\s+/g, ' ').trim(),
          sectionText: (section?.innerText || '').replace(/\\s+/g, ' ').trim(),
          claudeRow: rowText('claude-acp'),
          claudeVer: verText('claude-acp'),
          codexRow: rowText('codex-acp'),
          codexVer: verText('codex-acp'),
          kimiNote: noteText('kimi-acp'),
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          scrollerOverflowX: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
          errors: [...(window.__k257Errors || [])],
        }
      })()`)

      assert.deepEqual(enginesAudit.errors, [], `${c.name} engines runtime errors`)
      assert.equal(enginesAudit.claudeVer, 'v2.1.0', `${c.name} claude primary version shows CLI version only`)
      assert.equal(enginesAudit.codexVer, 'v0.45.0', `${c.name} codex primary version shows CLI version only`)
      assert.doesNotMatch(enginesAudit.panelText, /适配器|\badapter\b/i, `${c.name} primary Agents & Engines panel must not mention adapter`)
      assert.ok(!enginesAudit.claudeRow.includes(expectedClaudeAdapter), `${c.name} claude primary row must not show adapterVersion`)
      assert.ok(!enginesAudit.codexRow.includes(expectedCodexAdapter), `${c.name} codex primary row must not show adapterVersion`)
      const expectedManual = c.locale === 'zh' ? zh['kernel.updateNoAdapter'] : en['kernel.updateNoAdapter']
      assert.equal(enginesAudit.kimiNote, expectedManual, `${c.name} --no-engine manual update note uses engine-oriented wording`)
      assert.ok(enginesAudit.docOverflowX <= 1 && enginesAudit.scrollerOverflowX <= 1, `${c.name} engines zero horizontal overflow`)
      await snap(`${c.name}-01-settings-engines`, '[data-testid="settings-installed-harnesses"]')

      // 2) Switch to Settings -> Advanced & Diagnostics, expand Capability Matrix & verify main rows hide adapterVersion.
      await evaluate('document.querySelector("[data-testid=settings-tab-diagnostics]").click(); true')
      await waitExpr('Boolean(document.querySelector("[data-testid=row-harness-matrix]")) && Boolean(document.querySelector("[data-testid=diag-toggle-runtime]"))', `${c.name} adv diagnostics`)
      await evaluate('document.querySelector("[data-testid=row-harness-matrix] button.ic-set-disclosure-head").click(); true')
      await waitExpr('Boolean(document.querySelector("[data-testid=harness-version-claude-acp]")) && Boolean(document.querySelector("[data-testid=harness-version-codex-acp]"))', `${c.name} matrix rows`)
      await waitCssSettled(evaluate, '[data-testid="harness-matrix"]', { timeoutMs: 5_000, label: `${c.name} matrix settled`, signal })

      const matrixAudit = await evaluate(`(() => {
        const scroller = document.querySelector('.ic-page-scroll')
        const matrix = document.querySelector('[data-testid="harness-matrix"]')
        const ver = id => (document.querySelector('[data-testid="harness-version-' + id + '"]')?.innerText || '').replace(/\\s+/g, ' ').trim()
        return {
          matrixText: (matrix?.innerText || '').replace(/\\s+/g, ' ').trim(),
          claudeVer: ver('claude-acp'),
          codexVer: ver('codex-acp'),
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          scrollerOverflowX: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
          errors: [...(window.__k257Errors || [])],
        }
      })()`)

      assert.deepEqual(matrixAudit.errors, [], `${c.name} matrix runtime errors`)
      assert.match(matrixAudit.claudeVer, /^v2\.1\.0\b/, `${c.name} matrix claude version starts with CLI version`)
      assert.match(matrixAudit.codexVer, /^v0\.45\.0\b/, `${c.name} matrix codex version starts with CLI version`)
      assert.doesNotMatch(matrixAudit.matrixText, /适配器|\badapter\b/i, `${c.name} capability matrix main rows must not mention adapter`)
      assert.ok(!matrixAudit.claudeVer.includes(expectedClaudeAdapter), `${c.name} matrix claude version must not contain adapterVersion`)
      assert.ok(!matrixAudit.codexVer.includes(expectedCodexAdapter), `${c.name} matrix codex version must not contain adapterVersion`)
      assert.ok(matrixAudit.docOverflowX <= 1 && matrixAudit.scrollerOverflowX <= 1, `${c.name} matrix zero horizontal overflow`)
      await snap(`${c.name}-02-adv-matrix`, '[data-testid="row-harness-matrix"]')

      // 3) Expand Diagnostics -> Runtime storage & engines and verify adapterVersion is surfaced cleanly and unclipped.
      const beforeExpand = await evaluate('document.querySelector("[data-testid=diag-toggle-runtime]").getAttribute("aria-expanded")')
      assert.equal(beforeExpand, 'false', `${c.name} diagnostics runtime group starts collapsed`)
      await evaluate('document.querySelector("[data-testid=diag-toggle-runtime]").click(); true')
      await waitExpr('Boolean(document.querySelector("[data-testid=diag-harness-adapter-claude-acp]")) && Boolean(document.querySelector("[data-testid=diag-harness-adapter-codex-acp]"))', `${c.name} diag adapter badges`)
      await waitCssSettled(evaluate, '[data-testid="diag-harness-list"]', { timeoutMs: 5_000, label: `${c.name} diag harness settled`, signal })

      const diagAudit = await evaluate(`(() => {
        const scroller = document.querySelector('.ic-page-scroll')
        const badgeInfo = sel => {
          const el = document.querySelector(sel)
          if (!el) return null
          const item = el.closest('.ic-diag-harness-item').getBoundingClientRect()
          const r = el.getBoundingClientRect()
          return {
            text: el.textContent.trim(),
            visible: r.width > 0 && r.height > 0,
            clipped: el.scrollWidth > el.clientWidth + 1,
            rightOverflow: Math.max(0, Math.round(r.right - item.right)),
          }
        }
        return {
          claudeAdapter: badgeInfo('[data-testid="diag-harness-adapter-claude-acp"]'),
          codexAdapter: badgeInfo('[data-testid="diag-harness-adapter-codex-acp"]'),
          kimiAdapter: badgeInfo('[data-testid="diag-harness-adapter-kimi-acp"]'),
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          scrollerOverflowX: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
          errors: [...(window.__k257Errors || [])],
        }
      })()`)

      assert.deepEqual(diagAudit.errors, [], `${c.name} diag runtime errors`)
      const expectPrefix = c.locale === 'zh' ? '适配器' : 'adapter'
      assert.equal(diagAudit.claudeAdapter?.text, `${expectPrefix} v${expectedClaudeAdapter}`, `${c.name} diagnostics displays claude adapterVersion`)
      assert.equal(diagAudit.claudeAdapter?.visible, true)
      assert.equal(diagAudit.claudeAdapter?.clipped, false)
      assert.ok(diagAudit.claudeAdapter?.rightOverflow <= 1)

      assert.equal(diagAudit.codexAdapter?.text, `${expectPrefix} v${expectedCodexAdapter}`, `${c.name} diagnostics displays codex adapterVersion`)
      assert.equal(diagAudit.codexAdapter?.visible, true)
      assert.equal(diagAudit.codexAdapter?.clipped, false)
      assert.ok(diagAudit.codexAdapter?.rightOverflow <= 1)

      assert.equal(diagAudit.kimiAdapter, null, `${c.name} non-companion engine must not render adapter badge`)
      assert.ok(diagAudit.docOverflowX <= 1 && diagAudit.scrollerOverflowX <= 1, `${c.name} diagnostics zero horizontal overflow`)
      await snap(`${c.name}-03-adv-diagnostics-runtime`, '[data-testid="diag-group-runtime"]')

      report.cases.push({
        name: c.name,
        width: c.width,
        height: c.height,
        locale: c.locale,
        theme: c.theme,
        engines: {
          claudeVer: enginesAudit.claudeVer,
          codexVer: enginesAudit.codexVer,
          kimiNote: enginesAudit.kimiNote,
          docOverflowX: enginesAudit.docOverflowX,
        },
        matrix: {
          claudeVer: matrixAudit.claudeVer,
          codexVer: matrixAudit.codexVer,
          docOverflowX: matrixAudit.docOverflowX,
        },
        diagnostics: {
          claudeAdapter: diagAudit.claudeAdapter,
          codexAdapter: diagAudit.codexAdapter,
          docOverflowX: diagAudit.docOverflowX,
        },
      })
    }

    if (evidence) {
      writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
  } finally {
    unwatch()
    if (page) page.close()
    await Promise.allSettled([
      browser?.proc ? stop(browser.proc) : Promise.resolve(),
      kernelProc ? stop(kernelProc) : Promise.resolve(),
    ])
    removeTempRoot(root)
  }
})
