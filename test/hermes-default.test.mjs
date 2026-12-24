// @tier integration @area engine
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { normalizeModelTarget } from '../src/harness/acp/adapter.mjs'
import { createHarnessDiscoveryService } from '../src/harness/model-discovery.mjs'
import { hermesDefault } from '../src/harness/hermes-default.mjs'
import { fileURLToPath } from 'node:url'
import { fakeHermes, NO_PYTHON, ordinaryRow } from './helpers/fake-hermes-runtime.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

// Run the complete corpus in one Hermes process. CI without Hermes still
// exercises the process boundary in harness-discovery.test.mjs.
const cases = [
  ['model: alpha', 'alpha'],
  ['model: {provider: auto, default: vendor/alpha}', 'vendor/alpha'],
  ['model: {provider: auto, default: vendor/alpha:free}', 'vendor/alpha:free'],
  ['model: {default: false, name: alpha, provider: off}\nprovider: outer', 'outer:alpha'],
  ['model: {name: "false", provider: "false"}', 'false:false'],
  ['model: {name: alpha, provider: custom:example}', 'custom:example:alpha'],
  ['model: alpha\nmodel: beta', null],
  ['model: alpha\nother: "<<"', 'alpha'],
  ['model:\n\n  # comment\n  name: gamma\n  model: beta\n  default: alpha', 'alpha'],
  ['model: {name: gamma, model: beta, provider: auto}\nprovider: outer', 'beta'],
  ['provider: outer\nmodel: {name: alpha, provider: inner}', 'inner:alpha'],
  ['provider: outer\nmodel: {provider: null, default: alpha}', 'outer:alpha'],
  ['provider: outer\nmodel: alpha', 'outer:alpha'],
  ['model: {default: "false", provider: "off"}', 'off:false'],
  ['model: {default: off, name: alpha, provider: false}', 'False:alpha'],
  ['model: {default: null, model: beta, provider: yes}', 'True:beta'],
  ['model: {default: yes, name: alpha}', null],
  ['model: null', null], ['model: false', null], ['model: "off"', 'off'],
  ['\uFEFF"model":\n  \'default\': alpha\n\'agent\'\'s settings\': ok', 'alpha'],
  ['model\u3000: beta\nmodel:\n  default\u00a0: beta\n  name: alpha', 'alpha'],
  ['model:\talpha', 'alpha'], ['model: alpha\u0085provider: outer', 'outer:alpha'],
  ['model: alpha\nitems:\n- vendor/model: has spaces\n- - |\n    model: beta\n"agent\'s settings": ok\nagent\'s label: fine # : |', 'alpha'],
  ['note: >\n  model: beta\n  ---\nmodel: alpha', 'alpha'],
  ['"yes": a\nyes: b\n"1": a\n1.5: b\nmodel: alpha', 'alpha'],
  ['9007199254740992: a\n9007199254740993: b\nmodel: alpha', 'alpha'],
  ...['on: a\nyes: b', '1.5: a\n1.50: b', '1: a\n1.0: b', '1:00: a\n60: b',
    '9007199254740993: a\n+9007199254740993: b',
    'x: 1\nx: 2', 'x: "bad', 'x: [bad', 'x: {bad', '\tbad: 1', 'x: *unknown', 'x: !unknown data',
  ].map(prefix => [prefix + '\nmodel: alpha', null]),
  // Explicit exclusions also apply when Hermes would normalize to a usable ID.
  ...['model:\n  default:\n  - id: beta\n  name: alpha',
    'model:\n  provider:\n  - name: vendor\n  default: alpha',
    'model: {default: {model: beta}, name: alpha}', 'model: {model: [], name: alpha}',
    'model: {name: [beta]}', 'model: [beta]', 'provider: {}\nmodel: alpha',
    'x: &v value\nmodel: alpha', 'x: &v value\nz: *v\nmodel: alpha',
    '<<: {x: value}\nmodel: alpha', 'x: !!str value\nmodel: alpha',
    '? x\n: value\nmodel: alpha', '---\nmodel: alpha', 'model: alpha\n...',
  ].map(input => [input, null, true]),
]

test('Hermes YAML 1.1 and normalized default agree with local extraction', async t => {
  const bin = process.env.INFINITE_CODE_HERMES_BIN || 'hermes'
  const runtime = spawnSync(bin, ['--print-runtime-command', '--module', 'hermes_yaml'], { timeout: 5000 })
  if (runtime.error?.code === 'ENOENT' && !process.env.INFINITE_CODE_HERMES_BIN) return t.skip('Hermes not installed')
  assert.equal(runtime.status, 0, 'Hermes runtime lookup failed')
  const [python, isolated, flag, bootstrap] = JSON.parse(runtime.stdout)
  const helper = fileURLToPath(new URL('../src/harness/hermes-default.py', import.meta.url))
  const result = spawnSync(python, [isolated, '-B', flag, bootstrap + `
import json, runpy, sys
from hermes_yaml import YAMLError, safe_load
from hermes_cli.config_model_section import _normalize_root_model_keys
extract = runpy.run_path(sys.argv[1])['extract']
for index, (text, expected, *excluded) in enumerate(json.load(sys.stdin)):
    try:
        section = _normalize_root_model_keys(safe_load(text)).get('model')
        model = section.get('default') if isinstance(section, dict) else section
        provider = section.get('provider') if isinstance(section, dict) else None
        ref = (f'{provider}:' if provider and provider != 'auto' else '') + model if isinstance(model, str) else None
    except YAMLError:
        ref = None
    try:
        pair = extract(text.lstrip('\\ufeff'))
        actual = (('' if pair[0] == 'auto' else pair[0] + ':') + pair[1]) if pair else None
    except YAMLError:
        actual = None
    if actual != expected or (not excluded and actual != ref):
        print(index)
`, helper], { input: JSON.stringify(cases), timeout: 12000, encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.equal(result.stdout.trim(), '', 'mismatching case indices: ' + result.stdout.trim())
  const parse = text => hermesDefault(bin, Buffer.from(text), { env: process.env, timeoutMs: 12000, budgetMs: 12000 })
  assert.deepEqual(await parse('\uFEFFprovider: outer\nmodel: {name: alpha}'), ['outer', 'alpha'])
  assert.equal(await parse('model: {default: https://example.com/private}'), undefined)
  t.diagnostic(`${cases.length} cases`)
})

test('cache miss uses selected profile snapshot, never ACP, and degrades on timeout', {
  skip: NO_PYTHON,
}, async t => {
  const dir = makeTempRoot('ic-default-model-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const profile = join(dir, 'profiles', 'team')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(dir, 'active_profile'), 'team')
  writeFileSync(join(dir, 'config.yaml'), 'model: wrong')
  writeFileSync(join(profile, 'config.yaml'), 'model: alpha\n')
  // `runtime` marks a run of the default-model parser.
  const bin = fakeHermes(dir, {
    arms: '  config) test "$2" = get && printf null ;;',
    defaultReply: `test -z "$HANG" || exec /bin/sleep 5
    /usr/bin/touch "$ROOT/runtime"
    read -r line
    case "$line" in
      'model: alpha') printf '["example","alpha"]' ;;
      'model: {provider: auto, default: vendor/alpha}') printf '["auto","vendor/alpha"]' ;;
      'model: {provider: auto, default: vendor/alpha:free}') printf '["auto","vendor/alpha:free"]' ;;
    esac`,
    unexpected: '/usr/bin/touch "$ROOT/unexpected"; exit 1',
  })
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: bin, ROOT: dir }
  const manifest = createHarnessRegistry().get('hermes-acp')
  const open = () => createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, home: dir, env })
  const svc = open()
  t.after(() => svc.dispose())
  const probe = () => svc.refreshOne(manifest.id, { force: true })
  const result = await probe()
  assert.equal(result.state, 'unknown')
  assert.deepEqual(result.models.map(m => [m.id, m.isDefault]), [['example:alpha', true]])
  // #132: the catalog entry itself (id + provider field) is what confirms its provider.
  const select = m => normalizeModelTarget({ provider: m.provider, model: m.id }, { choices: [m] })
  assert.deepEqual(select(result.models[0]), { provider: 'example', model: 'alpha', displayId: 'example:alpha' })
  for (const id of ['vendor/alpha', 'vendor/alpha:free']) {
    await t.test(`auto preserves ${id} through refresh, merge and restart`, async () => {
      writeFileSync(join(profile, 'config.yaml'), `model: {provider: auto, default: ${id}}\n`)
      const check = models => {
        assert.equal(models.length, 1)
        assert.equal(models[0].id, id)
        assert.equal(models[0].isDefault, true)
        assert.ok(!models[0].provider, `unexpected provider ${models[0].provider}`)
        assert.deepEqual(select(models[0]), { provider: '', model: id, displayId: id })
      }
      check((await probe()).models)
      svc.recordExternalModels(manifest.id, 'hermes', [{ id, reasoningEfforts: ['high'] }])
      check(svc.getCachedModels())
      const restored = open()
      try { check(restored.getCachedModels()) } finally { restored.dispose() }
    })
  }
  rmSync(join(dir, 'runtime'))
  // #131 Like build_model_state, the current model is read even when rows Hermes would serve list
  // models: restored when no row lists it, kept once with its default mark when one does.
  writeFileSync(join(profile, 'config.yaml'), 'model: alpha\n')
  const rows = models => writeFileSync(join(profile, 'provider_models_cache.json'), JSON.stringify({
    example: ordinaryRow('example', models), auto: ordinaryRow('auto', ['vendor/beta']),
  }))
  const listed = async () => (await probe()).models.map(m => [m.id, m.provider, Boolean(m.isDefault)])
  rows(['beta'])
  assert.deepEqual(await listed(), [['example:alpha', 'example', true], ['vendor/beta', 'vendor', false], ['example:beta', 'example', false]])
  assert.equal(existsSync(join(dir, 'runtime')), true)
  rows(['alpha', 'beta'])
  assert.deepEqual(await listed(), [['example:alpha', 'example', true], ['vendor/beta', 'vendor', false], ['example:beta', 'example', false]])
  assert.equal(await hermesDefault(bin, Buffer.from('model: alpha\n'), { env: { ...env, HANG: '1' }, timeoutMs: 80 }), undefined)
  assert.equal(existsSync(join(dir, 'unexpected')), false)
})
