#!/usr/bin/env node
// #355 Check or restore a backup group made by the kernel or scripts/backup-now.mjs.
//
//   node scripts/restore-backup.mjs --group <group dir>                  check only: sha256, quick_check, consistency
//   node scripts/restore-backup.mjs --group <group dir> --to <empty dir> unpack both databases there
//   node scripts/restore-backup.mjs --group <group dir> --in-place --confirm-restore [--db-dir <data dir>]
//                                   [--out-dir <backup dir>] [--port <kernel port>]
//                                   replace the databases of a stopped kernel; what was there is backed up first
//   node scripts/restore-backup.mjs --resume | --rollback [--db-dir <data dir>] [--port <kernel port>]
//                                   finish an in-place restore that was cut short, or go back to what was there before
//   --json                          machine-readable result
//
// An option given an empty value (an unset variable in a deploy script) is a usage error, never its default.
//
// Exit code: 0 done, 1 refused or failed, 2 usage.
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { DEFAULT_DATA_DIR, DEFAULT_PORT, isInsideStudioPlugins } from '../src/config.mjs'
import { restoreInPlace, restoreToDirectory, settleRestore, verifyBackupGroup } from '../src/core/backup-restore.mjs'
import { defaultBackupDir } from '../src/core/backup.mjs'

const USAGE = `用法：
  node scripts/restore-backup.mjs --group <备份组目录>                    只校验，不改动原库与备份（压缩组会在临时目录解压校验并自清）
  node scripts/restore-backup.mjs --group <备份组目录> --to <空目录>       解出双库，不碰原库
  node scripts/restore-backup.mjs --group <备份组目录> --in-place --confirm-restore [--db-dir <数据目录>] [--out-dir <备份目录>] [--port <端口>]
                                                                         替换已停止内核的双库，替换前先备份现库
  node scripts/restore-backup.mjs --resume | --rollback [--db-dir <数据目录>] [--port <端口>]
                                                                         继续完成中断的原地恢复，或回到恢复前`

let args
let port
let settle
try {
  args = parseArgs({
    options: {
      group: { type: 'string' }, to: { type: 'string' }, 'in-place': { type: 'boolean' }, 'confirm-restore': { type: 'boolean' },
      resume: { type: 'boolean' }, rollback: { type: 'boolean' },
      'db-dir': { type: 'string' }, 'out-dir': { type: 'string' }, port: { type: 'string' }, json: { type: 'boolean' },
    },
  }).values
  for (const [name, value] of Object.entries(args)) if (typeof value === 'string' && !value.trim()) throw new Error(`--${name} 的值是空的`)
  const given = names => names.filter(name => args[name] !== undefined).map(name => `--${name}`)
  settle = args.resume ? 'resume' : args.rollback ? 'rollback' : ''
  if (settle) {
    const extra = given(['group', 'to', 'in-place', 'confirm-restore', 'out-dir', ...(settle === 'resume' ? ['rollback'] : [])])
    if (extra.length) throw new Error(`--${settle} 不能与 ${extra.join('、')} 同时使用`)
  } else {
    if (args.group === undefined) throw new Error('缺少 --group')
    if (args.to !== undefined && args['in-place']) throw new Error('--to 与 --in-place 只能选一个')
    if (Boolean(args['in-place']) !== Boolean(args['confirm-restore'])) throw new Error('原地恢复会替换现有数据库，必须同时给出 --in-place 和 --confirm-restore')
    if (!args['in-place'] && given(['db-dir', 'out-dir', 'port']).length) throw new Error('--db-dir、--out-dir、--port 只用于原地恢复')
  }
  port = Number(args.port ?? (process.env.INFINITE_CODE_PORT || DEFAULT_PORT))
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port 必须是 1 到 65535 的整数')
} catch (err) {
  console.error(`[restore-backup] ${err.message}\n${USAGE}`)
  process.exit(2)
}

const beijing = iso => `${new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })} 北京时间`

function reportSettled(r) {
  const lines = [r.action === 'resume' ? `已完成上次中断的恢复，${r.dataDir} 的双库都来自 ${r.group}，可以启动内核` : `已回到恢复前，${r.dataDir} 的双库都是原来的，可以启动内核`]
  if (r.safety.path) lines.push(`恢复前的双库另有一份在 ${r.safety.path}`)
  return lines.map(line => `[restore-backup] ${line}`).join('\n')
}

function report(r) {
  const lines = [`备份：${r.manifest.kind}，${beijing(r.manifest.createdAt)}，版本 ${r.manifest.version}`, '双库 sha256 与 quick_check 通过']
  if (!r.settlements) lines.push('这组备份早于结算表，跳过双库一致性检查')
  else {
    lines.push(`双库一致性：${r.settlements.pending} 条结果待内核启动时补应用，${r.settlements.orphaned.length} 条标为已应用但缺少记录`)
    if (r.settlements.orphaned.length) lines.push(`缺少记录的运行：${r.settlements.orphaned.slice(0, 10).join('、')}`)
  }
  if (r.to) lines.push(`已解出到 ${r.to}，原库未改动`)
  else if (r.dataDir) {
    lines.push(`已恢复 ${r.dataDir} 的双库，可以启动内核`)
    if (r.safety.type === 'backup') lines.push(`恢复前的双库备份在 ${r.safety.path}`)
    if (r.safety.type === 'raw') lines.push(`恢复前的双库无法通过校验（${r.safety.reason}），已原样复制到 ${r.safety.path}，不会自动清理`)
  } else lines.push(r.manifest.format === 2 ? '仅校验，未改动原库与备份（已在临时目录解压复核并清理）' : '仅校验，未写入任何文件')
  return lines.map(line => `[restore-backup] ${line}`).join('\n')
}

try {
  let result
  if (settle || args['in-place']) {
    const dataDir = resolve(args['db-dir'] ?? (process.env.INFINITE_CODE_DATA_DIR || DEFAULT_DATA_DIR))
    // Left undefined unless named: restoreInPlace then uses the default one, and only if it is not a link elsewhere.
    const outDir = args['out-dir'] === undefined ? undefined : resolve(args['out-dir'])
    for (const dir of [dataDir, outDir ?? defaultBackupDir(dataDir)]) if (isInsideStudioPlugins(dir)) throw new Error(`拒绝操作 Studio 插件目录：${dir}`)
    result = settle ? await settleRestore({ dataDir, action: settle, port }) : await restoreInPlace({ group: args.group, dataDir, outDir, port })
  } else if (args.to !== undefined) {
    if (isInsideStudioPlugins(resolve(args.to))) throw new Error(`拒绝写入 Studio 插件目录：${args.to}`)
    result = restoreToDirectory({ group: args.group, to: args.to })
  } else {
    result = verifyBackupGroup(args.group)
  }
  console.log(args.json ? JSON.stringify({ ok: true, ...result }) : settle ? reportSettled(result) : report(result))
} catch (err) {
  if (args.json) console.log(JSON.stringify({ ok: false, error: String(err?.message || err) }))
  else console.error(`[restore-backup] 未完成：${err?.message || err}`)
  process.exitCode = 1
}
