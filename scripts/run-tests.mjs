#!/usr/bin/env node
// Shared-Chromium test runner wrapper for `npm test` (OPT-3 slices 1-2).
// Runs `node --test` over the repository test files (or caller-supplied args) with IC_RENDER_SHARED_OWNER_PID
// set to this runner's PID, then deterministically shuts down all per-slot shared Chromium hosts for this
// worktree in parallel before exiting so gate-runner / run-with-temp / render-lock-stress never observe
// orphaned browsers or temp dir races.
import { spawn } from 'node:child_process'
import { readdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { killTree } from '../src/harness/cli-process.mjs'
import { renderLockDir, shutdownSharedBrowser, sweepRenderLocks } from '../test/helpers/real-render.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SHUTDOWN_SIGNALS = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
const SIGNAL_HARD_DEADLINE_MS = 1100

export function collectDefaultTestFiles(repoRoot = REPO_ROOT) {
  const listDir = rel => readdirSync(join(repoRoot, rel))
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => `${rel}/${name}`)
  return [...listDir('test'), ...listDir('test/contracts')]
}

const VALUE_FLAGS = new Set([
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-concurrency',
  '--test-shard',
  '--test-timeout',
  '--test-coverage-branches',
  '--test-coverage-functions',
  '--test-coverage-lines',
  '--test-coverage-include',
  '--test-coverage-exclude',
  '--import',
  '--require',
  '-r',
])

export function buildNodeTestArgs(userArgs = [], repoRoot = REPO_ROOT) {
  const args = Array.isArray(userArgs) ? userArgs.map(String) : []
  let hasPositional = false
  let skipNext = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (skipNext) { skipNext = false; continue }
    if (arg === '--') {
      if (i + 1 < args.length) hasPositional = true
      break
    }
    if (VALUE_FLAGS.has(arg)) { skipNext = true; continue }
    if (!arg.startsWith('-')) { hasPositional = true; break }
  }
  const files = hasPositional ? [] : collectDefaultTestFiles(repoRoot)
  return ['--test', ...args, ...files]
}

export async function runTestSuite(userArgs = [], {
  repoRoot = REPO_ROOT,
  env = process.env,
  stdio = 'inherit',
  lockDir = renderLockDir(),
} = {}) {
  const nodeArgs = buildNodeTestArgs(userArgs, repoRoot)
  const childEnv = { ...env }
  const ownSharedScope = childEnv.IC_RENDER_ISOLATED_BROWSER !== '1' && !childEnv.IC_RENDER_SHARED_OWNER_PID
  if (ownSharedScope) childEnv.IC_RENDER_SHARED_OWNER_PID = String(process.pid)

  const child = spawn(process.execPath, nodeArgs, {
    cwd: repoRoot,
    env: childEnv,
    detached: process.platform !== 'win32',
    stdio,
  })

  let signalSeen = ''
  let shuttingDown = false

  const teardownShared = signalMode => (ownSharedScope
    ? shutdownSharedBrowser({ lockDir, ownerPid: process.pid, signalMode }).catch(() => {})
    : Promise.resolve())

  const reRaise = sig => {
    for (const s of SHUTDOWN_SIGNALS) process.off(s, onSignal)
    if (process.platform === 'win32') process.exit(sig === 'SIGINT' ? 130 : 143)
    process.kill(process.pid, sig)
  }

  const childExited = new Promise(resolveExit => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
    child.once('error', err => {
      process.stderr.write(`[run-tests] failed to spawn node --test: ${err?.message || err}\n`)
      resolveExit({ code: 1, signal: null })
    })
  })

  const onSignal = sig => {
    if (shuttingDown) {
      try { killTree(child, 'SIGKILL') } catch {}
      void teardownShared(true).finally(() => {
        try { sweepRenderLocks(dirname(lockDir)) } catch {}
        reRaise(sig)
      })
      return
    }
    shuttingDown = true
    signalSeen = sig
    try { killTree(child, sig) } catch {}
    let deadlineTimer
    const deadline = new Promise(resolveWait => { deadlineTimer = setTimeout(resolveWait, SIGNAL_HARD_DEADLINE_MS) })
    const childDone = Promise.race([childExited, deadline]).then(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { killTree(child, 'SIGKILL') } catch {}
      }
    })
    const cleanup = Promise.allSettled([childDone, teardownShared(true)]).then(() => teardownShared(true))
    Promise.race([cleanup, deadline]).finally(() => {
      clearTimeout(deadlineTimer)
      try { sweepRenderLocks(dirname(lockDir)) } catch {}
      reRaise(sig)
    })
  }

  for (const sig of SHUTDOWN_SIGNALS) process.on(sig, onSignal)

  const result = await childExited
  for (const sig of SHUTDOWN_SIGNALS) process.off(sig, onSignal)
  await teardownShared(false)
  if (ownSharedScope) {
    try { sweepRenderLocks(dirname(lockDir)) } catch {}
  }

  if (signalSeen) return signalSeen === 'SIGINT' ? 130 : 143
  if (result.signal) {
    if (process.platform === 'win32') return result.signal === 'SIGINT' ? 130 : 143
    process.kill(process.pid, result.signal)
  }
  return result.code ?? 1
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  process.exitCode = await runTestSuite(process.argv.slice(2))
}
