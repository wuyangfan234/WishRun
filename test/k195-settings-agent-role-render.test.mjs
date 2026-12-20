// #195 Real Chromium render verification for ported public PR #15 + PR #17:
// - PR #15: Settings -> Advanced -> Config renders [data-testid="input-chief-reply-max-chars"] with
//   min=400 / max=10000 / value=1200 from shared constants, clamps out-of-range edits on save, and stays
//   within viewport bounds on desktop (1440x900) and mobile (390x844) without horizontal overflow.
// - PR #17: Agents -> Editor renders the built-in assistant's `custom` role as "自定义 / 专项" /
//   "Custom / specialized" (never misreporting as workspace lead), renders an unknown stored role
//   (`legacy-role`) with a disabled placeholder, preserves the stored role on unrelated saves, and
//   removes the placeholder once the user explicitly picks a known role.
// Set IC_K195_EVIDENCE=1 to write screenshots + report.json to evidence/k195-pr15-pr17/.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import {
  DEFAULT_CHIEF_REPLY_MAX_CHARS,
  MAX_CHIEF_REPLY_MAX_CHARS,
  MIN_CHIEF_REPLY_MAX_CHARS,
} from '../src/shared/reply-length.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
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
  startKernel,
  stop,
  waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const binary = findChromium()
const evidence = process.env.IC_K195_EVIDENCE === '1' && evidenceOut('k195-pr15-pr17')

const r1 = n => Math.round(n * 10) / 10

renderTest('#195 真渲染（PR #15 + PR #17）：桌面 1440 与手机 390 下设置回复上限共享常量与钳制保存、Agent custom/未知角色下拉显示与原值保留', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120_000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-k195-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const db = openCoreDb({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') })
    let legacyAgent
    try {
      db.updateSettings({ onboardingCompleted: true })
      legacyAgent = db.saveAgent({
        id: 'agent-legacy-role',
        name: '遗留角色协作者',
        role: 'legacy-role',
        roleLabel: '专项协作',
        harness: 'hermes-acp',
        description: '用于验证未知系统角色占位显示',
      })
    } finally {
      db.close()
    }

    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 10_000, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__k195Errors = []
        const origErr = console.error.bind(console)
        console.error = (...args) => { window.__k195Errors.push('console:' + args.map(String).join(' ')); origErr(...args) }
        window.addEventListener('error', e => window.__k195Errors.push('pageerror:' + (e.message || String(e.error || ''))))
        window.addEventListener('unhandledrejection', e => window.__k195Errors.push('rejection:' + String(e.reason || '')))
      })()`,
    })
    if (evidence) mkdirSync(evidence, { recursive: true })

    const setViewport = (width, height, mobile) => send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile, deviceScaleFactor: mobile ? 2 : 1,
    })
    const wait = (expr, label = expr) => waitFor(() => evaluate(expr), 10_000, label)
    const snap = async name => {
      if (!evidence) return
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const openApp = async ({ width, height, mobile, locale, theme }) => {
      await setViewport(width, height, mobile)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0` })
      await wait('Boolean(document.querySelector(".ic-topbar"))', 'topbar')
      await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}'); true`)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0` })
      await wait(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${locale}')`, 'theme+locale')
      await wait('Boolean(document.querySelector(".ic-sb-foot"))', 'sb-foot')
    }
    const openSidebarIfMobile = async mobile => {
      if (!mobile) return
      await wait('Boolean(document.querySelector(".ic-mobile-menu-btn"))', 'mobile menu btn')
      await evaluate('document.querySelector(".ic-mobile-menu-btn").click(); true')
      await wait('Boolean(document.querySelector(".ic-sidebar.open")) && Math.abs(document.querySelector(".ic-sidebar.open").getBoundingClientRect().left) < 1', 'sidebar open')
    }
    const goSettingsConfig = async ({ locale, mobile }) => {
      await openSidebarIfMobile(mobile)
      const navLabel = locale === 'zh' ? zh['nav.settings'] : en['nav.settings']
      await wait(`Boolean(document.querySelector('nav.ic-sb-foot button[aria-label="${navLabel}"]'))`, 'settings nav')
      await evaluate(`document.querySelector('nav.ic-sb-foot button[aria-label="${navLabel}"]').click(); true`)
      await wait('Boolean(document.querySelector(".ic-settings-adv-tab"))', 'adv tab')
      await evaluate('document.querySelector(".ic-settings-adv-tab").click(); true')
      await wait('Boolean(document.querySelector("[data-testid=adv-nav-config]"))', 'adv-nav-config')
      await evaluate('document.querySelector("[data-testid=adv-nav-config]").click(); true')
      await wait('Boolean(document.querySelector("[data-testid=input-chief-reply-max-chars]"))', 'reply input')
      await evaluate('document.querySelector("[data-testid=input-chief-reply-max-chars]").scrollIntoView({ block: "center" }); true')
      await new Promise(r => setTimeout(r, 120))
    }
    const goAgentsOverview = async ({ mobile }) => {
      await openSidebarIfMobile(mobile)
      await wait('Boolean(document.querySelector(\'.ic-sb-foot [data-brand-icon="agents"]\'))', 'agents nav')
      await evaluate('document.querySelector(\'.ic-sb-foot [data-brand-icon="agents"]\').closest("button").click(); true')
      await wait('Boolean(document.querySelector("[data-testid=agents-overview]"))', 'agents overview')
      if (mobile) await wait('!document.querySelector(".ic-sidebar.open")', 'sidebar closed')
    }
    const openAgentDetail = async agentId => {
      const sel = `[data-testid="agent-list-item-${agentId}"]`
      await wait(`Boolean(document.querySelector('${sel}'))`, `agent tile ${agentId}`)
      await evaluate(`document.querySelector('${sel}').click(); true`)
      await wait('Boolean(document.querySelector("[data-testid=select-agent-role]"))', `role select ${agentId}`)
      await evaluate('document.querySelector("[data-testid=select-agent-role]").scrollIntoView({ block: "center" }); true')
      await new Promise(r => setTimeout(r, 120))
    }
    const readReplyInput = () => evaluate(`(() => {
      const el = document.querySelector('[data-testid="input-chief-reply-max-chars"]')
      const scroller = document.querySelector('.ic-page-scroll')
      const r = el.getBoundingClientRect()
      return {
        min: el.getAttribute('min'),
        max: el.getAttribute('max'),
        value: el.value,
        rect: { l: +r.left.toFixed(1), t: +r.top.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) },
        vw: window.innerWidth,
        vh: window.innerHeight,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        scrollerOverflowX: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
        errors: [...(window.__k195Errors || [])],
      }
    })()`)
    const readRoleSelect = () => evaluate(`(() => {
      const s = document.querySelector('[data-testid="select-agent-role"]')
      const scroller = document.querySelector('.ic-page-scroll')
      const r = s.getBoundingClientRect()
      const selected = s.options[s.selectedIndex] || null
      return {
        value: s.value,
        selectedIndex: s.selectedIndex,
        disabled: s.disabled,
        selectedText: selected ? selected.text : '',
        selectedDisabled: selected ? selected.disabled : false,
        options: [...s.options].map(o => ({ value: o.value, text: o.text, disabled: o.disabled, selected: o.selected })),
        rect: { l: +r.left.toFixed(1), t: +r.top.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) },
        vw: window.innerWidth,
        vh: window.innerHeight,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        scrollerOverflowX: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
        errors: [...(window.__k195Errors || [])],
      }
    })()`)
    const setControlledInput = (selector, value) => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(String(value))})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return el.value
    })()`)
    const setControlledSelect = (selector, value) => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(String(value))})
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return el.value
    })()`)

    const report = {
      browser: (await send('Browser.getVersion')).product,
      kernel: 'main.mjs --no-engine',
      pr15: { viewports: [], clampSaves: [] },
      pr17: { viewports: [], interactions: {} },
    }

    // 1. PR #15: Settings reply-length input across desktop (1440 zh light) & mobile (390 en dark)
    const settingsCombos = [
      { tag: 'settings-reply-limit-1440-zh-light', width: 1440, height: 900, mobile: false, locale: 'zh', theme: 'light' },
      { tag: 'settings-reply-limit-390-en-dark', width: 390, height: 844, mobile: true, locale: 'en', theme: 'dark' },
    ]
    for (const c of settingsCombos) {
      await openApp(c)
      await goSettingsConfig(c)
      const m = await readReplyInput()
      assert.deepEqual(m.errors, [], `${c.tag} page errors`)
      assert.equal(m.min, String(MIN_CHIEF_REPLY_MAX_CHARS))
      assert.equal(m.max, String(MAX_CHIEF_REPLY_MAX_CHARS))
      assert.equal(m.value, String(DEFAULT_CHIEF_REPLY_MAX_CHARS))
      assert.ok(m.docOverflowX <= 1 && m.scrollerOverflowX <= 1, `${c.tag} overflow: doc=${m.docOverflowX} scroller=${m.scrollerOverflowX}`)
      assert.ok(m.rect.l >= 0 && m.rect.r <= m.vw + 0.5 && m.rect.w >= 48 && m.rect.h >= 24, `${c.tag} rect ${JSON.stringify(m.rect)}`)
      await snap(c.tag)
      report.pr15.viewports.push({ tag: c.tag, ...m })

      // Save a value above the former ceiling, check both bounds and restore the default.
      if (!c.mobile) {
        for (const [typed, expected] of [['9', MIN_CHIEF_REPLY_MAX_CHARS], ['5000', 5000], ['99999', MAX_CHIEF_REPLY_MAX_CHARS], ['1200', DEFAULT_CHIEF_REPLY_MAX_CHARS]]) {
          await setControlledInput('[data-testid="input-chief-reply-max-chars"]', typed)
          await wait('Boolean(document.querySelector("[data-testid=btn-save-settings]"))', `savebar for ${typed}`)
          await evaluate('document.querySelector("[data-testid=btn-save-settings]").click(); true')
          await wait(`!document.querySelector("[data-testid=settings-savebar]") && document.querySelector("[data-testid=input-chief-reply-max-chars]").value === "${expected}"`, `saved ${expected}`)
          const stored = (await httpRpc(kernel.base, 'get-state', {})).result.settings.chiefReplyMaxChars
          assert.equal(stored, expected, `kernel stored ${expected} for typed ${typed}`)
          report.pr15.clampSaves.push({ typed, expected, stored })
        }
      }
    }

    // 2. PR #17: Agents role select for built-in assistant (`custom`) and unknown role (`legacy-role`)
    const agentCombos = [
      { tag: '1440-zh-light', width: 1440, height: 900, mobile: false, locale: 'zh', theme: 'light' },
      { tag: '1440-en-dark', width: 1440, height: 900, mobile: false, locale: 'en', theme: 'dark' },
      { tag: '390-zh-light', width: 390, height: 844, mobile: true, locale: 'zh', theme: 'light' },
      { tag: '390-en-dark', width: 390, height: 844, mobile: true, locale: 'en', theme: 'dark' },
    ]
    for (const c of agentCombos) {
      const dict = c.locale === 'zh' ? zh : en
      await openApp(c)
      await goAgentsOverview(c)

      // Built-in assistant (role: 'custom')
      await openAgentDetail('agent-assistant')
      const assistant = await readRoleSelect()
      assert.deepEqual(assistant.errors, [], `${c.tag} assistant page errors`)
      assert.equal(assistant.value, 'custom')
      assert.equal(assistant.selectedText, dict['agents.roleCustomOption'])
      assert.notEqual(assistant.selectedText, dict['agents.workspaceLead'])
      assert.equal(assistant.selectedDisabled, false)
      assert.deepEqual(assistant.options.map(o => o.value), ['chief', 'builder', 'reviewer', 'specialist', 'custom'])
      assert.ok(assistant.docOverflowX <= 1 && assistant.scrollerOverflowX <= 1, `${c.tag} assistant overflow`)
      assert.ok(assistant.rect.l >= 0 && assistant.rect.r <= assistant.vw + 0.5 && assistant.rect.h >= 30, `${c.tag} assistant rect ${JSON.stringify(assistant.rect)}`)
      if (c.tag === '1440-zh-light' || c.tag === '390-zh-light') await snap(`agents-assistant-${c.tag}`)

      // Back to overview and open unknown-role agent ('legacy-role')
      await evaluate('document.querySelector("[data-testid=btn-agent-back]").click(); true')
      await wait('Boolean(document.querySelector("[data-testid=agents-overview]"))', 'back to overview')
      await openAgentDetail(legacyAgent.id)
      const unknown = await readRoleSelect()
      const expectedUnknownText = dict['agents.roleUnknownOption'].replace('{role}', 'legacy-role')
      assert.deepEqual(unknown.errors, [], `${c.tag} unknown page errors`)
      assert.equal(unknown.value, '')
      assert.equal(unknown.selectedText, expectedUnknownText)
      assert.equal(unknown.selectedDisabled, true)
      assert.equal(unknown.options[0].selected, false, 'workspace lead must not be fake-selected')
      assert.deepEqual(unknown.options.map(o => o.value), ['chief', 'builder', 'reviewer', 'specialist', 'custom', ''])
      assert.ok(unknown.docOverflowX <= 1 && unknown.scrollerOverflowX <= 1, `${c.tag} unknown overflow`)
      assert.ok(unknown.rect.l >= 0 && unknown.rect.r <= unknown.vw + 0.5 && unknown.rect.h >= 30, `${c.tag} unknown rect ${JSON.stringify(unknown.rect)}`)
      if (c.tag === '1440-zh-light' || c.tag === '1440-en-dark' || c.tag === '390-en-dark') await snap(`agents-unknown-${c.tag}`)

      report.pr17.viewports.push({
        tag: c.tag,
        locale: c.locale,
        theme: c.theme,
        assistant: { value: assistant.value, selectedText: assistant.selectedText, optionValues: assistant.options.map(o => o.value), rect: assistant.rect, overflow: [assistant.docOverflowX, assistant.scrollerOverflowX] },
        unknown: { value: unknown.value, selectedText: unknown.selectedText, selectedDisabled: unknown.selectedDisabled, optionValues: unknown.options.map(o => o.value), rect: unknown.rect, overflow: [unknown.docOverflowX, unknown.scrollerOverflowX] },
      })
    }

    // 3. PR #17 interaction: saving an unrelated field preserves unknown role; explicitly choosing 'custom' updates it and removes placeholder
    await openApp({ width: 1440, height: 900, mobile: false, locale: 'zh', theme: 'light' })
    await goAgentsOverview({ mobile: false })
    await openAgentDetail(legacyAgent.id)

    await setControlledInput('[data-testid="input-agent-description"]', '仅修改职责说明，不动系统角色')
    await wait('Boolean(document.querySelector("[data-testid=btn-reset-agent]"))', 'form dirty after desc edit')
    await evaluate('document.querySelector("[data-testid=btn-save-agent]").click(); true')
    await wait('!document.querySelector("[data-testid=btn-reset-agent]")', 'saved desc')
    const afterUnrelatedSave = (await httpRpc(kernel.base, 'get-state', {})).result.agents.find(a => a.id === legacyAgent.id)
    assert.equal(afterUnrelatedSave.role, 'legacy-role', 'stored unknown role must stay untouched until user picks one')
    assert.equal(afterUnrelatedSave.description, '仅修改职责说明，不动系统角色')
    const afterUnrelatedDom = await readRoleSelect()
    assert.equal(afterUnrelatedDom.value, '')
    assert.equal(afterUnrelatedDom.selectedDisabled, true)

    await setControlledSelect('[data-testid="select-agent-role"]', 'custom')
    await wait('document.querySelector("[data-testid=select-agent-role]").value === "custom" && document.querySelector("[data-testid=select-agent-role]").options.length === 5', 'picked custom')
    await evaluate('document.querySelector("[data-testid=btn-save-agent]").click(); true')
    await wait('!document.querySelector("[data-testid=btn-reset-agent]")', 'saved custom role')
    const afterRolePick = (await httpRpc(kernel.base, 'get-state', {})).result.agents.find(a => a.id === legacyAgent.id)
    assert.equal(afterRolePick.role, 'custom')
    const afterPickDom = await readRoleSelect()
    assert.equal(afterPickDom.value, 'custom')
    assert.equal(afterPickDom.selectedText, zh['agents.roleCustomOption'])
    assert.deepEqual(afterPickDom.errors, [])

    report.pr17.interactions = {
      preservedUnknownRoleOnUnrelatedSave: afterUnrelatedSave.role,
      updatedRoleAfterExplicitPick: afterRolePick.role,
      optionsAfterPick: afterPickDom.options.map(o => o.value),
      selectBoxDesktopPx: `${r1(afterPickDom.rect.w)}x${r1(afterPickDom.rect.h)}`,
    }

    if (evidence) writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
