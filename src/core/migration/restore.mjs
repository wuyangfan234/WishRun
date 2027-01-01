// kernel.lock covers this entire module except for staging and clean handoff.
// A verified rollback point is immutable. A crash at ANY rename (or during
// trial startup) rolls back from that point, also if rollback itself was cut.
import { DatabaseSync } from 'node:sqlite'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { VERSION } from '../../shared/version.mjs'
import { runningCommit } from '../../release-meta.mjs'
import { generateAuthSecret } from '../../auth.mjs'
import { safeRemove } from '../../shared/safe-remove.mjs'
import { createBackup, BACKUP_DATABASES } from '../backup.mjs'
import { restoreToDirectory } from '../backup-restore.mjs'
import { sha256File, syncFile, checkDatabaseFile } from '../backup-worker.mjs'
import { MIGRATION_MARKER, migrationTrial, restorePending } from '../restore-marker.mjs'
import { privateDir } from '../remote-access/common.mjs'
import { check, digest } from './archive.mjs'
import { requireSpace } from './bundle.mjs'
import { STATE } from './safety.mjs'

export const jobId = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
const assets = ['attachments','artifacts','project-avatars','skills','auth/remote-access','artifact-preview.key','migration-images','workspace-manifests','model-catalog-cache.json','harness-update-state.json','update-check.json','self-update.json']
const roots = [...BACKUP_DATABASES,...assets]
const files = [...roots,...BACKUP_DATABASES.flatMap(n=>['-shm','-wal','-journal'].map(s=>n+s))]
const exists = file => lstatSync(file,{throwIfNoEntry:false})
const control = data => join(data,'.migration')
export const home = data => privateDir(control(data))
const idPath = (data,prefix,id) => {
  check(jobId(id))
  return join(home(data),prefix + id)
}
export const jobDir = (data,id) => idPath(data,'work-',id)
const point = (data,id) => idPath(data,'rollback-',id)
function sync(dir) {
  if (process.platform === 'win32') return
  const f = openSync(dir, 'r')
  try { fsyncSync(f) } finally { closeSync(f) }
}
function atomic(file, obj) {
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(obj), { mode:0o600, flag:'wx' })
  syncFile(tmp)
  renameSync(tmp,file)
  sync(dirname(file))
}
export function issueCode(data) {
  const code = randomBytes(18).toString('hex')
  atomic(join(home(data),'access.json'),{hash:digest(code),expires:Date.now()+300000})
  return code
}
export function consumeCode(data,code) {
  const file = join(home(data),'access.json')
  if (!exists(file)?.isFile()) return false
  const record = JSON.parse(readFileSync(file,'utf8'))
  if (record.expires < Date.now() || record.hash !== digest(code)) return false
  unlinkSync(file)
  return true
}

function signingKey(data) {
  const path = join(home(data),'local.key')
  if (!exists(path)) {
    writeFileSync(path,randomBytes(32),{flag:'wx',mode:0o600})
    syncFile(path)
    sync(home(data))
  }
  const s = lstatSync(path)
  check(s.isFile() && s.nlink === 1 && s.size === 32)
  return readFileSync(path)
}
function signature(data,v) {
  return createHmac('sha256',signingKey(data)).update(realpathSync(data)).update(JSON.stringify(v)).digest('hex')
}
function save(data,file,value) { atomic(file,{value,mac:signature(data,value)}) }
function load(data,file) {
  check(lstatSync(file).isFile(),'recovery')
  const {value,mac} = JSON.parse(readFileSync(file,'utf8'))
  check(signature(data,value) === mac && jobId(value.id),'recovery')
  return value
}

function walk(src, dst, entries, rel) {
  const st = lstatSync(src)
  check(!st.isSymbolicLink() && st.dev === entries.dev, 'path')
  if (st.isDirectory()) {
    if (dst) mkdirSync(dst,{mode:0o700})
    entries.list.push([rel])
    for (const name of readdirSync(src).sort()) walk(join(src,name),dst && join(dst,name),entries,rel+'/'+name)
    if (dst) sync(dst)
  } else {
    check(st.isFile() && st.nlink === 1,'path')
    if (dst) {
      copyFileSync(src,dst,constants.COPYFILE_EXCL)
      chmodSync(dst,0o600)
      syncFile(dst)
    }
    const sum = sha256File(dst || src)
    if (dst) check(sum === sha256File(src),'changed')
    entries.list.push([rel, st.size, sum])
    entries.bytes += st.size
  }
}

function inventory(src, names, dst = '') {
  check(lstatSync(src).isDirectory(), 'path')
  if (exists(join(src,'auth'))) check(lstatSync(join(src,'auth')).isDirectory(),'path')
  const entries = { dev:statSync(src).dev, list:[], bytes:0 }
  for (const name of names) {
    if (!exists(join(src,name))) continue
    if (dst && name.includes('/')) mkdirSync(dirname(join(dst,name)),{mode:0o700,recursive:true})
    walk(join(src,name),dst && join(dst,name),entries,name)
  }
  if (dst) sync(dst)
  return { hash:digest(JSON.stringify(entries.list)), bytes:entries.bytes }
}

function snapshot(data, id) {
  const p = point(data,id)
  check(lstatSync(p).isDirectory())
  const info = load(data,join(p,'verified.json'))
  const copy = join(p,'data')
  check(id === info.id && inventory(copy,roots).hash === info.hash,'recovery')
  return copy
}

async function createPoint(data,id) {
  const p = point(data,id)
  mkdirSync(p,{mode:0o700})
  const copy = join(p,'data')
  mkdirSync(copy,{mode:0o700})
  const {path} = await createBackup({dataDir:data,outDir:join(p,'db-sets'),kind:'restore'})
  const verified = restoreToDirectory({group:path,to:copy})
  check(!verified.settlements?.orphaned?.length,'settlements')
  inventory(data,assets,copy)
  save(data,join(p,'verified.json'),{id, ...inventory(copy,roots)})
  sync(home(data))
  return snapshot(data,id)
}

export async function discard(data,id) {
  const r = await safeRemove(jobDir(data,id),{root:home(data),expect:'dir'})
  check(r.removed || r.reason === 'gone','cleanup')
}

export function rollbackCandidate(data,job,from) {
  const dir = jobDir(data,job)
  mkdirSync(dir,{mode:0o700})
  const dest = join(dir,'candidate')
  mkdirSync(dest,{mode:0o700})
  inventory(snapshot(data,from),roots,dest)
  const db = new DatabaseSync(join(dest,BACKUP_DATABASES[1]))
  try { db.prepare('UPDATE settings SET auth_secret=?').run(generateAuthSecret()) } finally { db.close() }
  const key = join(dest,'artifact-preview.key')
  if (exists(key)) unlinkSync(key)
  return dest
}

export function candidateHash(data,id) {
  return inventory(join(jobDir(data,id),'candidate'),roots).hash
}

// This record is created ONLY by a clean stop after closing both stores.
// An abrupt exit before shutdown leaves an inert staging directory.
export function handoff(data, {id,hash,rollback = false,expires}) {
  check(expires > Date.now() && candidateHash(data,id) === hash, 'changed')
  const record = {id,hash,rollback,expires,version:VERSION,build:runningCommit(),target:inventory(data,files).hash}
  save(data,join(home(data),'next.json'),record)
}

function install(data,source,onStep) {
  const scratch = join(home(data),'swap-'+randomUUID())
  const incoming = join(scratch,'new'), prior = join(scratch,'old')
  mkdirSync(scratch,{mode:0o700})
  mkdirSync(incoming,{mode:0o700})
  mkdirSync(prior,{mode:0o700})
  inventory(source,roots,incoming)
  if (exists(join(data,'auth'))) check(lstatSync(join(data,'auth')).isDirectory(),'path')
  for (const name of files) {
    const dst = join(data,name), src = join(incoming,name), old = join(prior,name)
    if (exists(dst)) {
      if (name.includes('/')) mkdirSync(dirname(old),{mode:0o700})
      renameSync(dst,old)
      sync(dirname(old))
      sync(dirname(dst))
    }
    if (exists(src)) {
      if (name.includes('/')) mkdirSync(dirname(dst),{recursive:true,mode:0o700})
      renameSync(src,dst)
      sync(dirname(dst))
    }
    onStep?.(name)
  }
  sync(data)
  check(inventory(data,roots).hash === inventory(source,roots).hash,'recovery')
  for (const name of BACKUP_DATABASES) checkDatabaseFile(join(data,name))
}

function cleanup(data) {
  return Promise.all(readdirSync(home(data)).filter(n=>/^(work|swap)-/.test(n) && jobId(n.slice(5)))
    .map(n=>safeRemove(join(home(data),n),{root:home(data),expect:'dir'})))
}
export function migrationStatus(data) {
  const pending = Boolean(exists(join(data,MIGRATION_MARKER)))
  if (!exists(control(data))) return {pending,points:[]}
  const root = home(data)
  const file = join(root,'last.json')
  return { pending, scheduled:!!exists(join(root,'next.json')), last:exists(file) ? load(data,file) : null,
    points:readdirSync(root).filter(n=>n.startsWith('rollback-') && jobId(n.slice(9)) && exists(join(root,n,'verified.json'))).map(n=>n.slice(9)) }
}

export async function startMigration(data,{onStep} = {}) {
  const marker = join(data,MIGRATION_MARKER)
  if (!exists(control(data)) && !exists(marker)) return null
  if (restorePending(data) && !exists(marker)) return null // #355 owns recovery, including its original error message
  check(!restorePending(data),'recovery')
  const next = join(home(data),'next.json')
  async function done(id,result) {
    save(data,join(home(data),'last.json'),{id,result,at:Date.now()})
    if (exists(next)) unlinkSync(next)
    sync(home(data))
    if (exists(marker)) unlinkSync(marker)
    sync(data)
    migrationTrial(data,false)
    await cleanup(data)
  }
  if (exists(marker)) {
    const {id} = load(data,marker)
    install(data,snapshot(data,id))
    await done(id,'recovered')
    return null
  }
  if (!exists(next)) { await cleanup(data); return null }
  const rec = load(data,next)
  const {id} = rec
  try {
    check(rec.expires > Date.now() && rec.version === VERSION && rec.build === runningCommit() && rec.hash === candidateHash(data,id),'changed')
    const source = join(jobDir(data,id),'candidate')
    const old = inventory(data,files)
    check(old.hash === rec.target,'changed')
    requireSpace(data,old.bytes * 3 + inventory(source,roots).bytes)
    for (const name of BACKUP_DATABASES) {
      const db = new DatabaseSync(join(data,name))
      try { db.exec('BEGIN EXCLUSIVE; ROLLBACK') } finally { db.close() }
    }
    const previous = await createPoint(data,id)
    save(data,marker,{id})
    try {
      install(data,source,onStep)
      if (!rec.rollback) {
        const db = new DatabaseSync(join(data,BACKUP_DATABASES[1]),{readOnly:true})
        try {
          const row = db.prepare('SELECT value_json FROM kv_state WHERE key=?').get(STATE)
          check(JSON.parse(row.value_json).id === id,'recovery')
        } finally { db.close() }
      }
      migrationTrial(data,true)
      return { healthy:() => done(id,rec.rollback?'rolledBack':'restored') }
    } catch {
      install(data,previous)
      await done(id,'recovered')
    }
  } catch (err) {
    if (exists(marker)) throw err
    await done(id,'cancelled')
  }
  return null
}
