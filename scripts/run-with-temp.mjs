#!/usr/bin/env node
// #233 Managed temporary directory runner for tests, gates, and verification commands.
// Replaces bare `TMPDIR=$(mktemp -d) <cmd>`: creates an owned, card-prefixed temp root (`ic-k<N>-test-XXXXXX`),
// registers it in #150 temp-registry under both this wrapper and the child's process group, forwards signals cleanly,
// and removes + unregisters the root on exit (or unregisters when `--keep` is explicitly requested).
//
// Usage:
//   node scripts/run-with-temp.mjs [--card <N|kN|td-...>] [--todo-id <id>] [--role <name>] [--keep] [--] <cmd> [args...]
//   ./.agents/tools/run-with-temp [--card <N|kN|td-...>] [--keep] -- npm test
import { execFileSync, spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { applyTempEnv, releaseGateTemp } from '../src/core/gate-runner.mjs'
import { killTree } from '../src/harness/cli-process.mjs'
import {
  buildCardTempPrefix,
  inferCardNumberFromPath,
  makeRegisteredTemp,
  parseCardNumber,
  registerTemp,
  unregisterTemp,
} from '../src/shared/temp-registry.mjs'

const SIGNAL_KILL_GRACE_MS = 1500
const SIGNAL_EXIT_CODES = Object.freeze({
  SIGHUP: 129,
  SIGINT: 130,
  SIGKILL: 137,
  SIGTERM: 143,
})

const USAGE = [
  'Usage: run-with-temp [--card <N|kN|td-...>] [--todo-id <id>] [--role <name>] [--keep] [--] <cmd> [args...]',
  '',
  'Runs <cmd> with TMPDIR set to an owned, registered temp root (ic-k<N>-<role>-XXXXXX) and removes it on exit.',
  'Card number is auto-detected from --card, INFINITE_CODE_TODO_NUMBER / INFINITE_CODE_CARD, worktree path, or git branch.',
  'Use --keep to preserve the temp dir after exit (its registry entry is dropped so hygiene reports it instead of auto-deleting).',
].join('\n')

export function parseRunWithTempArgs(argv = []) {
  let card = ''
  let todoId = ''
  let role = 'test'
  let keep = false
  let help = false
  let i = 0
  const list = Array.isArray(argv) ? argv.map(String) : []
  while (i < list.length) {
    const arg = list[i]
    if (arg === '--') { i += 1; break }
    if (arg === '--help' || arg === '-h') { help = true; i += 1; continue }
    if (arg === '--keep') { keep = true; i += 1; continue }
    const takeValue = name => {
      if (arg === name) {
        if (i + 1 >= list.length) return { err: `missing value for ${name}` }
        i += 2
        return { value: list[i - 1] }
      }
      if (arg.startsWith(`${name}=`)) {
        i += 1
        return { value: arg.slice(name.length + 1) }
      }
      return null
    }
    const c = takeValue('--card')
    if (c) { if (c.err) return { error: c.err }; card = c.value; continue }
    const t = takeValue('--todo-id')
    if (t) { if (t.err) return { error: t.err }; todoId = t.value; continue }
    const r = takeValue('--role')
    if (r) { if (r.err) return { error: r.err }; role = r.value || 'test'; continue }
    if (arg.startsWith('-')) return { error: `unknown option: ${arg}` }
    break
  }
  const cmd = list.slice(i)
  return { card, todoId, role, keep, help, cmd, error: '' }
}

function readGitBranch(cwd) {
  try {
    return execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim()
  } catch {
    return ''
  }
}

export function resolveCardIdentity({ card = '', todoId = '', cwd = process.cwd(), env = process.env, readBranch = readGitBranch } = {}) {
  let resolvedNumber = null
  let resolvedTodoId = String(todoId || '').trim()

  const applyCardToken = raw => {
    const token = String(raw || '').trim()
    if (!token) return
    const num = parseCardNumber(token)
    if (num) resolvedNumber = num
    else if (!resolvedTodoId) resolvedTodoId = token
  }

  applyCardToken(card)
  if (!resolvedNumber) applyCardToken(env.INFINITE_CODE_TODO_NUMBER)
  if (!resolvedNumber) applyCardToken(env.INFINITE_CODE_CARD)
  if (!resolvedTodoId && env.INFINITE_CODE_TODO_ID) resolvedTodoId = String(env.INFINITE_CODE_TODO_ID).trim()
  if (!resolvedNumber) {
    const inferred = inferCardNumberFromPath(cwd, readBranch ? readBranch(cwd) : '')
    if (inferred) resolvedNumber = inferred
  }
  return { todoNumber: resolvedNumber, todoId: resolvedTodoId }
}

export async function runWithTempCli(argv = [], {
  cwd = process.cwd(),
  env = process.env,
  tempBase = '',
  stdio = 'inherit',
  stdout = process.stdout,
  stderr = process.stderr,
  readBranch = readGitBranch,
} = {}) {
  const parsed = parseRunWithTempArgs(argv)
  if (parsed.help) {
    stdout.write(`${USAGE}\n`)
    return 0
  }
  if (parsed.error) {
    stderr.write(`[run-with-temp] ${parsed.error}\n${USAGE}\n`)
    return 2
  }
  if (!parsed.cmd.length) {
    stderr.write(`[run-with-temp] missing command\n${USAGE}\n`)
    return 2
  }

  const windows = process.platform === 'win32'
  const base = tempBase ? String(tempBase) : tmpdir()
  const { todoNumber, todoId } = resolveCardIdentity({ card: parsed.card, todoId: parsed.todoId, cwd, env, readBranch })
  const prefix = buildCardTempPrefix({ todoNumber, todoId, role: parsed.role || 'test' })
  const tempDir = makeRegisteredTemp(prefix, { base, worktree: cwd, todoId, kind: 'script-temp' })
  const childEnv = applyTempEnv({ ...env }, tempDir, windows)

  let child
  try {
    child = spawn(parsed.cmd[0], parsed.cmd.slice(1), {
      cwd,
      env: childEnv,
      detached: !windows,
      shell: windows,
      stdio,
      windowsHide: true,
    })
  } catch (err) {
    stderr.write(`[run-with-temp] failed to spawn ${parsed.cmd[0]}: ${err?.message || err}\n`)
    if (parsed.keep) unregisterTemp(tempDir)
    else releaseGateTemp(tempDir)
    return 127
  }

  // Append the child process group as holder alongside this wrapper process, so if the wrapper is SIGKILLed while the
  // command is still running, #150 hygiene keeps the temp root until the child's process group exits.
  if (child.pid) {
    registerTemp({
      path: tempDir,
      kind: 'script-temp',
      holders: [{ pid: child.pid, group: !windows }],
      worktree: cwd,
      todoId,
    })
  }

  return new Promise(resolvePromise => {
    let settled = false
    let signalReceived = ''
    const timers = []
    const signals = windows ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']

    const finish = exitCode => {
      if (settled) return
      settled = true
      for (const t of timers) clearTimeout(t)
      for (const sig of signals) process.off(sig, onSignal)
      if (parsed.keep) {
        unregisterTemp(tempDir)
        stderr.write(`[run-with-temp] kept temp dir (unregistered): ${tempDir}\n`)
      } else {
        const cleanup = releaseGateTemp(tempDir)
        if (cleanup) {
          stderr.write(`[run-with-temp] warning: failed to remove temp dir (${cleanup.error}); registration kept for hygiene sweep\n`)
        }
      }
      resolvePromise(exitCode)
    }

    const onSignal = sig => {
      if (signalReceived) {
        killTree(child, 'SIGKILL')
        return
      }
      signalReceived = sig
      killTree(child, sig)
      const hard = setTimeout(() => killTree(child, 'SIGKILL'), SIGNAL_KILL_GRACE_MS)
      hard.unref?.()
      timers.push(hard)
      const fallback = setTimeout(() => finish(SIGNAL_EXIT_CODES[sig] || 1), SIGNAL_KILL_GRACE_MS + 1500)
      fallback.unref?.()
      timers.push(fallback)
    }

    for (const sig of signals) process.on(sig, onSignal)

    child.on('error', err => {
      stderr.write(`[run-with-temp] failed to run ${parsed.cmd[0]}: ${err?.message || err}\n`)
      finish(127)
    })

    child.on('close', (code, sig) => {
      if (typeof code === 'number') { finish(code); return }
      const effectiveSig = sig || signalReceived
      finish(SIGNAL_EXIT_CODES[effectiveSig] || 1)
    })

    child.on('exit', (code, sig) => {
      const guard = setTimeout(() => {
        if (settled) return
        killTree(child, 'SIGKILL')
        if (typeof code === 'number') finish(code)
        else finish(SIGNAL_EXIT_CODES[sig || signalReceived] || 1)
      }, SIGNAL_KILL_GRACE_MS)
      guard.unref?.()
      timers.push(guard)
    })
  })
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  process.exitCode = await runWithTempCli(process.argv.slice(2))
}
