#!/usr/bin/env node
// #150 read-only hygiene report for this machine: what the kernel's hygiene sweep would do with the per-user
// system temp roots, <KERNEL_HOME>/backups and <KERNEL_HOME>/logs. Always a dry run — nothing is deleted, the
// registry is not touched and the kernel database is not opened (orphan worktrees need its references: use the
// run-hygiene-sweep RPC of a running kernel for those).
//
//   node scripts/hygiene-report.mjs            aggregated counts / bytes only (no paths, safe to paste)
//   node scripts/hygiene-report.mjs --names    + the names (not paths) of the entries per category
//   node scripts/hygiene-report.mjs --json     machine-readable
// What-if / isolated runs (defaults = the kernel's): --log-rotate-bytes=<n>, --log-cap-bytes=<n>, --temp-roots=<a,b>
// (replaces the system temp roots; /tmp is then not listed either). The log plan is the kernel's own logHygiene(),
// i.e. the cap is computed on the state after this round's rotation, exactly as a real sweep does.
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { KERNEL_HOME } from '../src/config.mjs'
import { DEFAULT_HYGIENE_CONFIG, pathBytes, pruneBackups, sweepTemp } from '../src/core/hygiene.mjs'
import { DEFAULT_LOG_ROTATE_BYTES, logHygiene } from '../src/core/log-retention.mjs'
import { systemTempRoots } from '../src/shared/temp-registry.mjs'

const argv = process.argv.slice(2)
const args = new Set(argv)
const opt = name => argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const num = (name, fallback) => { const v = Number(opt(name)); return Number.isFinite(v) && v > 0 ? v : fallback }
const withNames = args.has('--names')
const HOUR = 60 * 60 * 1000
const MB = 1024 * 1024
const cfg = DEFAULT_HYGIENE_CONFIG
const now = Date.now()
const budget = { entries: 2_000_000 }

const countReasons = list => list.reduce((o, s) => ({ ...o, [s.reason]: (o[s.reason] || 0) + 1 }), {})
const pick = list => withNames ? list.map(x => x.name) : undefined

async function rootSize(root) {
  let entries = 0
  try { entries = readdirSync(root).length } catch {}
  const { bytes, approx } = await pathBytes(root, { entries: 2_000_000 })
  return { entries, bytes, approx }
}

const tempRootsArg = opt('temp-roots')
const tempRoots = tempRootsArg ? tempRootsArg.split(',').filter(Boolean) : systemTempRoots()
const tempBefore = []
for (const r of tempRoots) tempBefore.push(await rootSize(r))
const temp = await sweepTemp({
  roots: tempRoots, reportRoots: tempRootsArg || process.platform === 'win32' ? [] : ['/tmp'], now, dryRun: true,
  minAgeMs: cfg.tempMinAgeHours * HOUR, registeredMinAgeMs: cfg.registeredMinAgeMinutes * 60 * 1000, budget,
})
const backupDir = join(KERNEL_HOME, 'backups')
const backups = await pruneBackups({ dirs: [backupDir], keep: cfg.backupKeep, retentionDays: 30, now, dryRun: true, budget })
const logDir = join(KERNEL_HOME, 'logs')
const rotated = logHygiene({
  dir: logDir, maxBytes: num('log-rotate-bytes', DEFAULT_LOG_ROTATE_BYTES), retentionDays: 30,
  maxTotalBytes: num('log-cap-bytes', cfg.logMaxTotalMB * MB), now, dryRun: true,
})
const cap = rotated.cap
let worktreeDirs = 0
try { worktreeDirs = readdirSync(join(KERNEL_HOME, 'data', 'worktrees')).filter(n => statSync(join(KERNEL_HOME, 'data', 'worktrees', n)).isDirectory()).length } catch {}

const report = {
  at: new Date(now).toISOString(),
  dryRun: true,
  config: cfg,
  temp: {
    roots: tempRoots.length,
    before: tempBefore.reduce((o, r) => ({ entries: o.entries + r.entries, bytes: o.bytes + r.bytes, approx: o.approx || r.approx }), { entries: 0, bytes: 0, approx: false }),
    wouldRemove: { count: temp.wouldRemove.length, bytes: temp.bytesWouldFree, byRule: countReasons(temp.wouldRemove.map(x => ({ reason: x.rule }))), names: pick(temp.wouldRemove) },
    skipped: countReasons(temp.skipped),
    // Never removed by the kernel: no registry record, so ownership is unconfirmed whatever the name looks like.
    reportOnly: {
      unconfirmedName: { count: temp.report.unconfirmedName.count, untouchedPastThreshold: temp.report.unconfirmedName.stale },
      chromeSingletonDirs: temp.report.chromeSingleton, handMadeScratch: temp.report.manualScratch,
      names: withNames ? { unconfirmedName: temp.report.unconfirmedName.names, handMadeScratch: temp.report.manualNames } : undefined,
    },
    registry: { droppable: temp.registry.wouldDrop, invalid: temp.registry.invalid.length },
    errors: temp.errors.length,
  },
  backups: {
    wouldRemove: { count: backups.wouldRemove.length, bytes: backups.bytesWouldFree, names: pick(backups.wouldRemove) },
    kept: backups.kept,
    unknown: withNames ? backups.unknown.map(u => u.name) : backups.unknown.length,
    skipped: countReasons(backups.skipped),
  },
  logs: {
    rotate: rotated.rotated.length,
    expire: { count: rotated.deleted.length, bytes: rotated.deleted.reduce((n, f) => n + f.bytes, 0) },
    cap: { maxTotalBytes: cap.maxTotalBytes, totalBefore: cap.totalBefore, wouldDelete: cap.deleted.length, totalAfter: cap.totalAfter, overCap: cap.overCap },
  },
  worktrees: { dirs: worktreeDirs, note: 'orphan check needs the kernel database: run-hygiene-sweep RPC' },
}

if (args.has('--json')) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
} else {
  const mb = b => `${(b / MB).toFixed(1)} MB`
  const t = report.temp
  console.log(`hygiene report (dry run, ${report.at})`)
  console.log(`temp:     ${t.before.entries} entries / ${mb(t.before.bytes)}${t.before.approx ? ' (approx)' : ''} in ${t.roots} root(s); would remove ${t.wouldRemove.count} dirs / ${mb(t.wouldRemove.bytes)} ${JSON.stringify(t.wouldRemove.byRule)}`)
  console.log(`          report only: ${t.reportOnly.unconfirmedName.count} unregistered dirs with an owned-looking name (${t.reportOnly.unconfirmedName.untouchedPastThreshold} untouched ≥ ${cfg.tempMinAgeHours} h), ${t.reportOnly.chromeSingletonDirs} unregistered Chromium singleton dirs, ${t.reportOnly.handMadeScratch} hand-made scratch entries; skipped ${JSON.stringify(t.skipped)}`)
  console.log(`backups:  would remove ${report.backups.wouldRemove.count} / ${mb(report.backups.wouldRemove.bytes)}; kept ${report.backups.kept}; unknown ${Array.isArray(report.backups.unknown) ? report.backups.unknown.length : report.backups.unknown}; skipped ${JSON.stringify(report.backups.skipped)}`)
  console.log(`logs:     rotate ${report.logs.rotate}; expire ${report.logs.expire.count} / ${mb(report.logs.expire.bytes)}; cap ${mb(report.logs.cap.totalBefore)} → ${mb(report.logs.cap.totalAfter)} (cap ${mb(report.logs.cap.maxTotalBytes)}, delete ${report.logs.cap.wouldDelete})`)
  console.log(`worktrees: ${report.worktrees.dirs} dirs (${report.worktrees.note})`)
  if (withNames) console.log(JSON.stringify({ temp: t.wouldRemove.names, reportOnly: t.reportOnly.names, backups: report.backups.wouldRemove.names }, null, 2))
}
