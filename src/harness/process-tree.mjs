// The processes below an engine: who they are, where they work, and ending them one PID at a time (#414).
//
// Never by process group: an ACP engine runs in the kernel's own group, and so does most of what it starts, so a
// signal to that group ends the kernel. A PID alone proves nothing either, it is reused: a process is `pid` + `start`,
// and every signal follows a fresh reading of the process table that still shows this pair.
import { ChildProcess, execFile } from 'node:child_process'
import { readdir, readFile, readlink } from 'node:fs/promises'
import { killTree } from './cli-process.mjs'

const READ_TIMEOUT_MS = 2000
const KILL_WAIT_MS = 500 // after SIGKILL: until the process has left the table
const POLL_MS = 25
const LINUX = process.platform === 'linux'

/** @typedef {{ pid: number, ppid: number, pgid: number, start: string }} ProcessEntry `start` is only ever compared. */

/** stdout of a system tool, or null. lsof exits 1 when one of several PIDs is gone and still answers for the others. */
function read(command, args, { timeoutMs = READ_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise(resolve => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env }, (err, stdout) => resolve(err && !(err.code === 1 && stdout) ? null : stdout))
  })
}

// Linux: the start time ps prints is derived from the wall clock and can move by a second between two calls, and slim
// images have neither ps nor lsof. /proc has the exact tick.
async function readProcfs() {
  const pids = (await readdir('/proc').catch(() => [])).filter(name => /^\d+$/.test(name))
  const rows = await Promise.all(pids.map(async pid => {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')
    const [state, ppid, pgid, ...rest] = stat.slice(stat.lastIndexOf(')') + 2).split(' ') // the name may hold spaces and parentheses
    return { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start: rest[16], state }
  }))
  return rows.some(row => row.start) ? rows.filter(row => row.start) : null
}

async function readPs(timeoutMs) {
  const stdout = await read('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='], { timeoutMs })
  return stdout && stdout.split('\n').map(line => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line)).filter(Boolean)
    .map(([, pid, ppid, pgid, state, start]) => ({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start, state }))
}

/** Every process of this machine but the zombies; null when the table cannot be read (and always on Windows). */
export async function listProcesses({ timeoutMs = READ_TIMEOUT_MS } = {}) {
  if (process.platform === 'win32') return null
  const rows = await (LINUX ? readProcfs() : readPs(timeoutMs))
  return rows && rows.filter(row => !row.state.startsWith('Z')).map(({ pid, ppid, pgid, start }) => ({ pid, ppid, pgid, start }))
}

/** What runs below `root`, parents before children. `skip` leaves out a process and everything below it. */
export function descendantsOf(table, root, { skip = () => false } = {}) {
  const children = Map.groupBy(table, row => row.ppid)
  const found = []
  const seen = new Set([root])
  const queue = [root]
  while (queue.length) {
    for (const row of children.get(queue.shift()) || []) {
      if (seen.has(row.pid) || skip(row)) continue
      seen.add(row.pid)
      found.push(row)
      queue.push(row.pid)
    }
  }
  return found
}

/** Every live descendant of `pid`, read before the parent is ended and the links are lost; null when unknown. */
export async function listDescendants(pid, options) {
  const table = pid ? await listProcesses(options) : null
  return table && descendantsOf(table, pid)
}

/** Its PID is ours to look below: a stand-in (tests) carries a made-up number that belongs to some other process. */
export const isOwnChild = child => child instanceof ChildProcess && child.pid !== undefined

/** One process across readings of the table. */
export const processKey = ({ pid, start }) => `${pid} ${start}`

/** Those of `processes` that `table` still shows as the same process. Nothing when it could not be read. */
export function stillRunning(processes, table) {
  const now = new Set((table || []).map(processKey))
  return processes.filter(p => now.has(processKey(p)))
}

/** pid -> working directory (symlinks resolved, as the system reports it). A process that cannot be read is absent. */
export async function workingDirectories(pids) {
  const found = new Map()
  if (!pids.length) return found
  if (LINUX) {
    await Promise.all(pids.map(async pid => { const dir = await readlink(`/proc/${pid}/cwd`).catch(() => ''); if (dir) found.set(pid, dir) }))
    return found
  }
  // The daemon's PATH may lack /usr/sbin. Without a UTF-8 locale lsof prints a non-ASCII path as \x escapes.
  const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof'
  const stdout = await read(lsof, ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn'], { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } })
  let pid = 0
  for (const line of (stdout || '').split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1))
    else if (line[0] === 'n' && pid) found.set(pid, line.slice(1))
  }
  return found
}

const send = (pid, signal) => { try { process.kill(pid, signal) } catch {} }
const exists = pid => { try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' } }

/** Whether `done()` became true within `ms`. */
async function within(ms, done) {
  const deadline = performance.now() + ms
  while (!done()) {
    const left = deadline - performance.now()
    if (left <= 0) return false
    await new Promise(resolve => setTimeout(resolve, Math.min(POLL_MS, left)))
  }
  return true
}

/**
 * SIGTERM to each of `targets`; after `graceMs`, SIGKILL to those still running and to what they have started since.
 * `allow(processes)` says which of the latter may be ended. Resolves to `{ ended, killed, left }`: how many were
 * signalled, how many of them needed SIGKILL, and the processes that outlived even that.
 */
export async function endProcesses(targets, { graceMs, allow = async processes => processes }) {
  const first = stillRunning(targets, await listProcesses())
  for (const { pid } of first) send(pid, 'SIGTERM')
  if (await within(graceMs, () => !first.some(p => exists(p.pid)))) return { ended: first.length, killed: 0, left: [] }
  const table = await listProcesses()
  const stubborn = stillRunning(first, table)
  const known = new Set(stubborn.map(processKey))
  const born = unique(stubborn.flatMap(p => descendantsOf(table, p.pid))).filter(p => !known.has(processKey(p)))
  const last = [...stubborn, ...(born.length ? await allow(born) : [])]
  for (const { pid } of last) send(pid, 'SIGKILL')
  if (await within(KILL_WAIT_MS, () => !last.some(p => exists(p.pid)))) return { ended: first.length, killed: last.length, left: [] }
  return { ended: first.length, killed: last.length, left: stillRunning(last, await listProcesses()) }
}

const unique = processes => [...new Map(processes.map(p => [processKey(p), p])).values()]

/**
 * End `child` and everything below it: SIGTERM, and after `graceMs` SIGKILL. The descendants are listed before the first
 * signal, because behind `npm exec` or `sh -c` the child is only a wrapper, and once it is gone nothing links the real
 * engine to it any more. `keepDetached` spares a descendant that leads a process group of its own, with all it started.
 * Resolves to the descendants that are still running. Windows: taskkill walks the tree itself (killTree).
 */
export async function terminateTree(child, { graceMs, keepDetached = false }) {
  const alive = () => child.exitCode === null && child.signalCode === null
  let group // the child's own, from the first reading that shows it
  const below = (table, pid) => {
    group ??= table.find(row => row.pid === child.pid)?.pgid
    return descendantsOf(table, pid, { skip: row => keepDetached && row.pgid !== group })
  }
  const table = isOwnChild(child) ? await listProcesses() : null
  let tree = table && alive() ? below(table, child.pid) : []
  if (alive()) killTree(child, 'SIGTERM', { group: false })
  for (const { pid } of tree) send(pid, 'SIGTERM')
  const gone = () => !alive() && !tree.some(p => exists(p.pid))
  if (await within(graceMs, gone)) return []
  const now = isOwnChild(child) ? await listProcesses() : null
  tree = stillRunning(tree, now)
  if (now) tree = unique([...tree, ...[...(alive() ? [child.pid] : []), ...tree.map(p => p.pid)].flatMap(pid => below(now, pid))])
  if (alive()) killTree(child, 'SIGKILL', { group: false })
  for (const { pid } of tree) send(pid, 'SIGKILL')
  if (await within(KILL_WAIT_MS, gone)) return []
  return stillRunning(tree, await listProcesses())
}
