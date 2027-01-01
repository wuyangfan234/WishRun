import { t as translate } from '../lib/i18n/index.js'
import React from 'react'
import { AlertTriangle } from 'lucide-react'
import { Loading, Skeleton } from './affectui/skeleton-clean.tsx'

// #456 A list has three states that must not look alike: still being read, could not be read, read and empty. Each page
// draws its own empty state, and only for an answer that says so. The other two are drawn here.

/** What a count says while its number is not known. */
export const UNKNOWN_COUNT = '—'

const LIST_WIDTHS = [
  ['46%', '88%', '64%'],
  ['38%', '82%', '56%'],
  ['52%', '86%', '60%'],
  ['42%', '78%', '50%'],
]

export function LoadingState({ testId, variant = 'list', rows = 4, label }) {
  const statusLabel = label || translate('load.loading')
  if (variant === 'detail') {
    return (
      <Loading className="ic-skeleton-detail" label={statusLabel} data-testid={testId}>
        <span className="ic-sr-only">{statusLabel}</span>
        <div className="ic-skeleton-row-head">
          <Skeleton width="58%" height={18} />
          <Skeleton width={68} height={22} radius="var(--radius-full)" />
        </div>
        <div className="ic-skeleton-detail-grid">
          {[0, 1, 2, 3].map(i => (
            <div key={i} className="ic-skeleton-detail-card">
              <Skeleton width="36%" height={11} />
              <Skeleton width="72%" height={14} />
            </div>
          ))}
        </div>
        <div className="ic-skeleton-row">
          <Skeleton width="30%" height={14} />
          <Skeleton width="94%" height={12} />
          <Skeleton width="86%" height={12} />
          <Skeleton width="68%" height={12} />
        </div>
      </Loading>
    )
  }
  if (variant === 'transcript') {
    return (
      <Loading className="ic-skeleton-stage" label={statusLabel} data-testid={testId}>
        <span className="ic-sr-only">{statusLabel}</span>
        {[0, 1].map(i => (
          <div key={i} className="ic-skeleton-row">
            <div className="ic-skeleton-row-head">
              <div className="ic-skeleton-row-meta">
                <Skeleton width={72} height={20} radius="var(--radius-full)" />
                <Skeleton width={54} height={12} />
              </div>
              <Skeleton width={48} height={20} />
            </div>
            <Skeleton width="92%" height={12} />
            <Skeleton width={i === 0 ? '78%' : '62%'} height={12} />
          </div>
        ))}
      </Loading>
    )
  }
  const count = Math.max(1, Math.min(6, rows))
  return (
    <Loading className="ic-skeleton-stage" label={statusLabel} data-testid={testId}>
      <span className="ic-sr-only">{statusLabel}</span>
      {Array.from({ length: count }, (_, i) => {
        const [titleW, line1W, line2W] = LIST_WIDTHS[i % LIST_WIDTHS.length]
        return (
          <div key={i} className="ic-skeleton-row">
            <div className="ic-skeleton-row-head">
              <Skeleton width={titleW} height={14} />
              <div className="ic-skeleton-row-meta">
                <Skeleton width={52} height={18} radius="var(--radius-full)" />
                <Skeleton width={44} height={12} />
              </div>
            </div>
            <Skeleton width={line1W} height={12} />
            <Skeleton width={line2W} height={12} />
          </div>
        )
      })}
    </Loading>
  )
}

/**
 * A read that failed, in the look of the error block of the quota page. `stale`: the page still shows what was read
 * before. It stays on the page until a read works, so `busy` only marks the button.
 */
export function LoadFailed({ title, error, stale = false, busy = false, onRetry, testId }) {
  return (
    <div className="ic-quota-problem is-banner" role="alert" style={{ textAlign: 'left' }} data-testid={testId}>
      <AlertTriangle size={14} strokeWidth={1.8} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="ic-quota-problem-reason">{title}</div>
        <div className="ic-quota-problem-remedy">{error}</div>
        {stale && <div className="ic-quota-problem-remedy">{translate('load.stale')}</div>}
      </div>
      {/* aria-disabled instead of disabled: the button just pressed keeps the focus while the read is on its way. */}
      <button type="button" className="ic-btn sm" style={{ flexShrink: 0, alignSelf: 'center' }} aria-disabled={busy}
        onClick={() => { if (!busy) onRetry() }} data-testid={testId && `${testId}-retry`}>
        {translate(busy ? 'load.retrying' : 'load.retry')}
      </button>
    </div>
  )
}
