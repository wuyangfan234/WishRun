import { t as translate } from '../lib/i18n/index.js'
import React, { useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Columns2,
  FileDiff,
  GitBranch,
  Image as ImageIcon,
  Layers,
  Lock,
  MoveHorizontal,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  XCircle,
} from 'lucide-react'
import { orderedRiskDimensions, summarizeHostFacts } from '../lib/card-deck.js'

function formatDurationCompact(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1000) return `${Math.round(n)}ms`
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`
  return `${(n / 60_000).toFixed(1)}m`
}

function SafeShotImage({ item, roleLabel, onZoom, testId }) {
  const [broken, setBroken] = useState(false)
  if (!item?.src || broken) {
    return (
      <div className="ic-deck-shot-missing" data-testid={testId ? `${testId}-missing` : undefined}>
        <ImageIcon size={16} aria-hidden="true" />
        <span>{translate('deckMedia.imageUnavailable')}</span>
      </div>
    )
  }
  const alt = item.label || roleLabel || translate('deckMedia.after')
  return (
    <button
      type="button"
      className="ic-deck-shot-btn"
      onClick={() => onZoom?.(item)}
      title={translate('deckMedia.zoomHint')}
      aria-label={`${alt} · ${translate('deckMedia.zoomHint')}`}
      data-testid={testId}
    >
      <img
        className="ic-deck-shot-img"
        src={item.src}
        alt={alt}
        loading="lazy"
        onError={() => setBroken(true)}
      />
    </button>
  )
}

/**
 * Pure declarative Before/After visual comparison viewer.
 * Supports Side-by-side, interactive Curtain Slider, and Before/After Toggle, plus `New` badge when `!before`.
 * Every image src is pre-validated through WishRun's safe attachment / repo-asset channels.
 */
export function CardBeforeAfterCompare({ item, onZoom }) {
  const [mode, setMode] = useState('sbs') // 'sbs' | 'slider' | 'toggle'
  const [sliderPos, setSliderPos] = useState(50)
  const [toggleSide, setToggleSide] = useState('after') // 'before' | 'after'
  const [sliderBroken, setSliderBroken] = useState({ before: false, after: false })
  const stageRef = useRef(null)

  const hasBoth = Boolean(item?.before?.src && item?.after?.src)
  const title = item?.label || (item?.isNew ? translate('deckMedia.after') : `${translate('deckMedia.before')} / ${translate('deckMedia.after')}`)
  const sideSubLabel = sideItem => {
    if (!sideItem) return ''
    if (sideItem.fileName && sideItem.fileName !== title) return sideItem.fileName
    if (sideItem.label && sideItem.label !== title) return sideItem.label
    return ''
  }
  const beforeDetail = sideSubLabel(item?.before)
  const afterDetail = sideSubLabel(item?.after)

  const updatePosFromPointer = clientX => {
    const el = stageRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (!rect.width) return
    const pct = Math.max(0, Math.min(100, Math.round(((clientX - rect.left) / rect.width) * 100)))
    setSliderPos(pct)
  }

  const handlePointerDown = e => {
    e.currentTarget.setPointerCapture?.(e.pointerId)
    updatePosFromPointer(e.clientX)
  }

  const handlePointerMove = e => {
    if (!(e.buttons & 1)) return
    updatePosFromPointer(e.clientX)
  }

  return (
    <div className="ic-deck-compare-card" data-testid={`deck-compare-${item.id}`}>
      <div className="ic-deck-compare-head">
        <div className="ic-deck-compare-label">
          <Columns2 size={14} aria-hidden="true" />
          <span>{title}</span>
          {item.isNew && (
            <span className="ic-badge accent" data-testid="compare-new-badge">{translate('deckMedia.newBadge')}</span>
          )}
        </div>
        {hasBoth && (
          <div className="ic-deck-compare-modes" role="tablist" aria-label={translate('deckMedia.compareModeLabel')}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'sbs'}
              aria-label={translate('deckMedia.modeSideBySide')}
              aria-describedby={`compare-mode-${item.id}-sbs-tooltip`}
              className={`ic-deck-compare-mode-btn${mode === 'sbs' ? ' active' : ''}`}
              onClick={() => setMode('sbs')}
              data-testid="compare-mode-sbs"
            >
              {translate('deckMedia.modeSideBySide')}
              <span id={`compare-mode-${item.id}-sbs-tooltip`} className="ic-deck-compare-mode-tooltip" role="tooltip">
                {translate('deckMedia.modeSideBySideHint')}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'slider'}
              aria-label={translate('deckMedia.modeSlider')}
              aria-describedby={`compare-mode-${item.id}-slider-tooltip`}
              className={`ic-deck-compare-mode-btn${mode === 'slider' ? ' active' : ''}`}
              onClick={() => setMode('slider')}
              data-testid="compare-mode-slider"
            >
              {translate('deckMedia.modeSlider')}
              <span id={`compare-mode-${item.id}-slider-tooltip`} className="ic-deck-compare-mode-tooltip" role="tooltip">
                {translate('deckMedia.modeSliderHint')}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'toggle'}
              aria-label={translate('deckMedia.modeToggle')}
              aria-describedby={`compare-mode-${item.id}-toggle-tooltip`}
              className={`ic-deck-compare-mode-btn${mode === 'toggle' ? ' active' : ''}`}
              onClick={() => setMode('toggle')}
              data-testid="compare-mode-toggle"
            >
              {translate('deckMedia.modeToggle')}
              <span id={`compare-mode-${item.id}-toggle-tooltip`} className="ic-deck-compare-mode-tooltip" role="tooltip">
                {translate('deckMedia.modeToggleHint')}
              </span>
            </button>
          </div>
        )}
      </div>

      <div className="ic-deck-compare-body">
        {!hasBoth ? (
          <div className="ic-deck-compare-sbs is-single">
            <figure className="ic-deck-shot-figure">
              <figcaption className="ic-deck-shot-cap">
                <span>{item.after ? translate('deckMedia.after') : translate('deckMedia.before')}</span>
                {item.caption && <span>{item.caption}</span>}
              </figcaption>
              <SafeShotImage
                item={item.after || item.before}
                roleLabel={item.after ? translate('deckMedia.after') : translate('deckMedia.before')}
                onZoom={onZoom}
                testId={`compare-single-${item.id}`}
              />
            </figure>
          </div>
        ) : mode === 'sbs' ? (
          <div className="ic-deck-compare-sbs" data-testid="compare-view-sbs">
            <figure className="ic-deck-shot-figure" data-compare-role="before">
              <figcaption className="ic-deck-shot-cap">
                <span className="ic-badge" data-testid={`compare-before-badge-${item.id}`}>{translate('deckMedia.before')}</span>
                {beforeDetail && <span className="ic-deck-shot-sub" title={beforeDetail}>{beforeDetail}</span>}
              </figcaption>
              <SafeShotImage
                item={item.before}
                roleLabel={translate('deckMedia.before')}
                onZoom={onZoom}
                testId={`compare-before-${item.id}`}
              />
            </figure>
            <figure className="ic-deck-shot-figure" data-compare-role="after">
              <figcaption className="ic-deck-shot-cap">
                <span className="ic-badge accent" data-testid={`compare-after-badge-${item.id}`}>{translate('deckMedia.after')}</span>
                {afterDetail && <span className="ic-deck-shot-sub" title={afterDetail}>{afterDetail}</span>}
              </figcaption>
              <SafeShotImage
                item={item.after}
                roleLabel={translate('deckMedia.after')}
                onZoom={onZoom}
                testId={`compare-after-${item.id}`}
              />
            </figure>
          </div>
        ) : mode === 'slider' ? (
          <div data-testid="compare-view-slider">
            {sliderBroken.before || sliderBroken.after ? (
              <div className="ic-deck-shot-missing">
                <ImageIcon size={16} aria-hidden="true" />
                <span>{translate('deckMedia.imageUnavailable')}</span>
              </div>
            ) : (
              <>
                <div
                  ref={stageRef}
                  className="ic-deck-slider-stage"
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  data-testid="compare-slider-stage"
                >
                  <img
                    className="ic-deck-slider-layer"
                    src={item.after.src}
                    alt={item.after.label || translate('deckMedia.after')}
                    onError={() => setSliderBroken(prev => ({ ...prev, after: true }))}
                  />
                  <div
                    className="ic-deck-slider-before"
                    style={{ clipPath: `inset(0 ${100 - sliderPos}% 0 0)` }}
                    data-testid="compare-slider-clip"
                  >
                    <img
                      className="ic-deck-slider-layer"
                      src={item.before.src}
                      alt={item.before.label || translate('deckMedia.before')}
                      onError={() => setSliderBroken(prev => ({ ...prev, before: true }))}
                    />
                  </div>
                  <span className="ic-deck-slider-tag is-before">{translate('deckMedia.before')}</span>
                  <span className="ic-deck-slider-tag is-after">{translate('deckMedia.after')}</span>
                  <div className="ic-deck-slider-divider" style={{ left: `${sliderPos}%` }} aria-hidden="true">
                    <span className="ic-deck-slider-knob">
                      <MoveHorizontal size={13} />
                    </span>
                  </div>
                </div>
                <div className="ic-deck-slider-range-row" style={{ marginTop: '8px' }}>
                  <span>{translate('deckMedia.before')}</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={sliderPos}
                    onChange={e => setSliderPos(Number(e.target.value))}
                    className="ic-deck-slider-range"
                    aria-label={translate('deckMedia.sliderAria', { percent: sliderPos })}
                    data-testid="compare-slider-input"
                  />
                  <span>{translate('deckMedia.after')}</span>
                </div>
              </>
            )}
          </div>
        ) : (
          <div data-testid="compare-view-toggle">
            <div className="ic-deck-toggle-bar" style={{ marginBottom: '8px' }}>
              <div className="ic-deck-compare-modes" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={toggleSide === 'before'}
                  className={`ic-deck-compare-mode-btn${toggleSide === 'before' ? ' active' : ''}`}
                  onClick={() => setToggleSide('before')}
                  data-testid="compare-toggle-before"
                >
                  {translate('deckMedia.before')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={toggleSide === 'after'}
                  className={`ic-deck-compare-mode-btn${toggleSide === 'after' ? ' active' : ''}`}
                  onClick={() => setToggleSide('after')}
                  data-testid="compare-toggle-after"
                >
                  {translate('deckMedia.after')}
                </button>
              </div>
              <span className="ic-deck-toggle-status" data-testid="compare-toggle-status">
                <span className="ic-hint">{translate('deckMedia.toggleShowing')}</span>
                <span className={`ic-badge${toggleSide === 'after' ? ' accent' : ''}`}>
                  {toggleSide === 'before' ? translate('deckMedia.before') : translate('deckMedia.after')}
                </span>
              </span>
            </div>
            <SafeShotImage
              item={toggleSide === 'before' ? item.before : item.after}
              roleLabel={toggleSide === 'before' ? translate('deckMedia.before') : translate('deckMedia.after')}
              onZoom={onZoom}
              testId={`compare-toggle-img-${toggleSide}`}
            />
            {item.caption && <div className="ic-hint">{item.caption}</div>}
          </div>
        )}
        {hasBoth && (
          <div className="ic-deck-compare-foot">
            {item.caption && mode !== 'toggle' && <span className="ic-hint">{item.caption}</span>}
            <span className="ic-hint">{translate('deckMedia.compareHint')}</span>
          </div>
        )}
      </div>
    </div>
  )
}

export function CardStandaloneImages({ images = [], redactedCount = 0, onZoom, showHeading = true }) {
  if (!images.length && !redactedCount) return null
  const layout = images.length === 1 ? 'single' : images.length === 2 ? 'double' : 'grid'
  return (
    <div className="ic-deck-evidence">
      {images.length > 0 && (
        <>
          {showHeading && (
            <div className="ic-deck-section-title">
              <ImageIcon size={13} aria-hidden="true" />
              <span>{translate('deckMedia.standaloneEvidence')}</span>
            </div>
          )}
          <div className="ic-deck-thumb-grid" data-layout={layout} data-testid="deck-standalone-images">
            {images.map((img, idx) => {
              const roleNorm = String(img.role || '').toLowerCase()
              const roleBadgeText = roleNorm === 'before'
                ? translate('deckMedia.before')
                : roleNorm === 'after'
                  ? translate('deckMedia.after')
                  : translate('deckMedia.roleEvidence')
              const roleBadgeTone = roleNorm === 'after' ? ' accent' : ''
              const displayLabel = img.label || img.fileName || ''
              return (
                <figure key={`${img.src}-${idx}`} className="ic-deck-shot-figure">
                  <SafeShotImage item={img} roleLabel={displayLabel || roleBadgeText} onZoom={onZoom} testId={`deck-evidence-img-${idx}`} />
                  <figcaption className="ic-deck-shot-cap">
                    <span className={`ic-badge${roleBadgeTone}`}>{roleBadgeText}</span>
                    {displayLabel && <span className="ic-deck-shot-sub" title={displayLabel}>{displayLabel}</span>}
                  </figcaption>
                  {img.caption && <div className="ic-hint">{img.caption}</div>}
                </figure>
              )
            })}
          </div>
        </>
      )}
      {redactedCount > 0 && (
        <div className="ic-hint" data-testid="deck-redacted-notice">
          <Lock size={12} style={{ verticalAlign: '-2px', marginRight: '5px' }} aria-hidden="true" />
          {translate('deckMedia.redactedNotice', { count: redactedCount })}
        </div>
      )}
    </div>
  )
}

const BLOCKER_KEY_MAP = Object.freeze({
  deploy_redline_pending: 'deckMedia.blockerDeploy',
  test_gate_not_passed: 'deckMedia.blockerGate',
  test_gate_sha_mismatch: 'deckMedia.blockerGateSha',
  worktree_dirty: 'deckMedia.blockerDirty',
  review_stale: 'deckMedia.blockerReviewStale',
  head_sha_mismatch: 'deckMedia.blockerReviewSha',
  review_not_approved: 'deckMedia.blockerReviewPending',
  deliverable_insufficient: 'deckMedia.blockerDeliverable',
})

/**
 * Read-only host-authoritative facts bar rendered exclusively from kernel-generated snapshot data.
 * Test gate Skipped (!executed) is never shown as passed.
 */
export function CardHostFactsBar({ card, liveSnapshot = null }) {
  const facts = summarizeHostFacts(card, liveSnapshot)
  if (!facts) return null
  const { gate, review, diff, deliveryState } = facts

  const gateTone = gate?.status === 'passed'
    ? (gate.headMatchesCurrent === false ? 'is-warn' : 'is-success')
    : gate?.status === 'failed'
      ? 'is-danger'
      : gate?.status === 'skipped'
        ? 'is-warn'
        : ''

  const gateText = gate
    ? (gate.status === 'passed'
        ? `${translate('deckMedia.gatePassed')} · rc=0${gate.durationMs != null ? ` (${formatDurationCompact(gate.durationMs)})` : ''}`
        : gate.status === 'failed'
          ? `${translate('deckMedia.gateFailed')} · rc=${gate.exitCode ?? '—'}`
          : gate.status === 'skipped'
            ? translate('deckMedia.gateSkipped')
            : translate('deckMedia.gateUnconfigured'))
    : ''

  const reviewTone = review?.status === 'approved'
    ? 'is-success'
    : review?.status === 'stale'
      ? 'is-danger'
      : review?.status === 'changes_requested' || review?.status === 'inconclusive'
        ? 'is-warn'
        : ''

  const reviewText = review
    ? (review.status === 'approved'
        ? `${translate('deckMedia.reviewApproved')}${review.reviewSha ? ` · ${review.reviewSha.slice(0, 8)}` : ''}`
        : review.status === 'stale'
          ? translate('deckMedia.reviewStale')
          : review.status === 'changes_requested'
            ? translate('deckMedia.reviewChanges')
            : review.status === 'inconclusive'
              ? translate('deckMedia.reviewInconclusive')
              : translate('deckMedia.reviewPending'))
    : ''

  return (
    <section
      className="ic-deck-facts-bar"
      aria-label={translate('deckMedia.factsTitle')}
      data-testid="deck-facts-bar"
    >
      <div className="ic-deck-facts-top">
        <span className="ic-deck-facts-heading">
          <ShieldCheck size={13} aria-hidden="true" />
          <span>{translate('deckMedia.factsTitle')}</span>
        </span>
        <span className="ic-badge" data-testid="deck-facts-readonly">
          <Lock size={10} aria-hidden="true" />
          {translate('deckMedia.factsReadonly')}
        </span>
      </div>

      <div className="ic-deck-facts-chips">
        {gate && (
          <span
            className={`ic-deck-fact-pill ${gateTone}`}
            data-testid="deck-fact-gate"
            data-gate-status={gate.status}
            title={gate.summary || gateText}
          >
            {gate.status === 'passed' ? <CheckCircle2 size={13} aria-hidden="true" />
              : gate.status === 'failed' ? <XCircle size={13} aria-hidden="true" />
                : <Terminal size={13} aria-hidden="true" />}
            <span>{gateText}</span>
            {gate.headMatchesCurrent === false && (
              <span className="ic-badge warn">{translate('deckMedia.gateShaMismatch')}</span>
            )}
          </span>
        )}

        {review && (
          <span
            className={`ic-deck-fact-pill ${reviewTone}`}
            data-testid="deck-fact-review"
            data-review-status={review.status}
            title={review.staleReason || [review.reviewerAgentName, review.reviewerModel].filter(Boolean).join(' · ') || reviewText}
          >
            {review.status === 'approved' ? <ShieldCheck size={13} aria-hidden="true" />
              : review.status === 'stale' ? <ShieldAlert size={13} aria-hidden="true" />
                : <AlertTriangle size={13} aria-hidden="true" />}
            <span>{reviewText}</span>
          </span>
        )}

        {diff && (
          <span className="ic-deck-fact-pill" data-testid="deck-fact-diff">
            <FileDiff size={13} aria-hidden="true" />
            <span>{translate('deckMedia.diffFiles', { files: diff.nonGeneratedFiles })}</span>
            <span className="ic-deck-fact-diff-add">+{diff.nonGeneratedAdditions}</span>
            <span className="ic-deck-fact-diff-del">-{diff.nonGeneratedDeletions}</span>
            {diff.generatedFiles > 0 && (
              <span className="ic-hint">({translate('deckMedia.diffGeneratedStripped', { count: diff.generatedFiles })})</span>
            )}
          </span>
        )}

        {facts.todo?.mergeCommitSha && (
          <span className="ic-deck-fact-pill is-success ic-mono" data-testid="deck-fact-merged-sha">
            <CheckCircle2 size={13} aria-hidden="true" />
            <span>{translate('deckMedia.mergedSha', { sha: facts.todo.mergeCommitSha.slice(0, 8) })}</span>
          </span>
        )}

        {diff?.headSha && !facts.todo?.mergeCommitSha && (
          <span className="ic-deck-fact-pill ic-mono" data-testid="deck-fact-sha">
            <GitBranch size={12} aria-hidden="true" />
            <span>{diff.headSha.slice(0, 8)}</span>
          </span>
        )}

        {diff && diff.worktreeClean !== null && (
          <span className={`ic-deck-fact-pill ${diff.worktreeClean ? '' : 'is-danger'}`} data-testid="deck-fact-worktree">
            {diff.worktreeClean ? translate('deckMedia.worktreeClean') : translate('deckMedia.worktreeDirty')}
          </span>
        )}

        {Number(diff?.baseDrift?.behind || 0) > 0 && (
          <span className="ic-deck-fact-pill is-warn" data-testid="deck-fact-drift">
            {translate('deckMedia.baseBehind', { count: diff.baseDrift.behind })}
          </span>
        )}

        {deliveryState?.uiConfirmPending && (
          <span
            className="ic-deck-fact-pill is-warn"
            data-testid="deck-fact-ui-pending"
            title={deliveryState.uiChangedPaths?.length ? deliveryState.uiChangedPaths.join(', ') : translate('deckMedia.uiPending')}
          >
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{translate('deckMedia.uiPending')}</span>
          </span>
        )}

        {deliveryState?.uiConfirmed && !deliveryState?.uiConfirmPending && (
          <span className="ic-deck-fact-pill is-success" data-testid="deck-fact-ui-confirmed">
            <CheckCircle2 size={13} aria-hidden="true" />
            <span>{translate('deckMedia.uiConfirmed')}</span>
          </span>
        )}

        {deliveryState?.reasons?.includes('manual_merge') && !deliveryState?.deployPending && (
          <span className="ic-deck-fact-pill" data-testid="deck-fact-manual-merge">
            <GitBranch size={12} aria-hidden="true" />
            <span>{translate('deckMedia.manualMerge')}</span>
          </span>
        )}

        {deliveryState?.deployPending && (
          <span className="ic-deck-fact-pill is-danger" data-testid="deck-fact-deploy-redline">
            {translate('deckMedia.deployRedline')}
          </span>
        )}

        {deliveryState?.unreviewedMergePending && (
          <span className="ic-deck-fact-pill is-warn" data-testid="deck-fact-unreviewed-merge">
            {translate('deckMedia.unreviewedMerge')}
          </span>
        )}
      </div>

      {deliveryState?.blockingReasons?.length > 0 && (
        <div className="ic-deck-facts-blockers" data-testid="deck-fact-blockers">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            {translate('deckMedia.blockerPrefix')}
            {deliveryState.blockingReasons.map(r => (BLOCKER_KEY_MAP[r] ? translate(BLOCKER_KEY_MAP[r]) : r)).join(' · ')}
          </span>
        </div>
      )}
    </section>
  )
}

const RISK_DIM_LABEL_KEYS = Object.freeze({
  blastRadius: 'deckMedia.riskBlastRadius',
  behavior: 'deckMedia.riskBehavior',
  undo: 'deckMedia.riskUndo',
  evidence: 'deckMedia.riskEvidence',
  sensitivity: 'deckMedia.riskSensitivity',
  novelty: 'deckMedia.riskNovelty',
  dependencies: 'deckMedia.riskDependencies',
})

const RISK_LEVEL_META = Object.freeze({
  low: { key: 'deckMedia.riskLow', tone: 'info', radius: 0.34 },
  medium: { key: 'deckMedia.riskMedium', tone: 'warn', radius: 0.67 },
  high: { key: 'deckMedia.riskHigh', tone: 'danger', radius: 1.0 },
})

/**
 * 7-dimension risk self-assessment display with pure-SVG radar + per-dimension reasons.
 * Deliberately renders NO aggregate total score.
 */
export function CardRiskAssessment({ risk }) {
  const dims = orderedRiskDimensions(risk)
  if (dims.length === 0) return null

  const showRadar = dims.length >= 3
  const cx = 78
  const cy = 78
  const maxR = 56
  const pointsFor = scaleFn => dims.map((d, idx) => {
    const angle = (-Math.PI / 2) + (idx * 2 * Math.PI) / dims.length
    const r = maxR * scaleFn(d)
    return [+(cx + Math.cos(angle) * r).toFixed(2), +(cy + Math.sin(angle) * r).toFixed(2)]
  })
  const areaPoints = showRadar ? pointsFor(d => RISK_LEVEL_META[d.level]?.radius || 0.34) : []

  return (
    <section className="ic-deck-risk-box" aria-label={translate('deckMedia.riskTitle')} data-testid="deck-risk-box">
      <div className="ic-deck-section-head" style={{ marginBottom: 0 }}>
        <h4 className="ic-deck-section-title">
          <Layers size={13} aria-hidden="true" />
          <span>{translate('deckMedia.riskTitle')}</span>
        </h4>
        <span className="ic-badge" data-testid="deck-risk-no-score">{translate('deckMedia.riskNoScore')}</span>
      </div>

      <div className={`ic-deck-risk-grid${showRadar ? '' : ' no-radar'}`}>
        {showRadar && (
          <svg
            className="ic-deck-risk-radar"
            viewBox="0 0 156 156"
            role="img"
            aria-label={translate('deckMedia.riskRadarAria')}
            data-testid="deck-risk-radar"
          >
            {[0.34, 0.67, 1].map(ring => (
              <polygon
                key={ring}
                className="ic-deck-risk-radar-ring"
                points={pointsFor(() => ring).map(p => p.join(',')).join(' ')}
              />
            ))}
            {pointsFor(() => 1).map(([x, y], idx) => (
              <line key={idx} className="ic-deck-risk-radar-axis" x1={cx} y1={cy} x2={x} y2={y} />
            ))}
            <polygon
              className="ic-deck-risk-radar-area"
              points={areaPoints.map(p => p.join(',')).join(' ')}
            />
            {areaPoints.map(([x, y], idx) => (
              <circle key={dims[idx].key} className="ic-deck-risk-radar-dot" cx={x} cy={y} r="3" />
            ))}
          </svg>
        )}

        <div className="ic-deck-risk-list">
          {dims.map(d => {
            const meta = RISK_LEVEL_META[d.level] || RISK_LEVEL_META.low
            const dimLabel = RISK_DIM_LABEL_KEYS[d.key] ? translate(RISK_DIM_LABEL_KEYS[d.key]) : d.key
            return (
              <div key={d.key} className="ic-deck-risk-row" data-testid={`deck-risk-${d.key}`}>
                <span className={`ic-badge ${meta.tone}`}>{translate(meta.key)}</span>
                <span className="ic-deck-risk-dim">{dimLabel}</span>
                <span className="ic-deck-risk-reason">{d.reason}</span>
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
}
