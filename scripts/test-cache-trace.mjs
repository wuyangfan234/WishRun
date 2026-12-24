// #367 Notes what a test touches while it runs, for scripts/test-cache.mjs. The runner loads this into the test
// processes whose results may be kept, and only then. It changes nothing for the test.
//
// A kept result is found again by the content of the files its test can reach. A path put together at run time may lie
// outside of those, and what a child process reads in the repository cannot be seen from here. Both are noted, and
// such a result is not kept.
import childProcess from 'node:child_process'
import fs from 'node:fs'
import nodeModule, { syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import workerThreads, { isMainThread, threadId } from 'node:worker_threads'

// The kernel asks which of these exist when it puts a PATH together. The answer is part of the key.
export const BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', join(homedir(), '.local', 'bin')]
// Installed packages, a link to another checkout in a worktree. npm's record of them is part of the key.
export const PACKAGES = 'frontend/node_modules'

const dir = process.env.IC_TEST_TRACE_DIR
if (dir && isMainThread && process.env.NODE_TEST_CONTEXT && !process.execArgv.includes('--test') && nodeModule.registerHooks) {
  const write = fs.writeFileSync
  const realpath = fs.realpathSync
  const real = path => { try { return realpath(path) } catch { return path } }
  const cwd = process.cwd()
  const roots = [...new Set([cwd, real(cwd), process.env.PWD && real(process.env.PWD) === real(cwd) ? process.env.PWD : cwd])]
  // Tools that come with the system, whose version is part of the key, or that only run what is looked at below.
  const SYSTEM = new Set(['git', 'node', 'sh', 'bash', 'chmod', 'ps', 'kill', 'pgrep', 'mkfifo', 'touch', 'true', 'false', 'sleep', 'cat', 'ln', 'cp', 'tar', 'getconf', 'sysctl', 'lsof', 'uname'])

  const packages = real(join(cwd, PACKAGES))

  const files = new Set()
  const elsewhere = new Set()
  const processes = new Set()

  const below = (root, path) => {
    const rel = relative(root, path)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) ? rel : null
  }
  // Where tests put their own files, and Node itself. A gate on Linux gets its temporary directory inside /tmp, and then
  // the rest of /tmp belongs to others: what a test finds there is not in the key.
  const temp = [tmpdir(), real(tmpdir())]
  const shared = ['/tmp', '/private/tmp']
  const own = [...new Set([
    ...temp, ...(temp.some(path => shared.some(root => below(root, path))) ? [] : shared),
    '/dev', dirname(dirname(process.execPath)), dirname(dirname(real(process.execPath))),
  ])]
  /** Path in the repository ('' for its root), or null. */
  const inside = path => {
    for (const root of roots) {
      const rel = below(root, path)
      if (rel !== null) return rel.split(sep).join('/')
    }
    return null
  }
  const pathOf = value => {
    if (value == null || typeof value === 'number') return null
    try { return resolve(value instanceof URL || String(value).startsWith('file:') ? fileURLToPath(value) : String(value)) } catch { return null }
  }
  const note = (value, mark = '') => {
    const path = pathOf(value)
    if (path === null || (mark === '?' && BIN_DIRS.includes(path))) return
    const rel = below(packages, path) !== null ? `${PACKAGES}/${below(packages, path)}` : inside(path)
    if (rel !== null) files.add(mark + rel)
    else if (!own.some(root => below(root, path) !== null) && !(mark === '?' && [...roots, ...own].some(root => below(path, root) !== null))) elsewhere.add(path)
  }
  const watch = (target, name, mark = '') => {
    const original = target[name]
    if (typeof original !== 'function') return
    const noted = function (path, ...rest) {
      note(path, mark)
      return original.call(this, path, ...rest)
    }
    Object.defineProperties(noted, Object.getOwnPropertyDescriptors(original))
    target[name] = noted
  }
  // `?` asks whether something is there, `/` lists or copies a directory.
  for (const target of [fs, fs.promises]) {
    for (const name of ['readFile', 'open', 'copyFile', 'readlink']) { watch(target, name); watch(target, name + 'Sync') }
    for (const name of ['stat', 'lstat', 'access', 'exists']) { watch(target, name, '?'); watch(target, name + 'Sync', '?') }
    for (const name of ['readdir', 'opendir', 'cp']) { watch(target, name, '/'); watch(target, name + 'Sync', '/') }
  }
  watch(fs, 'createReadStream')
  nodeModule.registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context)
      if (found.url.startsWith('file:')) note(found.url.split('?')[0])
      return found
    },
  })

  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const original = childProcess[name]
    const noted = function (command, ...rest) {
      const args = Array.isArray(rest[0]) ? rest[0].map(String) : []
      const options = rest.find(value => value && typeof value === 'object' && !Array.isArray(value)) ?? {}
      const added = Object.entries(options.env ?? {}).filter(([key, value]) => process.env[key] !== value && key !== 'PATH').map(([, value]) => String(value))
      const program = isAbsolute(String(command)) ? String(command) : ''
      if (inside(pathOf(options.cwd) ?? process.cwd()) !== null || [String(command), ...args, ...added].some(text => roots.some(root => text.includes(root)))) {
        processes.add(`${basename(String(command))} in the repository`)
      } else if (program ? !own.some(root => below(root, program) !== null) && !SYSTEM.has(basename(program)) : !SYSTEM.has(String(command).split(/\s/, 1)[0])) {
        processes.add(basename(String(command)))
      }
      return original.call(this, command, ...rest)
    }
    Object.defineProperties(noted, Object.getOwnPropertyDescriptors(original))
    childProcess[name] = noted
  }
  const { Worker } = workerThreads
  workerThreads.Worker = class extends Worker {
    constructor(...args) {
      processes.add('worker thread')
      super(...args)
    }
  }
  syncBuiltinESMExports()

  process.on('exit', () => {
    const lists = { files, elsewhere, processes }
    write(join(dir, `${process.pid}-${threadId}.json`), JSON.stringify({
      test: inside(pathOf(process.argv[1]) ?? '') ?? '', ...Object.fromEntries(Object.entries(lists).map(([key, set]) => [key, [...set]])),
    }))
  })
}
