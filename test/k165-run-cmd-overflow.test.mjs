// @tier render @area todos runtime
// k165 Card detail drawer "Runs" tab & sibling overflow audit:
// 1. Tool rows in RunLogPanel (.ic-runlog-tool-name) had flex: 0 0 auto without min-width/overflow/ellipsis, so long
//    command titles (both with spaces like "Run node ..." / "File .../AgentsView.jsx" and unbroken paths) overflowed
//    across .ic-runlog-tail and covered durations (19ms / 53ms / 42s) on phones and desktop alike.
// 2. Sibling same-class overflow / clipping surfaces audited and fixed in the same pass:
//    - RunLogPanel summary bar (.ic-runlog-waiting), live status (.ic-runlog-live), TextRow timestamp (.ic-runlog-time)
//    - DiffFileCard header (.ic-diff-file-path-wrap / .ic-diff-file-path / .ic-diff-file-stats) in drawer & RepoBrowser
//    - Drawer overview mobile single-column grid (minmax(0, 1fr)), .ic-gate-failures, .ic-drawer-checklist
//    - Drawer timeline failed/remedy row (flex: '1 1 160px' prevents 4px vertical column crush on 360/390px phones)
//    - Chief ToolStrip single oversized pill (flex: 0 1 auto keeps +N and Expand all visible), KB row meta time
// IC_K165_EVIDENCE=1 node --test test/k165-run-cmd-overflow.test.mjs writes screenshots + report.json to
// evidence/k165-run-cmd-overflow/ (IC_K165_EVIDENCE=before writes to evidence/k165-run-cmd-overflow/before/).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor } from './helpers/real-render.mjs'
import { openWithPreferences } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))

/** Rule body of `selector {` inside `css` (first match after `from`), without the braces. */
function ruleBody(css, selector, from = 0) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{`, 'g')
  re.lastIndex = from
  const m = re.exec(css)
  assert.ok(m, `missing rule ${selector}`)
  const start = m.index + m[0].length
  const end = css.indexOf('}', start)
  assert.ok(end > start, `unclosed rule ${selector}`)
  return css.slice(start, end)
}

test('k165 静态守卫：运行页工具名/参数/等待条/实时行、差异头、概览网格、时间线、工具条与列表右侧信息规则齐全且产物同步', () => {
  const css = readFileSync(join(repo, 'frontend/src/styles/app.css'), 'utf8')
  const dist = readFileSync(join(repo, 'web/dist/app.css'), 'utf8')
  const runlog = readFileSync(join(repo, 'frontend/src/components/RunLogPanel.jsx'), 'utf8')
  const drawer = readFileSync(join(repo, 'frontend/src/components/TodoDetailDrawer.jsx'), 'utf8')
  const repoBrowser = readFileSync(join(repo, 'frontend/src/components/RepoBrowser.jsx'), 'utf8')

  // 1. RunLogPanel tool row: name truncates cleanly without pushing/covering tail; args yields first (flex: 1 1 0%)
  const toolName = ruleBody(css, '.ic-runlog-tool-name')
  for (const decl of [/flex:\s*0 1 auto;/, /min-width:\s*0;/, /max-width:\s*100%;/, /overflow:\s*hidden;/, /text-overflow:\s*ellipsis;/, /white-space:\s*nowrap;/]) {
    assert.match(toolName, decl, `.ic-runlog-tool-name needs ${decl}`)
  }
  assert.doesNotMatch(toolName, /flex:\s*0 0 auto;/, '.ic-runlog-tool-name must be shrinkable')
  assert.match(ruleBody(css, '.ic-runlog-tool-args'), /flex:\s*1 1 0%;/, '.ic-runlog-tool-args yields before short tool names')
  assert.match(ruleBody(css, '.ic-runlog-time'), /white-space:\s*nowrap;/, '.ic-runlog-time never wraps')

  // 2. RunLogPanel summary waiting indicator & live status bar
  assert.match(ruleBody(css, '.ic-runlog-bar'), /min-width:\s*0;/)
  const waiting = ruleBody(css, '.ic-runlog-waiting')
  assert.match(waiting, /min-width:\s*0;/)
  assert.match(waiting, /max-width:\s*100%;/)
  assert.match(waiting, /white-space:\s*pre;/, '.ic-runlog-waiting preserves trailing space in English "Waiting for "')
  assert.doesNotMatch(waiting, /white-space:\s*nowrap;/, '.ic-runlog-waiting must not collapse trailing space under inline-flex')
  const waitingStrong = ruleBody(css, '.ic-runlog-waiting > strong')
  for (const decl of [/min-width:\s*0;/, /overflow:\s*hidden;/, /text-overflow:\s*ellipsis;/, /white-space:\s*nowrap;/]) {
    assert.match(waitingStrong, decl, `.ic-runlog-waiting > strong needs ${decl}`)
  }
  assert.match(ruleBody(css, '.ic-runlog-live'), /min-width:\s*0;/)
  assert.match(ruleBody(css, '.ic-runlog-live > svg'), /flex-shrink:\s*0;/)
  assert.match(ruleBody(css, '.ic-runlog-live > span'), /overflow-wrap:\s*anywhere;/)

  // 3. Chief ToolStrip: pills can shrink in narrow 1-pill overflow while measure & +N stay fixed
  assert.match(ruleBody(css, '.ic-tool-pill'), /flex:\s*0 1 auto;/, '.ic-tool-pill shrinks before clipping +N / expand-all')
  assert.match(ruleBody(css, '.ic-tool-strip-measure .ic-tool-pill'), /flex-shrink:\s*0;/)
  assert.match(ruleBody(css, '.ic-tool-pill.is-more'), /flex-shrink:\s*0;/)

  // 4. DiffFileCard head (drawer & RepoBrowser): single-line ellipsis path + non-shrinking stats
  assert.match(ruleBody(css, '.ic-diff-file-path-wrap'), /min-width:\s*0;/)
  const diffPath = ruleBody(css, '.ic-diff-file-path')
  for (const decl of [/min-width:\s*0;/, /overflow:\s*hidden;/, /text-overflow:\s*ellipsis;/, /white-space:\s*nowrap;/]) {
    assert.match(diffPath, decl, `.ic-diff-file-path needs ${decl}`)
  }
  assert.match(ruleBody(css, '.ic-diff-file-stats'), /flex-shrink:\s*0;/)

  // 5. Drawer overview mobile grid, gate failures, acceptance checklist & KB meta time
  const mobileGridAt = css.indexOf('.ic-grid-2,\n  .ic-grid-3,')
  assert.ok(mobileGridAt > 0, 'mobile stacked grid rule exists')
  assert.match(css.slice(mobileGridAt, css.indexOf('}', mobileGridAt)), /grid-template-columns:\s*minmax\(0,\s*1fr\);/, 'mobile grids must use minmax(0, 1fr)')
  assert.match(ruleBody(css, '.ic-gate-failures'), /overflow-wrap:\s*anywhere;/)
  assert.match(ruleBody(css, '.ic-drawer-checklist'), /overflow-wrap:\s*anywhere;/)
  assert.match(ruleBody(css, '.ic-kb-row-meta > :first-child'), /overflow:\s*hidden;/)
  assert.match(ruleBody(css, '.ic-kb-row-time'), /flex-shrink:\s*0;/)
  assert.match(ruleBody(css, '.ic-set-row-desc'), /overflow-wrap:\s*anywhere;/)

  // 6. JSX wiring & hover tooltips preserved (no data-testid / ARIA regressions)
  assert.match(runlog, /className="ic-runlog-tool-name ic-mono" title=\{row\.name\}>\{row\.name\}<\/span>/)
  assert.match(runlog, /className="ic-runlog-waiting"/)
  assert.match(runlog, /data-testid="runlog-waiting"/)
  assert.match(drawer, /className="ic-diff-file-path-wrap"/)
  assert.match(drawer, /className="ic-diff-file-path" title=\{file\.path\}/)
  assert.match(drawer, /className="ic-diff-file-stats"/)
  assert.match(drawer, /className="ic-drawer-checklist"/)
  assert.match(drawer, /flex:\s*'1 1 160px'/)
  assert.match(repoBrowser, /className="ic-diff-file-path" title=\{f\.path\}/)
  assert.match(repoBrowser, /className="ic-diff-file-stats"/)

  // 7. Compiled web/dist/app.css ships the new rules & app.css stays token-only
  assert.match(dist, /\.ic-runlog-tool-name\{[^}]*text-overflow:ellipsis/)
  assert.match(dist, /\.ic-diff-file-path\{[^}]*text-overflow:ellipsis/)
  assert.match(dist, /\.ic-runlog-waiting/)
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'zero raw hex in app.css')
})

// ---------------------------------------------------------------------------------------------------------------
// Real render: kernel (--no-engine) + Chromium at 360/390/1440 × zh-light & en-dark.

const binary = findChromium()
const evMode = process.env.IC_K165_EVIDENCE
const evidence = evMode === '1'
  ? evidenceOut('k165-run-cmd-overflow')
  : (evMode === 'before' ? join(evidenceOut('k165-run-cmd-overflow'), 'before') : false)

const LONG_PATH = '/Users/alice/projects/acme-workspace/frontend/src/components/VeryDeeplyNestedDirectory/AgentsViewLongComponentTarget.jsx'
const LONG_CMD_NAME = 'Run node /Users/alice/projects/acme-workspace/scripts/verify-long-command-runner.mjs --strict --format=json --target=frontend/src/components/AgentsView.jsx'
const LONG_FILE_NAME = 'File /Users/alice/projects/acme-workspace/frontend/src/components/AgentsView.jsx'
const LONG_UNBROKEN_NAME = '/Users/alice/projects/acme-workspace/frontend/src/components/VeryDeeplyNestedDirectory/NoSpacesToolCommandTargetPathExample.mjs'
const LONG_ARGS = 'node /Users/alice/projects/acme-workspace/scripts/run-check.mjs --filter=VeryLongUnbrokenArgumentValueWithoutSpacesForOverflowTesting --timeout=60000'
const LONG_OUT = 'OutputLineWithoutAnyBreakOpportunity:/Users/alice/projects/acme-workspace/evidence/output/long-unbroken-diagnostic-result-payload.txt · exit 0'
const LONG_DIFF_PATH = 'frontend/src/components/very/deeply/nested/directory/AgentsViewLongComponentFileName.jsx'
const LONG_PROJECT_NAME = 'AcmeWorkspaceVeryLongProjectNameWithoutSpacesForOverflowAudit'
const baseAt = Date.UTC(2026, 11, 17, 8, 30, 0)

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'proj-demo', name: LONG_PROJECT_NAME, autoDispatch: false })
    const topic = db.createTopic({ title: 'Run Overflow Audit Topic', projectId: 'proj-demo' })
    db.saveDocument({
      projectId: 'proj-demo',
      title: '长项目名知识文档验证',
      kind: 'note',
      content: `核验路径 ${LONG_PATH} 与右侧更新时间对齐。`,
    })
    const buildChat = [
      { role: 'run', type: 'text', seq: 1, runId: 'run-build-1', src: 'build', at: baseAt, text: `检查路径 ${LONG_PATH} 与命令输出，确认运行页文本行不会遮挡右侧时间，并验证展开/收起交互保持完整。补充一段更长的说明文本以触发摘要折叠按钮，便于真实点击展开全文后继续校验无横向溢出和无遮挡。`, chars: 260 },
      { role: 'run', type: 'tool', seq: 2, runId: 'run-build-1', src: 'build', at: baseAt + 1000, callId: 'c1', name: 'Run update_steps checklist for very long step verification across desktop and mobile views', args: '', sig: 's1', status: 'done', ms: 19 },
      { role: 'run', type: 'tool', seq: 3, runId: 'run-build-1', src: 'build', at: baseAt + 2000, callId: 'c2', name: LONG_FILE_NAME, args: '', sig: 's2', status: 'done', ms: 53 },
      { role: 'run', type: 'tool', seq: 4, runId: 'run-build-1', src: 'build', at: baseAt + 3000, callId: 'c3', name: LONG_CMD_NAME, args: '', sig: 's3', status: 'done', ms: 42000 },
      { role: 'run', type: 'tool', seq: 5, runId: 'run-build-1', src: 'build', at: baseAt + 4000, callId: 'c4', name: LONG_UNBROKEN_NAME, args: '', sig: 's4', status: 'done', ms: 68000 },
      { role: 'run', type: 'tool', seq: 6, runId: 'run-build-1', src: 'build', at: baseAt + 5000, callId: 'c5', name: 'bash', args: LONG_ARGS, out: LONG_OUT, sig: 's5', status: 'done', ms: 340 },
      { role: 'run', type: 'tool', seq: 7, runId: 'run-build-1', src: 'build', at: baseAt + 6000, callId: 'c6', name: LONG_CMD_NAME, args: '--retry', sig: 's6', status: 'failed', ms: 1250, out: LONG_OUT },
      { role: 'run', type: 'tool', seq: 8, runId: 'run-build-1', src: 'build', at: baseAt + 7000, callId: 'c7', name: LONG_CMD_NAME, args: '--retry', sig: 's6', status: 'done', ms: 810 },
      { role: 'run', type: 'tool', seq: 9, runId: 'run-review-1', src: 'review', at: baseAt + 12000, callId: 'r1', name: LONG_CMD_NAME, args: '', sig: 'sr1', status: 'done', ms: 95 },
      { role: 'run', type: 'tool', seq: 10, runId: 'run-review-1', src: 'review', at: baseAt + 13000, callId: 'r2', name: LONG_UNBROKEN_NAME, args: LONG_ARGS, sig: 'sr2', status: 'done', ms: null },
    ]
    const mainCard = db.createTodo({
      projectId: 'proj-demo',
      topicId: topic.id,
      title: '运行页长命令与同类溢出回归卡',
      phase: 'review',
      kind: 'code',
      branchName: 'infinite-code/proj-demo-165',
      worktreePath: '/Users/alice/worktrees/proj-demo-165-very-long-worktree-folder-name',
      agentId: 'agent-builder',
      reviewerAgentId: 'agent-reviewer',
      spec: `核验目标路径：\`${LONG_PATH}\`\n\n无断点串：${LONG_UNBROKEN_NAME}`,
      acceptance: [`验证 ${LONG_UNBROKEN_NAME} 在手机与桌面下不越界`],
      lastError: `Error at ${LONG_UNBROKEN_NAME}: exit code 1`,
      lastErrorCode: 'TestGateFailedCode',
      lastErrorRemedy: `请检查路径 ${LONG_PATH}`,
      testGate: {
        exitCode: 1,
        summary: '1 failed',
        failures: [`FAIL ${LONG_UNBROKEN_NAME}`],
        outputTail: `not ok 1 - ${LONG_UNBROKEN_NAME}\n`,
      },
      buildChat,
      diffs: [
        { path: LONG_DIFF_PATH, status: 'M', additions: 128, deletions: 45, hunk: '@@ -1,3 +1,3 @@\n-old\n+new line\n' },
        { path: 'src/short.mjs', status: 'A', additions: 3, deletions: 0, hunk: '@@ -0,0 +1,2 @@\n+export const ok = true\n' },
      ],
      timeline: [
        { at: baseAt, event: `创建任务卡并关联路径 \`${LONG_PATH}\`` },
        {
          at: baseAt + 5000,
          event: `执行失败：命令 ${LONG_UNBROKEN_NAME} 返回非零退出码`,
          errorCode: 'TestGateFailedCode',
          remedy: `请检查路径 ${LONG_PATH} 并重试测试门禁`,
        },
      ],
    })
    const liveCard = db.createTodo({
      projectId: 'proj-demo',
      topicId: topic.id,
      title: '运行中长等待命令卡',
      phase: 'review',
      kind: 'code',
      agentId: 'agent-builder',
      buildChat: [
        ...Array.from({ length: 6 }, (_, i) => ({
          role: 'run', type: 'tool', seq: i + 1, runId: 'run-live', src: 'build', at: baseAt + i * 1000,
          callId: `lp-${i}`, name: LONG_UNBROKEN_NAME, args: LONG_PATH, sig: 'loop-sig', status: 'done', ms: 42,
        })),
        { role: 'run', type: 'tool', seq: 7, runId: 'run-live', src: 'build', at: baseAt + 7000, callId: 'w1', name: LONG_UNBROKEN_NAME, args: '', sig: 'wait-sig', status: 'running' },
      ],
    })
    // Pending confirm card with a very long unbroken title so the wish desk list renders a real row.
    db.createTodo({
      projectId: 'proj-demo',
      topicId: topic.id,
      title: '超长待审批任务标题验证LongUnbrokenApprovalTitleTokenForInboxBadgeCheck',
      phase: 'confirm',
      kind: 'code',
      agentId: 'agent-builder',
      question: {
        title: '确认继续？',
        why: '验证审批收件箱角标不被长标题裁切',
        options: [{ id: 'ok', label: '继续' }],
        askedAt: baseAt,
      },
    })
    return { mainId: mainCard.id, liveId: liveCard.id, topicId: topic.id }
  } finally {
    db.close()
  }
}

const measureScript = `(() => {
  const box = el => { const b = el.getBoundingClientRect(); return { l: +b.left.toFixed(1), t: +b.top.toFixed(1), r: +b.right.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) } }
  const textBox = el => {
    const r = document.createRange()
    r.selectNodeContents(el)
    const rects = [...r.getClientRects()].filter(x => x.width > 0.5 && x.height > 0.5)
    if (!rects.length) return box(el)
    return {
      l: +Math.min(...rects.map(x => x.left)).toFixed(1),
      t: +Math.min(...rects.map(x => x.top)).toFixed(1),
      r: +Math.max(...rects.map(x => x.right)).toFixed(1),
      b: +Math.max(...rects.map(x => x.bottom)).toFixed(1),
    }
  }
  const ofx = el => el ? el.scrollWidth - el.clientWidth : 0

  window.k165MeasureDrawer = () => {
    const drawer = document.querySelector('.ic-drawer')
    const body = drawer?.querySelector('.ic-modal-body')
    if (!drawer || !body) return null
    const panel = drawer.querySelector('[data-testid="runlog-panel"]')
    const list = panel?.querySelector('.ic-runlog-list')
    const bar = panel?.querySelector('[data-testid="runlog-summary"]')
    const waiting = panel?.querySelector('[data-testid="runlog-waiting"]')
    const liveEl = panel?.querySelector('[data-testid="runlog-live-status"]')

    const toolRows = [...drawer.querySelectorAll('[data-testid="runlog-tool"]')].map((row, idx) => {
      const main = row.querySelector('.ic-runlog-main')
      const name = row.querySelector('.ic-runlog-tool-name')
      const args = row.querySelector('.ic-runlog-tool-args')
      const out = row.querySelector('.ic-runlog-tool-out')
      const tail = row.querySelector('.ic-runlog-tail')
      const time = row.querySelector('.ic-runlog-time')
      return {
        idx,
        status: row.dataset.status,
        rowClass: [...row.classList].join(' '),
        stripe: getComputedStyle(row).boxShadow,
        icon: row.querySelector('.ic-runlog-icon')?.className || '',
        tailText: tail.textContent.trim(),
        nameText: name?.textContent || '',
        nameTitle: name?.getAttribute('title') || '',
        timeText: time?.textContent?.trim() || '',
        row: box(row),
        main: box(main),
        name: name ? { ...box(name), textBox: textBox(name), sw: name.scrollWidth, cw: name.clientWidth } : null,
        args: args ? { ...box(args), sw: args.scrollWidth, cw: args.clientWidth } : null,
        out: out ? { ...box(out), sw: out.scrollWidth, cw: out.clientWidth } : null,
        tail: box(tail),
        time: { ...box(time), sw: time.scrollWidth, cw: time.clientWidth },
      }
    })

    const textRows = [...drawer.querySelectorAll('[data-testid="runlog-text"]')].map((row, idx) => {
      const main = row.querySelector('.ic-runlog-main')
      const time = row.querySelector('.ic-runlog-time')
      return {
        idx,
        row: box(row),
        main: { ...box(main), sw: main.scrollWidth, cw: main.clientWidth },
        time: { ...box(time), sw: time.scrollWidth, cw: time.clientWidth, text: time.textContent.trim() },
      }
    })

    const diffHeads = [...drawer.querySelectorAll('.ic-diff-file-head')].map((head, idx) => {
      const left = head.children[0]
      const right = head.children[1]
      const pathEl = left?.querySelector('.ic-diff-file-path') || left?.querySelector('span')
      const copyBtn = right?.querySelector('button')
      return {
        idx,
        head: box(head),
        left: left ? box(left) : null,
        path: pathEl ? { ...box(pathEl), sw: pathEl.scrollWidth, cw: pathEl.clientWidth, title: pathEl.getAttribute('title') || '', text: pathEl.textContent } : null,
        right: right ? { ...box(right), sw: right.scrollWidth, cw: right.clientWidth } : null,
        copyBtn: copyBtn ? { ...box(copyBtn), sw: copyBtn.scrollWidth, cw: copyBtn.clientWidth } : null,
      }
    })

    const timelineItems = [...drawer.querySelectorAll('.ic-queue-item')].map((item, idx) => {
      const time = [...item.querySelectorAll(':scope > .ic-hint, :scope > .ic-between > .ic-hint')].at(-1)
      const md = item.querySelector('.ic-md')
      return {
        idx,
        failed: item.classList.contains('ic-timeline-failed'),
        item: { ...box(item), sw: item.scrollWidth, cw: item.clientWidth },
        md: md ? { ...box(md), sw: md.scrollWidth, cw: md.clientWidth } : null,
        time: time ? { ...box(time), sw: time.scrollWidth, cw: time.clientWidth, text: time.textContent.trim() } : null,
      }
    })

    const statBoxes = [...drawer.querySelectorAll('.ic-stat-box')].map(el => ({ ...box(el), sw: el.scrollWidth, cw: el.clientWidth }))

    return {
      vw: innerWidth, vh: innerHeight,
      drawer: box(drawer),
      overflow: {
        doc: ofx(document.documentElement),
        drawer: ofx(drawer),
        body: ofx(body),
        panel: ofx(panel),
        list: ofx(list),
        bar: ofx(bar),
      },
      bar: bar ? box(bar) : null,
      waiting: waiting ? (() => {
        const wrap = waiting.parentElement
        const wb = box(waiting)
        let labelGap = null
        const tn = wrap && [...wrap.childNodes].find(n => n.nodeType === 3 && n.textContent.trim().length > 0)
        if (tn) {
          const trimmed = tn.textContent.trimEnd()
          const r = document.createRange()
          r.setStart(tn, 0)
          r.setEnd(tn, trimmed.length)
          const lb = r.getBoundingClientRect()
          labelGap = +(wb.l - lb.right).toFixed(2)
        }
        return { ...wb, wrapH: wrap ? box(wrap).h : wb.h, labelGap, sw: waiting.scrollWidth, cw: waiting.clientWidth, title: waiting.getAttribute('title') || '' }
      })() : null,
      notices: panel ? [...panel.querySelectorAll('[role="alert"], input')].map(el => el.outerHTML.slice(0, 120)) : [],
      panelText: panel?.textContent || '',
      rounds: panel ? panel.querySelectorAll('[data-testid="runlog-round-divider"]').length : 0,
      toolCount: panel?.querySelector('[data-testid="runlog-toolcount"]')?.textContent || '',
      live: liveEl ? { ...box(liveEl), sw: liveEl.scrollWidth, cw: liveEl.clientWidth } : null,
      toolRows,
      textRows,
      diffHeads,
      timelineItems,
      statBoxes,
    }
  }

  window.k165Settled = async () => {
    await document.fonts.ready
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    const a = JSON.stringify(k165MeasureDrawer())
    await frame()
    const b = JSON.stringify(k165MeasureDrawer())
    return a === b ? JSON.parse(b) : null
  }
})()`

const overlaps = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 0.5 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 0.5
const r1 = n => Math.round(n * 10) / 10

// #404: a repeated call looks like any other call. No notice above the list, no threshold box, no counter, no tint.
const REPEAT_HINT = /疑似死循环|已重复|重复第|第 1 次 \/ 共|循环告警|Possible loop|Repeat|First of|Loop warning/

function judgeRun(m, { isLive = false, locale = 'zh' } = {}) {
  const p = []
  for (const [k, v] of Object.entries(m.overflow)) {
    if (v > 1) p.push(`overflow ${k}=${v}`)
  }
  if (m.drawer.r > m.vw + 0.5) p.push(`drawer right ${r1(m.drawer.r)} > vw ${m.vw}`)
  if (!m.toolRows.length) p.push('no tool rows rendered')
  for (const html of m.notices) p.push(`notice or input inside the run log: ${html}`)
  const hint = REPEAT_HINT.exec(m.panelText)
  if (hint) p.push(`repeat hint "${hint[0]}" shown`)
  if (m.rounds !== (isLive ? 1 : 2)) p.push(`${m.rounds} round dividers`)
  // The latest run only: seven calls on the live card, two of the review round on the main card.
  if (parseInt(m.toolCount, 10) !== (isLive ? 7 : 2)) p.push(`tool call count "${m.toolCount}"`)

  if (locale === 'en' && m.waiting) {
    if (!(m.waiting.labelGap > 2)) p.push(`en waiting label/value space collapsed (gap=${m.waiting.labelGap}px)`)
    if (m.waiting.wrapH > 26) p.push(`en waiting row wrapped (h=${r1(m.waiting.wrapH)})`)
  }

  for (const r of m.toolRows) {
    const tag = `tool[${r.idx}] (${r.nameText.slice(0, 22)})`
    if (r.rowClass !== 'ic-runlog-row is-tool' || r.stripe !== 'none') p.push(`${tag}: row is tinted (${r.rowClass}, ${r.stripe})`)
    if (r.tailText !== r.timeText) p.push(`${tag}: "${r.tailText}" shown where only the time belongs`)
    if (!r.icon.includes(`is-${r.status}`)) p.push(`${tag}: status icon "${r.icon}" for ${r.status}`)
    if (r.name) {
      if (r.name.r > r.main.r + 0.5) p.push(`${tag}: name right ${r1(r.name.r)} > main right ${r1(r.main.r)}`)
      if (overlaps(r.name, r.tail)) p.push(`${tag}: name overlaps tail (${r1(r.name.r)} vs tail ${r1(r.tail.l)})`)
      if (r.name.sw > r.name.cw + 0.5 && r.nameTitle !== r.nameText) p.push(`${tag}: truncated name missing full title tooltip`)
      if (r.nameText === 'bash' && r.name.sw > r.name.cw + 0.5) p.push(`${tag}: short name "bash" was shrunk when args is long`)
    }
    if (r.args) {
      if (r.args.r > r.main.r + 0.5) p.push(`${tag}: args right ${r1(r.args.r)} > main right ${r1(r.main.r)}`)
      if (overlaps(r.args, r.tail)) p.push(`${tag}: args overlaps tail`)
    }
    if (r.out) {
      if (r.out.r > r.main.r + 0.5) p.push(`${tag}: out right ${r1(r.out.r)} > main right ${r1(r.main.r)}`)
      if (overlaps(r.out, r.tail)) p.push(`${tag}: out overlaps tail`)
    }
    if (r.tail.r > r.row.r + 0.5) p.push(`${tag}: tail leaves row (${r1(r.tail.r)} > ${r1(r.row.r)})`)
    if (r.time.w < 1 || r.time.h < 1) p.push(`${tag}: time not visible`)
    if (r.time.sw > r.time.cw + 0.5) p.push(`${tag}: time clipped (${r.time.sw} > ${r.time.cw})`)
    if (r.time.h > 24) p.push(`${tag}: time wrapped to multiple lines (h=${r1(r.time.h)})`)
  }

  for (const t of m.textRows) {
    if (t.main.r > t.time.l + 0.5 || overlaps(t.main, t.time)) p.push(`text[${t.idx}]: main overlaps time`)
    if (t.time.sw > t.time.cw + 0.5) p.push(`text[${t.idx}]: time clipped`)
    if (t.time.h > 24) p.push(`text[${t.idx}]: time wrapped (h=${r1(t.time.h)})`)
  }

  if (isLive) {
    if (m.waiting && m.bar && m.waiting.r > m.bar.r + 1) p.push(`waiting right ${r1(m.waiting.r)} > bar right ${r1(m.bar.r)}`)
    if (m.live && m.live.sw > m.live.cw + 1) p.push(`live status overflows (${m.live.sw} > ${m.live.cw})`)
  }
  return p
}

function judgeDiffs(m) {
  const p = []
  if (m.overflow.doc > 1 || m.overflow.drawer > 1 || m.overflow.body > 1) p.push(`diffs overflow ${JSON.stringify(m.overflow)}`)
  if (m.diffHeads.length < 2) return [...p, 'expected 2 diff file headers']
  const [longH, shortH] = m.diffHeads
  for (const [label, h] of [['long', longH], ['short', shortH]]) {
    if (!h.left || !h.right || !h.path) { p.push(`diff ${label}: missing structure`); continue }
    if (overlaps(h.left, h.right)) p.push(`diff ${label}: left overlaps stats`)
    if (h.right.r > h.head.r + 0.5) p.push(`diff ${label}: stats leave header`)
    if (h.path.r > h.left.r + 0.5) p.push(`diff ${label}: path leaves left column`)
    if (h.copyBtn && h.copyBtn.sw > h.copyBtn.cw + 0.5) p.push(`diff ${label}: copy button clipped`)
  }
  if (longH.head.h > shortH.head.h + 6) p.push(`diff long path stacked to multiple rows (h=${r1(longH.head.h)} vs short ${r1(shortH.head.h)})`)
  if (longH.path && longH.path.title !== LONG_DIFF_PATH) p.push('diff long path missing full title tooltip')
  return p
}

function judgeTimeline(m) {
  const p = []
  if (m.overflow.doc > 1 || m.overflow.drawer > 1 || m.overflow.body > 1) p.push(`timeline overflow ${JSON.stringify(m.overflow)}`)
  for (const it of m.timelineItems) {
    if (it.item.sw > it.item.cw + 1) p.push(`timeline[${it.idx}]: item overflows (${it.item.sw} > ${it.item.cw})`)
    if (it.md && it.time && overlaps(it.md, it.time)) p.push(`timeline[${it.idx}]: text overlaps timestamp`)
    if (it.md && it.md.w < 120) p.push(`timeline[${it.idx}]: text column crushed to ${r1(it.md.w)}px`)
    if (it.md && it.md.sw > it.md.cw + 1) p.push(`timeline[${it.idx}]: text overflows (${it.md.sw} > ${it.md.cw})`)
    if (it.time && it.time.h > 24) p.push(`timeline[${it.idx}]: timestamp wrapped (h=${r1(it.time.h)})`)
  }
  return p
}

function judgeOverview(m) {
  const p = []
  if (m.overflow.doc > 1 || m.overflow.drawer > 1 || m.overflow.body > 1) p.push(`overview overflow ${JSON.stringify(m.overflow)}`)
  for (const [i, sb] of m.statBoxes.entries()) {
    if (sb.r > m.drawer.r + 0.5) p.push(`statBox[${i}] right ${r1(sb.r)} leaves drawer ${r1(m.drawer.r)}`)
    if (sb.sw > sb.cw + 1) p.push(`statBox[${i}] overflows (${sb.sw} > ${sb.cw})`)
  }
  return p
}

const WIDTHS = [[360, 740], [390, 844], [1440, 900]]
const COMBOS = [['zh', 'light'], ['en', 'dark']]

renderTest('k165 真渲染：运行页长命令/无空格路径不遮挡耗时、同类抽屉页签/审批角标/知识库时间/工具条在 360/390/1440 × 中英明暗均无溢出遮挡，展开与折叠交互正常', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 120000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k165-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const dataDir = join(root, 'data')
    const { mainId, liveId } = seed(dataDir)
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')

    // Flip liveCard to building after kernel startup so reconcileInterrupted leaves it running.
    {
      const db = openCoreDb({ dataDir })
      try {
        db.db.prepare("UPDATE todos SET phase = 'building' WHERE id = ?").run(liveId)
      } finally {
        db.close()
      }
    }

    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: measureScript })
    if (evidence) mkdirSync(evidence, { recursive: true })

    const report = { browser: (await send('Browser.getVersion')).product, kernel: 'main.mjs --no-engine', cases: [], siblings: [] }
    const problems = []
    const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: width <= 860 ? 2 : 1, mobile: width <= 860,
    })
    const settled = (width, what) => waitFor(async () => {
      const got = await evaluate('k165Settled()')
      return got && got.vw === width && got.drawer.r <= width + 0.5 && got
    }, what)
    const shotDrawer = async (name, m) => {
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: m.drawer.l, y: 0, width: m.drawer.w, height: m.vh, scale: 1 } })
      writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, 'base64'))
    }

    for (const [locale, theme] of COMBOS) {
      await viewport(390, 844)
      // Card A: main run-log + overview + diffs + timeline
      await openWithPreferences(page, `${kernel.base}/?theme=${theme}&welcome=0&todo=${mainId}`, { locale }, signal)
      await waitFor(() => evaluate(`document.documentElement.dataset.theme === '${theme}' && document.documentElement.lang.startsWith('${locale}')`), `${locale}-${theme}`)
      await waitFor(() => evaluate('!!document.querySelector("[data-testid=\\"drawer-tab-run\\"]")'), 'drawer ready')

      for (const [w, h] of WIDTHS) {
        await viewport(w, h)
        // Overview tab
        await evaluate('document.querySelectorAll(".ic-drawer .ic-tab-btn")[0].click(); true')
        await waitFor(() => evaluate('!!document.querySelector("[data-testid=\\"drawer-assignees\\"]")'), `overview ${w}`)
        const ovM = await settled(w, `overview ${w}`)
        const ovIssues = judgeOverview(ovM)
        for (const x of ovIssues) problems.push(`overview-${w}-${locale}-${theme}: ${x}`)

        // Run tab
        await evaluate('document.querySelector("[data-testid=\\"drawer-tab-run\\"]").click(); true')
        await waitFor(() => evaluate('document.querySelectorAll("[data-testid=\\"runlog-tool\\"]").length >= 9'), `run ${w}`)
        const runM = await settled(w, `run ${w}`)
        const runIssues = judgeRun(runM, { locale })
        for (const x of runIssues) problems.push(`run-${w}-${locale}-${theme}: ${x}`)
        const runShot = evidence && (w === 360 || w === 390 || w === 1440) ? `run-${w}-${locale}-${theme}` : null
        if (runShot) await shotDrawer(runShot, runM)

        // Diffs tab
        await evaluate('document.querySelectorAll(".ic-drawer .ic-tab-btn")[2].click(); true')
        await waitFor(() => evaluate('document.querySelectorAll(".ic-diff-file-head").length >= 2'), `diffs ${w}`)
        const diffM = await settled(w, `diffs ${w}`)
        const diffIssues = judgeDiffs(diffM)
        for (const x of diffIssues) problems.push(`diffs-${w}-${locale}-${theme}: ${x}`)
        if (evidence && locale === 'zh' && theme === 'light' && (w === 390 || w === 1440)) await shotDrawer(`diffs-${w}-${locale}-${theme}`, diffM)

        // Timeline tab
        await evaluate('document.querySelectorAll(".ic-drawer .ic-tab-btn")[3].click(); true')
        await waitFor(() => evaluate('document.querySelectorAll(".ic-drawer .ic-queue-item").length >= 2'), `timeline ${w}`)
        const tlM = await settled(w, `timeline ${w}`)
        const tlIssues = judgeTimeline(tlM)
        for (const x of tlIssues) problems.push(`timeline-${w}-${locale}-${theme}: ${x}`)
        if (evidence && locale === 'zh' && theme === 'light' && (w === 390 || w === 1440)) await shotDrawer(`timeline-${w}-${locale}-${theme}`, tlM)

        report.cases.push({
          card: 'main', width: w, height: h, locale, theme,
          runOverflow: runM.overflow,
          toolRows: runM.toolRows.map(r => ({
            idx: r.idx, time: r.timeText, mainR: r.main.r, nameR: r.name?.r ?? null, tailL: r.tail.l, tailR: r.tail.r,
            truncated: r.name ? r.name.sw > r.name.cw + 0.5 : false,
          })),
          diffsHeadH: diffM.diffHeads.map(x => x.head.h),
          timelineMdWidths: tlM.timelineItems.map(x => x.md?.w ?? null),
          overviewOverflow: ovM.overflow,
          problems: [...ovIssues, ...runIssues, ...diffIssues, ...tlIssues],
        })
      }

      // Card B: live running card (six identical calls in a row + long waiting.name + live status)
      await send('Page.navigate', { url: `${kernel.base}/?theme=${theme}&welcome=0&todo=${liveId}` })
      await waitFor(() => evaluate('!!document.querySelector("[data-testid=\\"drawer-tab-run\\"]")'), 'live drawer')
      await evaluate('document.querySelector("[data-testid=\\"drawer-tab-run\\"]").click(); true')
      await waitFor(() => evaluate('document.querySelectorAll("[data-testid=\\"runlog-tool\\"]").length === 7 && !!document.querySelector("[data-testid=\\"runlog-live-status\\"]")'), 'live run')
      for (const [w, h] of [[360, 740], [390, 844], [1440, 900]]) {
        await viewport(w, h)
        const liveM = await settled(w, `live ${w}`)
        const liveIssues = judgeRun(liveM, { isLive: true, locale })
        for (const x of liveIssues) problems.push(`live-${w}-${locale}-${theme}: ${x}`)
        if (evidence && locale === 'zh' && theme === 'light' && (w === 390 || w === 1440)) await shotDrawer(`live-${w}-${locale}-${theme}`, liveM)
        report.cases.push({
          card: 'live', width: w, height: h, locale, theme,
          runOverflow: liveM.overflow,
          waitingR: liveM.waiting?.r ?? null, barR: liveM.bar?.r ?? null, waitingGap: liveM.waiting?.labelGap ?? null,
          problems: liveIssues,
        })
      }
    }

    // Sibling surface checks (360/390/1440): wish desk list, Knowledge view real doc row, ToolStrip CSS + live bar CSS
    await viewport(390, 844)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0` })
    await waitFor(() => evaluate('!!document.querySelector("[data-testid=\\"approval-inbox-btn\\"]")'), 'inbox btn')
    await evaluate('document.querySelector("[data-testid=\\"approval-inbox-btn\\"]").click(); true')
    await waitFor(() => evaluate('!!document.querySelector(".ic-deck-row")'), 'desk row')
    const deskM = await evaluate(`(() => {
      const row = document.querySelector('.ic-deck-row'), list = document.querySelector('.ic-deck-list')
      const box = el => { const r = el.getBoundingClientRect(); return { l: +r.left.toFixed(1), t: +r.top.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1) } }
      return { row: box(row), title: box(row.querySelector('.ic-deck-row-title')), meta: box(row.querySelector('.ic-deck-row-meta')), listOver: list.scrollWidth - list.clientWidth }
    })()`)
    if (deskM.listOver > 0) problems.push(`desk: list scrolls sideways by ${deskM.listOver}`)
    for (const part of ['title', 'meta']) if (deskM[part].r > deskM.row.r + 0.5) problems.push(`desk: ${part} leaves the row (${deskM[part].r} > ${deskM.row.r})`)
    if (deskM.title.b > deskM.meta.t + 0.5) problems.push(`desk: title overlaps the second line (${deskM.title.b} > ${deskM.meta.t})`)
    report.siblings.push({ name: 'wish-desk-row-390', ...deskM })

    // Real <DocsMemoriesView /> document list: long project name must not push .ic-kb-row-time out of .ic-kb-row-meta.
    await viewport(1440, 900)
    await openWithPreferences(page, `${kernel.base}/?theme=light&welcome=0`, { locale: 'zh' }, signal)
    await waitFor(() => evaluate('!!document.querySelector(".ic-rail-btn[aria-label=\\"知识库\\"]")'), 'knowledge nav')
    await evaluate('document.querySelector(".ic-rail-btn[aria-label=\\"知识库\\"]").click(); true')
    await waitFor(() => evaluate('[...document.querySelectorAll(".ic-tab-btn")].some(b => b.textContent.includes("文档"))'), 'kb tabs')
    await evaluate('[...document.querySelectorAll(".ic-tab-btn")].find(b => b.textContent.includes("文档")).click(); true')
    await waitFor(() => evaluate('!!document.querySelector("[data-testid=\\"kb-document-list\\"] .ic-kb-row-meta")'), 'kb doc row')
    for (const [w, h] of [[360, 740], [390, 844], [1440, 900]]) {
      await viewport(w, h)
      const kbM = await waitFor(async () => {
        const res = await evaluate(`(() => {
          const meta = document.querySelector('[data-testid="kb-document-list"] .ic-kb-row-meta')
          const time = meta?.querySelector('.ic-kb-row-time')
          if (!meta || !time) return null
          const mb = meta.getBoundingClientRect(), tb = time.getBoundingClientRect()
          return { vw: innerWidth, metaSw: meta.scrollWidth, metaCw: meta.clientWidth, metaR: +mb.right.toFixed(1), timeR: +tb.right.toFixed(1), timeSw: time.scrollWidth, timeCw: time.clientWidth }
        })()`)
        return res && res.vw === w ? res : null
      }, `kb real ${w}`)
      if (kbM.timeR > kbM.metaR + 0.5 || kbM.metaSw > kbM.metaCw + 1 || kbM.timeSw > kbM.timeCw + 0.5) {
        problems.push(`kb-meta-${w}: timestamp clipped/overflow (${kbM.timeR} > ${kbM.metaR}, sw=${kbM.metaSw} cw=${kbM.metaCw})`)
      }
      report.siblings.push({ name: `kb-meta-real-${w}`, ...kbM })
    }

    // ToolStrip collapsed single-oversized-pill & .ic-runlog-live long-command layout checks under real loaded app.css
    // (ToolStrip & liveActivity.currentCommand only mount during live streaming sessions unavailable in --no-engine).
    for (const [w, h] of [[360, 740], [390, 844]]) {
      await viewport(w, h)
      const stripM = await evaluate(`(() => {
        const host = document.createElement('div')
        host.style.cssText = 'position:fixed;left:16px;top:60px;z-index:9999;padding:12px;width:' + (${w} - 32) + 'px;'
        host.innerHTML = '<div class="ic-tool-strip-wrap"><div class="ic-tool-strip" id="k165-strip"><button type="button" class="ic-tool-pill is-done ic-tool-pill-btn" id="k165-pill"><span class="ic-tool-name">very_long_mcp_tool_name_with_path_segments_here</span><span class="ic-tool-arg">/Users/alice/projects/acme-workspace/very/long/arg</span></button><button type="button" class="ic-tool-pill is-more" id="k165-more">+5</button><button type="button" class="ic-tool-all-btn" id="k165-all"><span>全部展开</span></button></div></div>'
        document.body.appendChild(host)
        const s = document.getElementById('k165-strip'), m = document.getElementById('k165-more'), a = document.getElementById('k165-all'), p = document.getElementById('k165-pill')
        const sb = s.getBoundingClientRect(), mb = m.getBoundingClientRect(), ab = a.getBoundingClientRect(), pb = p.getBoundingClientRect()
        const out = { w: ${w}, stripR: +sb.right.toFixed(1), stripSw: s.scrollWidth, stripCw: s.clientWidth, pillR: +pb.right.toFixed(1), moreL: +mb.left.toFixed(1), moreR: +mb.right.toFixed(1), allL: +ab.left.toFixed(1), allR: +ab.right.toFixed(1) }
        host.remove()
        return out
      })()`)
      if (stripM.moreR > stripM.stripR + 0.5) problems.push(`toolstrip-${w}: +N clipped (${stripM.moreR} > ${stripM.stripR})`)
      if (stripM.allR > stripM.stripR + 0.5) problems.push(`toolstrip-${w}: expand-all clipped (${stripM.allR} > ${stripM.stripR})`)
      if (stripM.pillR > stripM.moreL + 0.5) problems.push(`toolstrip-${w}: pill overlaps +N`)
      report.siblings.push({ name: `toolstrip-${w}`, ...stripM })

      const liveCmdM = await evaluate(`(() => {
        const host = document.createElement('div')
        host.style.cssText = 'position:fixed;left:16px;top:60px;z-index:9999;width:' + (${w} - 32) + 'px;'
        host.innerHTML = '<div class="ic-runlog-list" id="k165-l-list"><div class="ic-runlog-live" id="k165-l-live"><svg width="12" height="12"><circle cx="6" cy="6" r="5"/></svg><span>正在执行 run_command · ${LONG_UNBROKEN_NAME}…</span></div></div>'
        document.body.appendChild(host)
        const list = document.getElementById('k165-l-list'), live = document.getElementById('k165-l-live')
        const out = { w: ${w}, listSw: list.scrollWidth, listCw: list.clientWidth, liveSw: live.scrollWidth, liveCw: live.clientWidth }
        host.remove()
        return out
      })()`)
      if (liveCmdM.listSw > liveCmdM.listCw + 1 || liveCmdM.liveSw > liveCmdM.liveCw + 1) problems.push(`runlog-live-${w}: overflow (list=${liveCmdM.listSw}/${liveCmdM.listCw}, live=${liveCmdM.liveSw}/${liveCmdM.liveCw})`)
      report.siblings.push({ name: `runlog-live-${w}`, ...liveCmdM })
    }

    // Real interaction checks at 390px: TextRow expand/collapse + DiffFileCard toggle
    await viewport(390, 844)
    await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0&todo=${mainId}` })
    await waitFor(() => evaluate('!!document.querySelector("[data-testid=\\"drawer-tab-run\\"]")'), 'interact drawer')
    await evaluate('document.querySelector("[data-testid=\\"drawer-tab-run\\"]").click(); true')
    await waitFor(() => evaluate('!!document.querySelector(".ic-runlog-more")'), 'runlog expand btn')
    await evaluate('document.querySelector(".ic-runlog-more").click(); true')
    await waitFor(() => evaluate('document.querySelector(".ic-runlog-more")?.getAttribute("aria-expanded") === "true"'), 'runlog expanded')
    const expandedM = await settled(390, 'expanded text row')
    for (const x of judgeRun(expandedM)) problems.push(`interact-run-expanded-390: ${x}`)
    await evaluate('document.querySelectorAll(".ic-drawer .ic-tab-btn")[2].click(); true')
    await waitFor(() => evaluate('document.querySelectorAll(".ic-diff-pre").length === 2'), 'diffs expanded')
    await evaluate('document.querySelector(".ic-diff-file-head").click(); true')
    await waitFor(() => evaluate('document.querySelectorAll(".ic-diff-pre").length === 1'), 'diff collapsed')
    await evaluate('document.querySelector(".ic-diff-file-head").click(); true')
    await waitFor(() => evaluate('document.querySelectorAll(".ic-diff-pre").length === 2'), 'diff re-expanded')
    report.interaction = { runTextExpanded: true, diffToggleWorked: true }

    report.problems = problems
    if (evidence) writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    assert.deepEqual(problems, [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
