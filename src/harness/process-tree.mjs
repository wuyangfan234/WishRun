// Process trees below an engine (#414) and detached CLI process groups (#524).
//
// An ACP engine shares the kernel's group. Never signal that group. For individual processes a PID
// alone proves nothing, it is reused: check `pid` + `start` against a fresh reading of the table.
import { ChildProcess, execFile } from 'node:child_process'
import { readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { sep } from 'node:path'
import { killTree } from './cli-process.mjs'

const READ_TIMEOUT_MS = 2000
const KILL_WAIT_MS = 500 // after SIGKILL: until the process has left the table
const POLL_MS = 25
const LINUX = process.platform === 'linux'
const LINUX_USER_HZ = 100

/** @typedef {{ pid: number, ppid: number, pgid: number, start: string, cpuMs?: number|null, childrenCpuMs?: number }} ProcessEntry `start` is only ever compared. */

/** Parse POSIX/BSD/GNU `ps -o time=` (`MM:SS(.cc)`, `HH:MM:SS(.cc)`, `D-HH:MM:SS(.cc)`) into ms, or null. */
export function parsePsCpuTimeMs(raw) {
  const text = String(raw ?? '').trim()
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text)
  if (!match) return null
  const [, daysStr, hoursStr, minsStr, secsStr] = match
  if (daysStr !== undefined && hoursStr === undefined) return null
  const days = daysStr ? Number(daysStr) : 0
  const hours = hoursStr ? Number(hoursStr) : 0
  const mins = Number(minsStr)
  const secs = Number(secsStr)
  if (![days, hours, mins, secs].every(Number.isFinite)) return null
  return Math.round((((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000)
}

/** Parse one Linux `/proc/<pid>/stat` line into `{ pid, ppid, pgid, start, state, cpuMs, childrenCpuMs }`, or null. */
export function parseProcStatLine(pid, stat, { ticksPerSec = LINUX_USER_HZ } = {}) {
  const text = String(stat || '')
  const closeParen = text.lastIndexOf(')')
  if (closeParen < 0) return null
  const fields = text.slice(closeParen + 2).trim().split(/\s+/)
  const [state, ppidStr, pgidStr, ...rest] = fields
  const start = rest[16]
  const ppid = Number(ppidStr)
  const pgid = Number(pgidStr)
  if (!state || !start || !Number.isFinite(ppid) || !Number.isFinite(pgid)) return null
  const hz = Number.isFinite(Number(ticksPerSec)) && Number(ticksPerSec) > 0 ? Number(ticksPerSec) : LINUX_USER_HZ
  const utime = Number(rest[8])
  const stime = Number(rest[9])
  const cutime = Number(rest[10])
  const cstime = Number(rest[11])
  const cpuMs = Number.isFinite(utime) && Number.isFinite(stime)
    ? Math.round(((Math.max(0, utime) + Math.max(0, stime)) * 1000) / hz)
    : null
  const childrenCpuMs = Number.isFinite(cutime) && Number.isFinite(cstime)
    ? Math.round(((Math.max(0, cutime) + Math.max(0, cstime)) * 1000) / hz)
    : 0
  return { pid: Number(pid), ppid, pgid, start, state, cpuMs, childrenCpuMs }
}

/** Parse Linux `/proc/<pid>/io` (`wchar` covers pipe/tty/file write() calls including stdout/stderr). */
export function parseProcIoText(text) {
  const match = /^wchar:\s*(\d+)\s*$/m.exec(String(text || ''))
  if (!match) return null
  const wchar = Number(match[1])
  return Number.isFinite(wchar) && wchar >= 0 ? { wchar } : null
}

/** Parse `ps -A -o pid=,ppid=,pgid=,stat=,[time=,]lstart=` output into raw process rows. */
export function parsePsProcessTable(stdout, { includeCpu = false } = {}) {
  if (typeof stdout !== 'string' || !stdout) return null
  const re = includeCpu
    ? /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/
    : /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/
  const rows = []
  for (const line of stdout.split('\n')) {
    const m = re.exec(line)
    if (!m) continue
    if (includeCpu) {
      const [, pid, ppid, pgid, state, timeStr, start] = m
      rows.push({
        pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid),
        start, state, cpuMs: parsePsCpuTimeMs(timeStr), childrenCpuMs: 0,
      })
    } else {
      const [, pid, ppid, pgid, state, start] = m
      rows.push({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start, state })
    }
  }
  return rows.length ? rows : null
}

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
    return stat ? parseProcStatLine(pid, stat) : null
  }))
  const valid = rows.filter(Boolean)
  return valid.length ? valid : null
}

async function readPs(timeoutMs, includeCpu = false) {
  const columns = includeCpu ? 'pid=,ppid=,pgid=,stat=,time=,lstart=' : 'pid=,ppid=,pgid=,stat=,lstart='
  const stdout = await read('ps', ['-A', '-o', columns], { timeoutMs })
  return parsePsProcessTable(stdout, { includeCpu })
}

/** Every process of this machine but the zombies; null when the table cannot be read (and always on Windows). */
export async function listProcesses({ timeoutMs = READ_TIMEOUT_MS, includeCpu = false } = {}) {
  if (process.platform === 'win32') return null
  const rows = await (LINUX ? readProcfs() : readPs(timeoutMs, includeCpu))
  return rows && rows.filter(row => !row.state.startsWith('Z')).map(({ pid, ppid, pgid, start, cpuMs, childrenCpuMs }) => (
    includeCpu ? { pid, ppid, pgid, start, cpuMs: cpuMs ?? null, childrenCpuMs: childrenCpuMs ?? 0 } : { pid, ppid, pgid, start }
  ))
}

/** Linux-only best-effort `wchar` counters from `/proc/<pid>/io` for a small set of tool PIDs; empty map elsewhere. */
export async function readProcessIoWriteChars(pids) {
  const found = new Map()
  if (!LINUX || !Array.isArray(pids) || !pids.length) return found
  await Promise.all(pids.map(async pid => {
    const text = await readFile(`/proc/${pid}/io`, 'utf8').catch(() => '')
    const parsed = text ? parseProcIoText(text) : null
    if (parsed) found.set(pid, parsed.wchar)
  }))
  return found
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
 * Only for children spawned with detached: true on POSIX. After SIGTERM give the whole group the
 * remaining grace, then kill survivors. Neither the leader's exit nor pipe closure proves it is empty.
 */
export async function killRemainingGroup(child, graceMs = 0) {
  if (process.platform === 'win32') {
    const exited = await within(graceMs, () => child.exitCode != null || child.signalCode != null)
    if (!exited) killTree(child, 'SIGKILL')
    return
  }
  if (!isOwnChild(child) || child.pid <= 1 || child.pid === process.pid) return
  const pgid = child.pid
  async function drained(ms) {
    const deadline = performance.now() + ms
    let pause = POLL_MS
    while (exists(-pgid)) {
      // Signal 0 can still see zombies. Only read the table for groups that outlive their leader.
      if (child.exitCode != null || child.signalCode != null) {
        const table = await listProcesses({ timeoutMs: KILL_WAIT_MS })
        if (table && !table.some(p => p.pgid === pgid)) return true
      }
      const left = deadline - performance.now()
      if (left <= 0) return false
      await new Promise(resolve => setTimeout(resolve, Math.min(pause, left)))
      pause = Math.min(250, pause * 2)
    }
    return true
  }
  if (await drained(graceMs)) return
  send(-pgid, 'SIGKILL')
  await drained(KILL_WAIT_MS)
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

/**
 * Filter a full OS process table (`listProcesses({ includeCpu: true })`) down to the live tool
 * subprocesses belonging to one session/turn, and return both channels independently:
 *   - process-tree channel (`processAvailable`, `processExpected`, `ambiguous`, `procs`, `pids`)
 *   - per-session output channel (`ioBytes`, preserved even when OS process attribution fails or is ambiguous)
 */
export async function selectSessionToolProcesses(
  table,
  info,
  { worktreePath = '', knownKeys = null, cwdOf = workingDirectories, readIo = readProcessIoWriteChars } = {},
) {
  if (!info || typeof info !== 'object') {
    return { available: false, processAvailable: false, processExpected: false, ambiguous: false, procs: null, pids: [], ioBytes: null }
  }
  const pid = Number.isInteger(info.pid) && info.pid > 0 ? info.pid : null
  const processExpected = Boolean(pid)
  const ioBytes = typeof info.ioBytes === 'number' && Number.isFinite(info.ioBytes) && info.ioBytes >= 0
    ? info.ioBytes
    : null
  if (!processExpected && ioBytes === null) {
    return { available: false, processAvailable: false, processExpected: false, ambiguous: false, procs: null, pids: [], ioBytes: null }
  }
  // When a live OS root PID is expected, a failed process-table read marks processAvailable=false
  // while still preserving ioBytes so per-session output progress can be evaluated independently.
  if (processExpected && !Array.isArray(table)) {
    return { available: false, processAvailable: false, processExpected: true, ambiguous: false, procs: null, pids: [], ioBytes }
  }

  let matched = []
  let ambiguous = false
  let processAvailable = false
  if (processExpected && Array.isArray(table)) {
    processAvailable = true
    const rootRow = table.find(row => row.pid === pid) || null
    const beforeKeys = info.beforeKeys instanceof Set ? info.beforeKeys : null
    const knownSet = knownKeys instanceof Set && knownKeys.size ? knownKeys : null
    const sessionEngineKeys = info.sessionEngineKeys instanceof Set && info.sessionEngineKeys.size
      ? info.sessionEngineKeys
      : null
    let resolvedByEngine = false
    if (sessionEngineKeys) {
      const engines = table.filter(row => sessionEngineKeys.has(processKey(row)))
      if (engines.length) {
        const skip = row => sessionEngineKeys.has(processKey(row))
        matched = unique(engines.flatMap(r => descendantsOf(table, r.pid, { skip })))
        if (beforeKeys) matched = matched.filter(p => !beforeKeys.has(processKey(p)))
        resolvedByEngine = true
      }
    }
    if (!resolvedByEngine) {
      let desc = rootRow ? descendantsOf(table, pid) : []
      if (beforeKeys) desc = desc.filter(p => !beforeKeys.has(processKey(p)))
      if (info.includeRoot && rootRow) desc = [rootRow, ...desc]
      if (info.shared && desc.length) {
        // 1. Keep tracking processes already confirmed for this tool window (PID + start time) and their
        //    live engine descendants even after another session joins or the process chdirs outside worktree.
        const mineSet = new Set()
        if (knownSet) {
          for (const p of desc) {
            if (!knownSet.has(processKey(p))) continue
            mineSet.add(processKey(p))
            for (const sub of descendantsOf(table, p.pid)) mineSet.add(processKey(sub))
          }
        }
        const remaining = desc.filter(p => !mineSet.has(processKey(p)))
        if (remaining.length) {
          const rawRoot = String(info.cwd || worktreePath || '').trim()
          const root = rawRoot ? await realpath(rawRoot).catch(() => rawRoot) : ''
          const otherCwds = (Array.isArray(info.otherCwds) ? info.otherCwds : []).filter(Boolean)
          const otherRoots = await Promise.all(otherCwds.map(d => realpath(d).catch(() => d)))
          const inRoot = (dir, base) => Boolean(dir && base && (dir === base || dir.startsWith(base + sep)))
          // Another concurrent turn on the same engine uses the same directory → cwd cannot isolate new children.
          const sameDirConflict = !root || otherRoots.some(other => other === root)
          const dirs = sameDirConflict ? new Map() : await cwdOf(remaining.map(p => p.pid)).catch(() => new Map())
          if (sameDirConflict || !dirs || dirs.size === 0) {
            ambiguous = true
          } else {
            const nestedOthers = otherRoots.filter(other => other.length > root.length && inRoot(other, root))
            const cwdMineRoots = remaining.filter(p => {
              const dir = dirs.get(p.pid)
              return inRoot(dir, root) && !nestedOthers.some(other => inRoot(dir, other))
            })
            for (const p of cwdMineRoots) {
              mineSet.add(processKey(p))
              for (const sub of descendantsOf(table, p.pid)) mineSet.add(processKey(sub))
            }
            const otherSet = new Set()
            for (const p of remaining) {
              if (mineSet.has(processKey(p))) continue
              const dir = dirs.get(p.pid)
              if (otherRoots.some(other => inRoot(dir, other))) {
                otherSet.add(processKey(p))
                for (const sub of descendantsOf(table, p.pid)) otherSet.add(processKey(sub))
              }
            }
            // Any live descendant attributable to neither this session nor another active session's tree
            // (e.g. spawned outside worktree, or unreadable cwd) means observation is incomplete.
            ambiguous = remaining.some(p => {
              const k = processKey(p)
              return !mineSet.has(k) && !otherSet.has(k)
            })
          }
        }
        desc = desc.filter(p => mineSet.has(processKey(p)))
        if (desc.length === 0 && ambiguous) {
          // Process attribution could not identify any own tool process; preserve ioBytes independently.
          processAvailable = false
        }
      }
      matched = processAvailable ? desc : []
    }
  }

  let procs = null
  if (processAvailable) {
    const ioMap = matched.length ? await readIo(matched.map(p => p.pid)).catch(() => new Map()) : new Map()
    procs = new Map()
    for (const p of matched) {
      const baseCpu = typeof p.cpuMs === 'number' && Number.isFinite(p.cpuMs) ? p.cpuMs : null
      const childCpu = typeof p.childrenCpuMs === 'number' && Number.isFinite(p.childrenCpuMs) ? p.childrenCpuMs : 0
      const cpuMs = baseCpu === null ? null : baseCpu + Math.max(0, childCpu)
      procs.set(processKey(p), {
        pid: p.pid,
        cpuMs,
        ioWriteChars: Number(ioMap?.get?.(p.pid) || 0),
      })
    }
    if (matched.length > 0 && [...procs.values()].every(v => v.cpuMs === null)) {
      processAvailable = false
      procs = null
      matched = []
    }
  }

  return {
    available: processAvailable || (!processExpected && ioBytes !== null),
    processAvailable,
    processExpected,
    ambiguous,
    procs,
    pids: processAvailable ? matched.map(p => p.pid) : [],
    ioBytes,
  }
}

/**
 * Compare two per-session tool activity snapshots `{ procs: Map<key, { pid, cpuMs, ioWriteChars }>, ioBytes }`.
 * Tracks per-process positive deltas and newly spawned descendants so short-lived child churn never masks progress.
 */
export function diffProcessTreeActivity(prevSnapshot, currSnapshot) {
  if (!prevSnapshot) {
    return { baseline: true, progressed: false, cpuDeltaMs: 0, ioWriteDelta: 0, stdioDelta: 0, newProcCount: 0 }
  }
  const prevProcs = prevSnapshot.procs instanceof Map ? prevSnapshot.procs : new Map()
  const currProcs = currSnapshot?.procs instanceof Map ? currSnapshot.procs : new Map()
  let cpuDeltaMs = 0
  let ioWriteDelta = 0
  let newProcCount = 0
  for (const [key, cur] of currProcs.entries()) {
    const old = prevProcs.get(key)
    if (old) {
      if (typeof cur.cpuMs === 'number' && typeof old.cpuMs === 'number' && cur.cpuMs > old.cpuMs) {
        cpuDeltaMs += cur.cpuMs - old.cpuMs
      }
      if ((cur.ioWriteChars || 0) > (old.ioWriteChars || 0)) {
        ioWriteDelta += (cur.ioWriteChars || 0) - (old.ioWriteChars || 0)
      }
    } else {
      newProcCount += 1
      if (typeof cur.cpuMs === 'number' && cur.cpuMs > 0) cpuDeltaMs += cur.cpuMs
      if ((cur.ioWriteChars || 0) > 0) ioWriteDelta += cur.ioWriteChars
    }
  }
  const prevIo = typeof prevSnapshot.ioBytes === 'number' && Number.isFinite(prevSnapshot.ioBytes) ? prevSnapshot.ioBytes : null
  const currIo = typeof currSnapshot?.ioBytes === 'number' && Number.isFinite(currSnapshot.ioBytes) ? currSnapshot.ioBytes : null
  const stdioDelta = prevIo !== null && currIo !== null && currIo > prevIo ? (currIo - prevIo) : 0
  return {
    baseline: false,
    progressed: cpuDeltaMs > 0 || ioWriteDelta > 0 || stdioDelta > 0 || newProcCount > 0,
    cpuDeltaMs,
    ioWriteDelta,
    stdioDelta,
    newProcCount,
  }
}
