import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, statSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { VERSION } from '../../shared/version.mjs'
import { safeRemove } from '../../shared/safe-remove.mjs'
import { createHarnessRegistry } from '../../harness/registry.mjs'
import { createBackup, BACKUP_DATABASES } from '../backup.mjs'
import { verifyBackupGroup } from '../backup-restore.mjs'
import { sha256File } from '../backup-worker.mjs'
import { check, seal, unseal } from './archive.mjs'
import { collectAssets, restoreAssets } from './assets.mjs'
import { counts, projectDatabases } from './projection.mjs'

export function requireSpace(dir, bytes) {
  const { bavail, bsize } = statfsSync(dir)
  check(bavail * bsize > bytes + 64 * 1024 ** 2, 'space')
}

export async function exportBundle({ dataDir, dir, password, scope = 'full', cloudflare = false, allowMissing = false }) {
  check(['full', 'strict', 'redacted'].includes(scope) && (!cloudflare || scope === 'full'))
  const path = join(dir, 'backup.wrbackup')
  const stage = join(dir, 'build')
  mkdirSync(stage, { mode: 0o700 })
  try {
    const { path: group } = await createBackup({ dataDir, outDir: join(stage,'snapshot'), kind: 'manual', compression: 'none' })
    const backup = verifyBackupGroup(group)
    check(backup.settlements && !backup.settlements.orphaned.length, 'settlements')
    requireSpace(dir, backup.manifest.databases.reduce((s,d) => s + d.bytes * 3, 0))
    const projected = join(stage,'projected')
    const databases = projectDatabases({
      dir: projected, scope, registry: createHarnessRegistry(), files: BACKUP_DATABASES.map(name => join(group, name)),
    })
    const sources = new Map()
    const manifest = {
      app: 'infinite-code', formatVersion: 1, minimumReader: VERSION, required: [],
      source: { version: VERSION, paths: process.platform === 'win32' ? 'win32' : 'posix', os: process.platform },
      createdAt: Date.now(), options: { scope, credentials: scope === 'full', history: scope !== 'strict', cloudflare: !!cloudflare },
      databases, assets: [], missing: [],
    }
    const db = new DatabaseSync(join(projected, BACKUP_DATABASES[1]), { readOnly: true })
    let skipped = []
    try {
      manifest.counts = counts(db)
      manifest.options.hasPassword = !!db.prepare('SELECT auth_password_hash FROM settings').get().auth_password_hash
      if (manifest.options.history) skipped = collectAssets({ db, dataDir, dir: stage, manifest, sources, cloudflare, allowMissing })
    } finally { db.close() }
    for (const row of databases) {
      const src = join(projected, row.name)
      sources.set(row, src)
      Object.assign(row, { bytes: statSync(src).size, sha256: sha256File(src) })
    }
    requireSpace(dir, [...sources.keys()].reduce((n,d) => n + d.bytes, 0))
    await seal(path, password, manifest, sources)
    return {
      counts: manifest.counts, bytes: statSync(path).size, missing: manifest.missing.length,
      files: manifest.assets.length, scope, skipped, skippedCount: skipped.length,
    }
  } finally {
    check((await safeRemove(stage, { root: dir, expect: 'dir' })).removed, 'cleanup')
  }
}

export async function importBundle({ dir, password }) {
  const raw = join(dir, 'input')
  const candidate = join(dir,'candidate')
  const file = join(dir,'backup.wrbackup')
  requireSpace(dir, statSync(file).size * 2)
  mkdirSync(raw, { mode: 0o700 })
  try {
    const { manifest, files } = await unseal(file, password, raw)
    const entries = manifest.databases
    requireSpace(dir, entries.reduce((s,d) => s + d.bytes * 3, 0))
    projectDatabases({ dir: candidate, entries, files: entries.map(d => files.get(d)), scope: manifest.options.scope, registry: createHarnessRegistry() })
    const db = new DatabaseSync(join(candidate, BACKUP_DATABASES[1]), { readOnly: true })
    try {
      const images = restoreAssets({ db, dir: candidate, manifest, files })
      const info = counts(db)
      for (const k of Object.keys(info)) check(info[k] === manifest.counts[k])
      check(!!db.prepare('SELECT auth_password_hash FROM settings').get().auth_password_hash === manifest.options.hasPassword)
      return {
        scope: manifest.options.scope, files: manifest.assets.length, missing: manifest.missing.length, counts: info, images,
        paths: manifest.source.paths, version: manifest.source.version, cloudflare: !!manifest.private,
      }
    } finally { db.close() }
  } finally {
    if (existsSync(raw)) check((await safeRemove(raw, { root: dir, expect: 'dir' })).removed, 'cleanup')
  }
}
