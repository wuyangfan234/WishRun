#!/usr/bin/env node
// #355 / #614 Take one checked compressed backup group of both kernel databases now. Safe while the kernel is running.
//
//   node scripts/backup-now.mjs [--kind manual|deploy|daily] [--keep <n>] [--db-dir <data dir>] [--out-dir <dir>] [--json]
//
// Defaults: --kind manual, --db-dir $INFINITE_CODE_DATA_DIR or <KERNEL_HOME>/data, --out-dir <KERNEL_HOME>/backups/db-sets
// (<db-dir>/backups/db-sets for any other data dir). daily/deploy/manual share one rolling quota (default 5, configurable
// via --keep or INFINITE_CODE_BACKUP_KEEP), always retaining current + previous version. The output stays local.
// An option given an empty value (an unset variable in a deploy script) is a usage error, never its default.
// Exit code: 0 backed up, 1 failed (nothing published), 2 usage.
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { DEFAULT_DATA_DIR, isInsideStudioPlugins } from '../src/config.mjs'
import { BACKUP_KEEP_LIMITS, createBackup, defaultBackupDir } from '../src/core/backup.mjs'

const KINDS = ['manual', 'deploy', 'daily']
const USAGE = `用法：node scripts/backup-now.mjs [--kind ${KINDS.join('|')}] [--keep <${BACKUP_KEEP_LIMITS.min}-${BACKUP_KEEP_LIMITS.max}>] [--db-dir <数据目录>] [--out-dir <备份目录>] [--json]`

let args
let keep
try {
  args = parseArgs({
    options: {
      kind: { type: 'string', default: 'manual' },
      keep: { type: 'string' },
      'db-dir': { type: 'string' },
      'out-dir': { type: 'string' },
      json: { type: 'boolean' },
    },
  }).values
  for (const [name, value] of Object.entries(args)) if (typeof value === 'string' && !value.trim()) throw new Error(`--${name} 的值是空的`)
  if (!KINDS.includes(args.kind)) throw new Error(`未知的备份类别：${args.kind}`)
  if (args.keep !== undefined) {
    const n = Number(args.keep)
    if (!Number.isInteger(n) || n < BACKUP_KEEP_LIMITS.min || n > BACKUP_KEEP_LIMITS.max) {
      throw new Error(`--keep 必须是 ${BACKUP_KEEP_LIMITS.min} 到 ${BACKUP_KEEP_LIMITS.max} 的整数`)
    }
    keep = n
  }
} catch (err) {
  console.error(`[backup-now] ${err.message}\n${USAGE}`)
  process.exit(2)
}

try {
  const dataDir = resolve(args['db-dir'] ?? (process.env.INFINITE_CODE_DATA_DIR || DEFAULT_DATA_DIR))
  // Left undefined unless named: createBackup then uses the default one, and only if it is not a link elsewhere.
  const outDir = args['out-dir'] === undefined ? undefined : resolve(args['out-dir'])
  for (const dir of [dataDir, outDir ?? defaultBackupDir(dataDir)]) if (isInsideStudioPlugins(dir)) throw new Error(`拒绝操作 Studio 插件目录：${dir}`)
  const r = await createBackup({ dataDir, outDir, kind: args.kind, ...(keep !== undefined ? { keep } : {}) })
  if (args.json) console.log(JSON.stringify({ ok: true, ...r }))
  else {
    const sizeText = r.compression !== 'none' && r.rawBytes > 0
      ? `${(r.bytes / 1e6).toFixed(1)} MB（${r.compression}，原 ${(r.rawBytes / 1e6).toFixed(1)} MB，压降 ${((1 - r.bytes / r.rawBytes) * 100).toFixed(1)}%）`
      : `${(r.bytes / 1e6).toFixed(1)} MB`
    console.log(`[backup-now] 已备份到 ${r.path}（${sizeText}，${r.ms} ms，双库校验通过）`)
    if (r.pruned.length) console.log(`[backup-now] 按保留规则删除旧备份：${r.pruned.join('、')}`)
  }
  for (const e of r.pruneErrors) console.error(`[backup-now] 旧备份未能删除：${e.name}（${e.error}）`)
} catch (err) {
  if (args.json) console.log(JSON.stringify({ ok: false, error: String(err?.message || err) }))
  else console.error(`[backup-now] 备份失败：${err?.message || err}`)
  process.exitCode = 1
}
