// @tier integration @area ops
// #93: CLI output read through a pipe must be complete, whatever its size.
//
// Root cause (evidence/k93/root-cause.md): main.mjs wrote the JSON and then called process.exit() at once. On macOS
// a stdout pipe is async; process.exit() dropped what libuv still held. The cut sat at a fixed offset: 8192 bytes on
// Node 22.13.0 (libuv 1.49.2), 65536 bytes on Node 22.23.2 (libuv 1.51.0). Each case here compares the bytes
// received through a pipe with the bytes the same command writes to a regular file (synchronous, never cut), so a
// regression shows up as a byte-count mismatch on every Node version, not only on the engines floor.
//
// This file deliberately imports nothing from src/cli/: it must also run against the pre-fix tree (see
// evidence/k93/long-output.txt, where it is red on the old main.mjs).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs'
import { stubCli } from './helpers/spawn-env.mjs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MAIN = join(REPO_ROOT, 'main.mjs')
const OLD_CUT_POINTS = [7834, 8192, 65536] // offset seen in the card, 22.13 cut, 22.23 cut

function sandbox() {
  const root = makeTempRoot('ic-k93-')
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(root, 'empty-hermes'), { recursive: true })
  const hermes = stubCli(bin, 'hermes')
  stubCli(bin, 'npx')
  const env = {
    ...process.env,
    INFINITE_CODE_HOME: join(root, 'home'),
    HERMES_HOME: join(root, 'empty-hermes'),
    INFINITE_CODE_HERMES_BIN: hermes,
    PATH: `${bin}${delimiter}${process.env.PATH || ''}`,
  }
  return { root, env, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** Ground truth: stdout to a regular file (fs writes are synchronous, process.exit cannot cut them). */
function runToFile(args, { env, root, input }) {
  const out = join(root, `stdout-${Math.random().toString(36).slice(2)}.bin`)
  const fd = openSync(out, 'w')
  const r = spawnSync(process.execPath, [MAIN, ...args], { env, input, stdio: [input === undefined ? 'ignore' : 'pipe', fd, 'pipe'] })
  closeSync(fd)
  return { status: r.status, stdout: readFileSync(out), stderr: String(r.stderr || '') }
}

/** What the tests and every caller see: stdout through a pipe, collected until 'close'. */
function runToPipe(args, { env, input }) {
  return new Promise(res => {
    const child = spawn(process.execPath, [MAIN, ...args], { env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    const out = []
    let stderr = ''
    child.stdout.on('data', c => out.push(c))
    child.stderr.on('data', c => { stderr += c })
    if (input !== undefined) child.stdin.end(input)
    child.on('close', status => res({ status, stdout: Buffer.concat(out), stderr }))
  })
}

/** A dataDir whose get-state is far beyond every old cut point (≈ 60 topics × 2 KB brief goals). */
function seedLargeState(dataDir, env) {
  // First open through the real kernel so the schema is the current one, then bulk-insert with plain SQL.
  const init = spawnSync(process.execPath, [MAIN, '--data-dir', dataDir, '--workspace', join(dataDir, '..', 'ws'), '--no-engine', '--rpc', 'get-state'], { env, stdio: 'ignore' })
  assert.equal(init.status, 0, 'seeding: first --rpc get-state must succeed')
  const db = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
  const ins = db.prepare(`INSERT INTO topics (id, title, project_id, chief_agent_id, session_id, active_config_id, autopilot, brief_json,
    waiting_json, running, active_run_id, last_message_at, archived, created_at, updated_at)
    VALUES (?, ?, '', 'agent-chief', '', '', 0, ?, NULL, 0, '', 0, 0, ?, ?)`)
  for (let i = 0; i < 60; i++) {
    const goal = `k93-topic-${i}-` + '长输出回归'.repeat(380) + `-end-${i}`
    ins.run(`topic-k93-${i}`, `k93 长输出 ${i}`, JSON.stringify({ goal }), 1_700_000_000_000 + i, 1_700_000_000_000 + i)
  }
  db.close()
}

test('#93 --no-engine --rpc get-state through a pipe: output far beyond 7834/8192/65536 bytes arrives whole', async () => {
  const sb = sandbox()
  try {
    const dataDir = join(sb.root, 'data')
    seedLargeState(dataDir, sb.env)
    const args = ['--data-dir', dataDir, '--workspace', join(sb.root, 'ws'), '--no-engine', '--rpc', 'get-state']
    const file = runToFile(args, sb)
    assert.equal(file.status, 0, file.stderr)
    assert.ok(file.stdout.length > 4 * 65536, `seed must produce a large state, got ${file.stdout.length} bytes`)
    const pipe = await runToPipe(args, sb)
    assert.equal(pipe.status, 0, pipe.stderr)
    assert.equal(pipe.stdout.length, file.stdout.length,
      `pipe got ${pipe.stdout.length} of ${file.stdout.length} bytes (old cut points: ${OLD_CUT_POINTS.join('/')})`)
    const state = JSON.parse(pipe.stdout.toString('utf8'))
    const seeded = state.topics.filter(t => String(t.id).startsWith('topic-k93-'))
    assert.equal(seeded.length, 60)
    assert.ok(seeded.every(t => /-end-\d+$/.test(t.brief?.goal || '')), 'every seeded brief must arrive with its tail')
  } finally {
    sb.cleanup()
  }
})

test('#93 --doctor --json through a pipe: valid env exits 0, invalid env still exits 1, both with the full report', async () => {
  const sb = sandbox()
  try {
    const ok = ['--doctor', '--json', '--data-dir', join(sb.root, 'fresh-data'), '--workspace', join(sb.root, 'fresh-ws')]
    const bad = ['--doctor', '--json', '--data-dir', join(sb.root, 'fresh-data'), '--harness', 'nonexistent-harness']
    for (const [args, wantExit, wantOk] of [[ok, 0, true], [bad, 1, false]]) {
      const file = runToFile(args, sb)
      const pipe = await runToPipe(args, sb)
      assert.equal(file.status, wantExit)
      assert.equal(pipe.status, wantExit, 'waiting for the flush must not turn a failing doctor into a pass')
      assert.ok(file.stdout.length > 8192, `doctor report is ${file.stdout.length} bytes, above the 22.13 cut`)
      assert.equal(pipe.stdout.length, file.stdout.length, `pipe got ${pipe.stdout.length} of ${file.stdout.length} bytes`)
      const report = JSON.parse(pipe.stdout.toString('utf8'))
      assert.equal(report.ok, wantOk)
      assert.equal(report.exitCode, wantExit)
    }
  } finally {
    sb.cleanup()
  }
})

test('#93 other CLI paths keep their exit codes and output under a pipe (--init / --set-password / --disable-auth / --rpc failure)', async () => {
  const sb = sandbox()
  try {
    const dataDir = join(sb.root, 'auth-data')
    const cases = [
      // [name, argsFor(tag), opts, expected exit]
      ['init-json', tag => ['--init', '--json', '--home', join(sb.root, `init-${tag}`)], {}, 0],
      ['init-human', tag => ['--init', '--home', join(sb.root, `init-h-${tag}`)], {}, 0],
      ['set-password stdin', () => ['--set-password', '--username', 'k93', '--data-dir', dataDir], { input: 'k93-pass-word\n' }, 0],
      ['set-password argv refused', () => ['--set-password', 'inline-secret', '--data-dir', dataDir], {}, 2],
      ['disable-auth', () => ['--disable-auth', '--data-dir', dataDir], {}, 0],
      ['rpc unknown fails', () => ['--data-dir', join(sb.root, 'rpc-data'), '--workspace', join(sb.root, 'ws'), '--no-engine', '--rpc', 'no-such-rpc-k93'], {}, 1],
    ]
    for (const [name, argsFor, opts, want] of cases) {
      const file = runToFile(argsFor('file'), { ...sb, ...opts })
      const pipe = await runToPipe(argsFor('pipe'), { ...sb, ...opts })
      assert.equal(file.status, want, `${name} (file): ${file.stderr}`)
      assert.equal(pipe.status, want, `${name} (pipe): ${pipe.stderr}`)
      // init output embeds its own home dir and a timestamp; normalise those two, everything else must match byte for byte
      const norm = b => b.toString('utf8')
        .replace(/init-(h-)?(file|pipe)/g, 'init-$1X')
        .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, '<ts>')
      assert.equal(norm(pipe.stdout), norm(file.stdout), `${name}: stdout differs between pipe and file`)
      if (name === 'init-json') assert.equal(JSON.parse(pipe.stdout.toString('utf8')).exitCode, 0)
    }
  } finally {
    sb.cleanup()
  }
})
