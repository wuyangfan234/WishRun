// Pure helpers for DiagnosticsView progressive disclosure and summary state (no JSX so node:test can import directly).
import { formatDuration } from './chat-stream.js'

/** #360 Stalls listed before "show all". */
export const PULSE_ROWS = 5

/** #360 `2.4s` below a minute, `1m 9s` / `8h 2m` above. */
export function formatPulseDuration(ms) {
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : formatDuration(ms)
}

export const DIAGNOSTICS_DETAIL_KEYS = Object.freeze(['runtime', 'skills', 'wakes', 'replies'])

/** Default collapsed state for secondary/tabular detail sections so key health signals stay above the fold. */
export function defaultDiagnosticsDetailOpen() {
  return {
    runtime: false,
    skills: false,
    wakes: false,
    replies: false,
  }
}

/** True when at least one detail disclosure group is currently open. */
export function hasAnyDiagnosticsDetailOpen(openMap = {}) {
  return DIAGNOSTICS_DETAIL_KEYS.some(k => Boolean(openMap?.[k]))
}

/** Set every detail disclosure group to expanded or collapsed. */
export function toggleAllDiagnosticsDetails(expand) {
  const next = Boolean(expand)
  return {
    runtime: next,
    skills: next,
    wakes: next,
    replies: next,
  }
}

/**
 * Summarize diagnostics detail counts for disclosure headers without fabricating numbers while loading.
 */
export function summarizeDiagnosticsDetails(diag, skillLedger = null) {
  if (!diag) {
    return {
      ready: false,
      tables: null,
      harnesses: null,
      activeTopics: null,
      skillsTotal: null,
      skillErrors: 0,
      wakesCount: null,
      repliesSampled: null,
      repliesOverLimit: 0,
    }
  }
  const notes = Array.isArray(skillLedger?.notes) ? skillLedger.notes : []
  const skillErrors = notes.filter(n => Boolean(n?.error)).length
  return {
    ready: true,
    tables: Array.isArray(diag.tables) ? diag.tables.length : 0,
    harnesses: Array.isArray(diag.harnesses) ? diag.harnesses.length : 0,
    activeTopics: Number(diag.activeTopicRuns ?? 0),
    skillsTotal: Number(skillLedger?.total ?? 0),
    skillErrors,
    wakesCount: Array.isArray(diag.recentWakes) ? diag.recentWakes.length : 0,
    repliesSampled: Number(diag.chiefReplies?.sampled ?? 0),
    repliesOverLimit: Number(diag.chiefReplies?.overLengthCount ?? 0),
  }
}
