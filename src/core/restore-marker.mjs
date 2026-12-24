// #355 The mark of an unfinished in-place restore (src/core/backup-restore.mjs). It is on disk before the first of the
// two databases is replaced and goes away once both are; in between, kernel.sqlite and infinite-code.sqlite may come
// from different points in time, which boot replay cannot tell from a normal state. While it exists nothing may open
// them: neither a kernel, nor a CLI that writes, nor a backup. Kept apart from the restore so db.mjs can load it.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'

export const RESTORE_MARKER = 'restore-in-progress.json'

/** Only a mark that is certainly absent counts as none; one that cannot be read, parsed or even checked is pending. */
export function restorePending(dataDir) {
  try {
    lstatSync(join(dataDir, RESTORE_MARKER))
    return true
  } catch (err) {
    return err?.code !== 'ENOENT'
  }
}

export function assertNoPendingRestore(dataDir) {
  if (!restorePending(dataDir)) return
  throw Object.assign(new Error(
    `KERNEL_RESTORE_INCOMPLETE: 上次原地恢复没有完成，${dataDir} 的两个数据库可能来自不同时刻，已拒绝打开。`
    + `请在仓库目录执行 node scripts/restore-backup.mjs --resume --db-dir "${dataDir}" 继续完成，`
    + `或把 --resume 换成 --rollback 回到恢复前（标记文件 ${RESTORE_MARKER}）`,
  ), { code: 'KERNEL_RESTORE_INCOMPLETE' })
}
