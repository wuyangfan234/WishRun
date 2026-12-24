// Deterministic test-gate runner for infinite-code:
// - Honours `.node-version` declaration via a temporary PATH shim when needed
// - Runs a project shell command with /bin/sh (POSIX process group) or cmd.exe (Windows process tree)
// - Kills the full process tree on timeout or AbortSignal
// - Extracts bounded failing test case names across node:test, Jest/Vitest, pytest, and Go test
import { execFile, spawn } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { killTree, pathDirs, windowsShell } from '../harness/cli-process.mjs'
import { DEFAULT_TEST_GATE_TIMEOUT_MS } from '../shared/limits.mjs'
import {
  buildCardTempPrefix,
  inferCardNumberFromPath,
  registerTemp,
  unregisterTemp,
} from '../shared/temp-registry.mjs'

const MAX_CAPTURE_BYTES = 24 * 1024
export const MAX_TEST_FAILURES = 8
const MAX_TRACKED_FAILURES = 1000
const MAX_FAILURE_NAME_CHARS = 200
export const MAX_SUMMARY_CHARS = 600
const SUMMARY_FAILURE_NAMES = 3
const SUMMARY_FAILURE_NAME_CHARS = 80
const NODE_DECLARATION_FILE = '.node-version'
const NODE_PROBE_TIMEOUT_MS = 5000
const NODE_RESOLVE_TIMEOUT_MS = 15000
const ABORT_KILL_GRACE_MS = 1500
// The totals scripts/run-tests.mjs prints. A failed run lists the reason of every failure below them (#391), so they are
// not always its last line.
const RUNNER_TOTALS = /^\[run-tests\] 共 \d+ 个文件/

export function clipChars(text, max) {
  const chars = [...String(text ?? '')]
  return chars.length <= max ? chars.join('') : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`
}

export function readNodeDeclaration(cwd) {
  const file = join(String(cwd || ''), NODE_DECLARATION_FILE)
  const why = err => String(err?.code || err?.message || 'unknown').slice(0, 80)
  try {
    lstatSync(file)
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    return { unreadable: why(err) }
  }
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    return { unreadable: err?.code === 'ENOENT' ? '链接指向的文件不存在，ENOENT' : why(err) }
  }
  const line = text.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#')) || ''
  const m = line.match(/^v?(\d+)(?:\.(\d+|x))?(?:\.(\d+|x))?$/i)
  if (!m) return { invalid: line.slice(0, 40) }
  const parts = [Number(m[1])]
  if (m[2] && m[2].toLowerCase() !== 'x') {
    parts.push(Number(m[2]))
    if (m[3] && m[3].toLowerCase() !== 'x') parts.push(Number(m[3]))
  }
  const label = `v${parts.join('.')}${parts.length < 3 ? '.x' : ''}`
  return { parts, label }
}

function versionMatches(version, parts) {
  const m = String(version).match(/^v(\d+)\.(\d+)\.(\d+)/)
  if (!m) return false
  return parts.every((p, i) => Number(m[i + 1]) === p)
}

function probeNode(file, timeoutMs = NODE_PROBE_TIMEOUT_MS) {
  return new Promise(resolvePromise => {
    let done = false
    let child = null
    let timer = null
    const settle = result => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolvePromise(result)
    }
    timer = setTimeout(() => {
      killTree(child, 'SIGKILL')
      try { child?.stdout?.destroy() } catch {}
      try { child?.stderr?.destroy() } catch {}
      settle({ file, version: '', broken: true, timedOut: true })
    }, Math.max(1, timeoutMs))
    try {
      child = execFile(file, ['--version'], { windowsHide: true, detached: process.platform !== 'win32' }, (err, stdout) => {
        const version = String(stdout || '').trim().split('\n')[0] || ''
        if (!err && /^v\d+\.\d+\.\d+/.test(version)) settle({ file, version })
        else settle({ file, version: '', broken: true })
      })
    } catch {
      settle({ file, version: '', broken: true })
    }
  })
}

function collectCandidateNodeBinaries(env = process.env) {
  const candidates = []
  const seen = new Set()
  const add = p => {
    if (!p) return
    try {
      if (!existsSync(p)) return
      const real = realpathSync(p)
      if (!seen.has(real)) {
        seen.add(real)
        candidates.push(real)
      }
    } catch {}
  }

  add(process.execPath)
  for (const dir of pathDirs(env)) add(join(dir, process.platform === 'win32' ? 'node.exe' : 'node'))

  const home = homedir()
  const scanVersionDirs = (root, sub) => {
    try {
      for (const entry of readdirSync(root)) add(join(root, entry, ...sub))
    } catch {}
  }
  if (process.platform === 'win32') {
    const roaming = env.APPDATA || join(home, 'AppData', 'Roaming')
    scanVersionDirs(env.NVM_HOME || join(roaming, 'nvm'), ['node.exe'])
    scanVersionDirs(join(env.FNM_DIR || join(roaming, 'fnm'), 'node-versions'), ['installation', 'node.exe'])
    return candidates
  }
  scanVersionDirs(join(home, '.nvm', 'versions', 'node'), ['bin', 'node'])
  scanVersionDirs(join(home, '.fnm', 'node-versions'), ['installation', 'bin', 'node'])
  scanVersionDirs(join(home, '.local', 'share', 'mise', 'installs', 'node'), ['bin', 'node'])
  add('/opt/homebrew/bin/node')
  add('/usr/local/bin/node')
  return candidates
}

export async function resolveGateNode(cwd, { env = process.env, timeoutMs = NODE_RESOLVE_TIMEOUT_MS } = {}) {
  const decl = readNodeDeclaration(cwd)
  if (!decl) {
    return { ok: true, declared: null, binary: process.execPath, version: process.version, shimRequired: false }
  }
  if (decl.unreadable) {
    return { ok: false, declared: decl, error: `.node-version 无法读取：${decl.unreadable}` }
  }
  if (decl.invalid !== undefined) {
    return { ok: false, declared: decl, error: `.node-version 格式不支持："${decl.invalid}"（请写如 22 或 22.13.0）` }
  }
  if (versionMatches(process.version, decl.parts)) {
    return { ok: true, declared: decl, binary: process.execPath, version: process.version, shimRequired: false }
  }

  const deadline = Date.now() + Math.max(1000, timeoutMs)
  const candidates = collectCandidateNodeBinaries(env)
  const found = []
  for (const file of candidates) {
    const left = deadline - Date.now()
    if (left <= 0) break
    const res = await probeNode(file, Math.min(NODE_PROBE_TIMEOUT_MS, left))
    if (res.version) {
      found.push(res.version)
      if (versionMatches(res.version, decl.parts)) {
        return { ok: true, declared: decl, binary: res.file, version: res.version, shimRequired: true }
      }
    }
  }
  return {
    ok: false,
    declared: decl,
    error: `项目 .node-version 要求 Node ${decl.label}，本机未找到匹配版本（已检测到：${found.join(', ') || '无'}）`,
  }
}

function createFailureCollector() {
  let pending = ''
  const seen = new Set()
  const failures = []
  let failureCount = 0

  const record = rawName => {
    const clean = clipChars(String(rawName || '').trim().replace(/\s+/g, ' '), MAX_FAILURE_NAME_CHARS)
    if (!clean || seen.has(clean)) return
    if (seen.size < MAX_TRACKED_FAILURES) seen.add(clean)
    failureCount += 1
    if (failures.length < MAX_TEST_FAILURES) failures.push(clean)
  }

  const parseLine = line => {
    const trimmed = line.trim()
    if (!trimmed) return
    // node:test TAP: "not ok 3 - foo bar"
    let m = trimmed.match(/^not ok \d+\s*-\s*(.+)$/)
    if (m) { record(m[1]); return }
    // node:test spec / Jest / Vitest: "✖ test name" / "✕ test name" / "× test name"
    m = trimmed.match(/^[✖✕×]\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*m?s\))?$/)
    if (m) { record(m[1]); return }
    // pytest: "FAILED path/test.py::test_fn - ..."
    m = trimmed.match(/^FAILED\s+([^\s]+(?:\s+-\s+.+)?)$/)
    if (m) { record(m[1]); return }
    // go test: "--- FAIL: TestSomething (0.01s)"
    m = trimmed.match(/^---\s+FAIL:\s+([^\s]+)/)
    if (m) { record(m[1]); return }
  }

  return {
    push(chunk) {
      pending += chunk
      const parts = pending.split(/\r?\n/)
      pending = parts.pop() || ''
      for (const line of parts) parseLine(line)
    },
    end() {
      if (pending) parseLine(pending)
      pending = ''
      return { failures, failureCount }
    },
  }
}

/**
 * #150 / #233: remove a gate-owned temp dir (node shim or gate TMPDIR) and drop its registry entry only once the dir
 * is confirmed gone (lstat ENOENT). A failed removal keeps the entry, so the hygiene sweep can still reclaim the dir
 * once its holders are gone; the failure is returned ({ removed: false, error, registration: 'kept' }) and lands on
 * the gate result as `shimCleanup` / `tempCleanup`. null = cleaned up.
 */
export function releaseGateTemp(dir) {
  let error = ''
  try { rmSync(dir, { recursive: true, force: true }) } catch (err) { error = String(err?.code || err?.message || err) }
  try {
    lstatSync(dir)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      unregisterTemp(dir)
      return null
    }
    error = error || String(err?.code || 'stat-failed')
  }
  return { removed: false, error: error || 'still-present', registration: 'kept' }
}

export const releaseGateShim = releaseGateTemp

export function applyTempEnv(targetEnv, tempDir, windows = process.platform === 'win32') {
  if (!tempDir) return targetEnv
  if (windows) {
    for (const key of Object.keys(targetEnv)) {
      const upper = key.toUpperCase()
      if (upper === 'TMPDIR' || upper === 'TEMP' || upper === 'TMP') delete targetEnv[key]
    }
    targetEnv.TMPDIR = tempDir
    targetEnv.TEMP = tempDir
    targetEnv.TMP = tempDir
  } else {
    targetEnv.TMPDIR = tempDir
    if ('TEMP' in targetEnv) targetEnv.TEMP = tempDir
    if ('TMP' in targetEnv) targetEnv.TMP = tempDir
  }
  return targetEnv
}

// Written by scripts/run-tests.mjs while it queues for the full-run lock: the milliseconds waited so far.
const GATE_QUEUED_FILE = 'gate-queued-ms'
const MAX_QUEUED_MS = 60 * 60_000

function readQueuedMs(file) {
  try {
    const ms = Number(readFileSync(file, 'utf8'))
    return ms > 0 ? Math.min(ms, MAX_QUEUED_MS) : 0
  } catch { return 0 }
}

// Written by scripts/run-tests.mjs at the end of a run (#367): how many test files really ran, how many took over an
// earlier pass on the same inputs, and how many of the runs left no result to take over.
const GATE_COVERAGE_FILE = 'gate-coverage.json'

function readCoverage(file) {
  try {
    const { executed, cacheHits, uncachedRuns } = JSON.parse(readFileSync(file, 'utf8'))
    const counts = { executed, cacheHits, uncachedRuns }
    return Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0) ? { testFiles: counts } : {}
  } catch { return {} }
}

export async function runDeterministicTestGate({
  command,
  cwd,
  timeoutMs = DEFAULT_TEST_GATE_TIMEOUT_MS,
  env = process.env,
  signal = null,
  todoId = '',
  todoNumber = null,
  tempBase = '',
  // Keep the whole stdout (up to this many bytes) on the result as `stdout`, for commands whose output is the answer.
  maxStdoutBytes = 0,
} = {}) {
  const cmd = String(command || '').trim()
  if (!cmd) {
    return {
      executed: false,
      exitCode: 0,
      durationMs: 0,
      summary: 'Skipped (no testCommand configured)',
      outputTail: '',
      failures: [],
      failureCount: 0,
    }
  }

  const startedAt = Date.now()
  const nodeResolution = await resolveGateNode(cwd, { env })
  if (!nodeResolution.ok) {
    return {
      executed: false,
      exitCode: 127,
      durationMs: Date.now() - startedAt,
      summary: clipChars(`Node version mismatch: ${nodeResolution.error}`, MAX_SUMMARY_CHARS),
      outputTail: nodeResolution.error,
      failures: [],
      failureCount: 0,
      nodeVersion: '',
      nodeDeclared: nodeResolution.declared?.label || '',
    }
  }

  const nodeLabel = `node ${nodeResolution.version}`
  const nodeInfo = {
    nodeVersion: nodeResolution.version,
    nodeBinary: nodeResolution.binary,
    ...(nodeResolution.declared?.label ? { nodeDeclared: nodeResolution.declared.label } : {}),
  }

  const windows = process.platform === 'win32'
  const baseDir = tempBase ? String(tempBase) : tmpdir()
  const cleanTodoId = String(todoId || '')
  const resolvedCardNumber = todoNumber ?? inferCardNumberFromPath(cwd)
  const gateTempPrefix = buildCardTempPrefix({ todoNumber: resolvedCardNumber, todoId: cleanTodoId, role: 'gate' })

  let shimDir = ''
  let gateTempDir = ''
  const childEnv = { ...env }
  try {
    if (nodeResolution.declared && windows) {
      // Candidates are already named node.exe. Prefer their directory without requiring symlink privileges.
      childEnv.PATH = [dirname(nodeResolution.binary), ...pathDirs(env)].join(delimiter)
      delete childEnv.Path
      delete childEnv.path
    } else if (nodeResolution.shimRequired) {
      shimDir = mkdtempSync(join(baseDir, 'ic-gate-node-'))
      try {
        symlinkSync(nodeResolution.binary, join(shimDir, 'node'))
        childEnv.PATH = `${shimDir}${delimiter}${childEnv.PATH || ''}`
      } catch {}
    }
    // #233: every gate execution gets an owned, card-prefixed temp root as its TMPDIR (instead of raw mktemp -d or
    // dumping untracked scratch into the host temp dir), registered under the gate process group and removed on finish.
    gateTempDir = mkdtempSync(join(baseDir, gateTempPrefix))
    applyTempEnv(childEnv, gateTempDir, windows)
    childEnv.IC_GATE_QUEUED_FILE = join(gateTempDir, GATE_QUEUED_FILE)
    childEnv.IC_GATE_COVERAGE_FILE = join(gateTempDir, GATE_COVERAGE_FILE)
  } catch (err) {
    if (shimDir) releaseGateShim(shimDir)
    if (gateTempDir) releaseGateTemp(gateTempDir)
    throw err
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let buf = ''
    const stdoutChunks = []
    let stdoutBytes = 0
    const timers = []
    const collector = createFailureCollector()

    // This is the configured shell command. /s removes the outer pair, retaining e.g. node -e "…".
    const shellBin = windows ? windowsShell() : '/bin/sh'
    const shellArgs = windows ? ['/d', '/s', '/c', '"' + cmd + '"'] : ['-c', cmd]

    let child
    try {
      child = spawn(shellBin, shellArgs, {
        cwd,
        env: childEnv,
        detached: !windows,
        windowsVerbatimArguments: windows,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      if (shimDir) releaseGateShim(shimDir)
      if (gateTempDir) releaseGateTemp(gateTempDir)
      rejectPromise(err)
      return
    }
    // #150 / #233: owned temp roots; if the kernel dies mid-gate, hygiene sweep / card cleanup reclaims them once the
    // gate child's process group is gone.
    const gateHolders = [{ pid: child.pid || process.pid, group: Boolean(child.pid) && !windows }]
    if (shimDir) registerTemp({ path: shimDir, kind: 'gate-shim', holders: gateHolders, worktree: cwd, todoId: cleanTodoId })
    if (gateTempDir) registerTemp({ path: gateTempDir, kind: 'test-temp', holders: gateHolders, worktree: cwd, todoId: cleanTodoId })

    const append = chunk => {
      const text = chunk.toString('utf8')
      collector.push(text)
      buf += text
      if (buf.length > MAX_CAPTURE_BYTES) buf = buf.slice(-MAX_CAPTURE_BYTES)
    }

    const finish = result => {
      if (settled) return
      settled = true
      for (const t of timers) clearTimeout(t)
      signal?.removeEventListener?.('abort', onAbort)
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
      const shimCleanup = shimDir ? releaseGateShim(shimDir) : null
      const tempCleanup = gateTempDir ? releaseGateTemp(gateTempDir) : null
      resolvePromise({
        ...result,
        ...(shimCleanup ? { shimCleanup } : {}),
        ...(tempCleanup ? { tempCleanup } : {}),
      })
    }

    const summarize = rawExit => {
      const durationMs = Date.now() - startedAt
      const exitCode = aborted ? 130 : timedOut ? 124 : (typeof rawExit === 'number' ? rawExit : 1)
      const lines = buf.trim().split('\n').filter(Boolean)
      const closing = lines.findLast(line => RUNNER_TOTALS.test(line)) ?? lines.at(-1) ?? ''
      const collected = collector.end()
      const failures = exitCode === 0 ? [] : collected.failures
      const failureCount = exitCode === 0 ? 0 : collected.failureCount
      const shown = failures.slice(0, SUMMARY_FAILURE_NAMES).map(n => clipChars(n, SUMMARY_FAILURE_NAME_CHARS))
      const more = failureCount - shown.length
      const failureNote = failureCount
        ? ` | 失败用例 ${failureCount} 条${shown.length ? `：${shown.join('；')}` : ''}${more > 0 ? `（另有 ${more} 条）` : ''}`
        : ''
      const tail = closing ? ` | ${closing.slice(0, 140)}` : ''
      const seconds = (durationMs / 1000).toFixed(1)
      const summary = clipChars(
        aborted
          ? `Aborted (rc=130, ${seconds}s, ${nodeLabel}) | 测试门禁已中止`
          : timedOut
            ? `Timed out after ${Math.round(durationMs / 1000)}s (rc=124, ${nodeLabel})${failureNote}`
            : exitCode === 0
              ? `Passed (rc=0, ${seconds}s, ${nodeLabel})${tail}`
              : `Failed (rc=${exitCode}, ${seconds}s, ${nodeLabel})${failureNote}${tail}`,
        MAX_SUMMARY_CHARS,
      )
      return {
        executed: true,
        exitCode,
        durationMs,
        summary,
        outputTail: buf.slice(-3000),
        failures,
        failureCount,
        ...(maxStdoutBytes ? { stdout: stdoutBytes <= maxStdoutBytes ? Buffer.concat(stdoutChunks).toString('utf8') : '' } : {}),
        ...readCoverage(childEnv.IC_GATE_COVERAGE_FILE),
        ...nodeInfo,
        ...(aborted ? { aborted: true } : {}),
        ...(timedOut ? { timedOut: true } : {}),
      }
    }

    function onAbort() {
      if (settled || aborted) return
      aborted = true
      killTree(child, 'SIGTERM')
      const hard = setTimeout(() => killTree(child, 'SIGKILL'), ABORT_KILL_GRACE_MS)
      hard.unref?.()
      timers.push(hard)
      timers.push(setTimeout(() => finish(summarize(130)), ABORT_KILL_GRACE_MS + 1500))
    }

    if (signal?.aborted) {
      onAbort()
    } else {
      signal?.addEventListener?.('abort', onAbort, { once: true })
    }

    child.stdout?.on('data', append)
    if (maxStdoutBytes) {
      child.stdout?.on('data', chunk => {
        stdoutBytes += chunk.length
        if (stdoutBytes <= maxStdoutBytes) stdoutChunks.push(chunk)
      })
    }
    child.stderr?.on('data', append)

    const effectiveTimeout = Math.max(200, Number(timeoutMs) || DEFAULT_TEST_GATE_TIMEOUT_MS)
    // #365: time the test runner spent queueing for another full run is not test time. The timeout is moved back by it.
    let credited = 0
    const onTimeout = () => {
      const queued = readQueuedMs(childEnv.IC_GATE_QUEUED_FILE)
      if (queued > credited) {
        timers.push(setTimeout(onTimeout, queued - credited))
        credited = queued
        return
      }
      timedOut = true
      killTree(child, 'SIGTERM')
      timers.push(setTimeout(() => killTree(child, 'SIGKILL'), 1500))
      timers.push(setTimeout(() => finish(summarize(124)), 3000))
    }
    timers.push(setTimeout(onTimeout, effectiveTimeout))

    child.on('error', err => {
      finish({
        executed: true,
        exitCode: 127,
        durationMs: Date.now() - startedAt,
        summary: clipChars(`Test command failed to spawn (${nodeLabel}): ${err.message}`, MAX_SUMMARY_CHARS),
        outputTail: buf.slice(-2000),
        failures: [],
        failureCount: 0,
        ...nodeInfo,
      })
    })

    child.on('close', exitStatus => finish(summarize(exitStatus)))
    child.on('exit', exitStatus => {
      timers.push(setTimeout(() => {
        if (settled) return
        killTree(child, 'SIGKILL')
        finish(summarize(exitStatus))
      }, 1500))
    })
  })
}
