// @tier render @area cards projects
// IC_K267_EVIDENCE=1 node --test test/k267-universal-ui-render.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createOrchestrator, gitExec } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K267_EVIDENCE === '1' && evidenceOut('k267-ui')
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function makeSyntheticPng(width, height, variant = 'before') {
  const crc32 = buf => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const tag = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
    return Buffer.concat([len, tag, data, crc])
  }
  const stride = 1 + width * 4
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const row = y * stride
    for (let x = 0; x < width; x += 1) {
      let r = 242, g = 244, b = 247
      if (variant === 'before') {
        if (y < 38) { r = 214; g = 220; b = 229 }
        else if (x > 28 && x < width - 28 && y > 62 && y < height - 28) {
          r = 250; g = 251; b = 253
          if (x > 48 && x < width - 70 && y % 28 >= 9 && y % 28 <= 17) { r = 130; g = 140; b = 154 }
        }
      } else if (variant === 'after') {
        r = 234; g = 246; b = 241
        if (y < 38) { r = 20; g = 118; b = 98 }
        else if (x > 30 && x < width / 2 - 10 && y > 60 && y < height - 28) { r = 252; g = 253; b = 255 }
        else if (x > width / 2 + 10 && x < width - 30 && y > 60 && y < height - 28) {
          r = 248; g = 255; b = 252
          if (y < 92 || (x > width / 2 + 36 && x < width - 62 && y > 120 && y < 164)) { r = 38; g = 145; b = 116 }
        }
      } else if (variant === 'flow-alt') {
        r = 250; g = 247; b = 239
        const boxes = y > 70 && y < 174 && ((x > 30 && x < 150) || (x > 190 && x < 310) || (x > 350 && x < width - 30))
        const arrows = y > 117 && y < 125 && ((x >= 150 && x <= 190) || (x >= 310 && x <= 350))
        if (boxes) { r = 238; g = 221; b = 184 }
        else if (arrows) { r = 143; g = 104; b = 48 }
      } else {
        r = 246; g = 247; b = 252
        const boxes = y > 70 && y < 174 && ((x > 30 && x < 150) || (x > 190 && x < 310) || (x > 350 && x < width - 30))
        const arrows = y > 117 && y < 125 && ((x >= 150 && x <= 190) || (x >= 310 && x <= 350))
        if (boxes) { r = 210; g = 230; b = 248 }
        else if (arrows) { r = 52; g = 88; b = 152 }
      }
      const p = row + 1 + x * 4
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b; raw[p + 3] = 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function initTempRepo(root) {
  const repoDir = join(root, 'repo')
  mkdirSync(join(repoDir, 'assets'), { recursive: true })
  await gitExec(['init', '-b', 'main'], { cwd: repoDir })
  await gitExec(['config', 'user.email', 'ci@example.local'], { cwd: repoDir })
  await gitExec(['config', 'user.name', 'Test CI'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'index.mjs'), 'export const ready = true\n')
  for (const [name, variant] of [
    ['decision-before.png', 'before'], ['decision-after.png', 'after'], ['decision-flow.png', 'flow'],
    ['plan-before.png', 'before'], ['plan-after.png', 'after'], ['plan-flow.png', 'flow'], ['plan-tradeoff.png', 'flow-alt'],
    ['note-flow.png', 'flow'], ['delivery-before.png', 'before'], ['delivery-after.png', 'after'],
  ]) writeFileSync(join(repoDir, 'assets', name), makeSyntheticPng(500, 250, variant))
  await gitExec(['add', '-A'], { cwd: repoDir })
  await gitExec(['commit', '-m', 'visual fixtures'], { cwd: repoDir })
  const headSha = (await gitExec(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()
  return { repoDir, headSha }
}

renderTest('#267 真渲染：decision/plan 通用证据、交互对比、项目 UI 确认开关与 delivery/note 事实边界', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome',
  timeout: 140000,
}, async signal => {
  const [debugPort] = await freePorts(1)
  const root = makeTempRoot('ic-k267-render-')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  let now = Date.UTC(2026, 11, 20, 5, 0, 0)
  let web, browser, page
  const listeners = new Set()
  const runtime = createSessionRuntime({
    dataDir,
    log: quiet,
    emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
    adapter: {
      onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      async createSession({ sessionId }) { return { sessionId } },
      async prompt() { return { finishReason: 'stop' } },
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
  const report = { scenarios: [], shots: [], interactions: [] }

  try {
    await core.startupRecovery
    const { db } = core
    db.updateSettings({ onboardingCompleted: true })
    const { repoDir, headSha } = await initTempRepo(root)
    const project = db.createProject({
      id: 'atlas', name: 'atlas', displayName: 'Atlas', mode: 'repo', repoPath: repoDir,
      defaultBranch: 'main', testCommand: 'npm test', autoDispatch: false,
    })
    assert.equal(project.requireUiConfirm, false)
    const topic = db.createTopic({ projectId: project.id, title: '通用视觉证据验收', autopilot: false })
    const planTodo = db.createTodo({ projectId: project.id, topicId: topic.id, title: '方案卡流程', kind: 'code' })
    const deliveryTodo = db.createTodo({ projectId: project.id, topicId: topic.id, title: '交付事实边界', kind: 'code' })
    db.updateTodo(deliveryTodo.id, {
      phase: 'review', baseSha: headSha, reviewSha: headSha, worktreePath: repoDir,
      testGate: { executed: true, exitCode: 0, durationMs: 1200, headSha, summary: 'ok', failureCount: 0, failures: [] },
      review: { verdict: 'APPROVED', headSha, reviewerAgentId: 'agent-reviewer', reviewedAt: now, summary: 'ok', stale: false },
      diffs: [], diffStat: { files: 0, additions: 0, deletions: 0 },
    })
    const image = (path, label) => ({ kind: 'repo_image', projectId: project.id, path: `assets/${path}`, label })
    const longBody = '### 拍板背景\n- 统一所有卡片的视觉证据入口\n- 保留宿主事实的权威边界\n- 支持对比、放大和折叠\n### 验收口径\n- 中文与英文\n- 亮色与暗色\n- 桌面与移动端'
    const created = {}
    created.baseline = (await core.createCard({
      caller: 'chief', kind: 'decision', projectId: project.id, topicId: topic.id,
      title: '旧式纯文字决策卡', summary: '没有视觉证据的拍板前对照。', body: longBody,
      options: [{ id: 'ok', label: '继续' }],
    })).card
    created.decision = (await core.createCard({
      caller: 'chief', kind: 'decision', projectId: project.id, topicId: topic.id,
      title: '路由与验证范围拍板', summary: '多题取舍与 before/after、流程图同屏展示。', body: longBody,
      evidence: [image('decision-before.png', '旧路由'), image('decision-after.png', '新路由'), image('decision-flow.png', '通用证据流')],
      questions: [
        { id: 'route', prompt: '采用哪种证据配对方式？', recommendation: '跨卡片证据与宿主事实统一去重后配对', options: [
          { id: 'unified', label: '统一收集后自动配对', pro: '四类卡一致', con: '需保持去重', recommended: true },
          { id: 'split', label: '各来源独立展示', pro: '实现直接', con: 'before/after 可能分离' },
        ] },
        { id: 'matrix', prompt: '本轮覆盖哪些场景？', multiSelect: true, options: [
          { id: 'themes', label: '亮暗主题', recommended: true }, { id: 'locales', label: '中英双语' }, { id: 'mobile', label: '390px 移动端' },
        ] },
      ],
    })).card
    created.plan = (await core.createCard({
      caller: 'chief', kind: 'plan', todoId: planTodo.id,
      title: '通用视觉化实施方案', summary: '流程图与对照图先于长正文展示。', body: longBody,
      evidence: [image('plan-before.png', '原方案'), image('plan-after.png', '新方案'), image('plan-flow.png', '实施流程'), image('plan-tradeoff.png', '取舍对照')],
      actions: [{ id: 'confirm_plan', label: '确认方案' }, { id: 'request_changes', label: '退回修改' }],
    })).card
    created.note = (await core.createCard({
      caller: 'chief', kind: 'note', todoId: deliveryTodo.id,
      title: '交付摘要与宿主事实', evidence: [image('note-flow.png', '交付流程')], actions: [{ id: 'acknowledge', label: '知道了' }],
    })).card
    created.delivery = (await core.createCard({
      caller: 'chief', kind: 'delivery', todoId: deliveryTodo.id,
      title: '交付验收与权威事实', evidence: [{
        kind: 'before_after', label: '交付画面对照',
        before: image('delivery-before.png', '改前'), after: image('delivery-after.png', '改后'),
      }], actions: [{ id: 'acknowledge', label: '确认交付' }],
    })).card

    web = createStandaloneServer({ core, runtime, log: quiet })
    const { port } = await web.listen(0)
    const base = `http://127.0.0.1:${port}`
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    await page.send('Page.enable')
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      if (!localStorage.getItem('infinite-code:locale')) localStorage.setItem('infinite-code:locale', 'zh');
      localStorage.setItem('infinite-code:palette', 'moon');
      window.pageErrors = [];
      addEventListener('error', e => window.pageErrors.push(String(e.message || e)));
      addEventListener('unhandledrejection', e => window.pageErrors.push(String(e.reason?.message || e.reason || 'rejection')));
    ` })
    const { send, evaluate } = page
    const wait = (expr, ms = 15000) => waitFor(() => evaluate(expr), ms, expr)
    const setViewport = async (width, height, mobile = false) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile })
      await settleFrames(evaluate, 2)
    }
    const load = async ({ cardId = '', theme = 'light', lang = 'zh' } = {}) => {
      await evaluate(`localStorage.setItem('infinite-code:locale', ${JSON.stringify(lang)}); true`).catch(() => {})
      const qs = new URLSearchParams({ theme, welcome: '0', ...(cardId ? { card: cardId } : {}) })
      await send('Page.navigate', { url: `${base}/?${qs}` })
      await wait(`document.documentElement.dataset.theme === ${JSON.stringify(theme)} && document.documentElement.lang.startsWith(${JSON.stringify(lang)}) && !!document.querySelector('.ic-shell[data-ic-ready="true"]')`)
      if (cardId) {
        await wait(`document.querySelector('[data-testid="deck-active-card"]')?.dataset.cardId === ${JSON.stringify(cardId)}`)
        await waitCssSettled(evaluate, '[data-testid="deck-active-card"]')
      }
      await settleFrames(evaluate, 3)
    }
    const capture = async (fileName, label) => {
      await settleFrames(evaluate, 3)
      const metrics = await evaluate(`(() => ({
        width: innerWidth,
        height: innerHeight,
        theme: document.documentElement.dataset.theme || '',
        lang: document.documentElement.lang || '',
        docOverflow: Math.max(0, Math.round(document.documentElement.scrollWidth - innerWidth)),
        iframes: document.querySelectorAll('iframe').length,
        errors: [...(window.pageErrors || [])],
        evidenceTop: document.querySelector('[data-testid="deck-evidence-section"]')?.getBoundingClientRect().top ?? null,
        bodyTop: document.querySelector('[data-testid="deck-card-body"]')?.getBoundingClientRect().top ?? null,
        bodyCollapsed: document.querySelector('[data-testid="deck-card-body"]')?.dataset.collapsed ?? null,
        images: [...document.querySelectorAll('[data-testid="deck-evidence-section"] img')].map(img => ({ complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight })),
      }))()`)
      assert.equal(metrics.errors.length, 0, `${fileName}: ${JSON.stringify(metrics.errors)}`)
      assert.equal(metrics.iframes, 0, fileName)
      assert.ok(metrics.docOverflow <= 1, `${fileName}: overflow ${metrics.docOverflow}`)
      assert.ok(metrics.images.every(img => img.complete && img.naturalWidth > 0 && img.naturalHeight > 0), `${fileName}: broken evidence image`)
      report.scenarios.push({ fileName, label, ...metrics })
      if (evidence) {
        mkdirSync(evidence, { recursive: true })
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(evidence, fileName), Buffer.from(data, 'base64'))
        report.shots.push(fileName)
      }
      return metrics
    }
    const setValue = async (selector, value) => {
      await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`)
    }

    await setViewport(1440, 900)
    await load({ cardId: created.baseline.id })
    await capture('01-before-decision-zh-light.png', 'Before: text-only decision card')
    await load({ cardId: created.decision.id })
    await wait(`document.querySelector('[data-testid="deck-evidence-pairs-badge"]')?.textContent.includes('1') && document.querySelector('[data-testid="deck-standalone-images"]')?.dataset.layout === 'single'`)
    const decision = await capture('01-after-decision-zh-light.png', 'After: decision comparison and flowchart first')
    assert.ok(decision.evidenceTop < decision.bodyTop && decision.evidenceTop < decision.height)
    assert.equal(decision.bodyCollapsed, 'true')
    assert.equal(await evaluate(`!!document.querySelector('[data-testid="deck-facts-bar"]')`), false)
    assert.equal(await evaluate(`document.querySelectorAll('[data-testid^="deck-opt-"][data-selected="true"]').length`), 0)

    await evaluate(`document.querySelector('[data-testid="compare-mode-slider"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="compare-slider-input"]')`)
    await evaluate(`(() => { const el = document.querySelector('[data-testid="compare-slider-input"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '35'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
    await wait(`document.querySelector('[data-testid="compare-slider-clip"]')?.style.clipPath.includes('65%')`)
    await capture('04-interaction-slider-zh-light.png', 'Curtain slider at 35 percent')
    report.interactions.push('side-by-side -> slider -> 35%')
    await evaluate(`document.querySelector('[data-testid="compare-mode-toggle"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="compare-toggle-img-after"]')`)
    await evaluate(`document.querySelector('[data-testid="compare-toggle-before"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="compare-toggle-img-before"]')`)
    await evaluate(`document.querySelector('[data-testid="compare-toggle-img-before"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="image-lightbox"]')`)
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); true`)
    await wait(`!document.querySelector('[data-testid="image-lightbox"]')`)
    report.interactions.push('slider -> before/after toggle -> zoom -> close')
    await evaluate(`document.querySelector('[data-testid="deck-body-toggle"]').click(); true`)
    await wait(`document.querySelector('[data-testid="deck-card-body"]')?.dataset.collapsed === 'false'`)
    await evaluate(`document.querySelector('[data-testid="deck-body-toggle"]').click(); true`)
    await wait(`document.querySelector('[data-testid="deck-card-body"]')?.dataset.collapsed === 'true'`)
    report.interactions.push('body collapsed -> expanded -> collapsed')

    await load({ cardId: created.baseline.id, lang: 'en' })
    await capture('02-before-decision-en-light.png', 'Before: English text-only decision')
    await load({ cardId: created.decision.id, lang: 'en' })
    assert.equal(await evaluate(`document.querySelector('[data-testid="compare-before-badge-ba-fact-0"]')?.textContent`), 'Before')
    await capture('02-after-decision-en-light.png', 'After: English decision evidence')
    await load({ cardId: created.baseline.id, theme: 'dark' })
    await capture('03-before-decision-zh-dark.png', 'Before: dark text-only decision')
    await load({ cardId: created.decision.id, theme: 'dark' })
    await capture('03-after-decision-zh-dark.png', 'After: dark decision evidence')

    await load({ cardId: created.plan.id })
    await wait(`document.querySelector('[data-testid="deck-standalone-images"]')?.dataset.layout === 'double'`)
    assert.equal(await evaluate(`document.querySelectorAll('[data-testid="deck-standalone-images"] figure').length`), 2)
    assert.equal(await evaluate(`!!document.querySelector('[data-testid="deck-facts-bar"]')`), false)
    await capture('05-after-plan-double-zh-light.png', 'Plan comparison plus two standalone diagrams')
    await setViewport(390, 844, true)
    await load({ cardId: created.plan.id })
    assert.equal(await evaluate(`document.querySelector('[data-testid="deck-standalone-images"]')?.dataset.layout`), 'double')
    await capture('06-after-plan-mobile-390-zh-light.png', 'Mobile plan evidence without horizontal overflow')

    await setViewport(1440, 900)
    for (const kind of ['note', 'delivery']) {
      await load({ cardId: created[kind].id })
      await wait(`!!document.querySelector('[data-testid="deck-facts-bar"]')`)
      assert.equal(await evaluate(`document.querySelector('[data-testid="deck-fact-gate"]')?.dataset.gateStatus`), 'passed')
    }
    report.interactions.push('decision/plan hide host facts; note/delivery show host facts')

    await load({})
    await evaluate(`document.querySelector('.ic-sb-foot [aria-label="设置"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="settings-tab-projects"]')`)
    await evaluate(`document.querySelector('[data-testid="settings-tab-projects"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="btn-edit-project-atlas"]')`)
    await evaluate(`document.querySelector('[data-testid="btn-edit-project-atlas"]').click(); true`)
    const settingsSwitch = '[data-testid="switch-project-requireUiConfirm-atlas"]'
    await wait(`document.querySelector('${settingsSwitch}')?.getAttribute('aria-checked') === 'false'`)
    await evaluate(`document.querySelector('${settingsSwitch}').click(); true`)
    await wait(`document.querySelector('${settingsSwitch}')?.getAttribute('aria-checked') === 'true'`)
    await waitFor(async () => db.getProject(project.id).requireUiConfirm === true, 'settings switch persists true')
    await capture('07-after-settings-require-ui-confirm-zh-light.png', 'Project settings opt-in switch enabled')

    await evaluate(`document.querySelector('.ic-sb-foot [aria-label="工作台"]').click(); true`)
    await wait(`!!document.querySelector('#sidebar-projects .ic-hover-action')`)
    await evaluate(`document.querySelector('#sidebar-projects .ic-hover-action').click(); true`)
    const modalSwitch = '[data-testid="project-require-ui-confirm"]'
    await wait(`document.querySelector('${modalSwitch}')?.checked === true`)
    assert.match(await evaluate(`document.querySelector('[data-testid="project-require-ui-confirm-hint"]').textContent`), /默认关闭.*非 UI 改动不受影响/)
    await evaluate(`document.querySelector('${modalSwitch}').scrollIntoView({ block: 'center' }); true`)
    await settleFrames(evaluate, 3)
    await capture('08-after-project-modal-require-ui-confirm-zh-light.png', 'Project edit modal reflects enabled policy')
    const beforeUpdate = db.getProject(project.id)
    await evaluate(`document.querySelector('${modalSwitch}').click(); true`)
    await wait(`document.querySelector('${modalSwitch}')?.checked === false`)
    await evaluate(`document.querySelector('[data-testid="project-submit"]').click(); true`)
    await wait(`!document.querySelector('${modalSwitch}')`)
    const afterUpdate = db.getProject(project.id)
    assert.equal(afterUpdate.requireUiConfirm, false)
    assert.equal(afterUpdate.autoDispatch, beforeUpdate.autoDispatch)
    assert.equal(afterUpdate.autoMergeAfterReview, beforeUpdate.autoMergeAfterReview)
    assert.equal(afterUpdate.requireHumanForDeploy, beforeUpdate.requireHumanForDeploy)

    await evaluate(`document.querySelector('.ic-sb-foot [aria-label="设置"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="settings-tab-projects"]')`)
    await evaluate(`document.querySelector('[data-testid="settings-tab-projects"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="settings-add-project"]')`)
    await evaluate(`document.querySelector('[data-testid="settings-add-project"]').click(); true`)
    await wait(`document.querySelector('${modalSwitch}')?.checked === false`)
    await evaluate(`document.querySelector('[data-testid="source-workspace"]').click(); true`)
    await setValue('[data-testid="project-name-input"]', 'visual-workspace')
    await evaluate(`document.querySelector('${modalSwitch}').click(); true`)
    await wait(`document.querySelector('${modalSwitch}')?.checked === true`)
    await evaluate(`document.querySelector('[data-testid="project-submit"]').click(); true`)
    await wait(`!document.querySelector('${modalSwitch}')`)
    const newProject = db.listProjects().find(p => p.name === 'visual-workspace')
    assert.equal(newProject?.requireUiConfirm, true)
    assert.equal(newProject?.autoDispatch, true)
    report.interactions.push('settings toggle on; edit modal off; create modal on; other project flags unchanged')

    await load({ lang: 'en' })
    await evaluate(`document.querySelector('.ic-sb-foot [aria-label="Settings"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="settings-tab-projects"]')`)
    await evaluate(`document.querySelector('[data-testid="settings-tab-projects"]').click(); true`)
    await wait(`!!document.querySelector('[data-testid="btn-edit-project-atlas"]')`)
    await evaluate(`document.querySelector('[data-testid="btn-edit-project-atlas"]').click(); true`)
    await wait(`document.querySelector('${settingsSwitch}')?.getAttribute('aria-checked') === 'false'`)
    assert.match(await evaluate(`document.querySelector('${settingsSwitch}').closest('.ic-project-switch').textContent`), /Off by default.*non-UI changes are unaffected/)
    await capture('09-after-settings-require-ui-confirm-en-light.png', 'English project switch and policy description')

    if (evidence) {
      await setViewport(1280, 720)
      const flowHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
        *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}body{margin:0;padding:36px 42px;background:#f6f8f5;color:#1d2824}h1{margin:0 0 8px;font-size:25px}.sub{color:#56655f;margin:0 0 28px}.flow{display:grid;grid-template-columns:repeat(4,1fr);gap:26px}.node{position:relative;background:#fff;border:1.5px solid #cbd7d1;border-radius:15px;padding:18px;min-height:170px}.node:not(:last-child):after{content:'→';position:absolute;right:-23px;top:66px;color:#258068;font-size:24px;font-weight:700}.step{font-size:11px;color:#258068;font-weight:700;letter-spacing:.06em}.title{font-size:17px;font-weight:700;margin:10px 0}.desc{font-size:13px;line-height:1.6;color:#45554f}.states{margin-top:28px;display:grid;grid-template-columns:1fr 1fr;gap:18px}.state{background:#fff;border:1.5px solid #cbd7d1;border-radius:15px;padding:18px}.state h2{font-size:16px;margin:0 0 12px}.chain{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px}.pill{padding:7px 10px;border-radius:9px;background:#edf5f1;border:1px solid #c5ded3}.arrow{color:#258068;font-weight:700}.policy{margin-top:20px;padding:15px 18px;border-radius:13px;background:#eef8f3;border:1.5px solid #79b39d;font-size:13px;line-height:1.55}
      </style></head><body><h1>WishRun #267 通用视觉证据与项目级 UI 确认交互流程</h1><p class="sub">四类卡统一证据消费；宿主事实与 UI 确认策略保持明确边界</p><div class="flow">
        <div class="node"><div class="step">01 · COLLECT</div><div class="title">统一收集与去重</div><div class="desc">card.evidence[] 与 facts.evidence.images 汇入同一候选集；显式 before_after 保持优先。</div></div>
        <div class="node"><div class="step">02 · PAIR</div><div class="title">跨来源自动配对</div><div class="desc">before/after 组成对比卡；流程图与未配对图片进入单图、双图或网格布局。</div></div>
        <div class="node"><div class="step">03 · DECIDE</div><div class="title">首屏图形化拍板</div><div class="desc">decision / plan 证据置顶，支持并排、卷帘、切换、放大与正文折叠。</div></div>
        <div class="node"><div class="step">04 · BOUNDARY</div><div class="title">宿主事实按类展示</div><div class="desc">仅 delivery / note 展示权威事实条并检测事实漂移；卡片 offer 轮换仍全类型生效。</div></div>
      </div><div class="states"><div class="state"><h2>证据查看交互状态</h2><div class="chain"><span class="pill">并排</span><span class="arrow">→</span><span class="pill">卷帘 35%</span><span class="arrow">→</span><span class="pill">改前 / 改后切换</span><span class="arrow">→</span><span class="pill">放大</span><span class="arrow">→</span><span class="pill">关闭返回卡片</span></div></div><div class="state"><h2>正文与设置状态</h2><div class="chain"><span class="pill">正文折叠</span><span class="arrow">↔</span><span class="pill">正文展开</span><span class="pill">默认 UI 确认关闭</span><span class="arrow">↔</span><span class="pill">显式开启</span></div></div></div><div class="policy"><strong>requireUiConfirm = true：</strong>只有改动包含前端 UI 文件时才要求人工确认 UI 并阻断自动合入；非 UI 改动继续按项目原有门禁、审查与合入流程推进。</div></body></html>`
      await send('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(flowHtml)}` })
      await settleFrames(evaluate, 3)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, '10-interaction-flow.png'), Buffer.from(data, 'base64'))
      report.shots.push('10-interaction-flow.png')
      writeFileSync(join(evidence, 'report.json'), `${JSON.stringify({
        generatedAt: new Date().toISOString(),
        pairs: [
          { before: '01-before-decision-zh-light.png', after: '01-after-decision-zh-light.png', label: '决策卡：纯文字 → 通用视觉证据（中文亮色）' },
          { before: '02-before-decision-en-light.png', after: '02-after-decision-en-light.png', label: 'Decision card: text to visual evidence (English light)' },
          { before: '03-before-decision-zh-dark.png', after: '03-after-decision-zh-dark.png', label: '决策卡：纯文字 → 通用视觉证据（中文暗色）' },
        ],
        shots: report.shots.filter(name => !name.includes('-before-')).map(fileName => ({ fileName })),
        scenarios: report.scenarios,
        interactions: report.interactions,
      }, null, 2)}\n`)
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
