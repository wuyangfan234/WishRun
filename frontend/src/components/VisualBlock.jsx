import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useMemo } from 'react'
import { Check, Circle, CircleDotDashed, Pause, TriangleAlert, X } from 'lucide-react'
import { parseVisualBlock } from '../../../src/shared/visual-block.mjs'
import { alignSeries, axisLabelIndexes, axisLabelWidth, barScale, formatValue, lineRuns, lineScale, lineX } from '../lib/visual-chart.js'

// #333 Renders one `wishrun-visual` fence. The model's strings only ever become React text nodes or `title`
// attributes, its numbers only become percentages: no innerHTML, no links, no external resources, no scripts.

const STEP_LOOK = {
  done: { Icon: Check, get label() { return translate('visual.stepDone') } },
  doing: { Icon: CircleDotDashed, get label() { return translate('visual.stepDoing') } },
  todo: { Icon: Circle, get label() { return translate('visual.stepTodo') } },
  blocked: { Icon: Pause, get label() { return translate('visual.stepBlocked') } },
  failed: { Icon: X, get label() { return translate('visual.stepFailed') } },
}

const LIMIT_REASONS = new Set(['too-large', 'too-deep', 'text-too-long', 'too-many-series', 'too-many-points', 'too-many-steps'])

function invalidReason(reason) {
  if (reason === 'bad-json') return translate('visual.reasonJson')
  if (reason === 'unknown-type') return translate('visual.reasonType')
  if (LIMIT_REASONS.has(reason)) return translate('visual.reasonLimit')
  return translate('visual.reasonFields')
}

const pct = n => `${Number(n.toFixed(3))}%`
const show = value => (value === null ? '—' : formatValue(value, localeTag()))

function Legend({ series, detail = null }) {
  if (series.length < 2 && !detail) return null
  return (
    <ul className="ic-viz-legend">
      {series.map((item, si) => (
        <li key={si}>
          <i className={`ic-viz-key is-s${si + 1}`} aria-hidden="true" />
          <span>{item.name}</span>
          {detail && <span className="ic-viz-num">{detail(item)}</span>}
        </li>
      ))}
    </ul>
  )
}

function BarChart({ series }) {
  const rows = alignSeries(series)
  const scale = barScale(series)
  return (
    <>
      <Legend series={series} />
      <ul className={`ic-viz-bars${series.length > 1 ? ' is-grouped' : ''}`} style={{ '--viz-zero': pct(scale.zero) }}>
        {rows.map((row, ri) => (
          <li key={ri}>
            <span className="ic-viz-bar-label" style={{ gridRow: `span ${series.length}` }} title={row.label}>{row.label}</span>
            {row.values.map((value, si) => {
              const bar = value === null ? null : scale.bar(value)
              return (
                <React.Fragment key={si}>
                  <span className="ic-viz-track" aria-hidden="true">
                    {bar && bar.width > 0 && (
                      <i className={`ic-viz-fill is-s${si + 1}${bar.negative ? ' is-negative' : ''}`} style={{ left: pct(bar.left), width: pct(bar.width) }} />
                    )}
                  </span>
                  <span className="ic-viz-bar-value ic-viz-num">
                    {series.length > 1 && <span className="ic-sr-only">{series[si].name} </span>}
                    {show(value)}
                  </span>
                </React.Fragment>
              )
            })}
          </li>
        ))}
      </ul>
    </>
  )
}

/** First and last value of a single line, on the side of the dot the line does not leave from. */
function endLabels(run) {
  const first = run[0]
  const last = run.at(-1)
  if (run.length < 2) return [{ at: first, side: 'above', edge: '' }]
  return [
    { at: first, side: run[1][1] < first[1] ? 'below' : 'above', edge: 'is-start' },
    { at: last, side: run.at(-2)[1] < last[1] ? 'below' : 'above', edge: 'is-end' },
  ]
}

function LineChart({ series }) {
  const rows = alignSeries(series)
  const scale = lineScale(series)
  const runs = series.map((_, si) => lineRuns(rows, si, scale))
  const labels = axisLabelIndexes(rows.length)
  const middle = labels[Math.floor(labels.length / 2)]
  const ends = series.length === 1 ? endLabels(runs[0][0]) : []
  // A value printed under a dot near the bottom edge would land on the category labels: move those down.
  const low = ends.some(({ at, side }) => side === 'below' && at[1] > 90)
  const edgeOf = i => (rows.length < 2 ? '' : i === 0 ? ' is-start' : i === rows.length - 1 ? ' is-end' : i === middle ? '' : ' is-minor')
  return (
    <>
      <Legend series={series} detail={series.length > 1 ? item => `${show(item.points[0][1])} → ${show(item.points.at(-1)[1])}` : null} />
      <div className={`ic-viz-line${low ? ' is-low' : ''}`}>
        <div className="ic-viz-yaxis ic-viz-num" aria-hidden="true">
          {scale.ticks.map(tick => <span key={tick} style={{ top: pct(scale.y(tick)) }}>{show(tick)}</span>)}
        </div>
        <div className="ic-viz-plot" aria-hidden="true">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false">
            {scale.ticks.map(tick => <line key={tick} className="ic-viz-grid" x1="0" x2="100" y1={scale.y(tick)} y2={scale.y(tick)} />)}
            {runs.map((list, si) => list.map((run, ri) => (
              <polyline key={`${si}-${ri}`} className={`ic-viz-path is-s${si + 1}`} points={run.map(([x, y]) => `${x.toFixed(3)},${y.toFixed(3)}`).join(' ')} />
            )))}
          </svg>
          {runs.map((list, si) => list.flat().map(([x, y, i]) => (
            <i key={`${si}-${i}`} className={`ic-viz-dot is-s${si + 1}`} style={{ left: pct(x), top: pct(y) }}
              title={`${series.length > 1 ? `${series[si].name} · ` : ''}${rows[i].label}: ${show(rows[i].values[si])}`} />
          )))}
          {ends.map(({ at: [x, y, i], side, edge }) => (
            <span key={i} className={`ic-viz-end ic-viz-num is-${side} ${edge}`} style={{ left: pct(x), top: pct(y) }}>{show(rows[i].values[0])}</span>
          ))}
        </div>
        <div className="ic-viz-xaxis" style={{ '--viz-label': pct(axisLabelWidth(labels, rows.length)) }} aria-hidden="true">
          {labels.map(i => <span key={i} className={edgeOf(i).trim()} style={{ left: pct(lineX(i, rows.length)) }} title={rows[i].label}>{rows[i].label}</span>)}
        </div>
      </div>
      <details className="ic-viz-more">
        <summary>{translate('visual.showData')}</summary>
        <div className="ic-viz-table-wrap">
          <table className="ic-viz-table">
            <thead>
              <tr><th scope="col">{translate('visual.item')}</th>{series.map((item, si) => <th key={si} scope="col">{item.name}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}><th scope="row">{row.label}</th>{row.values.map((value, si) => <td key={si} className="ic-viz-num">{show(value)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  )
}

function StepFlow({ steps }) {
  return (
    <ol className="ic-viz-steps">
      {steps.map((step, i) => {
        const { Icon, label } = STEP_LOOK[step.status]
        return (
          <li key={i} className={`is-${step.status}`} data-status={step.status}>
            <span className="ic-viz-step-icon" aria-hidden="true"><Icon size={13} strokeWidth={2.4} /></span>
            <div className="ic-viz-step-body">
              <div className="ic-viz-step-head">
                <span className="ic-viz-step-label">{step.label}</span>
                <span className="ic-viz-step-status">{label}</span>
              </div>
              {step.note && <div className="ic-viz-step-note">{step.note}</div>}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

/** `children` is the block's source as an ordinary code block; only the fallback shows it. */
export default function VisualBlock({ code, children }) {
  const parsed = useMemo(() => parseVisualBlock(code), [code])
  if (!parsed.ok) {
    return (
      <figure className="ic-viz is-invalid" data-testid="visual-block-invalid" data-reason={parsed.reason}>
        <div className="ic-viz-invalid-head">
          <TriangleAlert size={14} aria-hidden="true" />
          <strong>{translate('visual.invalid')}</strong>
          <span>{invalidReason(parsed.reason)}</span>
        </div>
        {parsed.summary && <p className="ic-viz-summary" data-testid="visual-block-summary">{parsed.summary}</p>}
        <details className="ic-viz-more" open={!parsed.summary}>
          <summary>{translate('visual.showSource')}</summary>
          {children}
        </details>
      </figure>
    )
  }
  const { block } = parsed
  const meta = [
    block.unit && translate('visual.unit', { unit: block.unit }),
    block.asOf && translate('visual.asOf', { asOf: block.asOf }),
  ].filter(Boolean)
  return (
    <figure className="ic-viz" data-testid="visual-block" data-type={block.type}>
      <figcaption>
        <div className="ic-viz-title">{block.title}</div>
        <p className="ic-viz-summary" data-testid="visual-block-summary">{block.summary}</p>
        {meta.length > 0 && <div className="ic-viz-meta">{meta.map((text, i) => <span key={i}>{text}</span>)}</div>}
      </figcaption>
      {block.type === 'bar' && <BarChart series={block.series} />}
      {block.type === 'line' && <LineChart series={block.series} />}
      {block.type === 'steps' && <StepFlow steps={block.steps} />}
    </figure>
  )
}
