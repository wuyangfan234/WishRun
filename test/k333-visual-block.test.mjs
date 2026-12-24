// @tier integration @area topics
// #333 `wishrun-visual` fences: validator limits, the fence scanner shared by kernel and web UI, prose-only reply
// length, chart geometry on awkward numbers, and what the React component emits for hostile or broken input.
// Layout, colours and the badge in a live page are covered by test/k333-visual-render.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  VISUAL_BLOCK_LANG, VISUAL_BLOCK_LIMITS, VISUAL_BLOCK_TYPES, VISUAL_STEP_STATUSES,
  extractVisualSummary, parseVisualBlock, splitVisualBlocks,
} from '../src/shared/visual-block.mjs'
import { buildReplyLengthMeta, countReplyChars, extractDocumentRefs } from '../src/shared/reply-length.mjs'
import { parseBlocks } from '../frontend/src/lib/markdown.js'
import { replyLengthInfo } from '../frontend/src/lib/chat-stream.js'
import { alignSeries, axisLabelIndexes, axisLabelWidth, barScale, formatValue, lineRuns, lineScale, lineX } from '../frontend/src/lib/visual-chart.js'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const frontendDir = join(ROOT, 'frontend')
const noFrontend = !existsSync(join(frontendDir, 'node_modules/esbuild')) && 'frontend/node_modules not installed'

const bar = (over = {}) => ({ v: 1, type: 'bar', title: '标题', summary: '一句话结论', series: [{ name: '耗时', points: [['甲', 1], ['乙', 2]] }], ...over })
const steps = (over = {}) => ({ v: 1, type: 'steps', title: '进度', summary: '走到第二步', steps: [{ label: '一', status: 'done' }, { label: '二', status: 'doing', note: '说明' }], ...over })
const parse = value => parseVisualBlock(typeof value === 'string' ? value : JSON.stringify(value))
const fence = (body, lang = VISUAL_BLOCK_LANG) => `\`\`\`${lang}\n${typeof body === 'string' ? body : JSON.stringify(body)}\n\`\`\``
const points = n => Array.from({ length: n }, (_, i) => [`p${i}`, i])

function reasonOf(value) {
  const res = parse(value)
  assert.equal(res.ok, false, `expected a rejection, got ${JSON.stringify(res)}`)
  return res.reason
}

// ---------------------------------------------------------------------------------------------------------------------
// Validator

test('k333 校验器：三种类型通过，只留下已知字段', () => {
  assert.deepEqual([...VISUAL_BLOCK_TYPES], ['bar', 'line', 'steps'])
  assert.deepEqual([...VISUAL_STEP_STATUSES], ['done', 'doing', 'todo', 'blocked', 'failed'])
  assert.deepEqual(parse(bar({ unit: 's', asOf: '2026-12-21 20:00', onclick: 'x', html: '<b>' })), {
    ok: true,
    block: { type: 'bar', title: '标题', summary: '一句话结论', asOf: '2026-12-21 20:00', unit: 's', series: [{ name: '耗时', points: [['甲', 1], ['乙', 2]] }] },
  })
  assert.equal(parse(bar({ type: 'line' })).block.type, 'line')
  assert.deepEqual(parse(steps({ unit: 's' })).block, {
    type: 'steps', title: '进度', summary: '走到第二步', asOf: '',
    steps: [{ label: '一', status: 'done', note: '' }, { label: '二', status: 'doing', note: '说明' }],
  })
  for (const status of VISUAL_STEP_STATUSES) assert.equal(parse(steps({ steps: [{ label: 'x', status }] })).ok, true, status)
})

test('k333 校验器：compare 与未知类型、错误版本一律无效', () => {
  for (const type of ['compare', 'Bar', 'pie', '', null, 1, undefined, ['bar']]) assert.equal(reasonOf(bar({ type })), 'unknown-type', String(type))
  for (const v of ['1', 2, 0, null, undefined, true]) assert.equal(reasonOf(bar({ v })), 'bad-version', String(v))
  for (const raw of ['[]', 'null', '1', '"x"', 'true']) assert.equal(reasonOf(raw), 'not-object', raw)
  for (const raw of ['', '{', "{'v':1}", '{"v":1,}', '// x\n{"v":1}', '<b>']) assert.equal(reasonOf(raw), 'bad-json', raw)
})

test('k333 校验器：文本必填与 120 字上限按字符计', () => {
  const { maxTextChars } = VISUAL_BLOCK_LIMITS
  assert.equal(maxTextChars, 120)
  for (const field of ['title', 'summary']) {
    for (const bad of [undefined, '', '   ', 1, null, {}, ['x']]) assert.equal(reasonOf(bar({ [field]: bad })), 'missing-text', `${field}=${JSON.stringify(bad)}`)
    assert.equal(parse(bar({ [field]: '😀'.repeat(maxTextChars) })).ok, true, 'code points, not UTF-16 units')
    assert.equal(reasonOf(bar({ [field]: '字'.repeat(maxTextChars + 1) })), 'text-too-long')
  }
  const long = '长'.repeat(maxTextChars + 1)
  assert.equal(reasonOf(bar({ unit: long })), 'text-too-long')
  assert.equal(reasonOf(bar({ asOf: long })), 'text-too-long')
  assert.equal(reasonOf(bar({ series: [{ name: long, points: points(2) }] })), 'text-too-long')
  assert.equal(reasonOf(bar({ series: [{ name: 'a', points: [[long, 1]] }] })), 'text-too-long')
  assert.equal(reasonOf(steps({ steps: [{ label: long, status: 'done' }] })), 'text-too-long')
  assert.equal(reasonOf(steps({ steps: [{ label: 'a', status: 'done', note: long }] })), 'text-too-long')
  assert.equal(reasonOf(bar({ asOf: 20261221 })), 'bad-text')
  assert.equal(reasonOf(steps({ steps: [{ label: 'a', status: 'done', note: ['x'] }] })), 'bad-text')
  assert.equal(parse(bar({ asOf: '', unit: '  ' })).ok, true, 'blank optional text means absent')
})

test('k333 校验器：序列、数据点与步骤的数量和取值边界', () => {
  const series = (count, each) => Array.from({ length: count }, (_, i) => ({ name: `s${i}`, points: points(each) }))
  assert.equal(parse(bar({ series: series(6, 10) })).ok, true, '6 series, 60 points')
  assert.equal(reasonOf(bar({ series: series(7, 1) })), 'too-many-series')
  assert.equal(parse(bar({ series: [{ name: 'a', points: points(60) }] })).ok, true)
  assert.equal(reasonOf(bar({ series: [{ name: 'a', points: points(61) }] })), 'too-many-points')
  assert.equal(reasonOf(bar({ series: [...series(1, 30), ...series(1, 31)] })), 'too-many-points', 'the limit is on the total')
  for (const bad of [undefined, [], {}, 'x']) assert.equal(reasonOf(bar({ series: bad })), 'missing-series')
  for (const bad of [null, [], 'x']) assert.equal(reasonOf(bar({ series: [bad] })), 'bad-series')
  for (const bad of [undefined, [], {}]) assert.equal(reasonOf(bar({ series: [{ name: 'a', points: bad }] })), 'missing-points')
  for (const bad of [['a'], ['a', 1, 2], { label: 'a', value: 1 }, 1]) assert.equal(reasonOf(bar({ series: [{ name: 'a', points: [bad] }] })), 'bad-point')
  for (const bad of ['1', null, '12s', [1], true]) assert.equal(reasonOf(bar({ series: [{ name: 'a', points: [['x', bad]] }] })), 'bad-number', JSON.stringify(bad))
  assert.equal(reasonOf(JSON.stringify(bar()).replace('["甲",1]', '["甲",1e999]')), 'bad-number', '1e999 parses to Infinity')
  assert.equal(parse(bar({ series: [{ name: 'a', points: points(1) }] })).ok, true, 'one bar is fine')
  assert.equal(reasonOf(bar({ type: 'line', series: [{ name: 'a', points: points(1) }] })), 'too-few-points')
  assert.equal(parse(bar({ type: 'line', series: [{ name: 'a', points: points(2) }] })).ok, true)

  const many = n => Array.from({ length: n }, (_, i) => ({ label: `s${i}`, status: 'todo' }))
  assert.equal(parse(steps({ steps: many(12) })).ok, true)
  assert.equal(reasonOf(steps({ steps: many(13) })), 'too-many-steps')
  for (const bad of [undefined, [], {}]) assert.equal(reasonOf(steps({ steps: bad })), 'missing-steps')
  assert.equal(reasonOf(steps({ steps: ['x'] })), 'bad-step')
  assert.equal(reasonOf(steps({ steps: [{ status: 'done' }] })), 'missing-text')
  for (const status of ['Done', 'pending', 'running', '', undefined, null, 1, 'toString']) {
    assert.equal(reasonOf(steps({ steps: [{ label: 'x', status }] })), 'bad-status', String(status))
  }
})

test('k333 校验器：危险键、深度与 8KB 上限对未知字段同样生效', () => {
  const inject = (key, at = '"v":1,') => JSON.stringify(bar()).replace(at, `${at}"${key}":{"x":1},`)
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(reasonOf(inject(key)), 'forbidden-key', key)
    assert.equal(reasonOf(JSON.stringify(bar({ extra: [{ deep: 1 }] })).replace('"deep":1', `"${key}":1`)), 'forbidden-key', `nested ${key}`)
  }
  assert.equal(reasonOf('{"__proto__":{"v":1,"type":"bar","title":"t","summary":"s","series":[{"name":"a","points":[["x",1]]}]}}'), 'forbidden-key')
  assert.equal({}.x, undefined, 'nothing reached Object.prototype')

  const nest = depth => { let v = 1; for (let i = 0; i < depth; i++) v = { d: v }; return v }
  assert.equal(parse(bar({ extra: nest(VISUAL_BLOCK_LIMITS.maxDepth - 1) })).ok, true)
  assert.equal(reasonOf(bar({ extra: nest(VISUAL_BLOCK_LIMITS.maxDepth) })), 'too-deep')

  const { maxBytes } = VISUAL_BLOCK_LIMITS
  assert.equal(maxBytes, 8192)
  const pad = bytes => { const s = JSON.stringify(bar()); return s + ' '.repeat(bytes - Buffer.byteLength(s)) }
  assert.equal(parse(pad(maxBytes)).ok, true, 'exactly 8KB')
  assert.equal(reasonOf(pad(maxBytes + 1)), 'too-large')
  assert.equal(reasonOf(JSON.stringify(bar({ extra: '字'.repeat(2800) }))), 'too-large', 'UTF-8 bytes, not characters')
  assert.equal(reasonOf(`${'['.repeat(4000)}${']'.repeat(4000)}`), 'not-object', 'deep nesting neither throws nor overflows')
  assert.equal(reasonOf(JSON.stringify(bar({ extra: 0 })).replace('"extra":0', `"extra":${'['.repeat(3000)}${']'.repeat(3000)}`)), 'too-deep')
})

test('k333 摘要提取：能取回就取回，取不回就留空，不猜', () => {
  assert.equal(parse(bar({ type: 'compare' })).summary, '一句话结论')
  assert.equal(extractVisualSummary('{"v":1,"summary":"含 \\"引号\\" 与换行\\n", 坏掉'), '含 "引号" 与换行')
  assert.equal(extractVisualSummary('{"summary":"写到一半'), '')
  assert.equal(extractVisualSummary("{'summary':'单引号'}"), '')
  assert.equal(extractVisualSummary('{"summary":123}'), '')
  assert.equal(extractVisualSummary('[{"summary":"数组里"}]'), '')
  assert.equal(extractVisualSummary(null), '')
  assert.equal(Array.from(extractVisualSummary(JSON.stringify({ summary: '长'.repeat(500) }))).length, VISUAL_BLOCK_LIMITS.maxTextChars + 1, 'cut to the limit plus an ellipsis')
})

// ---------------------------------------------------------------------------------------------------------------------
// Fences: kernel and web UI must agree on what is a visual block

const FENCE_CASES = [
  ['闭合的可视块', fence(bar()), 1],
  ['无效内容仍是可视块', fence('not json'), 1],
  ['两块夹正文', `结论\n${fence(bar())}\n中间\n${fence(steps())}\n结尾`, 2],
  ['列表下缩进 3 格', `- 项\n\n   ${fence(bar()).split('\n').join('\n   ')}\n`, 1],
  ['四个反引号', `\`\`\`\`${VISUAL_BLOCK_LANG}\n${JSON.stringify(bar())}\n\`\`\`\``, 1],
  ['围栏后有空格', `\`\`\`${VISUAL_BLOCK_LANG}  \n${JSON.stringify(bar())}\n\`\`\` `, 1],
  ['半截块', `结论\n\`\`\`${VISUAL_BLOCK_LANG}\n{"v":1,"type":"ba`, 0],
  ['只有开头一行', `\`\`\`${VISUAL_BLOCK_LANG}`, 0],
  ['语言名大小写不同', fence(bar(), 'Wishrun-Visual'), 0],
  ['语言名多后缀', fence(bar(), 'wishrun-visual-2'), 0],
  ['语言名多前缀', fence(bar(), 'x-wishrun-visual'), 0],
  ['语言名后跟参数', fence(bar(), 'wishrun-visual bar'), 0],
  ['json 代码块', fence(bar(), 'json'), 0],
  ['正文提到语言名', `请用 \`${VISUAL_BLOCK_LANG}\` 画图`, 0],
  ['嵌在四反引号示例里', `\`\`\`\`md\n${fence(bar())}\n\`\`\`\``, 0],
  ['波浪线围栏', `~~~${VISUAL_BLOCK_LANG}\n{}\n~~~`, 0],
]

test('k333 围栏：内核计数与前端分块一致，只认闭合且语言名严格相等', () => {
  for (const [name, text, want] of FENCE_CASES) {
    const { prose, count } = splitVisualBlocks(text)
    assert.equal(count, want, `kernel: ${name}`)
    assert.equal(parseBlocks(text).filter(b => b.visual).length, want, `web: ${name}`)
    if (!want) assert.equal(prose, text, `${name}: prose is the untouched input`)
    else assert.ok(!prose.includes('"v":1'), `${name}: no block JSON left in the prose`)
  }
  assert.equal(splitVisualBlocks(FENCE_CASES[2][1]).prose, '结论\n中间\n结尾')
})

test('k333 围栏：其他代码块的分块结果没有多出字段', () => {
  assert.deepEqual(parseBlocks(fence('{"v":1}', 'json')), [{ type: 'code', lang: 'json', code: '{"v":1}' }])
  assert.deepEqual(parseBlocks(fence('a\n  b', '')), [{ type: 'code', lang: '', code: 'a\n  b' }])
  assert.deepEqual(parseBlocks(`\`\`\`${VISUAL_BLOCK_LANG}\n{"v":1`), [{ type: 'code', lang: VISUAL_BLOCK_LANG, code: '{"v":1' }], 'half-streamed block')
  assert.deepEqual(parseBlocks(fence('{}')), [{ type: 'code', lang: VISUAL_BLOCK_LANG, code: '{}', visual: true }])
})

// ---------------------------------------------------------------------------------------------------------------------
// Reply length

test('k333 字数：没有可视块的回复，判定与改动前完全一致', () => {
  const samples = [
    '', ' ', '短句', '字'.repeat(1200), '字'.repeat(1201), '😀'.repeat(1201), 'a\r\nb\r\n', null, undefined,
    `${'长'.repeat(1500)}\n\n[报告](/api/documents/doc-example-report "3000 字")`,
    fence('x'.repeat(2000), 'js'), fence(bar(), 'json'), `\`\`\`${VISUAL_BLOCK_LANG}\n${'x'.repeat(1300)}`, `用 ${VISUAL_BLOCK_LANG} 画图${'。'.repeat(1200)}`,
  ]
  for (const text of samples) {
    for (const limit of [undefined, 400, 1200, 4000]) {
      const meta = buildReplyLengthMeta(text, limit)
      const { proseChars, visualBlocks, ...before } = meta
      const charCount = countReplyChars(text)
      const replyLimit = limit ?? 1200
      assert.deepEqual(before, { charCount, replyLimit, overLength: charCount > replyLimit, docRefs: extractDocumentRefs(text) })
      assert.equal(proseChars, charCount)
      assert.equal(visualBlocks, 0)
    }
  }
})

test('k333 字数：可视块不计入上限，正文超限照样提示', () => {
  const block = fence(bar({ series: [{ name: '耗时', points: Array.from({ length: 60 }, (_, i) => [`第 ${i} 次门禁`, i]) }] }))
  assert.ok(countReplyChars(block) > 1000)
  const under = `${'字'.repeat(1199)}\n${block}`
  const meta = buildReplyLengthMeta(under, 1200)
  assert.deepEqual(meta, { charCount: countReplyChars(under), proseChars: 1199, visualBlocks: 1, replyLimit: 1200, overLength: false, docRefs: [] })
  assert.ok(meta.charCount > meta.replyLimit, 'the whole reply is longer than the limit')
  const over = buildReplyLengthMeta(`${'字'.repeat(1201)}\n${block}\n${block}`, 1200)
  assert.equal(over.proseChars, 1201)
  assert.equal(over.visualBlocks, 2)
  assert.equal(over.overLength, true)
  assert.equal(buildReplyLengthMeta(`${fence('x'.repeat(3000))}\n短`, 1200).overLength, false, 'an invalid block is not prose either')
})

test('k333 徽标：优先正文字数，旧消息没有 proseChars 时回退到全文字数', () => {
  assert.deepEqual(replyLengthInfo({ charCount: 2400, proseChars: 300, visualBlocks: 2, replyLimit: 1200, overLength: false }),
    { charCount: 300, visualBlocks: 2, replyLimit: 1200, overLength: false })
  assert.deepEqual(replyLengthInfo({ charCount: 1300, replyLimit: 1200, overLength: true }),
    { charCount: 1300, visualBlocks: 0, replyLimit: 1200, overLength: true })
  assert.deepEqual(replyLengthInfo({ charCount: 900, replyLimit: 1200, overLength: false }),
    { charCount: 900, visualBlocks: 0, replyLimit: 1200, overLength: false })
  assert.deepEqual(replyLengthInfo({ charCount: 800, proseChars: 0, visualBlocks: 1, replyLimit: 400 }),
    { charCount: 0, visualBlocks: 1, replyLimit: 400, overLength: false }, 'zero prose is a value, not a missing one')
  for (const meta of [undefined, null, {}, { charCount: '9' }]) assert.equal(replyLengthInfo(meta), null)
})

// ---------------------------------------------------------------------------------------------------------------------
// Geometry

const one = values => [{ name: 'a', points: values.map((v, i) => [`p${i}`, v]) }]
const EXTREMES = [
  [0, 0, 0], [5, 5, 5], [-3, -3], [-5, 0, 5], [1e-320, 2e-320], [Number.MAX_VALUE, -Number.MAX_VALUE], [Number.MAX_VALUE, Number.MAX_VALUE],
  [1e15, 1e15 + 1], [0.1, 0.2, 0.3], [-1, -1000], [1, 1e12], [Number.MIN_VALUE, 0], [-0, 0],
]

test('k333 几何：零、负数、全等与极大极小值都落在绘图区内', () => {
  for (const values of EXTREMES) {
    const label = JSON.stringify(values)
    const bars = barScale(one(values))
    for (const value of values) {
      const { left, width } = bars.bar(value)
      assert.ok(left >= 0 && width >= 0 && left + width <= 100 + 1e-9, `bar ${label}: ${left}+${width}`)
    }
    const scale = lineScale(one(values))
    assert.ok(scale.ticks.length >= 1 && scale.ticks.length <= 13 && scale.ticks.every(Number.isFinite), `ticks ${label}: ${scale.ticks}`)
    for (const value of [...values, ...scale.ticks]) {
      const y = scale.y(value)
      assert.ok(y >= 0 && y <= 100, `line ${label}: y(${value})=${y}`)
    }
  }
  const mixed = barScale(one([-5, 0, 5]))
  assert.equal(mixed.zero, 50)
  assert.deepEqual(mixed.bar(-5), { left: 0, width: 50, negative: true })
  assert.deepEqual(mixed.bar(5), { left: 50, width: 50, negative: false })
  assert.equal(barScale(one([2, 4])).bar(2).width, 50, 'bars start at zero, so half the value is half the length')
  assert.equal(lineScale(one([5, 5])).y(5), 50, 'equal values sit mid-height')
  assert.deepEqual(lineScale(one([217, 645])).ticks, [200, 400, 600, 800])
})

test('k333 几何：序列对齐、重复标签与缺点断线', () => {
  const rows = alignSeries([
    { name: 'a', points: [['一', 1], ['三', 3], ['三', 4]] },
    { name: 'b', points: [['一', 10], ['二', 20], ['三', 30]] },
  ])
  assert.deepEqual(rows, [
    { label: '一', values: [1, 10] }, { label: '二', values: [null, 20] }, { label: '三', values: [3, 30] }, { label: '三', values: [4, null] },
  ])
  const runs = lineRuns(rows, 0, lineScale([{ points: [['x', 0], ['y', 4]] }]))
  assert.deepEqual(runs.map(run => run.map(p => p[2])), [[0], [2, 3]], 'the gap is not bridged')
  assert.equal(alignSeries([{ points: [['constructor', 1], ['__proto__', 2]] }]).length, 2, 'labels are data, not object keys')
  assert.deepEqual([lineX(0, 1), lineX(0, 3), lineX(2, 3)], [50, 0, 100])
  assert.deepEqual(axisLabelIndexes(3), [0, 1, 2])
  assert.deepEqual(axisLabelIndexes(8), [0, 2, 4, 7])
  assert.deepEqual(axisLabelIndexes(9), [0, 2, 4, 6, 8])
  assert.deepEqual(axisLabelIndexes(60), [0, 12, 24, 36, 48, 59])
  for (let count = 1; count <= 60; count++) {
    const picked = axisLabelIndexes(count)
    assert.ok(picked.length <= 6 && picked[0] === 0 && picked.at(-1) === count - 1 && new Set(picked).size === picked.length, `${count}: ${picked}`)
    const width = axisLabelWidth(picked, count)
    const spans = picked.map((at, i) => { const x = lineX(at, count); return count < 2 || (i && i < picked.length - 1) ? [x - width / 2, x + width / 2] : i ? [x - width, x] : [x, x + width] })
    for (let i = 1; i < spans.length; i++) assert.ok(spans[i][0] > spans[i - 1][1], `${count} points: axis labels ${i - 1} and ${i} touch`)
  }
  assert.equal(formatValue(1234.5), '1,234.5')
  assert.equal(formatValue(0), '0')
  assert.equal(formatValue(1.7976931348623157e308), '1.80e+308')
})

/** Runs in a child process: a tick loop that cannot end must be killed there, not hang this test run. */
function probeNeighbours() {
  const bits = new DataView(new ArrayBuffer(8))
  const nextUp = x => { bits.setFloat64(0, x); bits.setBigUint64(0, bits.getBigUint64(0) + 1n); return bits.getFloat64(0) }
  const pairs = [[0.3, 0.30000000000000004], [Number.MAX_VALUE - 2 ** 970, Number.MAX_VALUE], [2 ** 53 - 1, 2 ** 53], [1e15, 1e15 + 0.125], [Number.MIN_VALUE, 2 * Number.MIN_VALUE]]
  for (let e = -1070; e < 1023; e += 3) for (const m of [1, 1.1, 1.7]) pairs.push([m * 2 ** e, nextUp(m * 2 ** e)])
  for (const [a, b] of pairs) for (const [lo, hi] of [[a, b], [-b, -a]]) {
    const { ticks, y } = lineScale([{ points: [['甲', lo], ['乙', hi]] }])
    process.stdout.write(`${JSON.stringify({ lo, hi, ticks, ys: [y(lo), y(hi)] })}\n`)
  }
}

test('k333 几何：相邻浮点数的刻度循环有上界，不会卡住页面', () => {
  const chart = JSON.stringify(new URL('../frontend/src/lib/visual-chart.js', import.meta.url).href)
  const child = spawnSync(process.execPath, ['--max-old-space-size=128', '--input-type=module', '-e', `import { lineScale } from ${chart}\n(${probeNeighbours})()`],
    { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 })
  const lines = child.stdout.trim().split('\n').filter(Boolean)
  assert.equal(child.status, 0, `lineScale did not return (${child.error?.code || child.signal}) after ${lines.length} pairs, last: ${lines.at(-1)}`)
  const results = lines.map(line => JSON.parse(line))
  assert.equal(results.length, 2 * (5 + 698 * 3), 'every pair came back')
  assert.deepEqual(results[0].ticks, [0.3, 0.30000000000000004])
  for (const { lo, hi, ticks, ys } of results) {
    assert.ok(ticks.length >= 2 && ticks.length <= 13 && ticks.every(Number.isFinite), `${lo}..${hi}: ticks ${ticks}`)
    assert.ok(ys.every(y => y >= 0 && y <= 100) && ys[1] <= ys[0], `${lo}..${hi}: heights ${ys}`)
  }
  assert.deepEqual(results[0].ys, [100, 0], 'the smallest possible rise is still drawn as a rise')
})

const lines = (...labels) => labels.map((list, si) => ({ name: `s${si}`, points: list.map((label, i) => [label, i + 1]) }))
const axis = series => alignSeries(series).map(row => row.label)
/** Rows a series occupies, in the order of its own points. Rising means it is drawn in the order it was written. */
const rowsOf = (series, si) => { const rows = alignSeries(series); return series[si].points.map(([label, value]) => rows.findIndex(r => r.label === label && r.values[si] === value)) }
const rising = list => list.every((at, i) => at >= 0 && (!i || at > list[i - 1]))

test('k333 横轴：有完整序列时按它的顺序，缺点的序列不会把趋势画反', () => {
  const week = lines(['周一', '周三'], ['周二', '周三'], ['周一', '周二', '周三'])
  const rows = alignSeries(week)
  assert.deepEqual(rows, [
    { label: '周一', values: [1, null, 1] }, { label: '周二', values: [null, 1, 2] }, { label: '周三', values: [2, 2, 3] },
  ])
  const scale = lineScale(week)
  const [third] = lineRuns(rows, 2, scale)
  assert.deepEqual(third.map(p => p[2]), [0, 1, 2])
  assert.ok(third[0][0] < third[1][0] && third[1][0] < third[2][0] && third[0][1] > third[1][1] && third[1][1] > third[2][1], '1→2→3 rises from left to right')
  assert.deepEqual(lineRuns(rows, 0, scale).map(run => run.map(p => p[2])), [[0], [2]], 'the missing Tuesday still breaks the first line')
  assert.deepEqual(alignSeries(week), rows, 'same input, same order')

  assert.deepEqual(axis(lines(['二', '一'], ['一', '二', '三'])), ['一', '二', '三'], 'a shorter reversed series does not turn the complete one around')
  assert.deepEqual(axis(lines(['一', '二', '三'], ['三', '二', '一'])), ['一', '二', '三'], 'two complete series: the first one decides')
  assert.deepEqual(axis(lines(['三', '二', '一'], ['一', '二', '三'])), ['三', '二', '一'], 'and it is the position that decides, not the content')
  assert.deepEqual(axis(lines(['丙'], ['乙', '甲', '丙'], ['甲', '乙', '丙'])), ['乙', '甲', '丙'])
})

test('k333 横轴：没有完整序列时，互不矛盾的序列都保持自己的顺序', () => {
  assert.deepEqual(axis(lines(['一', '二', '四'], ['一', '三', '四'])), ['一', '二', '三', '四'])
  assert.deepEqual(axis(lines(['二', '三'], ['一', '二'])), ['一', '二', '三'])
  assert.deepEqual(axis(lines(['一', '二', '三'], ['一', '九'], ['八'])), ['一', '二', '三', '九', '八'], 'labels nothing places go to the end, in order of appearance')
  // Every choice of three series out of the 15 non-empty subsets of a four-label axis.
  const subsets = Array.from({ length: 15 }, (_, i) => ['一', '二', '三', '四'].filter((_, bit) => (i + 1) & (1 << bit)))
  for (const a of subsets) for (const b of subsets) for (const c of subsets) {
    const series = lines(a, b, c)
    for (const si of [0, 1, 2]) assert.ok(rising(rowsOf(series, si)), `${a} | ${b} | ${c}: axis ${axis(series)}`)
    assert.equal(alignSeries(series).length, new Set([...a, ...b, ...c]).size)
  }
})

// ---------------------------------------------------------------------------------------------------------------------
// Component output

const XSS = '<img src=x onerror=alert(1)>'
const SCRIPT = '</span><script>alert(1)</script>'
const JS_URL = '[点我](javascript:alert(1))'
const ATTR = '" onmouseover="alert(1)" x="'

const withSeries = (name, label, over = {}) => bar({ series: [{ name, points: [[label, 1], ['b', 2]] }, { name: 'z', points: [['b', 3]] }], ...over })

/** [name, body, expected data-type or invalid reason, text that must appear escaped] */
const HOSTILE = [
  ['标题里的标签', bar({ title: XSS }), 'bar', XSS],
  ['摘要里的脚本', bar({ summary: SCRIPT }), 'bar', SCRIPT],
  ['单位里的标签', bar({ unit: XSS }), 'bar', XSS],
  ['数据时点里的标签', bar({ asOf: XSS }), 'bar', XSS],
  ['序列名里的标签', withSeries(XSS, 'a'), 'bar', XSS],
  ['条形标签冲出属性', withSeries('a', ATTR), 'bar', ATTR],
  ['折线序列名冲出属性', withSeries(ATTR, 'a', { type: 'line' }), 'line', ATTR],
  ['折线标签里的脚本', withSeries('a', SCRIPT, { type: 'line' }), 'line', SCRIPT],
  ['javascript 链接写在摘要', bar({ summary: JS_URL }), 'bar', JS_URL],
  ['外链图片写在摘要', bar({ summary: '![x](https://example.com/a.png)' }), 'bar', '![x](https://example.com/a.png)'],
  ['步骤名里的标签', steps({ steps: [{ label: XSS, status: 'done' }] }), 'steps', XSS],
  ['步骤说明里的脚本', steps({ steps: [{ label: 'a', status: 'failed', note: SCRIPT }] }), 'steps', SCRIPT],
  ['状态冒充类名', steps({ steps: [{ label: 'a', status: 'done" onclick="alert(1)' }] }), 'bad-status', '走到第二步'],
  ['HTML 字段', bar({ type: 'html', html: SCRIPT }), 'unknown-type', '一句话结论'],
  ['compare 类型', bar({ type: 'compare' }), 'unknown-type', '一句话结论'],
  ['无效块的摘要带脚本', bar({ type: 'compare', summary: SCRIPT }), 'unknown-type', SCRIPT],
  ['内容不是 JSON', `${SCRIPT}{oops`, 'bad-json', SCRIPT],
  ['原型污染键', '{"v":1,"__proto__":{"type":"bar"},"summary":"可取回"}', 'forbidden-key', '可取回'],
  ['数字写成字符串', bar({ series: [{ name: 'a', points: [['x', '12s']] }] }), 'bad-number', '一句话结论'],
  ['超过 8KB', bar({ extra: 'x'.repeat(9000) }), 'too-large', '一句话结论'],
  ['空内容', '', 'bad-json', ''],
]

const ALLOWED_TAGS = new Set(['figure', 'figcaption', 'div', 'p', 'span', 'strong', 'ul', 'ol', 'li', 'i', 'svg', 'line', 'polyline', 'path', 'circle', 'rect',
  'details', 'summary', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'button', 'pre', 'code'])
const ALLOWED_ATTRS = new Set(['class', 'style', 'title', 'open', 'scope', 'type', 'role', 'focusable', 'xmlns', 'width', 'height', 'viewBox', 'preserveAspectRatio',
  'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'd', 'points', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry'])

/** Every tag and attribute React wrote. Text is escaped, so any "<" followed by a letter is real markup. */
function auditMarkup(html, label) {
  for (const [, tag, attrs] of html.matchAll(/<([a-zA-Z][\w:-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*\/?>/g)) {
    assert.ok(ALLOWED_TAGS.has(tag), `${label}: unexpected <${tag}>`)
    for (const [, name, value = ''] of attrs.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) {
      assert.ok(ALLOWED_ATTRS.has(name) || /^(?:data|aria)-/.test(name), `${label}: unexpected attribute ${name} on <${tag}>`)
      if (name === 'style') assert.match(value, /^(?:(?:--viz-zero|--viz-label|left|top|width|grid-row):(?:-?[\d.]+%|0|span \d)(?:;|$))+$/, `${label}: style="${value}"`)
    }
  }
  assert.equal([...html.matchAll(/<[a-zA-Z]/g)].length, [...html.matchAll(/<([a-zA-Z][\w:-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*\/?>/g)].length, `${label}: every tag was audited`)
}
const escapeHtml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

let components
/** The real components, bundled once and rendered to static markup in Node. */
const loadComponents = () => components ??= bundleComponents()

async function bundleComponents() {
  const esbuild = createRequire(join(frontendDir, 'package.json'))('esbuild')
  const root = makeTempRoot('ic-k333-ssr-')
  try {
    const outfile = join(root, 'k333.cjs')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          "import RichContent from './src/components/RichContent.jsx'",
          "import { AssistantMessage } from './src/components/ChatStream.jsx'",
          'export const rich = content => renderToStaticMarkup(<RichContent content={content} />)',
          'export const message = lengthInfo => renderToStaticMarkup(<AssistantMessage chatId="m" lengthInfo={lengthInfo}>x</AssistantMessage>)',
        ].join('\n'),
        resolveDir: frontendDir,
        loader: 'jsx',
      },
      bundle: true, format: 'cjs', platform: 'node', jsx: 'automatic', outfile, logLevel: 'silent',
    })
    return createRequire(import.meta.url)(outfile)
  } finally {
    removeTempRoot(root)
  }
}

test('k333 组件：恶意与异常内容只作为文本出现，无效块给出原因、摘要和原文', { skip: noFrontend }, async () => {
  const { rich } = await loadComponents()
  assert.ok(HOSTILE.length >= 15)
  for (const [name, body, kind, text] of HOSTILE) {
    const html = rich(`前文\n\n${fence(body)}\n\n后文`)
    const figure = html.slice(html.indexOf('<figure'), html.indexOf('</figure>') + 9)
    assert.ok(figure.startsWith('<figure'), `${name}: rendered as a visual block`)
    auditMarkup(figure, name)
    if (VISUAL_BLOCK_TYPES.includes(kind)) assert.ok(figure.includes(`data-testid="visual-block" data-type="${kind}"`), `${name}: ${figure.slice(0, 200)}`)
    else {
      assert.ok(figure.includes(`data-testid="visual-block-invalid" data-reason="${kind}"`), `${name}: ${figure.slice(0, 200)}`)
      assert.match(figure, /<strong>可视块无效<\/strong>/, name)
      assert.match(figure, /<summary>查看原文<\/summary>/, name)
      assert.ok(figure.includes('ic-md-codeblock'), `${name}: the source stays readable`)
      const recovered = extractVisualSummary(typeof body === 'string' ? body : JSON.stringify(body))
      assert.equal(figure.includes('data-testid="visual-block-summary"'), Boolean(recovered), name)
      assert.equal(/<details[^>]* open=""/.test(figure), !recovered, `${name}: source is unfolded only when there is no summary`)
    }
    assert.ok(figure.includes(escapeHtml(text)), `${name}: text is kept, escaped`)
    assert.ok(html.includes('前文') && html.includes('后文'), `${name}: surrounding prose is untouched`)
  }
})

test('k333 组件：半截块和其他语言的代码块仍是普通代码块', { skip: noFrontend }, async () => {
  const { rich } = await loadComponents()
  const code = JSON.stringify(bar())
  const plain = rich(fence(code, 'json'))
  assert.ok(!plain.includes('ic-viz'))
  for (const lang of ['Wishrun-Visual', 'wishrun-visual-2']) assert.equal(rich(fence(code, lang)), plain.replaceAll('json', lang), lang)
  const half = rich(`\`\`\`${VISUAL_BLOCK_LANG}\n${code.slice(0, 30)}`)
  assert.ok(half.includes('ic-md-codeblock') && !half.includes('ic-viz') && !half.includes('可视块无效'), 'no flash of an error while streaming')
})

test('k333 组件：图里每个数值和状态都有文字，不只靠颜色', { skip: noFrontend }, async () => {
  const { rich } = await loadComponents()
  const bars = rich(fence(bar({ unit: 'KB', series: [{ name: '变化', points: [['看板', -38], ['设置', 0], ['图标', 21]] }] })))
  assert.deepEqual([...bars.matchAll(/ic-viz-bar-value ic-viz-num">([^<]*)</g)].map(m => m[1]), ['-38', '0', '21'])
  assert.equal([...bars.matchAll(/ic-viz-fill/g)].length, 2, 'a zero draws no bar')
  assert.equal([...bars.matchAll(/is-negative/g)].length, 1)
  assert.match(bars, /单位：KB/)

  const line = rich(fence(bar({ type: 'line', series: [{ name: '构建', points: [['一', 1], ['二', 2]] }, { name: '审查', points: [['一', 3]] }] })))
  assert.match(line, /<tr><th scope="row">二<\/th><td class="ic-viz-num">2<\/td><td class="ic-viz-num">—<\/td><\/tr>/, 'data table, missing value shown as a dash')
  assert.match(line, /1 → 2/)

  const flow = rich(fence(steps({ steps: VISUAL_STEP_STATUSES.map(status => ({ label: status, status })) })))
  assert.deepEqual([...flow.matchAll(/ic-viz-step-status">([^<]*)</g)].map(m => m[1]), ['已完成', '进行中', '未开始', '受阻', '未通过'])
})

test('k333 组件：字数徽标写明正文字数不含可视块；超限时文案、样式与未超限一致（#371）', { skip: noFrontend }, async () => {
  const { message } = await loadComponents()
  // [class, title, data-over, text]
  const badge = meta => /<span class="(ic-msg-len[^"]*)" title="([^"]*)"[^>]*data-over="(\w+)"[^>]*>(.*?)<\/span>/.exec(message(replyLengthInfo(meta)))?.slice(1, 5)
  assert.deepEqual(badge({ charCount: 2400, proseChars: 300, visualBlocks: 2, replyLimit: 1200 }),
    ['ic-msg-len', '正文 300 字，不含 2 个可视块（上限 1200 字）', 'false', '本条 300 字'])
  assert.deepEqual(badge({ charCount: 2400, proseChars: 1300, visualBlocks: 1, replyLimit: 1200 }),
    ['ic-msg-len', '正文 1300 字，不含 1 个可视块（上限 1200 字）', 'true', '本条 1300 字'])
  const zh = (await import('../frontend/src/lib/i18n/zh.js')).default
  const fill = (key, vars) => zh[key].replace(/\{(\w+)\}/g, (_, k) => vars[k])
  assert.deepEqual(badge({ charCount: 900, replyLimit: 1200 }), ['ic-msg-len', fill('chat.charactersLimit', { charCount: 900, replyLimit: 1200 }), 'false', fill('chat.chars2', { charCount: 900 })])
  // #371: over the limit only `data-over` differs. No warning class, no "over limit" in the text or the tooltip.
  assert.deepEqual(badge({ charCount: 2314, replyLimit: 1200, overLength: true }),
    ['ic-msg-len', fill('chat.charactersLimit', { charCount: 2314, replyLimit: 1200 }), 'true', '本条 2314 字'])
  for (const meta of [{ charCount: 2314, replyLimit: 1200 }, { charCount: 2400, proseChars: 1300, visualBlocks: 1, replyLimit: 1200 }]) {
    assert.doesNotMatch(message(replyLengthInfo(meta)), /is-over|超限|超过设置上限/)
  }
})

test('k333 约束：渲染路径不写 innerHTML，也不带链接与图片', () => {
  for (const file of ['frontend/src/components/VisualBlock.jsx', 'frontend/src/lib/visual-chart.js', 'src/shared/visual-block.mjs']) {
    const source = readFileSync(join(ROOT, file), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML|\beval\b|new Function|href=|src=|<a\b|<img|<script|https?:/, file)
  }
})
