// #333 Pure geometry for `wishrun-visual` charts (no DOM, no JSX; tested directly in Node).
// Input is a block that already passed parseVisualBlock, so labels are strings and values are finite numbers. Finite
// does not mean small: every ratio here is taken after scaling, so ±1.7e308 never overflows into Infinity or NaN.

export const MAX_AXIS_LABELS = 6

/**
 * Order of all categories, given each series' own list of them. The most complete series leads (the first one on a
 * tie), so a series that has every category is drawn exactly in its own order. A category the leader lacks goes where
 * its own series puts it, or to the end when nothing places it. Where two series disagree the more complete one wins.
 */
function axisOrder(chains) {
  const leading = [...chains].sort((a, b) => b.length - a.length)
  const before = new Map(leading.flat().map(key => [key, new Set()])) // key -> every key that has to come earlier
  for (const chain of leading) {
    chain.slice(1).forEach((key, i) => {
      const earlier = [chain[i], ...before.get(chain[i])]
      if (earlier.includes(key)) return
      for (const [other, set] of before) if (other === key || set.has(key)) earlier.forEach(k => set.add(k))
    })
  }
  const left = new Set(before.keys())
  return [...before.keys()].map(() => {
    const next = [...left].find(key => ![...before.get(key)].some(k => left.has(k)))
    left.delete(next)
    return next
  })
}

/**
 * Categories in reading order, each with one value per series (null = that series has no such point).
 * Repeated labels inside one series stay separate points: the n-th "Mon" only lines up with another series' n-th "Mon".
 */
export function alignSeries(series) {
  const labels = new Map()
  const chains = series.map(item => {
    const seen = new Map()
    return item.points.map(([label]) => {
      const nth = (seen.get(label) || 0) + 1
      seen.set(label, nth)
      labels.set(`${nth}:${label}`, label)
      return `${nth}:${label}`
    })
  })
  const rows = new Map(axisOrder(chains).map(key => [key, { label: labels.get(key), values: series.map(() => null) }]))
  chains.forEach((chain, si) => chain.forEach((key, pi) => { rows.get(key).values[si] = series[si].points[pi][1] }))
  return [...rows.values()]
}

const allValues = series => series.flatMap(item => item.points.map(point => point[1]))

/** Fraction of [lo, hi] at `value`, 0..1. Halved operands keep hi - lo finite for the largest doubles. */
function fraction(value, lo, hi) {
  const span = hi / 2 - lo / 2
  if (!(span > 0)) return 0
  return Math.min(1, Math.max(0, (value / 2 - lo / 2) / span))
}

/**
 * Bars always start at zero. Percentages of the track width: `zero` is the baseline; each bar runs from `left` for
 * `width`. All-zero data has no scale, so every width is 0 and only the printed values speak.
 */
export function barScale(series) {
  const values = allValues(series)
  const lo = Math.min(0, ...values)
  const hi = Math.max(0, ...values)
  const zero = fraction(0, lo, hi) * 100
  return {
    zero,
    hasNegative: lo < 0,
    bar(value) {
      const end = fraction(value, lo, hi) * 100
      return { left: Math.min(zero, end), width: Math.abs(end - zero), negative: value < 0 }
    },
  }
}

function niceStep(rough) {
  const power = 10 ** Math.floor(Math.log10(rough))
  const unit = rough / power
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10) * power
}

/**
 * Value axis of a line chart: round ticks that enclose the data. Falls back to the raw range when rounding cannot be
 * exact (subnormal or near-overflow magnitudes, neighbouring doubles). Equal values get one unit of room so the line
 * sits mid-height.
 */
export function lineScale(series, want = 4) {
  const values = allValues(series)
  let lo = Math.min(...values)
  let hi = Math.max(...values)
  if (lo === hi) {
    const pad = Math.abs(lo) / 2 || 1
    lo = Math.max(lo - pad, -Number.MAX_VALUE)
    hi = Math.min(hi + pad, Number.MAX_VALUE)
  }
  const step = niceStep((hi - lo) / want)
  const first = Math.floor(lo / step)
  const last = Math.ceil(hi / step)
  let ticks = []
  // Beyond 2^53 adding 1 to an index may not change it, and the loop would never end.
  const countable = Number.isSafeInteger(first) && Number.isSafeInteger(last)
  if (countable && Number.isFinite(step) && step > 0 && last - first <= want * 3) {
    for (let i = first; i <= last; i++) ticks.push(Number((i * step).toPrecision(12)))
  }
  if (ticks.length < 2 || !ticks.every(Number.isFinite) || new Set(ticks).size !== ticks.length) ticks = [...new Set([lo, hi])]
  const min = Math.min(lo, ticks[0])
  const max = Math.max(hi, ticks.at(-1))
  return { ticks, y: value => 100 - fraction(value, min, max) * 100 }
}

/** X position (percent) of row `i` out of `count`; a single position sits in the middle. */
export const lineX = (i, count) => (count > 1 ? (i / (count - 1)) * 100 : 50)

/** Unbroken runs of one series, as [x, y, rowIndex]. A missing category breaks the line instead of being bridged. */
export function lineRuns(rows, si, scale) {
  const runs = []
  let run = []
  rows.forEach((row, i) => {
    const value = row.values[si]
    if (value === null) {
      if (run.length) runs.push(run)
      run = []
      return
    }
    run.push([lineX(i, rows.length), scale.y(value), i])
  })
  if (run.length) runs.push(run)
  return runs
}

/** Row indexes whose category label is drawn: every n-th one plus the last. One too close to the last gives way. */
export function axisLabelIndexes(count, max = MAX_AXIS_LABELS) {
  const last = count - 1
  const step = count <= max ? 1 : Math.ceil(last / (max - 1))
  const picked = []
  for (let i = 0; i < last; i += step) if (i === 0 || last - i > step / 2) picked.push(i)
  return [...picked, last]
}

/**
 * Widest a category label may get, in percent of the plot, without touching its neighbour. Edge labels grow inwards
 * from the end and the others from their centre, so an edge pair needs one and a half widths per gap.
 */
export function axisLabelWidth(indexes, count) {
  if (indexes.length < 3) return 48
  return Math.min(...indexes.slice(1).map((at, i) => lineX(at, count) - lineX(indexes[i], count))) * 0.64
}

/** Plain digits for everyday magnitudes, exponent form for values that would print as hundreds of zeros. */
export function formatValue(value, locale = 'en') {
  const size = Math.abs(value)
  if (size !== 0 && (size >= 1e15 || size < 1e-6)) return value.toExponential(2)
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(value)
}
