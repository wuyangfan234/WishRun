// @tier integration @area ops
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_DELAY_SECONDS,
  DEFAULT_SERVICE_LABEL,
  MIN_DELAY_SECONDS,
  SAFE_SYSTEM_PATH,
  buildRestartPlan,
  buildSafeEnv,
  parseArgs,
  runCli,
  scheduleDelayedRestart,
  validateDelay,
} from '../scripts/kernel-restart-delayed.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/kernel-restart-delayed.mjs', import.meta.url))

test('parseArgs: defaults to 45s and supports custom valid delays', () => {
  assert.equal(DEFAULT_DELAY_SECONDS, 45)
  assert.equal(MIN_DELAY_SECONDS, 30)
  assert.equal(DEFAULT_SERVICE_LABEL, 'ai.infinite-code.kernel')

  assert.deepEqual(parseArgs([]), {
    ok: true,
    help: false,
    delaySeconds: 45,
    dryRun: false,
  })
  assert.deepEqual(parseArgs(['--dry-run']), {
    ok: true,
    help: false,
    delaySeconds: 45,
    dryRun: true,
  })
  assert.deepEqual(parseArgs(['--delay', '30']), {
    ok: true,
    help: false,
    delaySeconds: 30,
    dryRun: false,
  })
  assert.deepEqual(parseArgs(['--delay=60', '--dry-run']), {
    ok: true,
    help: false,
    delaySeconds: 60,
    dryRun: true,
  })
  assert.deepEqual(parseArgs(['--help']), { ok: true, help: true })
  assert.deepEqual(parseArgs(['-h']), { ok: true, help: true })
})

test('parseArgs & validateDelay: rejects <30, non-numeric, non-integer, missing value, and unknown arguments', () => {
  for (const raw of ['29', '0', '-1', '-30', 29, 0, -5]) {
    const res = validateDelay(raw)
    assert.equal(res.ok, false, `expected ${raw} to be rejected`)
    assert.match(res.error, /30/)
  }

  for (const raw of ['abc', '45s', 'NaN', 'Infinity', '0x30', '1e2', '45; echo x', ' 45 ', '', '   ', '35.5', '29.9', 35.5, Number.NaN, Number.POSITIVE_INFINITY, '9007199254740991', 9007199254740991]) {
    const res = validateDelay(raw)
    assert.equal(res.ok, false, `expected ${String(raw)} to be rejected`)
    assert.ok(res.error.length > 0)
  }

  const badArgvs = [
    ['--delay', '29'],
    ['--delay', '0'],
    ['--delay', '-10'],
    ['--delay=-10'],
    ['--delay', '10', '--delay', '45'],
    ['--delay', 'abc'],
    ['--delay=abc'],
    ['--delay', '35.5'],
    ['--delay='],
    ['--delay'],
    ['--delay', '--dry-run'],
    ['--delay', '--help'],
    ['--unknown'],
    ['-x'],
    ['45'],
    ['--label', 'ai.infinite-code.kernel'],
  ]
  for (const argv of badArgvs) {
    const res = parseArgs(argv)
    assert.equal(res.ok, false, `expected argv ${JSON.stringify(argv)} to fail`)
    assert.ok(res.error && res.error.length > 0, `expected reason for ${JSON.stringify(argv)}`)
  }
})

test('buildRestartPlan & buildSafeEnv: constructs exact /bin/sh launchctl command and strips secret env vars', () => {
  const fixedNow = Date.UTC(2026, 11, 18, 7, 10, 0) // 2026-12-18 15:10:00 +08:00
  const plan = buildRestartPlan(45, { now: fixedNow })
  assert.equal(plan.delaySeconds, 45)
  assert.equal(plan.shell, '/bin/sh')
  assert.equal(plan.shellCommand, 'sleep 45; launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"')
  assert.deepEqual(plan.args, ['-c', plan.shellCommand])
  assert.equal(plan.displayCommand, `/bin/sh -c '${plan.shellCommand}'`)
  assert.equal(plan.scheduledAtMs, fixedNow)
  assert.equal(plan.expectedRestartAtMs, fixedNow + 45_000)
  assert.equal(plan.scheduledAtIso, '2026-12-18T15:10:00+08:00')
  assert.equal(plan.expectedRestartAtIso, '2026-12-18T15:10:45+08:00')

  const custom = buildRestartPlan(60, { now: fixedNow })
  assert.equal(custom.shellCommand, 'sleep 60; launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"')

  assert.throws(() => buildRestartPlan(20), /30/)
  assert.throws(() => buildRestartPlan('45; uname'), /数字|整数/)
  assert.throws(() => buildRestartPlan(45, { label: 'bad;label' }))

  const safeEnv = buildSafeEnv({
    PATH: '/tmp/untrusted',
    HOME: '/Users/example',
    USER: 'example',
    LANG: 'en_US.UTF-8',
    INFINITE_CODE_MCP_TOKEN: 'mcp-token-placeholder',
    OPENAI_API_KEY: 'placeholder-api-key-value',
    ANTHROPIC_API_KEY: 'placeholder-anthropic-key',
    GITHUB_TOKEN: 'placeholder-gh-token',
    IC_PASSWORD: 'placeholder-password',
  })
  assert.equal(safeEnv.PATH, SAFE_SYSTEM_PATH)
  assert.equal(safeEnv.HOME, '/Users/example')
  assert.equal(safeEnv.USER, 'example')
  assert.equal(safeEnv.LANG, 'en_US.UTF-8')
  assert.equal('INFINITE_CODE_MCP_TOKEN' in safeEnv, false)
  assert.equal('OPENAI_API_KEY' in safeEnv, false)
  assert.equal('ANTHROPIC_API_KEY' in safeEnv, false)
  assert.equal('GITHUB_TOKEN' in safeEnv, false)
  assert.equal('IC_PASSWORD' in safeEnv, false)
})

test('runCli --dry-run: never spawns on any platform and prints delay, scheduled time, and command', () => {
  const fixedNow = Date.UTC(2026, 11, 18, 7, 15, 0)
  for (const platform of ['darwin', 'linux', 'win32']) {
    let spawned = 0
    const res = runCli(['--delay', '50', '--dry-run'], {
      platform,
      now: fixedNow,
      spawnFn: () => {
        spawned += 1
        throw new Error('must not spawn in dry-run')
      },
    })
    assert.equal(res.exitCode, 0, `${platform}: ${res.stderr}`)
    assert.equal(spawned, 0, `${platform}: dry-run must not call spawn`)
    assert.match(res.stdout, /dry-run/i)
    assert.match(res.stdout, /50/)
    assert.match(res.stdout, /2026-12-18T15:15:00\+08:00/)
    assert.match(res.stdout, /2026-12-18T15:15:50\+08:00/)
    assert.ok(res.stdout.includes('sleep 50; launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"'))
    assert.equal(res.stderr, '')
  }
})

test('scheduleDelayedRestart & runCli: refuses real scheduling on non-darwin platforms without spawning', () => {
  for (const platform of ['linux', 'win32']) {
    let spawned = 0
    const res = runCli(['--delay', '45'], {
      platform,
      spawnFn: () => {
        spawned += 1
        throw new Error('must not spawn on non-darwin')
      },
    })
    assert.notEqual(res.exitCode, 0)
    assert.equal(spawned, 0)
    assert.match(res.stderr, /macOS|darwin/i)
    assert.match(res.stderr, new RegExp(platform))
  }
})

test('scheduleDelayedRestart & runCli: spawns detached/ignore/unref on darwin with sanitized env and never leaks secrets', () => {
  const calls = []
  let unrefCount = 0
  const fixedNow = Date.UTC(2026, 11, 18, 7, 20, 0)
  const fakeEnv = {
    HOME: '/Users/example',
    INFINITE_CODE_MCP_TOKEN: 'secret-mcp-token-do-not-leak',
    OPENAI_API_KEY: 'secret-openai-key-do-not-leak',
  }
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    return {
      pid: 43210,
      on() {},
      unref() {
        unrefCount += 1
      },
    }
  }

  const res = runCli(['--delay', '45'], {
    platform: 'darwin',
    now: fixedNow,
    env: fakeEnv,
    spawnFn: fakeSpawn,
  })
  assert.equal(res.exitCode, 0, res.stderr)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, '/bin/sh')
  assert.deepEqual(calls[0].args, ['-c', 'sleep 45; launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"'])
  assert.equal(calls[0].opts.detached, true)
  assert.equal(calls[0].opts.stdio, 'ignore')
  assert.equal(calls[0].opts.env.PATH, SAFE_SYSTEM_PATH)
  assert.equal('INFINITE_CODE_MCP_TOKEN' in calls[0].opts.env, false)
  assert.equal('OPENAI_API_KEY' in calls[0].opts.env, false)
  assert.equal(unrefCount, 1)
  assert.match(res.stdout, /43210/)
  assert.match(res.stdout, /2026-12-18T15:20:00\+08:00/)
  assert.match(res.stdout, /2026-12-18T15:20:45\+08:00/)
  assert.equal(res.stdout.includes('secret-mcp-token-do-not-leak'), false)
  assert.equal(res.stdout.includes('secret-openai-key-do-not-leak'), false)
  assert.equal(res.stderr, '')

  const failedSpawn = scheduleDelayedRestart({
    delaySeconds: 45,
    dryRun: false,
    platform: 'darwin',
    spawnFn: () => ({ pid: undefined, on() {}, unref() {} }),
  })
  assert.equal(failedSpawn.ok, false)
  assert.notEqual(failedSpawn.exitCode, 0)

  const threwSpawn = scheduleDelayedRestart({
    delaySeconds: 45,
    dryRun: false,
    platform: 'darwin',
    spawnFn: () => { throw new Error('EACCES') },
  })
  assert.equal(threwSpawn.ok, false)
  assert.notEqual(threwSpawn.exitCode, 0)
  assert.match(threwSpawn.error, /EACCES/)
})

test('CLI subprocess: --help, --dry-run default/custom, and invalid arguments behave as specified', () => {
  const env = {
    ...process.env,
    INFINITE_CODE_MCP_TOKEN: 'dummy-mcp-token-must-not-appear',
  }
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env })

  // Help
  for (const flag of ['--help', '-h']) {
    const r = run(flag)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /kernel-restart-delayed\.mjs/)
    assert.match(r.stdout, /--delay/)
    assert.match(r.stdout, /--dry-run/)
    assert.match(r.stdout, /45/)
    assert.match(r.stdout, /30/)
  }

  // Default 45s --dry-run
  const dryDefault = run('--dry-run')
  assert.equal(dryDefault.status, 0, dryDefault.stderr)
  assert.match(dryDefault.stdout, /dry-run/i)
  assert.ok(dryDefault.stdout.includes('sleep 45; launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"'))
  assert.equal(dryDefault.stdout.includes('dummy-mcp-token-must-not-appear'), false)
  assert.equal(dryDefault.stderr, '')

  // Custom delay --dry-run
  const dryCustom = run('--delay', '60', '--dry-run')
  assert.equal(dryCustom.status, 0, dryCustom.stderr)
  assert.ok(dryCustom.stdout.includes('sleep 60; launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"'))

  const dryMin = run('--delay=30', '--dry-run')
  assert.equal(dryMin.status, 0, dryMin.stderr)
  assert.ok(dryMin.stdout.includes('sleep 30; launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"'))

  // Invalid inputs must fail with non-zero exit and explicit reason
  const invalidCases = [
    ['--delay', '29', '--dry-run'],
    ['--delay', '0', '--dry-run'],
    ['--delay', '-5', '--dry-run'],
    ['--delay', 'abc', '--dry-run'],
    ['--delay', '35.5', '--dry-run'],
    ['--delay'],
    ['--unknown-flag'],
    ['45'],
  ]
  for (const args of invalidCases) {
    const r = run(...args)
    assert.notEqual(r.status, 0, `expected failure for ${JSON.stringify(args)}`)
    assert.ok(r.stderr.trim().length > 0, `expected error output for ${JSON.stringify(args)}`)
  }

  // On non-darwin CI (e.g. ubuntu-latest), real mode without --dry-run must exit non-0 cleanly
  if (process.platform !== 'darwin') {
    const nonDarwin = run('--delay', '45')
    assert.notEqual(nonDarwin.status, 0)
    assert.match(nonDarwin.stderr, /macOS|darwin/i)
  }
})
