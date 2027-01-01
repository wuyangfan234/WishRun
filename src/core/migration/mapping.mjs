import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { win32, posix, isAbsolute, resolve, relative, sep, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHarnessRegistry } from '../../harness/registry.mjs'
import { detectHarnessInstall, harnessStatus } from '../../harness/status.mjs'
import { resolveHermesAgentProfile } from '../../harness/detect-specs.mjs'
import { MAX_MODEL_CONFIGS } from '../failover.mjs'
import { check, digest } from './archive.mjs'
import { canonical } from './assets.mjs'

export function mapPrefix(value, rules, style) {
  if (!value) return ''
  const src = style === 'win32' ? win32 : posix
  if (!src.isAbsolute(value) || value.split(/[\\/]/).includes('..')) return ''
  const matches = []
  for (const { from, to } of rules) {
    check(src.isAbsolute(from) && isAbsolute(to) && ![from,to].some(p => p.split(/[\\/]/).includes('..') || /[\x00-\x1f]/.test(p)), 'path')
    const rel = src.relative(from, value)
    if (src.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + src.sep)) continue
    const parts = rel ? rel.split(src.sep) : []
    if (rel) canonical(parts.join('/'))
    const dest = resolve(to,...parts)
    check(!relative(to,dest).split(sep).includes('..'), 'path')
    matches.push({ n:src.normalize(from).replace(/[\\/]$/, '').length, dest })
  }
  matches.sort((a,b) => b.n - a.n)
  if (!matches.length) return ''
  check(!matches.some(x => x.n === matches[0].n && x.dest !== matches[0].dest), 'path')
  return matches[0].dest
}

function endpoint(value) {
  if (!value) return ''
  try {
    const u = new URL(value)
    if (!['http:','https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) return 'unsafe'
    const host = u.hostname.replace(/\.$/,'')
    return /^(localhost$|.*\.localhost$|127\.|0\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[(::1?\]|::ffff:|f[cd]|fe80:))/i.test(host) ? 'loopback' : 'endpoint'
  } catch { return 'unsafe' }
}

export function localEnvironment(core) {
  const catalog = core?.orchestrator?.migrationCatalog?.() || []
  return createHarnessRegistry().list().map(manifest => {
    const detection = detectHarnessInstall(manifest)
    const status = harnessStatus({ manifest, detection })
    const info = catalog.find(c => c.id === manifest.id)
    const local = status.installed && status.via === 'launch' && !detection.followed?.companion?.missing
    const models = (info?.models || []).map(m => m.id).filter(Boolean)
    return { id:manifest.id, installed:!!local, models, authenticated:info?.state === 'available', needsAuth:info?.state === 'needs-auth',
      stamp:digest(JSON.stringify([status.binaryPath,status.installedVersion,models,info?.state])) }
  })
}

export function routes(agent) {
  const configs = JSON.parse(agent.model_configs_json || '[]')
  if (configs.length) return configs
  return [{id:'cfg-primary', harness:agent.harness, authMode:agent.auth_mode, model:agent.model, provider:agent.provider,
    profile:agent.profile, baseUrl:agent.base_url, sandbox:agent.sandbox, effort:agent.effort, customModel:!!agent.custom_model}]
}

export function assess(config, env) {
  const installed = env.find(h => h.id === config.harness)
  const issues = []
  if (!installed?.installed) issues.push('cli')
  if (config.profile) {
    const profile = config.harness === 'hermes-acp' && /^[a-zA-Z0-9_-]+$/.test(config.profile) && resolveHermesAgentProfile(config.profile)
    if (!profile?.valid || !profile.home || !existsSync(profile.home)) issues.push('profile')
  }
  if (installed?.needsAuth || !installed?.authenticated || config.authMode && config.authMode !== 'native') issues.push('credentials')
  const ep = endpoint(config.baseUrl)
  if (ep) issues.push(ep)
  if (config.customModel || config.provider?.startsWith('custom:')) issues.push('custom')
  if (!config.model || !installed?.models?.length) issues.push('unknown')
  else if (!installed.models.includes(config.model)) issues.push('model')
  return issues
}

export function agentReport(row, env) {
  const models = routes(row)
  const configs = models.map((cfg,index) => {
    const issues = assess(cfg,env)
    const harness = cfg.harness
    const suggestion = env.find(h=>h.installed && h.id === harness) || env.find(h=>h.installed && cfg.model && h.models.includes(cfg.model))
    return { index, harness, model: cfg.model || '', profile: cfg.profile || '', provider:cfg.provider || '', authMode:cfg.authMode || 'native',
      sandbox: cfg.sandbox || row.sandbox, effort:cfg.effort || '', speedMode:cfg.speedMode || '', issues,
      suggestion:suggestion?.id || '', state:!issues.length ? 'ready' : issues.some(i=>['cli','profile','unsafe','model','loopback','endpoint','custom'].includes(i)) ? 'held' : issues.includes('credentials') ? 'credentials' : 'held' }
  })
  return { id:row.id, name:row.name, role:row.role, configs }
}

export function preflight(db, env, info) {
  const projects = db.prepare("SELECT id,name,repo_path source,mode FROM projects WHERE system_key IS NULL").all()
  const settings = db.prepare('SELECT default_clone_root cloneRoot, auth_enabled login,auth_password_hash hash FROM settings').get()
  const agents = db.prepare('SELECT * FROM agents').all().map(a => agentReport(a,env))
  const paths = new Set(projects.map(p => (info.paths === 'win32' ? win32 : posix).dirname(p.source)))
  if (settings.cloneRoot) paths.add(settings.cloneRoot)
  const pending = db.prepare("SELECT count(*) n FROM todos WHERE phase NOT IN ('closed','done')").get().n
  const timers = db.prepare('SELECT count(*) n FROM schedules WHERE enabled=1').get().n
  const {images, ...details} = info
  return { ...details, projects, agents, pending, timers, cloneRoot:settings.cloneRoot, login:!!(settings.login && settings.hash),
    prefixes:[...paths].filter(p => p && p !== '.'), choices:env.filter(e=>e.installed).map(e=>({id:e.id,models:e.models})),
    environment:digest(JSON.stringify(env)) }
}

export function applyMapping(db, input, style, env, dataDir) {
  const rules = input.paths || []
  check(Array.isArray(rules) && rules.length <= 256, 'path')
  const before = db.prepare('SELECT * FROM agents').all()
  const projects = db.prepare('SELECT * FROM projects').all()
  const mappings = input.routes || []
  const ids = new Set(before.map(a=>a.id))
  check(Array.isArray(mappings) && mappings.every(m=>ids.has(m.agentId)), 'mapping')
  for (const row of before) {
    const configs = routes(row)
    check(configs.length <= MAX_MODEL_CONFIGS && configs.every(c => c && typeof c.harness === 'string'))
    const updates = mappings.filter(m=>m.agentId === row.id)
    const seen = new Set()
    for (const m of updates) {
      const cfg = configs[m.index]
      check(Number.isInteger(m.index) && cfg && !seen.has(m.index) && env.some(h=>h.id === m.harness && h.installed), 'mapping')
      seen.add(m.index)
      const previous = [cfg.harness,cfg.provider,cfg.model]
      for (const key of ['harness','profile','provider','model','baseUrl','authMode','effort','speedMode']) {
        if (m[key] === undefined) continue
        check(typeof m[key] === 'string' && m[key].length <= 1024 && !/[\0\r\n]/.test(m[key]), 'mapping')
        cfg[key] = m[key].trim()
      }
      const rebound = [cfg.harness,cfg.provider,cfg.model].some((v,i)=>(v || '') !== (previous[i] || ''))
      if (rebound && !cfg.provider?.startsWith('custom:') && env.find(h=>h.id===cfg.harness)?.models?.includes(cfg.model)) {
        cfg.customModel = false
      }
      check(['native','isolated','custom'].includes(cfg.authMode || 'native') && endpoint(cfg.baseUrl) !== 'unsafe','mapping')
    }
    let changed = !!updates.length
    for (const c of configs) {
      if (endpoint(c.baseUrl) === 'unsafe') { c.baseUrl = ''; changed = true }
    }
    if (changed) {
      const c = configs[0]
      db.prepare('UPDATE agents SET model_configs_json=?,harness=?,profile=?,auth_mode=?,provider=?,model=?,base_url=?,effort=?,custom_model=? WHERE id=?')
        .run(JSON.stringify(configs),c.harness,c.profile || '',c.authMode || 'native',c.provider || '',c.model || '',c.baseUrl || '',c.effort || '',Number(!!c.customModel),row.id)
    }
  }
  const bound = new Set()
  function target(path, git = false) {
    const dst = mapPrefix(path,rules,style)
    if (!dst) return ''
    check(statSync(dst, {throwIfNoEntry:false})?.isDirectory(), 'path')
    // The selected prefix itself may be an OS alias. Components appended
    // from source data must never redirect a mapping through a symlink.
    const base = rules.filter(r=>mapPrefix(path,[r],style)===dst).sort((a,b)=>b.from.length-a.from.length)[0]
    let current = dst
    while (current!==resolve(base.to)) {
      check(!lstatSync(current).isSymbolicLink() && current!==dirname(current),'path')
      current = dirname(current)
    }
    const real = realpathSync(dst)
    check(real !== dirname(real) && ![realpathSync(dataDir)].some(root => real === root || real.startsWith(root + sep) || root.startsWith(real + sep)), 'path')
    if (git) check(existsSync(resolve(real,'.git')), 'path')
    return real
  }
  const projectCols = new Set(db.prepare('PRAGMA table_info(projects)').all().map(c => c.name))
  const projectAutoCols = [
    ...(projectCols.has('auto_review_after_gate') ? ['auto_review_after_gate=0'] : []),
    ...(projectCols.has('auto_rework_on_changes_requested') ? ['auto_rework_on_changes_requested=0'] : []),
  ]
  const resetProjectSql = `UPDATE projects SET repo_path=?,auto_dispatch=0,auto_merge_after_review=0,auto_answer_routine=0${projectAutoCols.length ? ',' + projectAutoCols.join(',') : ''},remote_url='' WHERE id=?`
  for (const p of projects) {
    const dir = p.system_key ? '' : target(p.repo_path,p.mode !== 'workspace')
    if (dir) {
      const key = dir.normalize('NFC').toLowerCase()
      check(!bound.has(key),'path')
      bound.add(key)
    }
    db.prepare(resetProjectSql).run(dir,p.id)
  }
  const original = db.prepare('SELECT default_clone_root path FROM settings').get().path
  db.prepare('UPDATE settings SET default_clone_root=?').run(target(original))
  return { before, projects, original, rules }
}

// Invoked only for an operator-approved target, never for a path read from the archive.
export function checkBranch(dir, todo) {
  const git = (...args) => execFileSync('git',['-C',dir,'--no-optional-locks',...args],{
    encoding:'utf8', stdio:['ignore','pipe','ignore'],timeout:5000,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1'},
  }).trim()
  try {
    check(realpathSync(git('rev-parse','--show-toplevel')) === realpathSync(dir),'path')
    if (todo.baseSha) check(/^[a-f0-9]{7,64}$/i.test(todo.baseSha) && git('rev-parse','--verify','--end-of-options',todo.baseSha+'^{commit}'),'branch')
    if (todo.branchName) check(git('rev-parse','--verify','--end-of-options','refs/heads/'+todo.branchName+'^{commit}'),'branch')
    if (todo.reviewSha) check(/^[a-f0-9]{7,64}$/i.test(todo.reviewSha) && git('merge-base','--is-ancestor',todo.reviewSha,'refs/heads/'+todo.branchName) === '', 'branch')
  } catch { check(false,'branch') }
}
