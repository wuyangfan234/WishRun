// Shared dialog focus: focus moves in on open, Tab / Shift+Tab stay inside, Esc closes the new-card dialog
// (with the unsaved-content guard), focus returns to the trigger, and none of it fights the enter / exit
// presence animation (a closing dialog is inert, never refocused, and a reopen mid-exit starts over cleanly).
// Set IC_K197_EVIDENCE=1 to write screenshots + report.json to evidence/k197-pr21/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { reopenMidExit } from './helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K197_EVIDENCE === '1' && evidenceOut('k197-pr21')
const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
const LIB = new URL('../frontend/src/lib/dialog-focus.js', import.meta.url)
async function lib() {
  assert.ok(existsSync(LIB), 'frontend/src/lib/dialog-focus.js exists')
  return import(LIB.href)
}
const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet } }

function fakeEl(name, { focusable = true, hidden = false, inert = false, autofocus = false, disabled = false, children = [] } = {}) {
  const el = {
    name,
    tabIndex: focusable ? 0 : -1,
    hidden,
    inert,
    autofocus,
    disabled,
    children,
    getClientRects: () => (hidden ? [] : [1]),
    closest: sel => (inert && sel.includes('[inert]') ? el : null),
  }
  el.querySelectorAll = () => {
    const out = []
    const walk = n => {
      for (const c of n.children) {
        if (c.tabIndex !== -1 && !c.disabled) out.push(c)
        walk(c)
      }
    }
    walk(el)
    return out
  }
  el.querySelector = sel => {
    if (sel.startsWith('[data-autofocus]')) {
      const findAuto = n => {
        for (const c of n.children) {
          if (c.autofocus && !c.disabled) return c
          const hit = findAuto(c)
          if (hit) return hit
        }
        return null
      }
      return findAuto(el)
    }
    if (sel === '.ic-modal-body') return el.children.find(c => c.name === 'body') || null
    return null
  }
  return el
}

test('helpers: Tab wraps at both ends, explicit autofocus and first body field beat the header close button, only the topmost dialog reacts', async () => {
  const ui = await lib()
  const [a, b, c] = ['a', 'b', 'c'].map(n => ({ n }))
  assert.equal(ui.wrapFocusTarget([a, b, c], c, false), a, 'Tab on the last wraps to the first')
  assert.equal(ui.wrapFocusTarget([a, b, c], a, true), c, 'Shift+Tab on the first wraps to the last')
  assert.equal(ui.wrapFocusTarget([a, b, c], b, false), null, 'middle: browser default')
  assert.equal(ui.wrapFocusTarget([a, b, c], null, false), a, 'focus outside: pulled back to the first')
  assert.equal(ui.wrapFocusTarget([a, b, c], null, true), c, 'focus outside + Shift: pulled back to the last')
  assert.equal(ui.wrapFocusTarget([], null, false), 'container')

  const close = fakeEl('close')
  const select = fakeEl('select')
  const body = fakeEl('body', {
    focusable: false,
    children: [fakeEl('hidden', { hidden: true }), fakeEl('inert', { inert: true }), select],
  })
  const dialog = fakeEl('dialog', { focusable: false, children: [close, body] })
  assert.equal(ui.initialFocusTarget(dialog).name, 'select', 'first body field, not the header close button')
  assert.deepEqual(ui.focusableWithin(dialog).map(e => e.name), ['close', 'select'], 'hidden and inert fields are skipped')

  const autoField = fakeEl('explicit-auto', { autofocus: true })
  const autoDialog = fakeEl('dialog', {
    focusable: false,
    children: [close, fakeEl('body', { focusable: false, children: [select, autoField] })],
  })
  assert.equal(ui.initialFocusTarget(autoDialog).name, 'explicit-auto', '[data-autofocus]/[autofocus] beats first body field')

  const empty = fakeEl('dialog', { focusable: false, children: [] })
  assert.equal(ui.initialFocusTarget(empty), empty, 'nothing focusable: the container itself')

  const outer = {}
  const inner = {}
  const popOuter = ui.pushDialog(outer)
  const popInner = ui.pushDialog(inner)
  assert.equal(ui.isTopDialog(inner), true)
  assert.equal(ui.isTopDialog(outer), false, 'a nested picker handles keys before the dialog underneath')
  popOuter() // out of order is fine
  assert.equal(ui.isTopDialog(inner), true)
  popInner()
  assert.equal(ui.dialogDepth(), 0)
  assert.match(ui.FOCUSABLE_SELECTOR, /button:not\(\[disabled\]\)/)
  assert.match(ui.FOCUSABLE_SELECTOR, /\[tabindex\]:not\(\[tabindex="-1"\]\)/)
})

test('helpers: focus goes back only when it would be lost, never into an inert subtree, never after an outside click on a popover', async () => {
  const ui = await lib()
  const body = { name: 'body' }
  const inside = { name: 'inside' }
  const root = { contains: el => el === inside || el === root }
  const trigger = { isConnected: true, focus() {}, closest: () => null }
  const elsewhere = { name: 'elsewhere' }
  const base = { trigger, root, body }
  assert.equal(ui.shouldRestoreFocus({ ...base, active: body }), true, 'focus on <body>')
  assert.equal(ui.shouldRestoreFocus({ ...base, active: inside }), true, 'focus still inside the closing (inert) dialog')
  assert.equal(ui.shouldRestoreFocus({ ...base, active: null }), true)
  assert.equal(ui.shouldRestoreFocus({ ...base, active: elsewhere }), false, 'something else already took focus')
  assert.equal(ui.shouldRestoreFocus({ ...base, active: body, trigger: { ...trigger, isConnected: false } }), false, 'trigger gone')
  assert.equal(ui.shouldRestoreFocus({ ...base, active: body, trigger: { ...trigger, closest: () => ({}) } }), false, 'trigger inside an inert (closing) layer')
  assert.equal(ui.shouldRestoreFocus({ ...base, active: body, trigger: inside }), false, 'trigger inside the dialog itself')
  assert.equal(ui.shouldRestoreFocus({ ...base, active: body, trigger: body }), false)
  assert.equal(ui.shouldRestoreFocus({ ...base, active: body, trigger: null }), false)
  assert.equal(ui.shouldRestoreFocus({ ...base, active: body, modal: false, pointerOutside: true }), false, 'popover dismissed by a click elsewhere')
  assert.equal(ui.shouldRestoreFocus({ ...base, active: body, modal: false, pointerOutside: false }), true, 'popover closed with Esc')
  assert.equal(ui.shouldRestoreFocus({ ...base, active: body, modal: true, pointerOutside: true }), true, 'modal closed from its backdrop')
})

test('wiring: new-card, project, directory picker and approval inbox share useDialogFocus; Esc stays where it was owned', () => {
  const hook = read('frontend/src/components/useDialogFocus.js')
  assert.match(hook, /from '\.\.\/lib\/dialog-focus\.js'/)
  assert.match(hook, /if \(!open \|\| typeof document === 'undefined'\) return undefined/, 'keyed to open, not to the presence state')
  assert.match(hook, /root\.closest\('\[inert\]'\)/, 'never focuses into a closing (inert) dialog')
  assert.match(hook, /isTopDialog\(token\)/)
  assert.match(hook, /e\.isComposing/, 'IME composition never closes a dialog')
  assert.match(hook, /document\.addEventListener\('keydown', onKeyDown\)\n/, 'bubble phase: capture-phase Esc handlers stacked on top still win')
  assert.match(hook, /trigger\.focus\(/)
  assert.doesNotMatch(hook, /fontSize|font-size|color:/, 'focus only, no styling')

  const wiring = {
    'CreateTodoModal.jsx': /useDialogFocus\(dialogRef, \{ open, onEscape: \(\) => escapeRef\.current\?\.\(\) \}\)/,
    'ProjectModal.jsx': /useDialogFocus\(dialogRef, \{ open \}\)/,
    'DirectoryPickerModal.jsx': /useDialogFocus\(dialogRef, \{ open \}\)/,
    'ApprovalInbox.jsx': /useDialogFocus\(popoverRef, \{ open, trap: false, bodySelector: '\.ic-inbox-list' \}\)/,
  }
  for (const [file, re] of Object.entries(wiring)) {
    const src = read(`frontend/src/components/${file}`)
    assert.match(src, /^import useDialogFocus from '\.\/useDialogFocus\.js'$/m, file)
    assert.match(src, re, file)
    assert.match(src, /ref=\{(?:dialogRef|popoverRef)\}/, file)
    assert.match(src, /usePresence\(open, /, `${file}: the presence animation is untouched`)
  }
  // Esc handlers the project dialog, the picker and the inbox already had stay as they were
  assert.match(read('frontend/src/components/ProjectModal.jsx'), /if \(e\.key === 'Escape' && !e\.defaultPrevented && !saving\) \{/)
  assert.match(read('frontend/src/components/DirectoryPickerModal.jsx'), /window\.addEventListener\('keydown', onKey, true\)/)
  assert.match(read('frontend/src/components/ApprovalInbox.jsx'), /const onKey = e => \{ if \(e\.key === 'Escape'\) setOpen\(false\) \}/)
  assert.match(read('frontend/src/components/ApprovalInbox.jsx'), /tabIndex=\{-1\}/)
  const create = read('frontend/src/components/CreateTodoModal.jsx')
  assert.match(create, /escapeRef\.current = \(\) => \{\s*if \(saving\) return\s*if \(!isDirty\) \{ onClose\?\.\(\); return \}/, 'clean form closes on Esc at once')
  assert.match(create, /notify\?\.\(translate\('newCard\.unsavedCardPressEscAgain'\), 'info'\)/, 'unsaved form asks for a second Esc')
  assert.equal(zh['newCard.unsavedCardPressEscAgain'], '任务卡有未保存内容：再按一次 Esc 或点「取消」放弃编辑')
  assert.equal(en['newCard.unsavedCardPressEscAgain'], 'Unsaved card. Press Esc again or select Cancel to discard changes.')
})

renderTest('real render: focus in / Tab trap / Esc / focus back for the new-card dialog, the project dialog with its nested directory picker and the approval inbox, including the exit animation and a reopen mid-exit', {
  skip: !binary && !evidence && 'Chromium or Chrome not found', timeout: 120_000,
}, async signal => {
  const root = makeTempRoot('ic-dialog-focus-')
  let server = null
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), log: quiet,
    emitEvent: (type, data) => server?.broadcast?.({ type, data }),
  })
  server = createStandaloneServer({ core, log: quiet })
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    const sampleRepos = join(root, 'demo-repos')
    mkdirSync(join(sampleRepos, 'alpha-service', '.git'), { recursive: true })
    mkdirSync(join(sampleRepos, 'beta-web', '.git'), { recursive: true })
    const rpc = (name, input) => core.dispatchRpc(name, input)
    await rpc('save-settings', { onboardingCompleted: true })
    const project = (await rpc('add-project', { name: 'demo-app', displayName: 'Demo App', repoPath: sampleRepos, defaultBranch: 'main' })).project
    await rpc('create-todo', { projectId: project.id, title: 'Plain card', kind: 'research', spec: 'x' })
    const deploy = (await rpc('create-todo', { projectId: project.id, title: 'Release to staging', kind: 'deploy', spec: 'x' })).todo
    core.db.updateTodo(deploy.id, { gateOwner: 'human', deployApprovedAt: 0 })

    const { port } = await server.listen(0)
    const [debugPort] = await freePorts(1)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__pageErrors = []
        const origErr = console.error.bind(console)
        console.error = (...args) => { window.__pageErrors.push('console:' + args.map(String).join(' ')); origErr(...args) }
        window.addEventListener('error', e => window.__pageErrors.push('pageerror:' + String(e.message || e.error || '')))
        window.addEventListener('unhandledrejection', e => window.__pageErrors.push('rejection:' + String(e.reason || '')))
      })()`,
    })
    if (evidence) mkdirSync(evidence, { recursive: true })
    const snap = async name => {
      if (!evidence) return
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }
    const key = async (k, code, keyCode, modifiers = 0) => {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: keyCode, modifiers })
    }
    const esc = () => key('Escape', 'Escape', 27)
    const tab = (shift = false) => key('Tab', 'Tab', 9, shift ? 8 : 0)
    const activeId = () => evaluate("document.activeElement?.dataset?.testid || document.activeElement?.tagName || ''")
    const inside = sel => evaluate(`!!document.querySelector(${JSON.stringify(sel)})?.contains(document.activeElement)`)
    // Samples every frame while `sel` is mounted: was focus ever inside it while it was closing?
    const watchExit = sel => evaluate(`(() => {
      const log = window.__exitLog = { frames: 0, closingFrames: 0, focusInsideWhileClosing: 0, done: false }
      const tick = () => {
        const el = document.querySelector(${JSON.stringify(sel)})
        if (!el) { log.done = true; return }
        log.frames++
        if (el.dataset.presence === 'closing') {
          log.closingFrames++
          if (el.contains(document.activeElement)) log.focusInsideWhileClosing++
          if (!el.closest('[inert]')) log.notInert = true
        }
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
      return true
    })()`)

    const report = {
      browser: (await send('Browser.getVersion')).product,
      node: process.version,
      runs: [],
    }

    for (const [width, height, theme] of [[1440, 900, 'light'], [1024, 768, 'dark']]) {
      const where = `${width} ${theme}`
      const tag = `${width}-${theme}`
      const runLog = { viewport: `${width}x${height}`, theme }
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
      await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=${theme}&welcome=0` })
      await send('Page.bringToFront', {})
      await waitFor(() => evaluate("!!document.querySelector('.ic-shell[data-ic-ready=\"true\"]') && document.querySelectorAll('.ic-todo-card').length >= 2"), 'board')

      // ① new-card dialog: focus in (first body field), Tab / Shift+Tab trapped, Esc closes, focus back on the trigger
      await evaluate("document.querySelector('[data-testid=\"btn-board-new\"]').focus()")
      await evaluate("document.querySelector('[data-testid=\"btn-board-new\"]').click()")
      await waitFor(() => inside('.ic-modal.wide[role=dialog]'), `${where}: focus inside the new-card dialog`)
      assert.equal(await evaluate("document.activeElement.closest('.ic-modal-body') !== null"), true, `${where}: first body field, not the close button`)
      const newCardInitialTag = await evaluate("document.activeElement?.tagName || ''")
      await snap(`01-new-card-${tag}`)
      for (let i = 0; i < 30; i++) {
        await tab()
        assert.equal(await inside('.ic-modal.wide'), true, `${where}: Tab #${i + 1} stays inside`)
      }
      for (let i = 0; i < 4; i++) {
        await tab(true)
        assert.equal(await inside('.ic-modal.wide'), true, `${where}: Shift+Tab #${i + 1} stays inside`)
      }
      await evaluate("document.querySelector('.ic-modal.wide .ic-modal-body select, .ic-modal.wide .ic-modal-body input')?.focus()")
      await watchExit('.ic-modal.wide')
      await esc()
      await waitFor(() => evaluate("!document.querySelector('.ic-modal.wide')"), `${where}: Esc closes the clean dialog`)
      let exit = await evaluate('window.__exitLog')
      assert.ok(exit.closingFrames > 0, `${where}: the dialog played its exit ${JSON.stringify(exit)}`)
      assert.equal(exit.focusInsideWhileClosing, 0, `${where}: focus never inside the dialog during its exit ${JSON.stringify(exit)}`)
      assert.equal(exit.notInert, undefined, `${where}: the closing dialog is inert ${JSON.stringify(exit)}`)
      assert.equal(await activeId(), 'btn-board-new', `${where}: focus back on the trigger`)
      runLog.newCard = { initialTag: newCardInitialTag, exit, restoredTo: 'btn-board-new' }

      // ② reopen mid-exit: Esc, then the trigger again while closing → a clean open dialog with focus inside
      await evaluate("document.querySelector('[data-testid=\"btn-board-new\"]').click()")
      await waitFor(() => inside('.ic-modal.wide'), `${where}: reopened`)
      const reopenRes = await reopenMidExit(evaluate, {
        selector: '.ic-modal.wide',
        triggerClose: esc,
        reopenExpr: "document.querySelector('[data-testid=\"btn-board-new\"]').click()",
      })
      assert.equal(reopenRes.sawClosing, true, `${where}: caught new-card dialog mid-exit`)
      await waitFor(() => evaluate("document.querySelector('.ic-modal.wide')?.dataset?.presence === 'open'"), `${where}: open again mid-exit`)
      await waitFor(() => inside('.ic-modal.wide'), `${where}: focus inside after a reopen mid-exit`)
      for (let i = 0; i < 12; i++) {
        await tab()
        assert.equal(await inside('.ic-modal.wide'), true, `${where}: Tab #${i + 1} trapped after a reopen mid-exit`)
      }
      runLog.reopenMidExit = { presence: 'open', focusInside: true, tabTrapped: true }

      // ③ unsaved form: the first Esc only warns, the second closes; focus back on the trigger
      await evaluate(`(() => { const i = document.querySelector('.ic-modal.wide input.ic-input'); i.focus(); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'draft'); i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await esc()
      await waitFor(
        () => evaluate("document.body.innerText.includes(" + JSON.stringify(zh['newCard.unsavedCardPressEscAgain']) + ")"),
        `${where}: first Esc shows unsaved-card Esc warning toast`,
      )
      assert.equal(await evaluate("document.querySelector('.ic-modal.wide')?.dataset?.presence"), 'open', `${where}: unsaved form survives the first Esc`)
      assert.equal(await inside('.ic-modal.wide'), true, `${where}: focus stays in the unsaved form`)
      const warnToast = true
      await snap(`02-new-card-unsaved-warn-${tag}`)
      await esc()
      await waitFor(() => evaluate("!document.querySelector('.ic-modal.wide')"), `${where}: second Esc closes the unsaved form`)
      assert.equal(await activeId(), 'btn-board-new', `${where}: focus back on the trigger after the unsaved close`)
      runLog.unsavedEscGuard = { firstEscKeptOpen: true, warnToastVisible: warnToast, secondEscClosed: true, restoredTo: 'btn-board-new' }

      // ④ project dialog (edit) + nested directory picker: Tab stays in the top layer, Esc closes one layer,
      //    focus goes back to the browse button and then to the sidebar edit button
      const editBtn = `[...document.querySelectorAll('#sidebar-projects [role="button"] .ic-hover-action')].find(b => b.closest('[role="button"]').textContent.includes('Demo App'))`
      await evaluate(`${editBtn}.focus()`)
      await evaluate(`${editBtn}.click()`)
      await waitFor(() => inside('.ic-modal[role=dialog]'), `${where}: focus inside the project dialog`)
      await snap(`03-project-modal-${tag}`)
      for (let i = 0; i < 40; i++) {
        await tab()
        assert.equal(await inside('.ic-modal[role=dialog]'), true, `${where}: Tab #${i + 1} stays in the project dialog`)
      }
      await evaluate("document.querySelector('.ic-modal .ic-input-row button.ic-btn').focus()")
      const browse = await evaluate("(() => { const b = document.querySelector('.ic-modal .ic-input-row button.ic-btn'); b.dataset.focusProbe = 'browse'; b.click(); return true })()")
      assert.equal(browse, true)
      await waitFor(() => inside('[data-testid="directory-picker-modal"]'), `${where}: focus inside the directory picker`)
      await waitFor(() => evaluate("document.querySelectorAll('[data-testid=\"directory-picker-modal\"] .ic-dir-row').length >= 2"), `${where}: directory picker listed synthetic repos`)
      await snap(`04-directory-picker-nested-${tag}`)
      for (let i = 0; i < 25; i++) {
        await tab()
        assert.equal(await inside('[data-testid="directory-picker-modal"]'), true, `${where}: Tab #${i + 1} stays in the picker, not the dialog underneath`)
      }
      for (let i = 0; i < 3; i++) {
        await tab(true)
        assert.equal(await inside('[data-testid="directory-picker-modal"]'), true, `${where}: Shift+Tab #${i + 1} stays in the picker`)
      }
      await watchExit('[data-testid="directory-picker-modal"]')
      await esc()
      await waitFor(() => evaluate("!document.querySelector('[data-testid=\"directory-picker-modal\"]')"), `${where}: Esc closes the picker`)
      exit = await evaluate('window.__exitLog')
      assert.ok(exit.closingFrames > 0, `${where}: the picker played its exit ${JSON.stringify(exit)}`)
      assert.equal(exit.focusInsideWhileClosing, 0, `${where}: focus never inside the picker during its exit ${JSON.stringify(exit)}`)
      assert.equal(exit.notInert, undefined, `${where}: the closing picker is inert ${JSON.stringify(exit)}`)
      assert.equal(await evaluate("document.activeElement?.dataset?.focusProbe || ''"), 'browse', `${where}: focus back on the browse button`)
      assert.equal(await evaluate("!!document.querySelector('.ic-modal[role=dialog]')"), true, `${where}: the project dialog stays open`)
      for (let i = 0; i < 40; i++) {
        await tab()
        assert.equal(await inside('.ic-modal[role=dialog]'), true, `${where}: Tab #${i + 1} trapped in the project dialog again`)
      }
      await esc()
      await waitFor(() => evaluate("!document.querySelector('.ic-modal')"), `${where}: Esc closes the project dialog`)
      assert.equal(await evaluate(`document.activeElement === ${editBtn}`), true, `${where}: focus back on the sidebar edit button`)
      runLog.projectAndPicker = { pickerExit: exit, restoredToBrowse: true, projectStayedOpen: true, restoredToEditBtn: true }

      // ⑤ approval inbox (non-modal): focus to the first item; Esc returns it to the button; a click elsewhere does not; Tab is not trapped
      await evaluate("document.querySelector('[data-testid=\"approval-inbox-btn\"]').focus()")
      await evaluate("document.querySelector('[data-testid=\"approval-inbox-btn\"]').click()")
      await waitFor(() => inside('[data-testid="approval-inbox-popover"]'), `${where}: focus inside the inbox`)
      const firstInboxItem = await activeId()
      assert.match(firstInboxItem, /^approval-item-/, `${where}: first pending item focused`)
      await snap(`05-approval-inbox-${tag}`)
      await watchExit('[data-testid="approval-inbox-popover"]')
      await esc()
      await waitFor(() => evaluate("!document.querySelector('[data-testid=\"approval-inbox-popover\"]')"), `${where}: inbox closed`)
      const inboxExit = await evaluate('window.__exitLog')
      assert.ok(inboxExit.closingFrames > 0, `${where}: inbox played its exit ${JSON.stringify(inboxExit)}`)
      assert.equal(inboxExit.focusInsideWhileClosing, 0, `${where}: focus never inside inbox during exit ${JSON.stringify(inboxExit)}`)
      assert.equal(inboxExit.notInert, undefined, `${where}: closing inbox is inert ${JSON.stringify(inboxExit)}`)
      assert.equal(await activeId(), 'approval-inbox-btn', `${where}: focus back on the inbox button`)

      // Non-modal: outside click does not steal focus back
      await evaluate("document.querySelector('[data-testid=\"approval-inbox-btn\"]').click()")
      await waitFor(() => inside('[data-testid="approval-inbox-popover"]'), `${where}: inbox again`)
      const spot = await evaluate("(() => { const r = document.querySelector('.ic-kanban-col-head .ic-kanban-col-title-text').getBoundingClientRect(); return { x: r.left + 4, y: r.top + r.height / 2 } })()")
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: spot.x, y: spot.y, button: 'left', clickCount: 1 })
      await waitFor(() => evaluate("!document.querySelector('[data-testid=\"approval-inbox-popover\"]')"), `${where}: outside click closes the inbox`)
      assert.notEqual(await activeId(), 'approval-inbox-btn', `${where}: an outside click keeps the focus it chose`)

      // Non-modal: Tab is not trapped inside the popover
      await evaluate("document.querySelector('[data-testid=\"approval-inbox-btn\"]').focus()")
      await evaluate("document.querySelector('[data-testid=\"approval-inbox-btn\"]').click()")
      await waitFor(() => inside('[data-testid="approval-inbox-popover"]'), `${where}: inbox third open for non-modal Tab check`)
      await tab()
      assert.equal(await inside('[data-testid="approval-inbox-popover"]'), false, `${where}: non-modal inbox does not trap Tab`)
      await esc()
      await waitFor(() => evaluate("!document.querySelector('[data-testid=\"approval-inbox-popover\"]')"), `${where}: inbox closed after Tab check`)

      const docOverflowX = await evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
      assert.ok(docOverflowX <= 1, `${where}: no horizontal overflow (${docOverflowX})`)
      runLog.approvalInbox = { firstItem: firstInboxItem, exit: inboxExit, escRestoredToBtn: true, outsideClickKeptTarget: true, tabNotTrapped: true }
      runLog.docOverflowX = docOverflowX
      report.runs.push(runLog)
    }
    const pageErrors = await evaluate('window.__pageErrors || []')
    assert.deepEqual(pageErrors, [])
    report.pageErrors = pageErrors
    if (evidence) writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    try { await server?.close?.() } catch {}
    try { core.dispose() } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    removeTempRoot(root)
  }
})
