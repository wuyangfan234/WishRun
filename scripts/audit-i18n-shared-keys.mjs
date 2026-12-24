// Inventory the literal keys and the closed lookup tables used by this frontend.
// Parse before scanning so comments, including JSX comments, cannot add callers.
// esbuild is already part of the frontend build. Source maps recover original lines.
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire, SourceMap } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'

const root = fileURLToPath(new URL('../frontend/src/', import.meta.url))
const { transform } = createRequire(new URL('../frontend/package.json', import.meta.url))('esbuild')

export function frontendSources() {
  return readdirSync(root, { recursive: true })
    .filter(file => /\.[jt]sx?$/.test(file) && !/i18n[\\/](zh|en)\.js$/.test(file))
    .sort().map(file => ({
      file: 'frontend/src/' + file.replaceAll('\\', '/'),
      source: readFileSync(join(root, file), 'utf8'),
    }))
}

export async function auditKeys(sources = frontendSources(), chinese = zh, english = en) {
  const rows = Object.keys(chinese).map(key => ({ key, zh: chinese[key], en: english[key], sites: [] }))
  const byKey = new Map(rows.map(row => [row.key, row]))
  const parsed = await Promise.all(sources.map(({ source, file }) => transform(source, {
    sourcefile: file, loader: file.split('.').pop(), sourcemap: 'external',
    treeShaking: false, charset: 'utf8', legalComments: 'none',
  })))
  for (const [i, { code, map }] of parsed.entries()) {
    const { file } = sources[i]
    const lines = new SourceMap(JSON.parse(map))
    for (const [index, line] of code.split('\n').entries()) {
      const site = column => ({ file, line: lines.findEntry(index, column).originalLine + 1 })
      // Includes t(), tZh(), translate(), getters, bracket access and the literal
      // registrations for role presets, role names, stream state and get label().
      for (const match of line.matchAll(/(["'`])([\w]+(?:\.[\w]+)+)\1/g)) {
        const row = byKey.get(match[2])
        if (row) row.sites.push(site(match.index))
        else if (/\b(?:translate|t|tZh)\(\s*$/.test(line.slice(0, match.index))) {
          throw Error('Missing dictionary key ' + match[2] + ' in ' + file)
        }
      }
      // Kernel error/repair text and built-in provider names use prefix lookups.
      if (file === 'frontend/src/lib/i18n/kernel.js' && line.includes('return t(id, vars)')) {
        for (const row of rows) {
          if (row.key.startsWith('kernelFormat.')) row.sites.push(site(line.indexOf('t(id, vars)')))
        }
      }
      if (file === 'frontend/src/lib/i18n/kernel.js' && line.includes('return t(key)')) {
        const prefix = line.includes('provider') ? /^quotaProvider\./ : /^(kernel|remedy)\./
        for (const row of rows) {
          if (prefix.test(row.key)) row.sites.push(site(line.indexOf('t(key)')))
        }
      }
    }
  }
  return rows
}

export function sharedKeys(rows) {
  return rows.flatMap(({ key, sites }) => {
    const modules = [...new Set(sites.map(site => site.file))].sort()
    return modules.length > 1 ? [{ key, modules }] : []
  })
}

// Approval is for the reviewed module set only, never for an entire key prefix.
// A new module using a previously approved key still needs a review.
export function unapprovedSharing(rows, allowed) {
  return sharedKeys(rows).filter(({ key, modules }) =>
    modules.some(file => !allowed[key]?.includes(file.replace(/^frontend\/src\//, ''))))
}

/**
 * Check the recorded review of #36 (test/fixtures/recorded/k36-i18n-shared-keys.json) against the current dictionary.
 * The record is closed: it keeps past verdicts, not an inventory. New keys are not added to it, so cards no longer meet
 * at its last line, and its order, line numbers and texts may lag behind the source (#365). What must hold today is that
 * every replacement of a split key still exists and that each key used by several modules is approved in
 * test/helpers/i18n-shared-allowlist.mjs, which is also where a new shared key is reviewed.
 */
export function reviewProblems(report, live, allowed) {
  const keys = new Set(live.map(row => row.key))
  const problems = []
  const seen = new Set()
  for (const { key, verdict, reason, retired, replacements } of report) {
    const id = `${key}${retired ? ' (retired)' : ''}`
    if (seen.has(id)) problems.push(`${id}: recorded twice`)
    seen.add(id)
    if (verdict !== undefined && (!['keep', 'split'].includes(verdict) || !reason?.trim())) problems.push(`${id}: verdict without a valid reason`)
    if (verdict !== 'split') continue
    if (!replacements?.length) problems.push(`${id}: split without replacements`)
    for (const next of replacements || []) if (!keys.has(next)) problems.push(`${id}: replacement ${next} is not in the dictionary`)
  }
  for (const { key, modules } of unapprovedSharing(live, allowed)) problems.push(`${key}: shared by ${modules.join(', ')} without approval`)
  return problems
}

// The CLI prints a fresh inventory; --verify prints a summary and fails on reviewProblems().
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const live = await auditKeys()
  if (process.argv.includes('--verify')) {
    const { allowedSharedKeys } = await import('../test/helpers/i18n-shared-allowlist.mjs')
    const report = JSON.parse(readFileSync(new URL('../test/fixtures/recorded/k36-i18n-shared-keys.json', import.meta.url), 'utf8'))
    const problems = reviewProblems(report, live, allowedSharedKeys)
    for (const problem of problems) console.error(problem)
    console.log(JSON.stringify({
      keys: live.length, sites: live.reduce((n, row) => n + row.sites.length, 0), shared: sharedKeys(live).length,
      recorded: report.length, problems: problems.length,
    }))
    if (problems.length) process.exitCode = 1
  } else {
    console.log(JSON.stringify(live, null, 2))
  }
}
