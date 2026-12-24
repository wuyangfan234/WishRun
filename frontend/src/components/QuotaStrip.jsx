import { localeTag, t as translate, useI18n } from '../lib/i18n/index.js'
import React, { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronRight, Gauge, RefreshCw } from 'lucide-react'
import { QUOTA_STRIP_LIMIT, computeQuotaScrollState, selectVisibleQuotaProviders } from '../lib/quota-strip.js'

const EMPTY_SCROLL_STATE = Object.freeze({ scrollable: false, canScrollLeft: false, canScrollRight: false })

/**
 * #39 / #172 Slim single-row workbench quota strip (demotes Diagnostics & Quota from primary nav).
 * Renders only enabled quotaProviders from state; every click opens the 额度与用量 page (#78), never Settings.
 * Chips stay on a single horizontally scrollable row across viewports, with dynamic edge fade cues when overflowing.
 */
const QuotaStrip = memo(function QuotaStrip({
  providers = [],
  refreshing = false,
  onOpenQuota,
  onRefreshAll,
}) {
  useI18n()
  const locale = localeTag()
  const leadId = useId()
  const chipsRef = useRef(null)
  const [scrollState, setScrollState] = useState(EMPTY_SCROLL_STATE)
  const { visible, extraCount } = useMemo(
    () => selectVisibleQuotaProviders(providers, QUOTA_STRIP_LIMIT),
    [locale, providers],
  )

  const syncScrollState = useCallback(() => {
    const el = chipsRef.current
    if (!el) return
    const next = computeQuotaScrollState({
      scrollLeft: el.scrollLeft,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    })
    setScrollState(prev => (
      prev.scrollable === next.scrollable
      && prev.canScrollLeft === next.canScrollLeft
      && prev.canScrollRight === next.canScrollRight
        ? prev
        : next
    ))
  }, [])

  useEffect(() => {
    const el = chipsRef.current
    if (!el) return undefined
    let active = true
    const measure = () => {
      if (active) syncScrollState()
    }
    measure()
    const rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measure) : 0
    let ro = null
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(measure)
      ro.observe(el)
    }
    window.addEventListener('resize', measure, { passive: true })
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(measure).catch(() => {})
    }
    return () => {
      active = false
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      ro?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [syncScrollState, visible, extraCount, locale])

  const handleTrackKeyDown = useCallback(e => {
    const el = chipsRef.current
    if (!el || e.target !== el) return
    const step = Math.max(72, Math.round(el.clientWidth * 0.6))
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      el.scrollLeft += step
      syncScrollState()
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      el.scrollLeft = Math.max(0, el.scrollLeft - step)
      syncScrollState()
    } else if (e.key === 'Home') {
      e.preventDefault()
      el.scrollLeft = 0
      syncScrollState()
    } else if (e.key === 'End') {
      e.preventDefault()
      el.scrollLeft = Math.max(0, el.scrollWidth - el.clientWidth)
      syncScrollState()
    }
  }, [syncScrollState])

  const chipsClassName = [
    'ic-quota-chips',
    scrollState.scrollable ? 'is-scrollable' : '',
    scrollState.canScrollLeft ? 'has-fade-left' : '',
    scrollState.canScrollRight ? 'has-fade-right' : '',
  ].filter(Boolean).join(' ')

  return (
    <div className="ic-quota-strip" role="region" aria-label={translate('quotaStrip.quotaAndCredentialStatus')} data-testid="workbench-quota-strip">
      <button
        type="button"
        className="ic-quota-lead"
        onClick={onOpenQuota}
        title={translate('quotaStrip.openQuotaUsage')}
        data-testid="quota-strip-open"
      >
        <Gauge size={14} strokeWidth={1.7} />
        <span id={leadId}>{translate('nav.quotaShort')}</span>
      </button>

      <div
        ref={chipsRef}
        className={chipsClassName}
        role="group"
        aria-labelledby={leadId}
        tabIndex={scrollState.scrollable ? 0 : undefined}
        onScroll={syncScrollState}
        onKeyDown={handleTrackKeyDown}
        data-testid="quota-strip-chips"
        data-scrollable={scrollState.scrollable ? 'true' : 'false'}
      >
        {visible.length === 0 ? (
          <button
            type="button"
            className="ic-quota-chip is-muted"
            onClick={onOpenQuota}
            title={translate('quotaStrip.addOrEnableAMonitorIn')}
            data-testid="quota-strip-empty"
          >
            <span className="ic-quota-dot is-muted" aria-hidden="true" />
            <span>{translate('quotaStrip.configureQuotaMonitoring')}</span>
          </button>
        ) : (
          visible.map(item => (
            <button
              key={item.id}
              type="button"
              className={`ic-quota-chip is-${item.tone}`}
              onClick={onOpenQuota}
              title={item.tooltip}
              aria-label={item.tooltip}
              data-testid={`quota-strip-chip-${item.id}`}
            >
              <span className={`ic-quota-dot is-${item.tone}`} aria-hidden="true" />
              <span className="ic-quota-name">{item.shortName}</span>
              <strong className="ic-quota-val">{item.windowLabel ? `${item.windowLabel} ${item.metric}` : item.metric}</strong>
              {item.pct !== null && (
                <span className="ic-quota-mini-bar" aria-hidden="true">
                  <span
                    className={`ic-quota-mini-fill is-${item.tone}`}
                    style={{ width: `${Math.max(4, Math.min(100, item.pct))}%` }}
                  />
                </span>
              )}
            </button>
          ))
        )}

        {extraCount > 0 && (
          <button
            type="button"
            className="ic-quota-chip is-muted"
            onClick={onOpenQuota}
            title={translate('quotaStrip.viewAllActiveMonitorsInQuota')}
            data-testid="quota-strip-more-count"
          >
            <span>+{extraCount}</span>
          </button>
        )}
      </div>

      <div className="ic-quota-acts">
        {onRefreshAll && (
          <button
            type="button"
            className="ic-quota-action-btn"
            onClick={onRefreshAll}
            disabled={refreshing}
            title={translate('quotaStrip.refreshCredentialsAndQuotaChecks')}
            aria-label={translate('quotaStrip.refreshQuota')}
            data-testid="quota-strip-refresh"
          >
            <RefreshCw size={13} strokeWidth={1.7} className={refreshing ? 'ic-spin' : ''} />
          </button>
        )}
        <button
          type="button"
          className="ic-quota-more"
          onClick={onOpenQuota}
          title={translate('quotaStrip.openQuotaUsage')}
          aria-label={translate('quotaStrip.openQuotaUsageDetails')}
          data-testid="quota-strip-detail"
        >
          <span>{translate('quotaStrip.details')}</span>
          <ChevronRight size={13} strokeWidth={1.7} />
        </button>
      </div>
    </div>
  )
})

export default QuotaStrip
