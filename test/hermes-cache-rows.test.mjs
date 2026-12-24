// @tier integration @area engine
// #131 The ordinary-row helper against the installed Hermes itself, when there is one: Hermes' own credential
// identity and _disk_serve_tier decide. A temporary profile and home stand in for this machine's, so none
// of its credentials take part. CI without Hermes runs the same helper through test/helpers/fake-hermes-runtime.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const helper = fileURLToPath(new URL('../src/harness/hermes-cache-rows.py', import.meta.url))

test('#131 the installed Hermes judges ordinary rows: identity, 60 s fallback, 1 h fresh, 7 d stale', async t => {
  const bin = process.env.INFINITE_CODE_HERMES_BIN || 'hermes'
  const lookup = spawnSync(bin, ['--print-runtime-command', '--module', 'hermes_yaml'], { timeout: 5000, encoding: 'utf8' })
  if (lookup.error?.code === 'ENOENT' && !process.env.INFINITE_CODE_HERMES_BIN) return t.skip('Hermes not installed')
  assert.equal(lookup.status, 0, 'Hermes runtime lookup failed')
  const [python, , , bootstrap] = JSON.parse(lookup.stdout)
  // Hermes prepares its dependencies per installation root, so take the import path its own bootstrap
  // selects for this installation. Bootstrapping inside an empty home would provision a new one.
  const { HERMES_HOME: _, ...installed } = process.env
  const paths = spawnSync(python, ['-I', '-B', '-c', bootstrap + '\nimport json, sys; print(json.dumps(sys.path))'],
    { env: installed, timeout: 15_000, encoding: 'utf8' })
  assert.equal(paths.status, 0, 'Hermes bootstrap failed')
  const dir = makeTempRoot('ic-hermes-rows-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = (code, input = '') => {
    const out = spawnSync(python, ['-I', '-B', '-c', `import json, sys\nsys.path[:0] = json.loads(sys.argv.pop(1))\n${code}`, paths.stdout.trim(), helper], {
      env: { PATH: process.env.PATH, HOME: dir, HERMES_HOME: dir }, input, timeout: 15_000, encoding: 'utf8',
    })
    assert.equal(out.status, 0, 'Hermes helper failed')
    return JSON.parse(out.stdout)
  }
  const slugs = ['deepseek', 'zai', 'ollama', 'gemini']
  // The identities this profile has for each provider, as Hermes keys their rows.
  const fp = run(`from hermes_cli import models\nprint(json.dumps({s: models._credential_fingerprint(s) for s in ${JSON.stringify(slugs)}}))`)
  const at = 1_000_000
  const rows = {
    deepseek: { fp: fp.deepseek, at, models: ['d'] },
    zai: { fp: fp.zai, at, models: ['z'], fallback: true },
    ollama: { fp: fp.ollama, at, models: ['o'] },
    gemini: { fp: fp.gemini.replace(/./g, c => c === '0' ? '1' : '0'), at, models: ['g'] },
    // Hermes normalizes this key to deepseek and reads the row under that key only.
    DeepSeek: { fp: fp.deepseek, at, models: ['D'] },
  }
  const judge = seconds => Object.fromEntries(run("import runpy\nrunpy.run_path(sys.argv[1], run_name='__main__')", JSON.stringify({ now: seconds, rows })))
  const day = 24 * 3600
  assert.deepEqual(judge(at + 59), { deepseek: ['d'], zai: ['z'], ollama: ['o'] })
  assert.deepEqual(judge(at + 60), { deepseek: ['d'], ollama: ['o'] })
  assert.deepEqual(judge(at + 7 * day - 1), { deepseek: ['d'], ollama: ['o'] })
  assert.deepEqual(judge(at + 7 * day), {})
  // Reading writes no cache, configuration or credential of the profile.
  for (const file of ['provider_models_cache.json', 'config.yaml', '.env', 'auth.json']) assert.equal(existsSync(join(dir, file)), false, file)
})
