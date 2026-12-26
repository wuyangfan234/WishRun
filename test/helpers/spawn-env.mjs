import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// #436: a Claude Code session exports the path of its own CLI, codex-acp passes one on to Codex. To the kernel and to an
// adapter in this process (it inherits process.env) that is the user's explicit choice of CLI, so a test started from
// such a session finds the real one instead of its stand-in. These are the `follow.companion.env` of harnesses/*.
export const CLI_OVERRIDES = ['CLAUDE_CODE_EXECUTABLE', 'CODEX_PATH']

export function dropCliOverrides(env = process.env) {
  for (const name of CLI_OVERRIDES) delete env[name]
  return env
}

// 内核注入的 INFINITE_CODE_* 会污染 spawn 启动的 main.mjs 子进程，
// 例如继承 INFINITE_CODE_HOST=0.0.0.0 会导致默认监听地址 127.0.0.1 的断言假失败。
export function cleanKernelEnv(extra = {}) {
  const env = dropCliOverrides({ ...process.env })
  delete env.INFINITE_CODE_HOST
  delete env.INFINITE_CODE_PORT
  delete env.INFINITE_CODE_MCP_PORT
  delete env.INFINITE_CODE_DATA_DIR
  delete env.INFINITE_CODE_WORKSPACE
  return Object.assign(env, extra)
}

// Windows TerminateProcess does not run JS signal handlers. Exercise the real shutdown handler
// over a private IPC channel there, retaining native SIGTERM delivery on POSIX.
export function spawnTestKernel(args, options) {
  if (process.platform !== 'win32') return spawn(process.execPath, args, options)
  const hook = "process.once('message', msg => { if (msg === 'stop') process.emit('SIGTERM') })"
  return spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), ...args], {
    ...options, stdio: [...options.stdio, 'ipc'],
  })
}

export function stopTestKernel(child) {
  if (process.platform === 'win32') child.send('stop')
  else child.kill('SIGTERM')
}

// The gh client invokes a native executable with fixed arguments. Preload a small Node fixture
// in that process so no shell, chmod or logged-in GitHub CLI is needed.
export function fakeGhEnv(dir, name, script) {
  const file = join(dir, name + '.cjs')
  writeFileSync(file, script)
  return { INFINITE_CODE_GH_BIN: process.execPath, NODE_OPTIONS: '--require="' + file.replaceAll('\\', '/') + '"' }
}

export function stubCli(dir, name, marker = '') {
  mkdirSync(dir, { recursive: true })
  const windows = process.platform === 'win32'
  const file = join(dir, name + (windows ? '.cmd' : ''))
  const arg = '"' + marker + '"'
  const record = marker ? (windows ? '@type nul > ' : 'touch ') + arg + '\n' : ''
  writeFileSync(file, windows ? record + '@exit /b 0\r\n' : '#!/bin/sh\n' + record + 'exit 0\n', { mode: 0o755 })
  return file
}
