#!/usr/bin/env node
// #241 Generic isolated mutation verification runner (zero third-party dependencies).
// Runs single- or multi-edit mutations from a validated JSON manifest across parallel isolated copies,
// verifies unmutated before/after baselines per slice, terminates hanging tests via process-group timeout
// while pinpointing the stuck test case, validates explicit equivalent mutations, and cleans up temp roots.
//
// Usage:
//   ./.agents/tools/mutate <manifest.json> [options]
//   node scripts/mutate-runner.mjs <manifest.json> [options]
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyTempEnv, releaseGateTemp } from '../src/core/gate-runner.mjs'
import { killTree, windowsShell } from '../src/harness/cli-process.mjs'
import { within } from '../src/shared/safe-remove.mjs'
import {
  buildCardTempPrefix,
  makeRegisteredTemp,
  MAX_TEMP_HOLDERS,
  registerTemp,
  unregisterTemp,
} from '../src/shared/temp-registry.mjs'
import { resolveCardIdentity } from './run-with-temp.mjs'

export const MANIFEST_SCHEMA = 'infinite-code/mutation-manifest@1'
export const DEFAULT_TIMEOUT_MS = 120_000
export const DEFAULT_KILL_GRACE_MS = 1500
export const DEFAULT_EXCLUDE = Object.freeze(['.git', 'node_modules', 'frontend/node_modules', '.local', 'evidence'])
const MAX_OUTPUT_CHARS = 128 * 1024
const MUTATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SOURCE_MODES = new Set(['git-archive', 'working-tree', 'copy'])
const TEST_MODES = new Set(['node-test-files', 'command'])
const SIGNAL_EXIT_CODES = Object.freeze({
  SIGHUP: 129,
  SIGINT: 130,
  SIGKILL: 137,
  SIGTERM: 143,
})

const USAGE = [
  'Usage: mutate <manifest.json> [options]',
  '',
  'Options:',
  '  --lint                  Validate manifest schema and check mutation anchors (no tests run)',
  '  --repo <dir>            Override source repository/directory path',
  '  --ref <git-ref>         Override git ref for git-archive mode (default: HEAD)',
  '  --source-mode <mode>    Override source mode: git-archive | working-tree | copy',
  '  --from <N>              1-based start mutation index (inclusive)',
  '  --to <N>                1-based end mutation index (inclusive)',
  '  --only <id1,id2,...>    Run only mutations matching these IDs',
  '  --tag <t1,t2,...>       Run only mutations carrying any of these tags',
  '  --parallel <N>          Override parallel slice count (positive integer)',
  '  --timeout-ms <ms>       Override per-run timeout in milliseconds',
  '  --no-baseline           Disable before and after unmutated baselines',
  '  --no-baseline-after     Disable trailing unmutated baseline',
  '  --no-verify-paired      Allow partial runs where equivalent.pairedWith is unselected',
  '  --json                  Output structured JSON report to stdout',
  '  --out <file>            Write structured JSON report to <file>',
  '  --text-out <file>       Write human-readable text report to <file>',
  '  --card <N|kN|td-...>    Card tag for managed temp root prefix (auto-detected by default)',
  '  --todo-id <id>          Todo ID recorded in temp-registry metadata',
  '  --keep                  Keep isolated temp root after exit (unregisters from hygiene registry)',
  '  --quiet                 Suppress progress lines on stderr',
  '  -h, --help              Show this help message',
].join('\n')

const sha256 = text => createHash('sha256').update(text).digest('hex')

/** True only for clean relative POSIX paths without traversal, backslashes, NUL bytes, or drive prefixes. */
export function isSafeRelPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\')) return false
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false
  const parts = value.split('/')
  if (parts.some(p => !p || p === '.' || p === '..')) return false
  return posix.normalize(value) === value
}

/** Split text into lines while keeping each line's exact trailing EOL (\n or \r\n). */
export function splitLinesWithEol(text) {
  const src = String(text ?? '')
  if (!src) return []
  const out = []
  let start = 0
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === '\n') {
      out.push(src.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < src.length) out.push(src.slice(start))
  return out
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0
}

function posInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1
}

function nonNegInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

function normalizeEdit(raw, pathPrefix, errors) {
  if (!isPlainObject(raw)) {
    errors.push(`${pathPrefix}: must be an object`)
    return null
  }
  if (!isSafeRelPath(raw.file)) {
    errors.push(`${pathPrefix}.file: must be a safe relative POSIX path`)
    return null
  }
  const hasFrom = raw.from !== undefined
  const hasLines = raw.lines !== undefined
  if (hasFrom && hasLines) {
    errors.push(`${pathPrefix}: specify either "from" or "lines", not both`)
    return null
  }
  if (!hasFrom && !hasLines) {
    errors.push(`${pathPrefix}: must specify either "from" or "lines"`)
    return null
  }
  if (typeof raw.to !== 'string') {
    errors.push(`${pathPrefix}.to: must be a string`)
    return null
  }
  if (hasFrom) {
    if (typeof raw.from !== 'string' || raw.from.length === 0) {
      errors.push(`${pathPrefix}.from: must be a non-empty string`)
      return null
    }
    if (raw.expect !== undefined) {
      errors.push(`${pathPrefix}.expect: only valid with "lines"`)
      return null
    }
    let occurrence = 'unique'
    if (raw.occurrence !== undefined) {
      if (raw.occurrence === 'unique' || raw.occurrence === 'all' || posInt(raw.occurrence)) {
        occurrence = raw.occurrence
      } else {
        errors.push(`${pathPrefix}.occurrence: must be "unique", "all", or a positive integer`)
        return null
      }
    }
    return { kind: 'text', file: raw.file, from: raw.from, to: raw.to, occurrence }
  }
  if (!Array.isArray(raw.lines) || raw.lines.length !== 2 || !posInt(raw.lines[0]) || !posInt(raw.lines[1]) || raw.lines[0] > raw.lines[1]) {
    errors.push(`${pathPrefix}.lines: must be [startLine, endLine] with positive integers and startLine <= endLine`)
    return null
  }
  if (raw.occurrence !== undefined) {
    errors.push(`${pathPrefix}.occurrence: only valid with "from"`)
    return null
  }
  if (raw.expect !== undefined && typeof raw.expect !== 'string') {
    errors.push(`${pathPrefix}.expect: must be a string when provided`)
    return null
  }
  return {
    kind: 'lines',
    file: raw.file,
    lines: [raw.lines[0], raw.lines[1]],
    to: raw.to,
    ...(raw.expect !== undefined ? { expect: raw.expect } : {}),
  }
}

/**
 * Validate and normalize a mutation manifest object.
 * Returns `{ ok: true, errors: [], manifest }` or `{ ok: false, errors: string[], manifest: null }`.
 */
export function validateManifest(raw) {
  const errors = []
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['manifest root must be a JSON object'], manifest: null }
  }
  if (raw.schema !== MANIFEST_SCHEMA) {
    errors.push(`schema: must equal "${MANIFEST_SCHEMA}"`)
  }
  if (!nonEmptyString(raw.name)) {
    errors.push('name: must be a non-empty string')
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    errors.push('description: must be a string')
  }

  // source
  const rawSource = raw.source === undefined ? {} : raw.source
  if (!isPlainObject(rawSource)) errors.push('source: must be an object')
  const source = {
    mode: null,
    ref: 'HEAD',
    root: '',
    symlinks: [],
    exclude: [...DEFAULT_EXCLUDE],
  }
  if (isPlainObject(rawSource)) {
    if (rawSource.mode !== undefined && rawSource.mode !== null) {
      if (typeof rawSource.mode !== 'string' || !SOURCE_MODES.has(rawSource.mode)) {
        errors.push(`source.mode: must be one of ${[...SOURCE_MODES].join(', ')}`)
      } else {
        source.mode = rawSource.mode
      }
    }
    if (rawSource.ref !== undefined) {
      if (!nonEmptyString(rawSource.ref) || rawSource.ref.startsWith('-') || /[\s\0]/.test(rawSource.ref)) {
        errors.push('source.ref: must be a valid git ref without whitespace or leading "-"')
      } else {
        source.ref = rawSource.ref.trim()
      }
    }
    if (rawSource.root !== undefined) {
      if (typeof rawSource.root !== 'string' || rawSource.root.includes('\0')) {
        errors.push('source.root: must be a valid path string')
      } else {
        source.root = rawSource.root.trim()
      }
    }
    if (rawSource.symlinks !== undefined) {
      if (!Array.isArray(rawSource.symlinks)) {
        errors.push('source.symlinks: must be an array')
      } else {
        const seenLinks = new Set()
        rawSource.symlinks.forEach((item, idx) => {
          const entry = typeof item === 'string'
            ? { path: item, required: false }
            : (isPlainObject(item) ? { path: item.path, required: Boolean(item.required) } : null)
          if (!entry || !isSafeRelPath(entry.path)) {
            errors.push(`source.symlinks[${idx}]: must be a safe relative POSIX path or { path, required? }`)
            return
          }
          if (seenLinks.has(entry.path)) {
            errors.push(`source.symlinks[${idx}]: duplicate symlink path "${entry.path}"`)
            return
          }
          seenLinks.add(entry.path)
          source.symlinks.push(entry)
        })
      }
    }
    if (rawSource.exclude !== undefined) {
      if (!Array.isArray(rawSource.exclude) || rawSource.exclude.some(x => !isSafeRelPath(x))) {
        errors.push('source.exclude: must be an array of safe relative POSIX paths')
      } else {
        source.exclude = [...new Set(rawSource.exclude)]
      }
    }
  }

  // test
  const test = {
    mode: '',
    files: [],
    nodeArgs: [],
    fileConcurrency: 0,
    command: null,
    env: {},
    stripEnv: [],
  }
  if (!isPlainObject(raw.test)) {
    errors.push('test: must be an object')
  } else {
    const rt = raw.test
    let mode = rt.mode
    if (mode === undefined) {
      if (rt.files !== undefined && rt.command === undefined) mode = 'node-test-files'
      else if (rt.command !== undefined && rt.files === undefined) mode = 'command'
    }
    if (!TEST_MODES.has(mode)) {
      errors.push(`test.mode: must be one of ${[...TEST_MODES].join(', ')}`)
    } else {
      test.mode = mode
    }
    if (test.mode === 'node-test-files') {
      if (!Array.isArray(rt.files) || rt.files.length === 0) {
        errors.push('test.files: must be a non-empty array of safe relative POSIX paths')
      } else {
        const seenFiles = new Set()
        rt.files.forEach((f, idx) => {
          if (!isSafeRelPath(f)) {
            errors.push(`test.files[${idx}]: must be a safe relative POSIX path`)
          } else if (seenFiles.has(f)) {
            errors.push(`test.files[${idx}]: duplicate test file "${f}"`)
          } else {
            seenFiles.add(f)
            test.files.push(f)
          }
        })
      }
      if (rt.nodeArgs !== undefined) {
        if (!Array.isArray(rt.nodeArgs) || rt.nodeArgs.some(a => typeof a !== 'string')) {
          errors.push('test.nodeArgs: must be an array of strings')
        } else {
          test.nodeArgs = [...rt.nodeArgs]
        }
      }
      if (rt.fileConcurrency !== undefined) {
        if (!nonNegInt(rt.fileConcurrency)) {
          errors.push('test.fileConcurrency: must be a non-negative integer (0 = all files in parallel)')
        } else {
          test.fileConcurrency = rt.fileConcurrency
        }
      }
    } else if (test.mode === 'command') {
      if (typeof rt.command === 'string') {
        if (!rt.command.trim()) errors.push('test.command: must be a non-empty string or string[]')
        else test.command = rt.command.trim()
      } else if (Array.isArray(rt.command) && rt.command.length > 0 && rt.command.every(a => typeof a === 'string' && a.length > 0)) {
        test.command = [...rt.command]
      } else {
        errors.push('test.command: must be a non-empty string or non-empty array of non-empty strings')
      }
    }
    if (rt.env !== undefined) {
      if (!isPlainObject(rt.env) || Object.entries(rt.env).some(([k, v]) => !nonEmptyString(k) || typeof v !== 'string')) {
        errors.push('test.env: must be an object mapping non-empty keys to string values')
      } else {
        test.env = { ...rt.env }
      }
    }
    if (rt.stripEnv !== undefined) {
      if (!Array.isArray(rt.stripEnv) || rt.stripEnv.some(k => !nonEmptyString(k))) {
        errors.push('test.stripEnv: must be an array of non-empty strings')
      } else {
        test.stripEnv = [...rt.stripEnv]
      }
    }
  }

  // mutations
  const mutations = []
  const byId = new Map()
  if (!Array.isArray(raw.mutations) || raw.mutations.length === 0) {
    errors.push('mutations: must be a non-empty array')
  } else {
    raw.mutations.forEach((m, idx) => {
      const p = `mutations[${idx}]`
      if (!isPlainObject(m)) {
        errors.push(`${p}: must be an object`)
        return
      }
      if (typeof m.id !== 'string' || !MUTATION_ID_RE.test(m.id)) {
        errors.push(`${p}.id: must match ${MUTATION_ID_RE}`)
      } else if (byId.has(m.id)) {
        errors.push(`${p}.id: duplicate mutation id "${m.id}"`)
      }
      if (!nonEmptyString(m.name)) {
        errors.push(`${p}.name: must be a non-empty string`)
      }
      let tags = []
      if (m.tags !== undefined) {
        if (!Array.isArray(m.tags) || m.tags.some(t => !nonEmptyString(t))) {
          errors.push(`${p}.tags: must be an array of non-empty strings`)
        } else {
          tags = [...new Set(m.tags.map(t => t.trim()))]
        }
      }
      let expectRed = []
      if (m.expectRed !== undefined) {
        if (!Array.isArray(m.expectRed) || m.expectRed.some(s => !nonEmptyString(s))) {
          errors.push(`${p}.expectRed: must be an array of non-empty strings`)
        } else {
          expectRed = [...m.expectRed]
        }
      }

      const hasShorthand = m.file !== undefined || m.from !== undefined || m.lines !== undefined || m.to !== undefined
      const hasEdits = m.edits !== undefined
      const edits = []
      if (hasShorthand && hasEdits) {
        errors.push(`${p}: use either "edits" array or shorthand "file"+"from"/"lines"+"to", not both`)
      } else if (hasEdits) {
        if (!Array.isArray(m.edits) || m.edits.length === 0) {
          errors.push(`${p}.edits: must be a non-empty array`)
        } else {
          m.edits.forEach((e, eIdx) => {
            const norm = normalizeEdit(e, `${p}.edits[${eIdx}]`, errors)
            if (norm) edits.push(norm)
          })
        }
      } else if (hasShorthand) {
        const norm = normalizeEdit(m, p, errors)
        if (norm) edits.push(norm)
      } else {
        errors.push(`${p}: must define "edits" or shorthand "file"+"from"/"lines"+"to"`)
      }

      // Check overlapping line ranges targeting the same file within one mutation.
      const lineRangesByFile = new Map()
      for (const e of edits) {
        if (e.kind !== 'lines') continue
        const list = lineRangesByFile.get(e.file) || []
        for (const prev of list) {
          if (e.lines[0] <= prev[1] && prev[0] <= e.lines[1]) {
            errors.push(`${p}: overlapping line ranges [${prev[0]},${prev[1]}] and [${e.lines[0]},${e.lines[1]}] on ${e.file}`)
          }
        }
        list.push(e.lines)
        lineRangesByFile.set(e.file, list)
      }

      let equivalent = null
      if (m.equivalent !== undefined && m.equivalent !== false) {
        if (!isPlainObject(m.equivalent)) {
          errors.push(`${p}.equivalent: must be false or an object { reason, pairedWith? | verify: "reason-only" }`)
        } else {
          if (!nonEmptyString(m.equivalent.reason)) {
            errors.push(`${p}.equivalent.reason: must be a non-empty string`)
          }
          let pairedWith = []
          if (m.equivalent.pairedWith !== undefined) {
            const list = typeof m.equivalent.pairedWith === 'string'
              ? [m.equivalent.pairedWith]
              : (Array.isArray(m.equivalent.pairedWith) ? m.equivalent.pairedWith : null)
            if (!list || list.length === 0 || list.some(id => !nonEmptyString(id))) {
              errors.push(`${p}.equivalent.pairedWith: must be a non-empty mutation ID or array of IDs`)
            } else {
              pairedWith = [...new Set(list.map(id => id.trim()))]
            }
          }
          const verify = m.equivalent.verify ?? (pairedWith.length ? 'paired' : '')
          if (verify !== 'paired' && verify !== 'reason-only') {
            errors.push(`${p}.equivalent: must specify "pairedWith" or explicit verify: "reason-only"`)
          } else if (verify === 'reason-only' && pairedWith.length > 0) {
            errors.push(`${p}.equivalent: cannot combine verify: "reason-only" with "pairedWith"`)
          } else if (verify === 'paired' && pairedWith.length === 0) {
            errors.push(`${p}.equivalent: verify: "paired" requires non-empty "pairedWith"`)
          }
          equivalent = {
            reason: nonEmptyString(m.equivalent.reason) ? m.equivalent.reason.trim() : '',
            pairedWith,
            verify: verify || 'paired',
          }
        }
      }

      const norm = {
        index: idx + 1,
        id: typeof m.id === 'string' ? m.id : '',
        name: typeof m.name === 'string' ? m.name.trim() : '',
        tags,
        edits,
        expectRed,
        equivalent,
      }
      mutations.push(norm)
      if (norm.id && !byId.has(norm.id)) byId.set(norm.id, norm)
    })

    // Cross-validate equivalent.pairedWith references.
    for (const m of mutations) {
      if (!m.equivalent?.pairedWith?.length) continue
      for (const refId of m.equivalent.pairedWith) {
        if (refId === m.id) {
          errors.push(`mutation ${m.id}: equivalent.pairedWith cannot reference itself`)
          continue
        }
        const target = byId.get(refId)
        if (!target) {
          errors.push(`mutation ${m.id}: equivalent.pairedWith references unknown mutation "${refId}"`)
        } else if (target.equivalent) {
          errors.push(`mutation ${m.id}: equivalent.pairedWith "${refId}" cannot itself be marked equivalent`)
        }
      }
    }
  }

  // execution
  const rawExec = raw.execution === undefined ? {} : raw.execution
  if (!isPlainObject(rawExec)) errors.push('execution: must be an object')
  const execution = {
    parallel: 1,
    slices: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    killGraceMs: DEFAULT_KILL_GRACE_MS,
    keepCopies: false,
    baseline: {
      before: true,
      after: true,
      expectPassCount: null,
      minPassCount: null,
    },
  }
  if (isPlainObject(rawExec)) {
    if (rawExec.parallel !== undefined) {
      if (!posInt(rawExec.parallel)) errors.push('execution.parallel: must be a positive integer')
      else execution.parallel = rawExec.parallel
    }
    if (rawExec.timeoutMs !== undefined) {
      if (!posInt(rawExec.timeoutMs) || rawExec.timeoutMs < 100) {
        errors.push('execution.timeoutMs: must be an integer >= 100')
      } else {
        execution.timeoutMs = rawExec.timeoutMs
      }
    }
    if (rawExec.killGraceMs !== undefined) {
      if (!nonNegInt(rawExec.killGraceMs)) {
        errors.push('execution.killGraceMs: must be a non-negative integer')
      } else {
        execution.killGraceMs = rawExec.killGraceMs
      }
    }
    if (rawExec.keepCopies !== undefined) {
      if (typeof rawExec.keepCopies !== 'boolean') errors.push('execution.keepCopies: must be a boolean')
      else execution.keepCopies = rawExec.keepCopies
    }
    if (rawExec.baseline !== undefined) {
      if (typeof rawExec.baseline === 'boolean') {
        execution.baseline.before = rawExec.baseline
        execution.baseline.after = rawExec.baseline
      } else if (isPlainObject(rawExec.baseline)) {
        const b = rawExec.baseline
        if (b.before !== undefined) {
          if (typeof b.before !== 'boolean') errors.push('execution.baseline.before: must be a boolean')
          else execution.baseline.before = b.before
        }
        if (b.after !== undefined) {
          if (typeof b.after !== 'boolean') errors.push('execution.baseline.after: must be a boolean')
          else execution.baseline.after = b.after
        }
        if (b.expectPassCount !== undefined && b.expectPassCount !== null) {
          if (!posInt(b.expectPassCount)) errors.push('execution.baseline.expectPassCount: must be a positive integer or null')
          else execution.baseline.expectPassCount = b.expectPassCount
        }
        if (b.minPassCount !== undefined && b.minPassCount !== null) {
          if (!nonNegInt(b.minPassCount)) errors.push('execution.baseline.minPassCount: must be a non-negative integer or null')
          else execution.baseline.minPassCount = b.minPassCount
        }
      } else {
        errors.push('execution.baseline: must be a boolean or an object')
      }
    }
    if (rawExec.slices !== undefined && rawExec.slices !== null) {
      if (!Array.isArray(rawExec.slices) || rawExec.slices.length === 0) {
        errors.push('execution.slices: must be a non-empty array when provided')
      } else {
        const covered = new Set()
        const normSlices = []
        rawExec.slices.forEach((sl, sIdx) => {
          const sp = `execution.slices[${sIdx}]`
          if (!isPlainObject(sl)) {
            errors.push(`${sp}: must be an object`)
            return
          }
          const hasRange = sl.from !== undefined || sl.to !== undefined
          const hasIds = sl.ids !== undefined
          if (hasRange && hasIds) {
            errors.push(`${sp}: specify either { from, to } or { ids }, not both`)
            return
          }
          const name = nonEmptyString(sl.name) ? sl.name.trim() : `S${sIdx + 1}`
          if (hasRange) {
            if (!posInt(sl.from) || !posInt(sl.to) || sl.from > sl.to || sl.to > mutations.length) {
              errors.push(`${sp}: from/to must satisfy 1 <= from <= to <= ${mutations.length}`)
              return
            }
            const ids = []
            for (let k = sl.from; k <= sl.to; k += 1) {
              const mut = mutations[k - 1]
              if (mut?.id) {
                if (covered.has(mut.id)) errors.push(`${sp}: mutation ${mut.id} appears in multiple slices`)
                covered.add(mut.id)
                ids.push(mut.id)
              }
            }
            normSlices.push({ name, from: sl.from, to: sl.to, ids })
          } else if (hasIds) {
            if (!Array.isArray(sl.ids) || sl.ids.length === 0 || sl.ids.some(id => !nonEmptyString(id))) {
              errors.push(`${sp}.ids: must be a non-empty array of mutation IDs`)
              return
            }
            const ids = []
            for (const id of sl.ids) {
              if (!byId.has(id)) {
                errors.push(`${sp}.ids: unknown mutation id "${id}"`)
              } else if (covered.has(id)) {
                errors.push(`${sp}.ids: mutation "${id}" appears in multiple slices`)
              } else {
                covered.add(id)
                ids.push(id)
              }
            }
            normSlices.push({ name, ids })
          } else {
            errors.push(`${sp}: must specify { from, to } or { ids }`)
          }
        })
        if (mutations.length > 0 && covered.size < mutations.length) {
          const missing = mutations.filter(m => m.id && !covered.has(m.id)).map(m => m.id)
          if (missing.length) errors.push(`execution.slices: uncovered mutations: ${missing.join(', ')}`)
        }
        execution.slices = normSlices
      }
    }
  }

  if (errors.length) {
    return { ok: false, errors, manifest: null }
  }
  return {
    ok: true,
    errors: [],
    manifest: {
      schema: MANIFEST_SCHEMA,
      name: raw.name.trim(),
      description: typeof raw.description === 'string' ? raw.description.trim() : '',
      source,
      test,
      execution,
      mutations,
    },
  }
}

/** Apply a mutation's edits for a single file to `originalText`. Returns `{ ok, text?, status?, reason? }`. */
export function applyFileEditsToText(originalText, edits) {
  let text = String(originalText)
  const lineEdits = edits.filter(e => e.kind === 'lines').sort((a, b) => b.lines[0] - a.lines[0])
  const textEdits = edits.filter(e => e.kind === 'text')

  for (const e of lineEdits) {
    const lines = splitLinesWithEol(text)
    const [start, end] = e.lines
    if (start < 1 || end > lines.length) {
      return { ok: false, status: 'STALE', reason: `${e.file}: line range [${start},${end}] out of bounds (${lines.length} lines)` }
    }
    const origSeg = lines.slice(start - 1, end).join('')
    if (e.expect !== undefined) {
      const stripped = origSeg.replace(/\r?\n$/, '')
      if (origSeg !== e.expect && stripped !== e.expect) {
        return { ok: false, status: 'STALE', reason: `${e.file}: line range [${start},${end}] expect mismatch` }
      }
    }
    let rep = e.to
    if (rep.length > 0 && /\r?\n$/.test(origSeg) && !/\r?\n$/.test(rep)) {
      rep += origSeg.endsWith('\r\n') ? '\r\n' : '\n'
    }
    text = lines.slice(0, start - 1).join('') + rep + lines.slice(end).join('')
  }

  for (const e of textEdits) {
    const parts = text.split(e.from)
    const count = parts.length - 1
    if (e.occurrence === 'unique') {
      if (count !== 1) {
        return { ok: false, status: 'STALE', reason: `${e.file}: pattern found ${count}x (expected 1)` }
      }
      text = parts[0] + e.to + parts[1]
    } else if (e.occurrence === 'all') {
      if (count < 1) {
        return { ok: false, status: 'STALE', reason: `${e.file}: pattern found 0x (expected >= 1)` }
      }
      text = parts.join(e.to)
    } else {
      const idx = e.occurrence
      if (count < idx) {
        return { ok: false, status: 'STALE', reason: `${e.file}: pattern found ${count}x (expected >= ${idx})` }
      }
      text = parts.slice(0, idx).join(e.from) + e.to + parts.slice(idx).join(e.from)
    }
  }
  return { ok: true, text }
}

function assertRegularFileInsideRoot(rootDir, relPath) {
  if (!isSafeRelPath(relPath)) throw new Error(`unsafe relative path: ${relPath}`)
  const realRoot = realpathSync(rootDir)
  const target = join(realRoot, ...relPath.split('/'))
  let st
  try {
    st = lstatSync(target)
  } catch (err) {
    throw new Error(`${relPath}: ${err?.code === 'ENOENT' ? 'file not found' : String(err?.code || err?.message)}`)
  }
  if (st.isSymbolicLink()) throw new Error(`${relPath}: refusing to read/mutate symlink`)
  if (!st.isFile()) throw new Error(`${relPath}: not a regular file`)
  const realTarget = realpathSync(target)
  if (!within(realTarget, realRoot) || realTarget === realRoot) {
    throw new Error(`${relPath}: resolved path escapes isolated root`)
  }
  return realTarget
}

function isGitRepo(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim() === 'true'
  } catch {
    return false
  }
}

function resolveGitCommit(repoDir, ref) {
  return execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `${ref}^{commit}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
  }).trim()
}

function readGitBlobStrict(repoDir, commitSha, relPath) {
  const treeLine = execFileSync('git', ['-C', repoDir, 'ls-tree', commitSha, '--', relPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
  }).trim()
  if (!treeLine) throw new Error(`${relPath}: file not found in ${commitSha.slice(0, 12)}`)
  const tab = treeLine.indexOf('\t')
  const [mode, type] = treeLine.slice(0, tab).split(' ')
  if (type !== 'blob') throw new Error(`${relPath}: git entry is ${type}, expected blob`)
  if (mode === '120000') throw new Error(`${relPath}: refusing to mutate symlink in git tree`)
  return execFileSync('git', ['-C', repoDir, 'cat-file', 'blob', `${commitSha}:${relPath}`], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  })
}

export function resolveEffectiveSourceMode(manifest, sourceRoot, overrideMode = '') {
  const chosen = overrideMode || manifest.source.mode
  if (chosen) return chosen
  return isGitRepo(sourceRoot) ? 'git-archive' : 'copy'
}

/**
 * Filter manifest.mutations according to CLI selection flags (--from/--to, --only, --tag).
 */
export function selectMutations(manifest, { from = null, to = null, only = null, tags = null } = {}) {
  let list = [...manifest.mutations]
  if (only && only.length) {
    const wanted = new Set(only)
    const unknown = only.filter(id => !manifest.mutations.some(m => m.id === id))
    if (unknown.length) throw new Error(`unknown mutation id(s) in --only: ${unknown.join(', ')}`)
    list = list.filter(m => wanted.has(m.id))
  }
  if (tags && tags.length) {
    const wanted = new Set(tags)
    list = list.filter(m => m.tags.some(t => wanted.has(t)))
  }
  if (from !== null || to !== null) {
    const lo = from ?? 1
    const hi = to ?? manifest.mutations.length
    list = list.filter(m => m.index >= lo && m.index <= hi)
  }
  return list
}

/**
 * Partition selected mutations into parallel slices.
 * Uses `manifest.execution.slices` when no CLI subset/parallel override was supplied; otherwise balances across `parallel`.
 */
export function buildSlices(manifest, selected, { parallelOverride = null, filtered = false } = {}) {
  if (!selected.length) return []
  if (!filtered && parallelOverride === null && Array.isArray(manifest.execution.slices) && manifest.execution.slices.length) {
    const byId = new Map(selected.map(m => [m.id, m]))
    return manifest.execution.slices.map((sl, idx) => ({
      index: idx + 1,
      name: sl.name || `S${idx + 1}`,
      mutations: sl.ids.map(id => byId.get(id)).filter(Boolean),
    })).filter(sl => sl.mutations.length > 0)
  }
  const desired = parallelOverride ?? manifest.execution.parallel ?? 1
  const count = Math.max(1, Math.min(desired, selected.length))
  const slices = []
  const baseSize = Math.floor(selected.length / count)
  const extra = selected.length % count
  let cursor = 0
  for (let i = 0; i < count; i += 1) {
    const size = baseSize + (i < extra ? 1 : 0)
    const chunk = selected.slice(cursor, cursor + size)
    cursor += size
    const first = chunk[0]
    const last = chunk[chunk.length - 1]
    slices.push({
      index: i + 1,
      name: count === 1 ? 'S1' : `S${i + 1} (${first.id}..${last.id})`,
      mutations: chunk,
    })
  }
  return slices
}

/**
 * Lint every selected mutation against `sourceRoot` (read-only).
 * Returns `{ ok, sourceMode, sourceCommit, checked, issues, results }`.
 */
export function lintManifest(manifest, {
  sourceRoot,
  sourceModeOverride = '',
  refOverride = '',
  selected = manifest.mutations,
} = {}) {
  const realSource = realpathSync(resolve(sourceRoot))
  const mode = resolveEffectiveSourceMode(manifest, realSource, sourceModeOverride)
  const ref = refOverride || manifest.source.ref || 'HEAD'
  let commitSha = ''
  if (mode === 'git-archive') {
    commitSha = resolveGitCommit(realSource, ref)
  }
  const readSource = rel => (mode === 'git-archive'
    ? readGitBlobStrict(realSource, commitSha, rel)
    : readFileSync(assertRegularFileInsideRoot(realSource, rel), 'utf8'))

  const cache = new Map()
  const getText = rel => {
    if (!cache.has(rel)) cache.set(rel, readSource(rel))
    return cache.get(rel)
  }

  const issues = []
  const results = []
  if (manifest.test.mode === 'node-test-files') {
    for (const tf of manifest.test.files) {
      try {
        getText(tf)
      } catch (err) {
        issues.push({ scope: 'test', file: tf, status: 'MISSING_TEST', reason: String(err?.message || err) })
      }
    }
  }

  for (const m of selected) {
    const byFile = new Map()
    for (const e of m.edits) {
      const list = byFile.get(e.file) || []
      list.push(e)
      byFile.set(e.file, list)
    }
    let changed = false
    let failed = null
    for (const [file, edits] of byFile) {
      let orig
      try {
        orig = getText(file)
      } catch (err) {
        failed = { status: 'STALE', reason: String(err?.message || err) }
        break
      }
      const applied = applyFileEditsToText(orig, edits)
      if (!applied.ok) {
        failed = { status: applied.status, reason: applied.reason }
        break
      }
      if (applied.text !== orig) changed = true
    }
    if (!failed && !changed) {
      failed = { status: 'NOOP', reason: 'mutation edits produced zero byte changes' }
    }
    if (failed) {
      issues.push({ scope: 'mutation', id: m.id, name: m.name, ...failed })
      results.push({ id: m.id, name: m.name, status: failed.status, reason: failed.reason })
    } else {
      results.push({ id: m.id, name: m.name, status: 'OK' })
    }
  }
  return { ok: issues.length === 0, sourceMode: mode, sourceCommit: commitSha, checked: selected.length, issues, results }
}

/**
 * Incremental TAP v13 parser (supports flat and nested node:test suites).
 * Tracks reported test keys in order, leaf failures, summary counters, and the deepest active Subtest for hang fallback.
 */
export function createTapCollector() {
  let pending = ''
  const subtestStack = [] // [{ indent, name }]
  const reported = [] // [{ indent, key, name, ok, skipped }]
  const failures = [] // [{ indent, key, name }]
  const summary = { tests: null, pass: null, fail: null, cancelled: null, skipped: null }

  const unescapeTap = s => String(s || '')
    .replace(/ # (?:SKIP|TODO).*$/i, '')
    .replace(/\\#/g, '#')
    .replace(/\\\\/g, '\\')
    .trim()

  const processLine = rawLine => {
    const line = rawLine.replace(/\r$/, '')
    const sub = line.match(/^( *)# Subtest: (.*)$/)
    if (sub) {
      const indent = sub[1].length
      const name = unescapeTap(sub[2])
      while (subtestStack.length && subtestStack[subtestStack.length - 1].indent >= indent) subtestStack.pop()
      subtestStack.push({ indent, name })
      return
    }
    const res = line.match(/^( *)(not )?ok (\d+)(?: - (.*))?$/)
    if (res) {
      const indent = res[1].length
      const ok = !res[2]
      const rawName = res[4] ?? `#${res[3]}`
      const skipped = / # SKIP(?:\s|$)/i.test(rawName)
      const name = unescapeTap(rawName)
      // Drop any subtest entries at >= this indent (closing this subtest and any deeper children).
      while (subtestStack.length && subtestStack[subtestStack.length - 1].indent >= indent) subtestStack.pop()
      const parents = subtestStack.map(s => s.name)
      const key = parents.length ? `${parents.join(' > ')} > ${name}` : name
      reported.push({ indent, key, name, ok, skipped })
      if (!ok) failures.push({ indent, key, name })
      return
    }
    const sum = line.match(/^# (tests|pass|fail|cancelled|skipped) (\d+)$/)
    if (sum) {
      summary[sum[1]] = Number(sum[2])
    }
  }

  return {
    push(chunk) {
      pending += String(chunk || '')
      let nl = pending.indexOf('\n')
      while (nl !== -1) {
        processLine(pending.slice(0, nl))
        pending = pending.slice(nl + 1)
        nl = pending.indexOf('\n')
      }
    },
    end() {
      if (pending.length) {
        processLine(pending)
        pending = ''
      }
      // Prefer leaf failures (exclude enclosing suite `not ok` when a deeper child under it already failed).
      const leafFailures = failures.filter((f, idx) => {
        if (idx === 0) return true
        // In TAP, child failures appear immediately before their parent suite's `not ok`.
        return !failures.some((other, oIdx) => oIdx < idx && other.indent > f.indent && other.key.startsWith(`${f.key} > `))
      })
      const activeSubtest = subtestStack.length ? subtestStack.map(s => s.name).join(' > ') : ''
      const done = summary.pass !== null || summary.tests !== null
      return {
        done,
        reported,
        order: reported.map(r => r.key),
        failures: leafFailures.map(f => f.key),
        allFailures: failures.map(f => f.key),
        summary: { ...summary },
        activeSubtest,
      }
    },
  }
}

export function parseTapOutput(text) {
  const c = createTapCollector()
  c.push(text)
  return c.end()
}

export function locateStuckTest(tapResult, baselineOrder = [], fallbackLabel = '(unknown)') {
  if (Array.isArray(baselineOrder) && baselineOrder.length) {
    const counts = new Map()
    for (const r of tapResult.reported) counts.set(r.key, (counts.get(r.key) || 0) + 1)
    for (const expectedKey of baselineOrder) {
      const rem = counts.get(expectedKey) || 0
      if (rem > 0) counts.set(expectedKey, rem - 1)
      else return expectedKey
    }
  }
  if (tapResult.activeSubtest) return tapResult.activeSubtest
  return fallbackLabel
}

function appendBounded(current, chunk) {
  const next = current + chunk
  if (next.length <= MAX_OUTPUT_CHARS) return next
  return next.slice(-MAX_OUTPUT_CHARS)
}

async function extractGitArchive(sourceRoot, commitSha, destDir) {
  mkdirSync(destDir, { recursive: true })
  return new Promise((resolvePromise, rejectPromise) => {
    const gitProc = spawn('git', ['-C', sourceRoot, 'archive', '--format=tar', commitSha], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const tarProc = spawn('tar', ['-x', '-C', destDir], {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    })
    let gitErr = ''
    let tarErr = ''
    let settled = false
    const fail = err => {
      if (settled) return
      settled = true
      try { gitProc.kill('SIGKILL') } catch {}
      try { tarProc.kill('SIGKILL') } catch {}
      rejectPromise(err)
    }
    gitProc.stderr.on('data', d => { gitErr = appendBounded(gitErr, d.toString('utf8')) })
    tarProc.stderr.on('data', d => { tarErr = appendBounded(tarErr, d.toString('utf8')) })
    gitProc.on('error', fail)
    tarProc.on('error', fail)
    tarProc.stdin.on('error', err => { if (err?.code !== 'EPIPE') fail(err) })
    gitProc.stdout.pipe(tarProc.stdin)

    let gitCode = null
    let tarCode = null
    const maybeDone = () => {
      if (settled || gitCode === null || tarCode === null) return
      settled = true
      if (gitCode !== 0) rejectPromise(new Error(`git archive failed (rc=${gitCode}): ${gitErr.trim()}`))
      else if (tarCode !== 0) rejectPromise(new Error(`tar extract failed (rc=${tarCode}): ${tarErr.trim()}`))
      else resolvePromise()
    }
    gitProc.on('close', code => { gitCode = code ?? 1; maybeDone() })
    tarProc.on('close', code => { tarCode = code ?? 1; maybeDone() })
  })
}

function copyDirectoryTree(sourceRoot, destDir, excludeList, extraExactExcludes = []) {
  mkdirSync(destDir, { recursive: true })
  const excludeExact = new Set([...excludeList, ...extraExactExcludes])
  const excludeBasename = new Set(excludeList.filter(p => !p.includes('/')))
  const walk = relDir => {
    const absSrc = relDir ? join(sourceRoot, ...relDir.split('/')) : sourceRoot
    const absDst = relDir ? join(destDir, ...relDir.split('/')) : destDir
    for (const entry of readdirSync(absSrc, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (excludeExact.has(rel) || excludeBasename.has(entry.name)) continue
      if (entry.isSymbolicLink()) continue // never follow symlinks during tree copy
      const srcPath = join(absSrc, entry.name)
      const dstPath = join(absDst, entry.name)
      if (entry.isDirectory()) {
        mkdirSync(dstPath, { recursive: true })
        walk(rel)
      } else if (entry.isFile()) {
        copyFileSync(srcPath, dstPath)
        try {
          const mode = lstatSync(srcPath).mode & 0o777
          chmodSync(dstPath, mode)
        } catch {}
      }
    }
  }
  walk('')
}

/**
 * Prepare one isolated copy of `sourceRoot` at `copyDir` and link configured symlinks.
 */
export async function prepareIsolatedCopy({ sourceRoot, copyDir, source, mode, commitSha = '' }) {
  const realSource = realpathSync(resolve(sourceRoot))
  if (mode === 'git-archive') {
    const sha = commitSha || resolveGitCommit(realSource, source.ref || 'HEAD')
    await extractGitArchive(realSource, sha, copyDir)
  } else {
    copyDirectoryTree(realSource, copyDir, source.exclude || DEFAULT_EXCLUDE, (source.symlinks || []).map(s => s.path))
  }

  const realCopy = realpathSync(copyDir)
  const symlinkReport = []
  for (const link of source.symlinks || []) {
    if (!isSafeRelPath(link.path)) throw new Error(`unsafe symlink path: ${link.path}`)
    const srcTarget = join(realSource, ...link.path.split('/'))
    if (!existsSync(srcTarget)) {
      if (link.required) throw new Error(`required symlink target missing in source: ${link.path}`)
      symlinkReport.push({ path: link.path, linked: false, reason: 'missing-in-source' })
      continue
    }
    const realTarget = realpathSync(srcTarget)
    const dstPath = join(realCopy, ...link.path.split('/'))
    const dstParent = dirname(dstPath)
    mkdirSync(dstParent, { recursive: true })
    const realParent = realpathSync(dstParent)
    if (!within(realParent, realCopy)) {
      throw new Error(`symlink parent escapes isolated copy: ${link.path}`)
    }
    if (existsSync(dstPath)) {
      rmSync(dstPath, { recursive: true, force: true })
    }
    const isDir = statSync(realTarget).isDirectory()
    const type = isDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file'
    symlinkSync(realTarget, dstPath, type)
    symlinkReport.push({ path: link.path, linked: true })
  }
  return { copyDir: realCopy, symlinks: symlinkReport }
}

function buildChildEnv({ baseEnv, tempDir, testConfig }) {
  const windows = process.platform === 'win32'
  const out = { ...baseEnv }
  // Never inherit NODE_TEST_CONTEXT from an enclosing `node --test` runner; it breaks child TAP output.
  delete out.NODE_TEST_CONTEXT
  delete out.NODE_TEST_TMPDIR
  for (const rule of testConfig.stripEnv || []) {
    if (rule.endsWith('*')) {
      const prefix = rule.slice(0, -1)
      for (const k of Object.keys(out)) {
        if (k.startsWith(prefix)) delete out[k]
      }
    } else {
      delete out[rule]
    }
  }
  for (const [k, v] of Object.entries(testConfig.env || {})) {
    out[k] = v
  }
  applyTempEnv(out, tempDir, windows)
  return out
}

function normalizeNodeArgs(nodeArgs) {
  const args = [...(nodeArgs || [])]
  const hasTestFlag = args.includes('--test')
  const hasReporter = args.some(a => a === '--test-reporter' || a.startsWith('--test-reporter='))
  if (hasTestFlag && !hasReporter) args.push('--test-reporter=tap')
  return args
}

async function runPool(items, limit, fn) {
  if (!items.length) return []
  const conc = limit > 0 ? Math.min(limit, items.length) : items.length
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: conc }, async () => {
    while (next < items.length) {
      const idx = next
      next += 1
      results[idx] = await fn(items[idx], idx)
    }
  })
  await Promise.all(workers)
  return results
}

function createAbortControllerState() {
  return {
    aborted: false,
    signal: '',
    active: new Set(),
    abort(sig, killGraceMs) {
      if (this.aborted) {
        for (const h of this.active) killTree(h.child, 'SIGKILL')
        return
      }
      this.aborted = true
      this.signal = sig
      for (const h of this.active) {
        killTree(h.child, sig)
        const t = setTimeout(() => killTree(h.child, 'SIGKILL'), Math.max(0, killGraceMs))
        t.unref?.()
      }
    },
  }
}

function spawnTrackedProcess({
  cmd,
  args,
  cwd,
  env,
  windowsVerbatim = false,
  timeoutState,
  abortState,
  registerHolder,
  killGraceMs,
}) {
  return new Promise(resolvePromise => {
    const windows = process.platform === 'win32'
    const collector = createTapCollector()
    let stderr = ''
    let stdoutTail = ''
    let settled = false
    let killedByTimeout = false
    let handle = null
    let killForTimeout = null
    const timers = []

    const finish = result => {
      if (settled) return
      settled = true
      for (const t of timers) clearTimeout(t)
      if (handle) abortState.active.delete(handle)
      if (timeoutState && killForTimeout) timeoutState.killers.delete(killForTimeout)
      try { child?.stdout?.destroy() } catch {}
      try { child?.stderr?.destroy() } catch {}
      resolvePromise({ ...result, killedByTimeout, tap: collector.end(), stderr, stdoutTail })
    }

    let child
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        detached: !windows,
        windowsVerbatimArguments: windowsVerbatim,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      finish({ code: 127, signal: null, spawnError: String(err?.message || err) })
      return
    }

    handle = { child }
    abortState.active.add(handle)
    if (child.pid && registerHolder) registerHolder(child.pid)

    const killSelf = (fromTimeout = false) => {
      if (settled) return
      if (fromTimeout) killedByTimeout = true
      if (killGraceMs === 0) {
        killTree(child, 'SIGKILL')
      } else {
        killTree(child, 'SIGTERM')
        const hard = setTimeout(() => killTree(child, 'SIGKILL'), killGraceMs)
        hard.unref?.()
        timers.push(hard)
      }
      const force = setTimeout(() => {
        killTree(child, 'SIGKILL')
        finish({ code: null, signal: 'SIGKILL', forcedTimeout: true })
      }, killGraceMs + 1500)
      force.unref?.()
      timers.push(force)
    }
    killForTimeout = () => killSelf(true)

    if (timeoutState) {
      if (timeoutState.hung) killForTimeout()
      else timeoutState.killers.add(killForTimeout)
    }
    if (abortState.aborted) killSelf(false)

    child.stdout?.on('data', chunk => {
      const str = chunk.toString('utf8')
      collector.push(str)
      stdoutTail = appendBounded(stdoutTail, str)
    })
    child.stderr?.on('data', chunk => {
      stderr = appendBounded(stderr, chunk.toString('utf8'))
    })
    child.on('error', err => {
      finish({ code: 127, signal: null, spawnError: String(err?.message || err) })
    })
    child.on('close', (code, signal) => {
      finish({ code, signal })
    })
    child.on('exit', (code, signal) => {
      const guard = setTimeout(() => {
        if (settled) return
        killTree(child, 'SIGKILL')
        finish({ code, signal })
      }, Math.max(500, killGraceMs))
      guard.unref?.()
      timers.push(guard)
    })
  })
}

async function executeTestSuite({
  manifest,
  copyDir,
  sliceTempDir,
  baseEnv,
  timeoutMs,
  killGraceMs,
  baselineOrders,
  abortState,
  registerHolder,
}) {
  const startedAt = Date.now()
  const childEnv = buildChildEnv({ baseEnv, tempDir: sliceTempDir, testConfig: manifest.test })
  const timeoutState = { hung: false, killers: new Set() }
  const timer = setTimeout(() => {
    timeoutState.hung = true
    for (const kill of [...timeoutState.killers]) kill()
  }, timeoutMs)

  try {
    if (manifest.test.mode === 'node-test-files') {
      const nodeArgs = normalizeNodeArgs(manifest.test.nodeArgs)
      const files = await runPool(manifest.test.files, manifest.test.fileConcurrency, async file => {
        if (timeoutState.hung || abortState.aborted) {
          return {
            file,
            code: null,
            signal: null,
            skippedDueToTimeout: true,
            tap: parseTapOutput(''),
            stderr: '',
            stdoutTail: '',
          }
        }
        const r = await spawnTrackedProcess({
          cmd: process.execPath,
          args: [...nodeArgs, file],
          cwd: copyDir,
          env: childEnv,
          timeoutState,
          abortState,
          registerHolder,
          killGraceMs,
        })
        return { file, ...r }
      })
      clearTimeout(timer)
      const allDone = files.every(r => r.tap.done && !r.skippedDueToTimeout)
      const sum = key => (allDone
        ? files.reduce((acc, r) => acc + (r.tap.summary[key] ?? 0), 0)
        : null)
      const stuck = timeoutState.hung
        ? files
          .filter(r => r.killedByTimeout && !r.tap.done && !r.skippedDueToTimeout)
          .map(r => locateStuckTest(r.tap, baselineOrders?.get(r.file), `(in ${r.file})`))
        : []
      const fails = files.flatMap(r => r.tap.failures)
      const anyNonZero = files.some(r => r.code !== 0)
      const stderrTail = files.map(r => r.stderr.trim()).filter(Boolean).join('\n').slice(-2000)
      const orders = new Map(files.map(r => [r.file, r.tap.order]))
      return {
        durationMs: Date.now() - startedAt,
        rc: timeoutState.hung ? 'timeout' : anyNonZero ? 1 : 0,
        hung: timeoutState.hung,
        aborted: abortState.aborted,
        pass: sum('pass'),
        fail: sum('fail'),
        cancelled: sum('cancelled'),
        skipped: sum('skipped'),
        fails,
        stuck,
        stderrTail,
        orders,
      }
    }

    // command mode
    const windows = process.platform === 'win32'
    const spec = manifest.test.command
    let cmd
    let args
    let windowsVerbatim = false
    if (Array.isArray(spec)) {
      cmd = spec[0]
      args = spec.slice(1)
    } else {
      cmd = windows ? windowsShell() : '/bin/sh'
      args = windows ? ['/d', '/s', '/c', `"${spec}"`] : ['-c', spec]
      windowsVerbatim = windows
    }
    const r = await spawnTrackedProcess({
      cmd,
      args,
      cwd: copyDir,
      env: childEnv,
      windowsVerbatim,
      timeoutState,
      abortState,
      registerHolder,
      killGraceMs,
    })
    clearTimeout(timer)
    const tap = r.tap
    const stuck = timeoutState.hung
      ? [locateStuckTest(tap, baselineOrders?.get('__command__'), '(command timed out)')]
      : []
    const orders = new Map([['__command__', tap.order]])
    return {
      durationMs: Date.now() - startedAt,
      rc: timeoutState.hung ? 'timeout' : (typeof r.code === 'number' ? r.code : 1),
      hung: timeoutState.hung,
      aborted: abortState.aborted,
      pass: tap.done ? tap.summary.pass : null,
      fail: tap.done ? tap.summary.fail : null,
      cancelled: tap.done ? tap.summary.cancelled : null,
      skipped: tap.done ? tap.summary.skipped : null,
      fails: tap.failures,
      stuck,
      stderrTail: r.stderr.trim().slice(-2000),
      orders,
    }
  } finally {
    clearTimeout(timer)
  }
}

function evaluateBaseline(runResult, baselineCfg) {
  if (runResult.aborted) return { ok: false, status: 'ABORTED', reason: 'run aborted' }
  if (runResult.hung) return { ok: false, status: 'BASELINE_TIMEOUT', reason: `baseline timed out (${runResult.stuck.join(', ')})` }
  if (runResult.rc !== 0) return { ok: false, status: 'BASELINE_FAIL', reason: `baseline exited rc=${runResult.rc}` }
  if (typeof runResult.fail === 'number' && runResult.fail > 0) {
    return { ok: false, status: 'BASELINE_FAIL', reason: `baseline reported fail=${runResult.fail}` }
  }
  if (baselineCfg.expectPassCount !== null) {
    if (runResult.pass !== baselineCfg.expectPassCount) {
      return {
        ok: false,
        status: 'BASELINE_FAIL',
        reason: `baseline pass=${runResult.pass ?? '?'}, expected ${baselineCfg.expectPassCount}`,
      }
    }
  }
  if (baselineCfg.minPassCount !== null) {
    if (typeof runResult.pass !== 'number' || runResult.pass < baselineCfg.minPassCount) {
      return {
        ok: false,
        status: 'BASELINE_FAIL',
        reason: `baseline pass=${runResult.pass ?? '?'}, expected >= ${baselineCfg.minPassCount}`,
      }
    }
  }
  return { ok: true, status: 'PASS', reason: '' }
}

/**
 * Execute a validated mutation manifest in isolated copies.
 */
export async function runMutations(manifest, {
  sourceRoot = process.cwd(),
  sourceModeOverride = '',
  refOverride = '',
  from = null,
  to = null,
  only = null,
  tags = null,
  parallelOverride = null,
  timeoutMsOverride = null,
  baselineBeforeOverride = null,
  baselineAfterOverride = null,
  verifyPaired = true,
  keepCopiesOverride = null,
  card = '',
  todoId = '',
  tempBase = '',
  env = process.env,
  onProgress = null,
  installSignalHandlers = false,
} = {}) {
  const startedAt = Date.now()
  const realSource = realpathSync(resolve(sourceRoot))
  const sourceMode = resolveEffectiveSourceMode(manifest, realSource, sourceModeOverride)
  const ref = refOverride || manifest.source.ref || 'HEAD'
  const sourceCommit = sourceMode === 'git-archive' ? resolveGitCommit(realSource, ref) : ''

  const filtered = Boolean(
    from !== null || to !== null || (only && only.length) || (tags && tags.length),
  )
  const selected = selectMutations(manifest, { from, to, only, tags })
  if (!selected.length) {
    throw new Error('no mutations matched selection filters')
  }
  const slices = buildSlices(manifest, selected, { parallelOverride, filtered })
  const timeoutMs = timeoutMsOverride ?? manifest.execution.timeoutMs
  const killGraceMs = manifest.execution.killGraceMs
  const keepCopies = keepCopiesOverride ?? manifest.execution.keepCopies
  const baselineCfg = {
    ...manifest.execution.baseline,
    before: baselineBeforeOverride ?? manifest.execution.baseline.before,
    after: baselineAfterOverride ?? manifest.execution.baseline.after,
  }

  const identity = resolveCardIdentity({ card, todoId, cwd: realSource, env })
  const prefix = buildCardTempPrefix({ todoNumber: identity.todoNumber, todoId: identity.todoId, role: 'mutate' })
  const base = tempBase ? String(tempBase) : tmpdir()
  const tempRoot = makeRegisteredTemp(prefix, { base, worktree: realSource, todoId: identity.todoId, kind: 'script-temp' })

  const windows = process.platform === 'win32'
  const abortState = createAbortControllerState()
  const signals = windows ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
  const onSignal = sig => { abortState.abort(sig, killGraceMs) }
  if (installSignalHandlers) {
    for (const sig of signals) process.on(sig, onSignal)
  }

  const registerHolder = pid => {
    if (!pid) return
    // Stay safely below MAX_TEMP_HOLDERS so temp-registry entries never overflow under high fan-out.
    if (abortState.active.size >= MAX_TEMP_HOLDERS - 2) return
    registerTemp({
      path: tempRoot,
      kind: 'script-temp',
      holders: [{ pid, group: !windows }],
      worktree: realSource,
      todoId: identity.todoId,
    })
  }

  let sliceReports = []
  let cleanup = { kept: Boolean(keepCopies), removed: false }

  try {
    sliceReports = await Promise.all(slices.map(async slice => {
      const copyDir = join(tempRoot, 'copies', `slice-${slice.index}`)
      const sliceTmp = join(tempRoot, 'tmp', `slice-${slice.index}`)
      mkdirSync(sliceTmp, { recursive: true })
      const prep = await prepareIsolatedCopy({
        sourceRoot: realSource,
        copyDir,
        source: manifest.source,
        mode: sourceMode,
        commitSha: sourceCommit,
      })

      let baselineOrders = new Map()
      let baselineBefore = null
      let baselineAfter = null
      const mutationResults = []

      if (baselineCfg.before && !abortState.aborted) {
        onProgress?.(`[${slice.name}] baseline before`)
        const b = await executeTestSuite({
          manifest,
          copyDir: prep.copyDir,
          sliceTempDir: sliceTmp,
          baseEnv: env,
          timeoutMs,
          killGraceMs,
          baselineOrders,
          abortState,
          registerHolder,
        })
        const evalB = evaluateBaseline(b, baselineCfg)
        baselineBefore = {
          status: evalB.status,
          ok: evalB.ok,
          reason: evalB.reason,
          rc: b.rc,
          pass: b.pass,
          fail: b.fail,
          durationMs: b.durationMs,
          fails: b.fails.slice(0, 10),
          stuck: b.stuck,
          ...(b.stderrTail && !evalB.ok ? { stderrTail: b.stderrTail } : {}),
        }
        if (evalB.ok) {
          baselineOrders = b.orders
        } else {
          for (const m of slice.mutations) {
            mutationResults.push({
              id: m.id,
              index: m.index,
              name: m.name,
              slice: slice.name,
              verdict: 'SKIPPED_BASELINE',
              ok: false,
              reason: `skipped because baseline before failed: ${evalB.reason}`,
              rc: null,
              pass: null,
              fail: null,
              durationMs: 0,
              fails: [],
              stuck: [],
              restored: true,
            })
          }
          return {
            index: slice.index,
            name: slice.name,
            symlinks: prep.symlinks,
            baselineBefore,
            baselineAfter,
            mutations: mutationResults,
          }
        }
      }

      for (const m of slice.mutations) {
        if (abortState.aborted) {
          mutationResults.push({
            id: m.id,
            index: m.index,
            name: m.name,
            slice: slice.name,
            verdict: 'ABORTED',
            ok: false,
            reason: `aborted by ${abortState.signal || 'signal'}`,
            rc: null,
            pass: null,
            fail: null,
            durationMs: 0,
            fails: [],
            stuck: [],
            restored: true,
          })
          continue
        }

        const byFile = new Map()
        for (const e of m.edits) {
          const list = byFile.get(e.file) || []
          list.push(e)
          byFile.set(e.file, list)
        }

        const originals = new Map() // rel -> { absPath, text, hash }
        const mutatedTexts = new Map()
        let prepError = null
        let changedAny = false
        for (const [rel, edits] of byFile) {
          let absPath
          let origText
          try {
            absPath = assertRegularFileInsideRoot(prep.copyDir, rel)
            origText = readFileSync(absPath, 'utf8')
          } catch (err) {
            prepError = { verdict: 'STALE', reason: String(err?.message || err) }
            break
          }
          originals.set(rel, { absPath, text: origText, hash: sha256(origText) })
          const applied = applyFileEditsToText(origText, edits)
          if (!applied.ok) {
            prepError = { verdict: applied.status, reason: applied.reason }
            break
          }
          if (applied.text !== origText) changedAny = true
          mutatedTexts.set(rel, applied.text)
        }
        if (!prepError && !changedAny) {
          prepError = { verdict: 'NOOP', reason: 'mutation edits produced zero byte changes' }
        }
        if (prepError) {
          mutationResults.push({
            id: m.id,
            index: m.index,
            name: m.name,
            slice: slice.name,
            verdict: prepError.verdict,
            ok: false,
            reason: prepError.reason,
            rc: null,
            pass: null,
            fail: null,
            durationMs: 0,
            fails: [],
            stuck: [],
            restored: true,
          })
          continue
        }

        onProgress?.(`[${slice.name}] ${m.id} ${m.name}`)
        let res
        let restored = true
        try {
          for (const [rel, mutated] of mutatedTexts) {
            writeFileSync(originals.get(rel).absPath, mutated)
          }
          res = await executeTestSuite({
            manifest,
            copyDir: prep.copyDir,
            sliceTempDir: sliceTmp,
            baseEnv: env,
            timeoutMs,
            killGraceMs,
            baselineOrders,
            abortState,
            registerHolder,
          })
        } finally {
          for (const [, info] of originals) {
            try {
              writeFileSync(info.absPath, info.text)
              const afterHash = sha256(readFileSync(info.absPath, 'utf8'))
              if (afterHash !== info.hash) restored = false
            } catch {
              restored = false
            }
          }
        }

        let verdict
        let ok
        let reason = ''
        if (!restored) {
          verdict = 'RESTORE_MISMATCH'
          ok = false
          reason = 'restored file hash did not match original'
        } else if (res.aborted) {
          verdict = 'ABORTED'
          ok = false
          reason = `aborted by ${abortState.signal || 'signal'}`
        } else if (m.equivalent) {
          if (res.hung || res.rc !== 0) {
            verdict = 'EQUIVALENT_KILLED'
            ok = false
            reason = 'marked equivalent, but tests killed this mutation (remove stale equivalent mark)'
          } else {
            // Final verification of pairedWith happens after all slices complete.
            verdict = 'EQUIVALENT'
            ok = true
            reason = m.equivalent.reason
          }
        } else if (res.hung) {
          verdict = 'RED_TIMEOUT'
          ok = true
          reason = res.stuck.length ? `never ends: ${res.stuck.join(' | ')}` : 'timed out'
        } else if (res.rc !== 0) {
          const missing = (m.expectRed || []).filter(frag => !res.fails.some(f => f.includes(frag)))
          if (missing.length) {
            verdict = 'UNEXPECTED_RED'
            ok = false
            reason = `missing expected red test(s): ${missing.join(' | ')}`
          } else {
            verdict = 'RED'
            ok = true
          }
        } else {
          verdict = 'SURVIVED'
          ok = false
          reason = 'tests stayed green under mutation'
        }

        mutationResults.push({
          id: m.id,
          index: m.index,
          name: m.name,
          slice: slice.name,
          verdict,
          ok,
          reason,
          rc: res.rc,
          pass: res.pass,
          fail: res.fail,
          durationMs: res.durationMs,
          fails: res.fails,
          stuck: res.stuck,
          restored,
          ...(m.equivalent ? { equivalent: { ...m.equivalent, verified: m.equivalent.verify === 'reason-only' } } : {}),
          ...(res.stderrTail && !res.fails.length && res.rc !== 0 && !res.hung ? { stderrTail: res.stderrTail } : {}),
        })
      }

      if (baselineCfg.after && !abortState.aborted) {
        onProgress?.(`[${slice.name}] baseline after`)
        const b = await executeTestSuite({
          manifest,
          copyDir: prep.copyDir,
          sliceTempDir: sliceTmp,
          baseEnv: env,
          timeoutMs,
          killGraceMs,
          baselineOrders,
          abortState,
          registerHolder,
        })
        const evalB = evaluateBaseline(b, baselineCfg)
        baselineAfter = {
          status: evalB.status,
          ok: evalB.ok,
          reason: evalB.reason,
          rc: b.rc,
          pass: b.pass,
          fail: b.fail,
          durationMs: b.durationMs,
          fails: b.fails.slice(0, 10),
          stuck: b.stuck,
          ...(b.stderrTail && !evalB.ok ? { stderrTail: b.stderrTail } : {}),
        }
      }

      return {
        index: slice.index,
        name: slice.name,
        symlinks: prep.symlinks,
        baselineBefore,
        baselineAfter,
        mutations: mutationResults,
      }
    }))
  } finally {
    if (installSignalHandlers) {
      for (const sig of signals) process.off(sig, onSignal)
    }
    if (keepCopies) {
      unregisterTemp(tempRoot)
      cleanup = { kept: true, removed: false, unregistered: true, path: tempRoot }
    } else {
      const err = releaseGateTemp(tempRoot)
      cleanup = err
        ? { kept: false, removed: false, error: err.error, registration: err.registration }
        : { kept: false, removed: true }
    }
  }

  // Flatten mutations in original manifest order and cross-check equivalent.pairedWith across all slices.
  const allMutations = sliceReports
    .flatMap(s => s.mutations)
    .sort((a, b) => a.index - b.index)
  const resultById = new Map(allMutations.map(r => [r.id, r]))

  for (const r of allMutations) {
    if (r.verdict !== 'EQUIVALENT' || !r.equivalent?.pairedWith?.length) continue
    const missingFromRun = []
    const notKilled = []
    for (const pairId of r.equivalent.pairedWith) {
      const paired = resultById.get(pairId)
      if (!paired) {
        missingFromRun.push(pairId)
      } else if (paired.verdict !== 'RED' && paired.verdict !== 'RED_TIMEOUT') {
        notKilled.push(`${pairId}=${paired.verdict}`)
      }
    }
    if (notKilled.length) {
      r.verdict = 'EQUIVALENT_UNVERIFIED'
      r.ok = false
      r.equivalent.verified = false
      r.reason = `paired mutation did not turn red: ${notKilled.join(', ')}`
    } else if (missingFromRun.length) {
      r.equivalent.verified = false
      if (verifyPaired) {
        r.verdict = 'EQUIVALENT_UNVERIFIED'
        r.ok = false
        r.reason = `paired mutation not in selected run: ${missingFromRun.join(', ')} (include it or pass --no-verify-paired)`
      } else {
        r.reason = `${r.equivalent.reason} (paired ${missingFromRun.join(', ')} not in partial run)`
      }
    } else {
      r.equivalent.verified = true
    }
  }

  const counts = {
    total: allMutations.length,
    red: 0,
    redTimeout: 0,
    survived: 0,
    equivalent: 0,
    equivalentUnverified: 0,
    equivalentKilled: 0,
    unexpectedRed: 0,
    stale: 0,
    noop: 0,
    restoreMismatch: 0,
    skippedBaseline: 0,
    aborted: 0,
    baselinesChecked: 0,
    baselinesFailed: 0,
  }
  for (const s of sliceReports) {
    for (const b of [s.baselineBefore, s.baselineAfter]) {
      if (!b) continue
      counts.baselinesChecked += 1
      if (!b.ok) counts.baselinesFailed += 1
    }
  }
  for (const r of allMutations) {
    switch (r.verdict) {
      case 'RED': counts.red += 1; break
      case 'RED_TIMEOUT': counts.redTimeout += 1; break
      case 'SURVIVED': counts.survived += 1; break
      case 'EQUIVALENT': counts.equivalent += 1; break
      case 'EQUIVALENT_UNVERIFIED': counts.equivalentUnverified += 1; break
      case 'EQUIVALENT_KILLED': counts.equivalentKilled += 1; break
      case 'UNEXPECTED_RED': counts.unexpectedRed += 1; break
      case 'STALE': counts.stale += 1; break
      case 'NOOP': counts.noop += 1; break
      case 'RESTORE_MISMATCH': counts.restoreMismatch += 1; break
      case 'SKIPPED_BASELINE': counts.skippedBaseline += 1; break
      case 'ABORTED': counts.aborted += 1; break
      default: break
    }
  }

  const ok = !abortState.aborted
    && counts.baselinesFailed === 0
    && allMutations.every(r => r.ok)
  const exitCode = abortState.aborted
    ? (SIGNAL_EXIT_CODES[abortState.signal] || 130)
    : (ok ? 0 : 1)

  return {
    schema: 'infinite-code/mutation-report@1',
    manifest: {
      name: manifest.name,
      description: manifest.description,
      sourceMode,
      ...(sourceCommit ? { sourceCommit } : {}),
      ref: sourceMode === 'git-archive' ? ref : null,
      testMode: manifest.test.mode,
      parallel: slices.length,
      timeoutMs,
    },
    ok,
    exitCode,
    aborted: abortState.aborted,
    durationMs: Date.now() - startedAt,
    counts,
    cleanup,
    slices: sliceReports.map(s => ({
      index: s.index,
      name: s.name,
      symlinks: s.symlinks,
      baselineBefore: s.baselineBefore,
      baselineAfter: s.baselineAfter,
      mutationIds: s.mutations.map(m => m.id),
    })),
    mutations: allMutations,
  }
}

/** Format a mutation report into a concise human-readable text report. */
export function formatTextReport(report) {
  const lines = []
  const m = report.manifest
  const c = report.counts
  lines.push(`# Mutation Report: ${m.name}`)
  lines.push(
    `mode=${m.sourceMode}${m.sourceCommit ? ` commit=${m.sourceCommit.slice(0, 12)}` : ''} test=${m.testMode} slices=${m.parallel} timeout=${m.timeoutMs}ms wall=${(report.durationMs / 1000).toFixed(1)}s`,
  )
  lines.push(
    `summary: total=${c.total} red=${c.red} timeout=${c.redTimeout} equivalent=${c.equivalent} survived=${c.survived} baselineFail=${c.baselinesFailed} ok=${report.ok}`,
  )
  lines.push('')

  const bySlice = new Map()
  for (const r of report.mutations) {
    const list = bySlice.get(r.slice) || []
    list.push(r)
    bySlice.set(r.slice, list)
  }

  const fmtBaseline = (when, sliceName, b) => {
    if (!b) return null
    const extra = b.ok
      ? ''
      : [b.reason, ...b.fails.slice(0, 3)].filter(Boolean).join(' | ')
    return `BASELINE ${when} ${sliceName}\t${b.status}\trc=${b.rc}\tpass=${b.pass ?? '?'} fail=${b.fail ?? '?'}${extra ? `\t${extra}` : ''}`
  }

  for (const s of report.slices) {
    const beforeLine = fmtBaseline('before', s.name, s.baselineBefore)
    if (beforeLine) lines.push(beforeLine)
    for (const r of bySlice.get(s.name) || []) {
      const detail = r.verdict === 'RED_TIMEOUT'
        ? [
            ...r.stuck.map(n => `never ends: ${n.slice(0, 100).trimEnd()}`),
            `${r.fails.length} failed before cut`,
          ]
        : r.verdict === 'RED'
          ? [
              ...r.fails.slice(0, 3).map(f => f.slice(0, 90).trimEnd()),
              ...(r.fails.length > 3 ? [`+${r.fails.length - 3}`] : []),
              ...(!r.fails.length && r.stderrTail ? [`stderr: ${r.stderrTail.split('\n')[0].slice(0, 100).trimEnd()}`] : []),
            ]
          : (r.reason ? [r.reason.trimEnd()] : [])
      lines.push(
        `${r.id} ${r.name}\t${r.verdict}\trc=${r.rc ?? '-'}\tpass=${r.pass ?? '?'} fail=${r.fail ?? '?'}${detail.length ? `\t${detail.join(' | ')}` : ''}`,
      )
    }
    const afterLine = fmtBaseline('after', s.name, s.baselineAfter)
    if (afterLine) lines.push(afterLine)
  }

  if (report.cleanup?.kept) {
    lines.push('')
    lines.push(`cleanup: kept (unregistered)`)
  } else if (report.cleanup && !report.cleanup.removed) {
    lines.push('')
    lines.push(`cleanup: warning (${report.cleanup.error || 'failed'}; temp registration kept for hygiene sweep)`)
  }
  return `${lines.join('\n')}\n`
}

export function parseCliArgs(argv = []) {
  const list = Array.isArray(argv) ? argv.map(String) : []
  const opts = {
    manifestPath: '',
    lint: false,
    repo: '',
    ref: '',
    sourceMode: '',
    from: null,
    to: null,
    only: null,
    tags: null,
    parallel: null,
    timeoutMs: null,
    noBaseline: false,
    noBaselineAfter: false,
    verifyPaired: true,
    json: false,
    out: '',
    textOut: '',
    card: '',
    todoId: '',
    keep: null,
    quiet: false,
    help: false,
    error: '',
  }
  const parsePosInt = (flag, raw) => {
    const n = Number(raw)
    if (!Number.isInteger(n) || n < 1) return { err: `${flag} requires a positive integer` }
    return { value: n }
  }
  let i = 0
  while (i < list.length) {
    const arg = list[i]
    if (arg === '-h' || arg === '--help') { opts.help = true; i += 1; continue }
    if (arg === '--lint') { opts.lint = true; i += 1; continue }
    if (arg === '--no-baseline') { opts.noBaseline = true; i += 1; continue }
    if (arg === '--no-baseline-after') { opts.noBaselineAfter = true; i += 1; continue }
    if (arg === '--no-verify-paired') { opts.verifyPaired = false; i += 1; continue }
    if (arg === '--json') { opts.json = true; i += 1; continue }
    if (arg === '--keep') { opts.keep = true; i += 1; continue }
    if (arg === '--quiet') { opts.quiet = true; i += 1; continue }
    const take = name => {
      if (arg === name) {
        if (i + 1 >= list.length) return { err: `missing value for ${name}` }
        i += 2
        return { value: list[i - 1] }
      }
      if (arg.startsWith(`${name}=`)) {
        i += 1
        return { value: arg.slice(name.length + 1) }
      }
      return null
    }
    const vRepo = take('--repo')
    if (vRepo) { if (vRepo.err) return { ...opts, error: vRepo.err }; opts.repo = vRepo.value; continue }
    const vRef = take('--ref')
    if (vRef) { if (vRef.err) return { ...opts, error: vRef.err }; opts.ref = vRef.value; continue }
    const vMode = take('--source-mode')
    if (vMode) {
      if (vMode.err) return { ...opts, error: vMode.err }
      if (!SOURCE_MODES.has(vMode.value)) return { ...opts, error: `--source-mode must be one of ${[...SOURCE_MODES].join(', ')}` }
      opts.sourceMode = vMode.value
      continue
    }
    const vFrom = take('--from')
    if (vFrom) {
      if (vFrom.err) return { ...opts, error: vFrom.err }
      const p = parsePosInt('--from', vFrom.value)
      if (p.err) return { ...opts, error: p.err }
      opts.from = p.value
      continue
    }
    const vTo = take('--to')
    if (vTo) {
      if (vTo.err) return { ...opts, error: vTo.err }
      const p = parsePosInt('--to', vTo.value)
      if (p.err) return { ...opts, error: p.err }
      opts.to = p.value
      continue
    }
    const vOnly = take('--only')
    if (vOnly) {
      if (vOnly.err) return { ...opts, error: vOnly.err }
      const ids = vOnly.value.split(',').map(s => s.trim()).filter(Boolean)
      if (!ids.length) return { ...opts, error: '--only requires at least one mutation id' }
      opts.only = [...(opts.only || []), ...ids]
      continue
    }
    const vTag = take('--tag')
    if (vTag) {
      if (vTag.err) return { ...opts, error: vTag.err }
      const ts = vTag.value.split(',').map(s => s.trim()).filter(Boolean)
      if (!ts.length) return { ...opts, error: '--tag requires at least one tag' }
      opts.tags = [...(opts.tags || []), ...ts]
      continue
    }
    const vPar = take('--parallel')
    if (vPar) {
      if (vPar.err) return { ...opts, error: vPar.err }
      const p = parsePosInt('--parallel', vPar.value)
      if (p.err) return { ...opts, error: p.err }
      opts.parallel = p.value
      continue
    }
    const vTimeout = take('--timeout-ms')
    if (vTimeout) {
      if (vTimeout.err) return { ...opts, error: vTimeout.err }
      const p = parsePosInt('--timeout-ms', vTimeout.value)
      if (p.err || p.value < 100) return { ...opts, error: '--timeout-ms requires an integer >= 100' }
      opts.timeoutMs = p.value
      continue
    }
    const vOut = take('--out')
    if (vOut) { if (vOut.err) return { ...opts, error: vOut.err }; opts.out = vOut.value; continue }
    const vTextOut = take('--text-out')
    if (vTextOut) { if (vTextOut.err) return { ...opts, error: vTextOut.err }; opts.textOut = vTextOut.value; continue }
    const vCard = take('--card')
    if (vCard) { if (vCard.err) return { ...opts, error: vCard.err }; opts.card = vCard.value; continue }
    const vTodo = take('--todo-id')
    if (vTodo) { if (vTodo.err) return { ...opts, error: vTodo.err }; opts.todoId = vTodo.value; continue }
    if (arg.startsWith('-')) return { ...opts, error: `unknown option: ${arg}` }
    if (!opts.manifestPath) {
      opts.manifestPath = arg
      i += 1
      continue
    }
    return { ...opts, error: `unexpected positional argument: ${arg}` }
  }
  if (opts.from !== null && opts.to !== null && opts.from > opts.to) {
    return { ...opts, error: '--from must be <= --to' }
  }
  return opts
}

export async function runMutateCli(argv = [], {
  cwd = process.cwd(),
  env = process.env,
  tempBase = '',
  stdout = process.stdout,
  stderr = process.stderr,
  installSignalHandlers = true,
} = {}) {
  const opts = parseCliArgs(argv)
  if (opts.help) {
    stdout.write(`${USAGE}\n`)
    return 0
  }
  if (opts.error) {
    stderr.write(`[mutate] ${opts.error}\n${USAGE}\n`)
    return 2
  }
  if (!opts.manifestPath) {
    stderr.write(`[mutate] missing manifest path\n${USAGE}\n`)
    return 2
  }

  const absManifest = resolve(cwd, opts.manifestPath)
  let raw
  try {
    raw = JSON.parse(readFileSync(absManifest, 'utf8'))
  } catch (err) {
    stderr.write(`[mutate] failed to read manifest ${opts.manifestPath}: ${err?.message || err}\n`)
    return 2
  }
  const validated = validateManifest(raw)
  if (!validated.ok) {
    stderr.write(`[mutate] invalid manifest (${validated.errors.length} error(s)):\n`)
    for (const e of validated.errors) stderr.write(`  - ${e}\n`)
    return 2
  }
  const manifest = validated.manifest
  const sourceRoot = opts.repo
    ? resolve(cwd, opts.repo)
    : (manifest.source.root ? resolve(dirname(absManifest), manifest.source.root) : cwd)
  if (!existsSync(sourceRoot)) {
    stderr.write(`[mutate] source root not found: ${sourceRoot}\n`)
    return 2
  }

  let selected
  try {
    selected = selectMutations(manifest, { from: opts.from, to: opts.to, only: opts.only, tags: opts.tags })
  } catch (err) {
    stderr.write(`[mutate] ${err?.message || err}\n`)
    return 2
  }
  if (!selected.length) {
    stderr.write('[mutate] selection matched 0 mutations\n')
    return 2
  }

  if (opts.lint) {
    let lint
    try {
      lint = lintManifest(manifest, {
        sourceRoot,
        sourceModeOverride: opts.sourceMode,
        refOverride: opts.ref,
        selected,
      })
    } catch (err) {
      stderr.write(`[mutate] lint failed: ${err?.message || err}\n`)
      return 2
    }
    const payload = {
      schema: 'infinite-code/mutation-lint@1',
      manifest: manifest.name,
      ...lint,
    }
    if (opts.out) writeFileSync(resolve(cwd, opts.out), `${JSON.stringify(payload, null, 2)}\n`)
    if (opts.json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    } else {
      stdout.write(`lint: ${manifest.name} (${lint.sourceMode}${lint.sourceCommit ? ` ${lint.sourceCommit.slice(0, 12)}` : ''}) checked=${lint.checked} issues=${lint.issues.length}\n`)
      for (const issue of lint.issues) {
        stdout.write(`  ${issue.id || issue.file}\t${issue.status}\t${issue.reason}\n`)
      }
    }
    return lint.ok ? 0 : 1
  }

  let report
  try {
    report = await runMutations(manifest, {
      sourceRoot,
      sourceModeOverride: opts.sourceMode,
      refOverride: opts.ref,
      from: opts.from,
      to: opts.to,
      only: opts.only,
      tags: opts.tags,
      parallelOverride: opts.parallel,
      timeoutMsOverride: opts.timeoutMs,
      baselineBeforeOverride: opts.noBaseline ? false : null,
      baselineAfterOverride: opts.noBaseline || opts.noBaselineAfter ? false : null,
      verifyPaired: opts.verifyPaired,
      keepCopiesOverride: opts.keep,
      card: opts.card,
      todoId: opts.todoId,
      tempBase,
      env,
      installSignalHandlers,
      onProgress: opts.quiet ? null : msg => stderr.write(`[mutate] ${msg}\n`),
    })
  } catch (err) {
    stderr.write(`[mutate] ${err?.message || err}\n`)
    return 2
  }

  const textReport = formatTextReport(report)
  if (opts.out) {
    const outPath = resolve(cwd, opts.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`)
  }
  if (opts.textOut) {
    const outPath = resolve(cwd, opts.textOut)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, textReport)
  }
  if (report.cleanup?.kept && report.cleanup.path) {
    stderr.write(`[mutate] kept temp root (unregistered): ${report.cleanup.path}\n`)
  }
  stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : textReport)
  return report.exitCode
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  process.exitCode = await runMutateCli(process.argv.slice(2))
}
