import { t as translate } from './i18n/index.js'
// #310 Review routing notice: which model actually reviews a card and why it is not the configured first choice.
// Pure functions without JSX or DOM so `node --test` can import them directly.
//  - plan: the `routing` facts on a `review.start` timeline entry (the kernel's pick at start, with its reason)
//  - actual: `review.model` timeline entries and `review.routing.actualModel` (what the engine reported). Notices name
//    the reported model and its family first; the plan is named only when the report differs from it.
// Older entries without these facts yield null, so nothing is claimed about reviews the kernel did not describe.
import { formatModelDisplayName } from './workbench-ui.js'

const asObject = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : null)

/** The routing facts of the most recent review start in a card timeline (null when none recorded). */
export function latestReviewStartRouting(timeline) {
  const list = Array.isArray(timeline) ? timeline : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const entry = asObject(list[i])
    if (entry?.kind === 'review.start' && asObject(entry.routing)) return entry.routing
  }
  return null
}

/** Routing of the review now running: its plan (latest review.start) plus the model the engine reported after it. */
export function activeReviewRouting(todo) {
  if (todo?.phase !== 'reviewing') return null
  const list = Array.isArray(todo?.timeline) ? todo.timeline : []
  let reported = null
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const entry = asObject(list[i])
    if (entry?.kind === 'review.model' && entry.actualModel) reported = reported || entry
    else if (entry?.kind === 'review.start' && asObject(entry.routing)) {
      return reported
        ? { ...entry.routing, actualModel: String(reported.actualModel), actualFamily: String(reported.actualFamily || '') }
        : entry.routing
    }
  }
  return null
}

export function verdictReviewRouting(todo) {
  return asObject(todo?.review?.routing)
}

const withFamily = (model, family) => (family ? translate('reviewRouting.modelFamily', { model, family }) : model)
const pairDetail = (...parts) => parts.filter(Boolean)
  .reduce((first, second) => (first ? translate('reviewRouting.detailPair', { first, second }) : second), '')

// Same model despite spelling: route prefixes, case, `.`/`_` vs `-`, and a trailing date or `latest` tag.
const modelKey = model => formatModelDisplayName(model).toLowerCase().replace(/[\s._]+/g, '-').replace(/-(?:\d{8}|latest)$/, '')
const sameModel = (a, b) => Boolean(modelKey(a)) && modelKey(a) === modelKey(b)

// The model a notice names. The engine's report (`actualModel` on the record, else the caller's reviewModel) beats
// the plan, and its family is read from that report; the planned family stays only while nothing was reported or the
// report names the planned model (records from before #310 carry no planned model name and keep their family).
// `planned` is the plan's label when the report differs, else ''.
function effectiveReview(r, reviewModel = '') {
  const plannedRaw = String(r.reviewerModel || '')
  const plannedFamily = String(r.reviewerFamily || asObject(r.crossFamily)?.selectedFamily || '')
  const actualRaw = String(r.actualModel || reviewModel || '')
  const samePlan = Boolean(plannedRaw && actualRaw && sameModel(actualRaw, plannedRaw))
  const reportedFamily = r.actualModel ? String(r.actualFamily || '') : ''
  const legacy = !Object.hasOwn(r, 'reviewerModel')
  return {
    model: formatModelDisplayName(actualRaw) || formatModelDisplayName(plannedRaw) || translate('reviewRouting.defaultModel'),
    family: !actualRaw ? plannedFamily : (reportedFamily || (samePlan || legacy ? plannedFamily : '')),
    planned: plannedRaw && actualRaw && !samePlan ? withFamily(formatModelDisplayName(plannedRaw), plannedFamily) : '',
  }
}

/**
 * One short notice for a routing record:
 *   { kind: 'cross' | 'cross-missed' | 'preferred' | 'disabled' | 'fallback' | 'pinned' | 'failover', stage, text, detail }
 * reviewModel: the model the engine reported for this review when the record carries none (current model state or
 * verdict). buildModel: display fallback for records without a build model name.
 * planned: describe the plan alone (timeline `review.start` entries), labelled as such.
 */
export function describeReviewRouting(routing, { buildModel = '', reviewModel = '', planned = false } = {}) {
  const r = asObject(routing)
  if (!r) return null
  const cf = asObject(r.crossFamily)
  const status = String(cf?.status || '')
  const eff = planned ? effectiveReview({ ...r, actualModel: '' }) : effectiveReview(r, reviewModel)
  const review = eff.model
  const reviewFamily = eff.family
  const build = formatModelDisplayName(r.buildModel) || formatModelDisplayName(buildModel)
  const buildFamily = String(r.buildFamily || cf?.buildFamily || '')
  const firstChoice = String(r.primaryConfigId || r.preferredConfigId || '')
  const fromFallback = Boolean(r.configId && firstChoice && r.configId !== firstChoice)
  const line = translate(fromFallback ? 'reviewRouting.fallbackLine' : 'reviewRouting.primaryLine')
  const plannedDetail = eff.planned ? translate('reviewRouting.plannedDetail', { planned: eff.planned }) : ''
  const sameAsBuild = Boolean(reviewFamily && buildFamily && reviewFamily === buildFamily)
  const notice = (kind, text, detail = '') => ({
    kind, stage: planned ? translate('reviewRouting.planStage') : '', text, detail: pairDetail(detail, plannedDetail),
  })

  if (r.failover) {
    return notice('failover', translate('reviewRouting.failover', { review: withFamily(review, reviewFamily) }))
  }
  if (r.explicit) {
    return notice('pinned', translate('reviewRouting.pinned', { review }), translate('reviewRouting.pinnedDetail'))
  }
  if (status === 'selected') {
    const buildPart = build ? withFamily(build, buildFamily) : translate('reviewRouting.familyOnly', { family: buildFamily })
    // The first choice was also cooling / out of quota: say so, as the routing.pick timeline entry does.
    const skipped = r.reason === 'skipped'
      ? translate('reviewRouting.coolingDetail')
      : (r.reason === 'quota-exhausted-skipped' ? translate('reviewRouting.quotaDetail') : '')
    if (sameAsBuild) {
      return notice('cross-missed', translate('reviewRouting.crossMissed', { build: buildPart, review: withFamily(review, reviewFamily) }), skipped)
    }
    return notice('cross', translate('reviewRouting.cross', {
      build: buildPart,
      review: reviewFamily ? translate('reviewRouting.modelFamilyLine', { model: review, family: reviewFamily, line }) : review,
    }), skipped)
  }

  let text
  if (!fromFallback) text = translate('reviewRouting.preferred', { review })
  else if (r.reason === 'skipped') text = translate('reviewRouting.preferredCooling', { review })
  else if (r.reason === 'quota-exhausted-skipped') text = translate('reviewRouting.preferredQuota', { review })
  else text = translate('reviewRouting.otherRoute', { review })

  let detail = ''
  if (status === 'disabled') detail = translate('reviewRouting.disabledDetail')
  else if (status === 'matched' && buildFamily && !sameAsBuild) detail = translate('reviewRouting.matchedDetail', { family: buildFamily })
  else if (status === 'no-candidate') detail = translate('reviewRouting.noCandidateDetail')
  else if (status === 'fallback') detail = translate('reviewRouting.unavailableDetail', { n: Number(cf?.unavailableCount || 0) || 1 })

  return notice(status === 'disabled' ? 'disabled' : (fromFallback ? 'fallback' : 'preferred'), text, detail)
}

/** Notice for a `review.model` timeline entry: the model the review really ran on, against the plan before it. */
export function describeActualReview(entry, plan = null) {
  const e = asObject(entry)
  if (e?.kind !== 'review.model' || !e.actualModel) return null
  const p = asObject(plan) || {}
  const eff = effectiveReview({ ...p, actualModel: e.actualModel, actualFamily: e.actualFamily })
  const buildFamily = String(p.buildFamily || asObject(p.crossFamily)?.buildFamily || '')
  const missed = asObject(p.crossFamily)?.status === 'selected' && Boolean(eff.family) && eff.family === buildFamily
  return {
    kind: missed ? 'cross-missed' : 'actual',
    stage: translate('reviewRouting.actualStage'),
    text: translate('reviewRouting.actual', { review: withFamily(eff.model, eff.family) }),
    detail: pairDetail(
      missed ? translate('reviewRouting.crossMissedDetail', { family: buildFamily }) : '',
      eff.planned ? translate('reviewRouting.plannedDetail', { planned: eff.planned }) : '',
    ),
  }
}

/** Per timeline entry: the plan on `review.start`, the actual result on the `review.model` lines after it, else null. */
export function reviewTimelineNotices(timeline) {
  let plan = null
  return (Array.isArray(timeline) ? timeline : []).map(item => {
    const entry = asObject(item)
    if (entry?.kind === 'review.start') {
      plan = asObject(entry.routing)
      return plan ? describeReviewRouting(plan, { planned: true }) : null
    }
    return entry?.kind === 'review.model' ? describeActualReview(entry, plan) : null
  })
}

/** Full sentence (stage, notice and detail) for tooltips and screen readers. */
export function reviewRoutingSentence(notice) {
  if (!notice) return ''
  const sentence = notice.detail ? translate('reviewRouting.sentence', { text: notice.text, detail: notice.detail }) : notice.text
  return notice.stage ? translate('reviewRouting.staged', { stage: notice.stage, text: sentence }) : sentence
}
