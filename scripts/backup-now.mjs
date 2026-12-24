#!/usr/bin/env node
// #355 Take one checked backup group of both kernel databases now. Safe while the kernel is running.
//
//   node scripts/backup-now.mjs [--kind manual|deploy|daily] [--db-dir <data dir>] [--out-dir <dir>] [--json]
//
// Defaults: --kind manual, --db-dir $INFINITE_CODE_DATA_DIR or <KERNEL_HOME>/data, --out-dir <KERNEL_HOME>/backups/db-sets
// (<db-dir>/backups/db-sets for any other data dir). The newest 3 groups of each kind are kept. The output stays local.
// An option given an empty value (an unset variable in a deploy script) is a usage error, never its default.
// Exit code: 0 backed up, 1 failed (nothing published), 2 usage.
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { DEFAULT_DATA_DIR, isInsideStudioPlugins } from '../src/config.mjs'
import { createBackup, defaultBackupDir } from '../src/core/backup.mjs'

const KINDS = ['manual', 'deploy', 'daily']
const USAGE = `用法：node scripts/backup-now.mjs [--kind ${KINDS.join('|')}] [--db-dir <数据目录>] [--out-dir <备份目录>] [--json]`

let args
try {
  args = parseArgs({
    options: { kind: { type: 'string', default: 'manual' }, 'db-dir': { type: 'string' }, 'out-dir': { type: 'string' }, json: { type: 'boolean' } },
  }).values
  for (const [name, value] of Object.entries(args)) if (typeof value === 'string' && !value.trim()) throw new Error(`--${name} 的值是空的`)
  if (!KINDS.includes(args.kind)) throw new Error(`未知的备份类别：${args.kind}`)
} catch (err) {
  console.error(`[backup-now] ${err.message}\n${USAGE}`)
  process.exit(2)
}

try {
  const dataDir = resolve(args['db-dir'] ?? (process.env.INFINITE_CODE_DATA_DIR || DEFAULT_DATA_DIR))
  // Left undefined unless named: createBackup then uses the default one, and only if it is not a link elsewhere.
  const outDir = args['out-dir'] === undefined ? undefined : resolve(args['out-dir'])
  for (const dir of [dataDir, outDir ?? defaultBackupDir(dataDir)]) if (isInsideStudioPlugins(dir)) throw new Error(`拒绝操作 Studio 插件目录：${dir}`)
  const r = await createBackup({ dataDir, outDir, kind: args.kind })
  if (args.json) console.log(JSON.stringify({ ok: true, ...r }))
  else {
    console.log(`[backup-now] 已备份到 ${r.path}（${(r.bytes / 1e6).toFixed(1)} MB，${r.ms} ms，双库校验通过）`)
    if (r.pruned.length) console.log(`[backup-now] 按保留规则删除旧备份：${r.pruned.join('、')}`)
  }
  for (const e of r.pruneErrors) console.error(`[backup-now] 旧备份未能删除：${e.name}（${e.error}）`)
} catch (err) {
  if (args.json) console.log(JSON.stringify({ ok: false, error: String(err?.message || err) }))
  else console.error(`[backup-now] 备份失败：${err?.message || err}`)
  process.exitCode = 1
}
