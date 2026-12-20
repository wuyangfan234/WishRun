// IC_K260_EVIDENCE=1 node --test test/k260-wish-desk-rename.test.mjs
// #260: Unify Card Deck Stage visible labels to 「许愿台」 (zh) / "Wish Desk" (en)
// across ApprovalInbox, CommandPalette, ShortcutsDialog, and CardDeckStage while
// preserving internal identifiers, keys, testids, shortcuts, and 「待我拍板」.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { buildPaletteCommands, filterPaletteCommands } from '../frontend/src/lib/command-palette.js'
import { DECK_SHORTCUTS } from '../frontend/src/lib/shortcuts.js'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const binary = findChromium()
const evidence = process.env.IC_K260_EVIDENCE === '1' && evidenceOut('k260-rename')
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function localStore(initial = 'zh') {
  const data = new Map([['infinite-code:locale', initial]])
  return { getItem: key => data.get(key), setItem: (key, v) => data.set(key, v) }
}

test('#260-1 i18n 文案统一为「许愿台」/「Wish Desk」，无旧舞台文案残留且保留内部兼容标识', () => {
  const expected = {
    'approvalInbox.openDeck': ['许愿台', 'Wish Desk'],
    'approvalInbox.openDeckTitle': ['打开居中许愿台（⌘⇧D）', 'Open centered Wish Desk (⌘⇧D)'],
    'approvalInbox.openInDeck': ['在许愿台中打开', 'Open in Wish Desk'],
    'commands.openCardDeck': ['打开决策与交付许愿台', 'Open Decision & Delivery Wish Desk'],
    'commands.openCardDeckSub': ['居中聚焦许愿台（Stack/List · ⌘⇧D）', 'Focused centered Wish Desk (Stack/List · ⌘⇧D)'],
    'shortcuts.deckToggle': ['打开或关闭居中许愿台', 'Open or close Wish Desk'],
    'shortcuts.deckQuickDecide': ['许愿台内一键拍板 / 选择第 1–4 项', 'Quick decide / pick option 1–4 in Wish Desk'],
    'shortcuts.deckSwitchCard': ['许愿台内切换上一张 / 下一张卡', 'Previous / next card in Wish Desk'],
    'shortcutsDialog.deckSection': ['许愿台', 'Wish Desk'],
    'deck.stageAria': ['决策与交付许愿台', 'Decision and Delivery Wish Desk'],
    'deck.title': ['许愿台', 'Wish Desk'],
  }

  for (const [key, [zhVal, enVal]] of Object.entries(expected)) {
    assert.equal(zh[key], zhVal, `zh[${key}]`)
    assert.equal(en[key], enVal, `en[${key}]`)
  }

  // 「待我拍板」与卡片实体/保留词条不误改
  assert.equal(zh['approvalInbox.myApprovals'], '待我拍板')
  assert.equal(en['approvalInbox.myApprovals'], 'My approvals')
  assert.equal(zh['approvalInbox.cardDecision'], '决策卡')
  assert.equal(en['approvalInbox.cardDecision'], 'Decision card')
  assert.equal(zh['approvalInbox.cardDelivery'], '交付卡')
  assert.equal(en['approvalInbox.cardDelivery'], 'Delivery card')
  assert.equal(zh['deck.close'], '关闭卡片叠')
  assert.equal(en['deck.close'], 'Close card deck')

  // 全量用户可见词条不得残留旧舞台命名（仅放行不可见搜索关键词与显式保留的 deck.close）
  const legacyZh = /卡片叠舞台|一叠卡片/
  const legacyEn = /card deck stage|deck of cards/i
  for (const [key, val] of Object.entries(zh)) {
    assert.doesNotMatch(val, legacyZh, `zh[${key}] still contains legacy stage name: ${val}`)
  }
  for (const [key, val] of Object.entries(en)) {
    assert.doesNotMatch(val, legacyEn, `en[${key}] still contains legacy stage name: ${val}`)
    if (key !== 'commands.openCardDeckKeywords' && key !== 'deck.close') {
      assert.doesNotMatch(val, /\bcard deck\b/i, `en[${key}] still contains "card deck": ${val}`)
    }
  }

  // 命令面板与快捷键列表在 zh / en 下均正确返回新文案并支持新词检索
  const store = localStore('zh')
  try {
    writeLocale('zh', store)
    const zhCmds = buildPaletteCommands()
    const zhDeck = zhCmds.find(c => c.id === 'act:open-deck')
    assert.equal(zhDeck?.label, '打开决策与交付许愿台')
    assert.equal(zhDeck?.subtitle, '居中聚焦许愿台（Stack/List · ⌘⇧D）')
    assert.ok(filterPaletteCommands(zhCmds, '许愿台').some(c => c.id === 'act:open-deck'))
    assert.ok(filterPaletteCommands(zhCmds, 'wish desk').some(c => c.id === 'act:open-deck'))
    assert.deepEqual(DECK_SHORTCUTS.map(s => s.label), [
      '打开或关闭居中许愿台',
      '许愿台内一键拍板 / 选择第 1–4 项',
      '许愿台内切换上一张 / 下一张卡',
    ])

    writeLocale('en', store)
    const enCmds = buildPaletteCommands()
    const enDeck = enCmds.find(c => c.id === 'act:open-deck')
    assert.equal(enDeck?.label, 'Open Decision & Delivery Wish Desk')
    assert.equal(enDeck?.subtitle, 'Focused centered Wish Desk (Stack/List · ⌘⇧D)')
    assert.ok(filterPaletteCommands(enCmds, 'wish desk').some(c => c.id === 'act:open-deck'))
    assert.deepEqual(DECK_SHORTCUTS.map(s => s.label), [
      'Open or close Wish Desk',
      'Quick decide / pick option 1–4 in Wish Desk',
      'Previous / next card in Wish Desk',
    ])
  } finally {
    writeLocale('zh', store)
  }

  // 内部组件文件与 testid 保持兼容
  assert.equal(existsSync(join(ROOT, 'frontend/src/components/CardDeckStage.jsx')), true)
  const stageSrc = readFileSync(join(ROOT, 'frontend/src/components/CardDeckStage.jsx'), 'utf8')
  const inboxSrc = readFileSync(join(ROOT, 'frontend/src/components/ApprovalInbox.jsx'), 'utf8')
  assert.match(stageSrc, /data-testid="card-deck-stage"/)
  assert.match(inboxSrc, /data-testid="approval-open-deck-btn"/)
})

renderTest('#260-2 真渲染：中/英全入口与舞台展示「许愿台」/「Wish Desk」（待我拍板、许愿台、命令面板、快捷键）', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 120000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k260-render-')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  let now = Date.UTC(2026, 11, 19, 9, 0, 0)
  let web, browser, page

  const runtime = createSessionRuntime({
    dataDir,
    log: quiet,
    emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
    adapter: {
      onUpdate() { return () => {} },
      async createSession({ sessionId }) { return { sessionId } },
      async prompt() { return { stopReason: 'end_turn' } },
      async cancel() {},
    },
  })

  const core = createOrchestrator({
    dataDir,
    workspaceDir: join(root, 'ws'),
    runtime,
    clock: () => { now += 1000; return now },
    startupRecovery: false,
    drainOnStartup: false,
    log: quiet,
    emitEvent(type, data) { web?.broadcast({ type, data }) },
  })

  const unwatch = killOnAbort(signal, () => [browser?.proc])
  const report = { checks: [], shots: [] }

  try {
    await core.startupRecovery
    const { db } = core
    db.updateSettings({ onboardingCompleted: true })

    const wsDir = join(root, 'ws')
    mkdirSync(wsDir, { recursive: true })
    const project = db.createProject({
      name: 'WishRun Demo',
      displayName: 'WishRun Demo',
      mode: 'workspace',
      repoPath: wsDir,
      defaultBranch: 'main',
      ownerAgentId: 'agent-builder',
      autoDispatch: false,
    })
    const topic = db.createTopic({ projectId: project.id, title: '许愿台验收话题', autopilot: false })

    await core.createCard({
      caller: 'chief',
      kind: 'decision',
      projectId: project.id,
      topicId: topic.id,
      title: '首屏展示策略拍板',
      summary: '确认默认视图与提示密度，用于验证许愿台与待我拍板入口文案。',
      options: [
        { id: 'compact', label: '紧凑模式优先', pro: '同屏信息密度高', con: '留白较少', recommended: true },
        { id: 'relaxed', label: '舒展模式优先', pro: '阅读轻松', con: '需要更多滚动' },
      ],
    })
    const putAsideRes = await core.createCard({
      caller: 'chief',
      kind: 'decision',
      projectId: project.id,
      topicId: topic.id,
      title: '后续迭代规划备忘',
      summary: '暂搁卡片用于在待我拍板底栏展示入口文案。',
      options: [{ id: 'later', label: '下周评估' }],
    })
    await core.putAsideCard({ cardId: putAsideRes.card.id, offerId: putAsideRes.card.offerId, caller: 'user' })

    web = createStandaloneServer({ core, runtime })
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)

    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 2 })
    await page.send('Page.enable')
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('infinite-code:locale', 'zh')
      localStorage.setItem('infinite-code:palette', 'moon')
      window.pageErrors = []
      addEventListener('error', e => pageErrors.push(String(e.message)))
      addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
      window.streams = []
      window.EventSource = class extends EventSource {
        constructor(...args) { super(...args); streams.push(this) }
      }
      window.streamOpen = () => streams.length > 0 && streams.at(-1).readyState === EventSource.OPEN
    ` })

    const q = v => JSON.stringify(v)
    const evaluate = expr => page.evaluate(expr)
    const wait = expr => waitFor(() => evaluate(expr), 15000, expr)
    const dispatchShortcut = (key, code, { metaKey = true, shiftKey = false, altKey = false } = {}) =>
      evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ${q(key)}, code: ${q(code)}, metaKey: ${metaKey}, shiftKey: ${shiftKey}, altKey: ${altKey}, bubbles: true, cancelable: true }))`)

    const capture = async (name, extra = {}) => {
      await settleFrames(evaluate, 2)
      const m = await evaluate(`({
        locale: document.documentElement.lang,
        docOverflow: Math.round(document.documentElement.scrollWidth - window.innerWidth),
        errors: [...window.pageErrors],
      })`)
      assert.equal(m.errors.length, 0, `${name} pageErrors: ${JSON.stringify(m.errors)}`)
      assert.ok(m.docOverflow <= 1, `${name} horizontal overflow: ${JSON.stringify(m)}`)
      report.checks.push({ name, ...m, ...extra })
      if (!evidence) return
      mkdirSync(evidence, { recursive: true })
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
      report.shots.push(`${name}.png`)
    }

    const verifyLocaleSurfaces = async (lang, expect) => {
      // 1) ApprovalInbox popover
      await evaluate(`document.querySelector('[data-testid="approval-inbox-btn"]').click()`)
      await wait(`!!document.querySelector('[data-testid="approval-inbox-popover"]')`)
      await waitCssSettled(evaluate, '[data-testid="approval-inbox-popover"]', { label: `${lang} inbox` })
      const inbox = await evaluate(`(() => {
        const pop = document.querySelector('[data-testid="approval-inbox-popover"]')
        const btn = document.querySelector('[data-testid="approval-open-deck-btn"]')
        const foot = document.querySelector('[data-testid="approval-open-deck-put-aside"]')
        return {
          heading: pop?.querySelector('.ic-inbox-head strong')?.innerText?.trim() || '',
          openDeckText: btn?.innerText?.trim() || '',
          openDeckTitle: btn?.getAttribute('title') || '',
          openInDeckText: foot?.innerText?.trim() || '',
        }
      })()`)
      assert.equal(inbox.heading, expect.inboxHeading)
      assert.equal(inbox.openDeckText, expect.openDeck)
      assert.equal(inbox.openDeckTitle, expect.openDeckTitle)
      assert.equal(inbox.openInDeckText, expect.openInDeck)
      await capture(`${expect.shotPrefix}-01-approval-inbox`, inbox)

      // 2) Open Wish Desk stage from ApprovalInbox button
      await evaluate(`document.querySelector('[data-testid="approval-open-deck-btn"]').click()`)
      await wait(`!!document.querySelector('[data-testid="card-deck-stage"]') && !!document.querySelector('[data-testid="deck-active-card"]')`)
      await waitCssSettled(evaluate, '[data-testid="card-deck-stage"]', { label: `${lang} stage` })
      const stage = await evaluate(`(() => {
        const el = document.querySelector('[data-testid="card-deck-stage"]')
        const title = el?.querySelector('.ic-deck-title')?.innerText?.trim() || ''
        const tabAria = el?.querySelector('.ic-deck-tabs')?.getAttribute('aria-label') || ''
        const topbarText = el?.querySelector('.ic-deck-topbar')?.innerText || ''
        return {
          stageAria: el?.getAttribute('aria-label') || '',
          title,
          tabAria,
          topbarText,
        }
      })()`)
      assert.equal(stage.stageAria, expect.stageAria)
      assert.equal(stage.title, expect.stageTitle)
      assert.equal(stage.tabAria, expect.stageTitle)
      if (lang === 'en') {
        assert.doesNotMatch(stage.topbarText, /\p{Script=Han}/u, 'English Wish Desk topbar must have zero Chinese')
      }
      await capture(`${expect.shotPrefix}-02-wish-desk-stage`, stage)

      // Close Wish Desk
      await evaluate(`document.querySelector('[data-testid="deck-close-btn"]').click()`)
      await wait(`!document.querySelector('[data-testid="card-deck-stage"]')`)

      // 3) Command Palette (⌘K)
      await dispatchShortcut('k', 'KeyK', { metaKey: true })
      await wait(`!!document.querySelector('[data-testid="command-palette"]')`)
      await waitCssSettled(evaluate, '[data-testid="command-palette"]', { label: `${lang} cmd` })
      const palette = await evaluate(`(() => {
        const first = document.querySelector('[data-testid="command-palette"] .ic-cmd-item')
        return {
          label: first?.querySelector('.ic-nav-item-label')?.innerText?.trim() || '',
          sub: first?.querySelector('.ic-cmd-item-right .ic-hint')?.innerText?.trim() || '',
        }
      })()`)
      assert.equal(palette.label, expect.cmdLabel)
      assert.equal(palette.sub, expect.cmdSub)
      await capture(`${expect.shotPrefix}-03-command-palette`, palette)
      await dispatchShortcut('Escape', 'Escape', { metaKey: false })
      await wait(`!document.querySelector('[data-testid="command-palette"]')`)

      // 4) Shortcuts Dialog (⌘/)
      await dispatchShortcut('/', 'Slash', { metaKey: true })
      await wait(`!!document.querySelector('[data-testid="shortcuts-dialog"]')`)
      await waitCssSettled(evaluate, '[data-testid="shortcuts-dialog"]', { label: `${lang} shortcuts` })
      const shortcuts = await evaluate(`(() => {
        const dlg = document.querySelector('[data-testid="shortcuts-dialog"]')
        return {
          section: dlg?.querySelector('.ic-shortcuts-section-title')?.innerText?.trim() || '',
          toggle: dlg?.querySelector('[data-testid="shortcut-deck-toggle"] .ic-shortcut-label')?.innerText?.trim() || '',
          decide: dlg?.querySelector('[data-testid="shortcut-deck-decide"] .ic-shortcut-label')?.innerText?.trim() || '',
          sw: dlg?.querySelector('[data-testid="shortcut-deck-switch"] .ic-shortcut-label')?.innerText?.trim() || '',
        }
      })()`)
      assert.equal(shortcuts.section, expect.shortcutsSection)
      assert.equal(shortcuts.toggle, expect.shortcutToggle)
      assert.equal(shortcuts.decide, expect.shortcutDecide)
      assert.equal(shortcuts.sw, expect.shortcutSwitch)
      await capture(`${expect.shotPrefix}-04-shortcuts-dialog`, shortcuts)
      await dispatchShortcut('Escape', 'Escape', { metaKey: false })
      await wait(`!document.querySelector('[data-testid="shortcuts-dialog"]')`)
    }

    await page.send('Page.navigate', { url: `${base}/?theme=light&welcome=0&topic=${encodeURIComponent(topic.id)}` })
    await wait(`!!document.querySelector('[data-testid="approval-inbox-btn"].has-items') && streamOpen()`)

    await verifyLocaleSurfaces('zh', {
      shotPrefix: 'zh',
      inboxHeading: '待我拍板',
      openDeck: '许愿台',
      openDeckTitle: '打开居中许愿台（⌘⇧D）',
      openInDeck: '在许愿台中打开',
      stageAria: '决策与交付许愿台',
      stageTitle: '许愿台',
      cmdLabel: '打开决策与交付许愿台',
      cmdSub: '居中聚焦许愿台（Stack/List · ⌘⇧D）',
      shortcutsSection: '许愿台',
      shortcutToggle: '打开或关闭居中许愿台',
      shortcutDecide: '许愿台内一键拍板 / 选择第 1–4 项',
      shortcutSwitch: '许愿台内切换上一张 / 下一张卡',
    })

    // Switch locale to English and verify every surface again
    await evaluate(`document.querySelector('.ic-locale-toggle').click()`)
    await wait(`document.documentElement.lang === 'en'`)

    await verifyLocaleSurfaces('en', {
      shotPrefix: 'en',
      inboxHeading: 'My approvals',
      openDeck: 'Wish Desk',
      openDeckTitle: 'Open centered Wish Desk (⌘⇧D)',
      openInDeck: 'Open in Wish Desk',
      stageAria: 'Decision and Delivery Wish Desk',
      stageTitle: 'Wish Desk',
      cmdLabel: 'Open Decision & Delivery Wish Desk',
      cmdSub: 'Focused centered Wish Desk (Stack/List · ⌘⇧D)',
      shortcutsSection: 'Wish Desk',
      shortcutToggle: 'Open or close Wish Desk',
      shortcutDecide: 'Quick decide / pick option 1–4 in Wish Desk',
      shortcutSwitch: 'Previous / next card in Wish Desk',
    })

    if (evidence) {
      writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    await core.dispose()
    runtime.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
