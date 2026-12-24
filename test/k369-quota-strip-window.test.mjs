// @tier unit
// #369 The workbench quota strip shows the shortest reported window of each provider (5h, else the week, ...), names
// that window on the chip, and keeps every window in the tooltip. The quota page keeps its own tightest-window badge.
// Windows come from the kernel's vendor payload parsers wherever a vendor can produce the shape.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseAntigravityQuotaSummary, parseClaudeUsagePayload, parseCodexUsagePayload, parseGrokBillingPayload, parseKimiUsagePayload } from '../src/core/quota-engine.mjs'
import { selectVisibleQuotaProviders } from '../frontend/src/lib/quota-strip.js'
import { describeQuotaProvider, summarizeQuotaOverview } from '../frontend/src/lib/quota-view.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'

const row = (windows, status = {}, provider = 'claude') => ({
  id: 'qp-demo', provider, label: 'Demo', enabled: true, status: { status: 'ok', windows, ...status },
})
const chip = (...args) => selectVisibleQuotaProviders([row(...args)]).visible[0]
const shown = (...args) => { const c = chip(...args); return [c.windowLabel, c.metric, c.pct, c.tone] }

const claudeBoth = parseClaudeUsagePayload({ five_hour: { utilization: 5 }, seven_day: { utilization: 80 } }).windows
const WEEK_SECONDS = 604800

test('5h 与周并存时显示 5h，即使周额度更紧；色调与进度条同取 5h', () => {
  assert.deepEqual(shown(claudeBoth), ['5h', '95%', 95, 'ok'])
  assert.deepEqual(shown(claudeBoth.toReversed()), ['5h', '95%', 95, 'ok'], '与窗口上报顺序无关')
  const kimi = parseKimiUsagePayload({ usages: { limit_5h: { used_ratio: 0.9 }, limit_7d: { used_ratio: 0.1 }, limit_month_total: { used_ratio: 0.99 } } }).windows
  assert.equal(kimi.length, 3)
  assert.deepEqual(shown(kimi), ['5h', '10%', 10, 'danger'])
})

test('没有 5h 时自动显示周额度；Codex 仅周套餐沿用 codex-5h 的 id，按 windowMinutes 认作周', () => {
  assert.deepEqual(shown(parseClaudeUsagePayload({ seven_day: { utilization: 18 } }).windows), ['周', '82%', 82, 'ok'])
  const codex = parseCodexUsagePayload({ rate_limit: { primary_window: { used_percent: 70, limit_window_seconds: WEEK_SECONDS } } }).windows
  assert.equal(codex[0].id, 'codex-5h')
  assert.deepEqual(shown(codex), ['周', '30%', 30, 'warn'])
})

test('5h 未上报或没有数值时不参选，改显示周额度', () => {
  const week = { id: 'claude-7d', name: '7 天窗口', windowMinutes: 10080, remainingPct: 82 }
  assert.deepEqual(shown([{ ...claudeBoth[0], usageReported: false }, week]), ['周', '82%', 82, 'ok'])
  assert.deepEqual(shown([{ id: 'claude-5h', name: '5 小时窗口', windowMinutes: 300 }, week]), ['周', '82%', 82, 'ok'])
  assert.deepEqual(shown([{ ...week, remainingPct: undefined, usedPct: 40 }]), ['周', '60%', 60, 'ok'], '只有 usedPct 时换算')
})

test('5h 与周都没有时选最短 windowMinutes，标识随时长变化', () => {
  const win = (windowMinutes, remainingPct) => ({ id: `w-${windowMinutes}`, name: '配额窗口', windowMinutes, remainingPct })
  assert.deepEqual(shown([win(43200, 5), win(1440, 60), win(60, 88)]), ['1h', '88%', 88, 'ok'])
  assert.deepEqual([30, 90, 299, 1440, 4320, 10079, 43200, 44640].map(m => chip([win(m, 50)]).windowLabel),
    ['30m', '1.5h', '5h', '24h', '3d', '周', '月', '月'])
  const grokMonth = parseGrokBillingPayload({ config: { currentPeriod: { type: 'MONTHLY' }, creditUsagePercent: 36 } }).windows
  assert.deepEqual(shown(grokMonth), ['月', '64%', 64, 'ok'])
})

test('缺 windowMinutes 时按 id 或名称识别 5h 与周，认不出的排在最后且不编造标识', () => {
  for (const [five, week] of [
    [{ id: 'kimi-5h' }, { id: 'kimi-7d' }],
    [{ name: '5h' }, { name: '周' }],
    [{ name: '5 小时窗口', windowMinutes: 0 }, { name: '7 天窗口', windowMinutes: 0 }],
    [{ name: '5 hours' }, { name: 'Weekly' }],
    [{ id: 'five_hour' }, { id: 'seven_day' }],
  ]) {
    const name = JSON.stringify([five, week])
    assert.deepEqual(shown([{ ...week, remainingPct: 20 }, { ...five, remainingPct: 95 }]), ['5h', '95%', 95, 'ok'], name)
    assert.deepEqual(shown([{ name: '模型配额', remainingPct: 3 }, { ...week, remainingPct: 20 }]), ['周', '20%', 20, 'warn'], name)
  }
  for (const name of ['Gemini 3.5 High', 'gemini-2.5-high', 'GPT-5 Heavy', '15h', '17 days', '计费周期']) {
    assert.deepEqual(shown([{ name, remainingPct: 70 }]), ['', '70%', 70, 'ok'], name)
  }
})

test('同一时长有多个窗口时取其中最紧的一个，不受更长窗口影响', () => {
  const ag = parseAntigravityQuotaSummary({ groups: [
    { displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.05 }, { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9 }] },
    { displayName: 'Claude/GPT', buckets: [{ bucketId: '3p-5h', window: '5h', remainingFraction: 0.3 }] },
  ] }).windows
  assert.deepEqual(shown(ag), ['5h', '30%', 30, 'warn'])
})

test('提示保留全部已上报窗口，只给当前显示的那个加标记，中英文一致', () => {
  const status = { plan: 'Max' }
  assert.equal(chip(claudeBoth, status).tooltip, 'Demo (Max) · 5 小时窗口 剩余 95%（当前显示） · 7 天窗口 剩余 20%')
  const storage = { getItem: () => null, setItem() {} }
  writeLocale('en', storage)
  try {
    assert.equal(chip(claudeBoth, status).tooltip, 'Demo (Max) · 5-hour window · 95% left (shown) · 7-day window · 20% left')
    assert.deepEqual([chip(claudeBoth).windowLabel, chip([claudeBoth[1]]).windowLabel], ['5h', 'wk'])
  } finally {
    writeLocale('zh', storage)
  }
})

test('没有可用窗口、报错、余额、就绪、未配置、待探活各分支不变，也不带窗口标识', () => {
  const unreported = [{ ...claudeBoth[1], usageReported: false }]
  for (const [windows, status, metric, tone] of [
    [[], { balance: '¥20.83' }, '¥20.83', 'ok'],
    [unreported, { balance: '$3.00', exhausted: true }, '$3.00', 'danger'],
    [unreported, {}, '已订阅', 'ok'],
    [unreported, { plan: 'SuperGrok' }, 'SuperGrok', 'ok'],
    [[], { status: 'ready', configured: true }, '已就绪', 'ok'],
    [[], { status: 'unconfigured', configured: false }, '未配置', 'muted'],
    [[], { status: 'checking' }, '待探活', 'muted'],
    [claudeBoth, { status: 'error', error: 'HTTP 401', stale: true }, '异常', 'danger'],
  ]) {
    const c = chip(windows, status)
    assert.deepEqual([c.metric, c.tone, c.pct, c.windowLabel], [metric, tone, null, undefined], JSON.stringify(status))
  }
  assert.match(chip(claudeBoth, { status: 'error', error: 'HTTP 401', stale: true }).tooltip, /上次有效/)
  assert.equal(selectVisibleQuotaProviders([{ id: 'x', provider: 'kimi', enabled: true }]).visible[0].metric, '待探活')
})

test('额度与用量页仍列出全部窗口，徽标与异常计数仍按最紧窗口', () => {
  const page = describeQuotaProvider(row(claudeBoth))
  assert.deepEqual(page.windows.map(w => [w.name, w.remainingPct]), [['5 小时窗口', 95], ['7 天窗口', 20]])
  assert.deepEqual([page.statusLabel, page.tone, page.remainingText], ['20%', 'warn', '5 小时窗口 剩余 95% · 7 天窗口 剩余 20%'])
  const weekGone = [claudeBoth[0], { ...claudeBoth[1], usedPct: 95, remainingPct: 5 }]
  assert.equal(summarizeQuotaOverview([row(weekGone)]).abnormal, 1)
})
