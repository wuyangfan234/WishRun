// @tier integration @area engine runtime
// #436 What the shell and the machine of the developer must not bring into a test: the CLI that a Claude Code or Codex
// session exports, and the engines installed on the host.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { createHarnessDiscoveryService } from '../src/harness/model-discovery.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { CLI_OVERRIDES, cleanKernelEnv, dropCliOverrides } from './helpers/spawn-env.mjs'
import { stubEngines } from './helpers/stub-engines.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const registry = createHarnessRegistry({ log: {} })

test('#436 cleanKernelEnv drops the CLI of the surrounding session, a value passed on purpose stays', t => {
  const before = Object.fromEntries(CLI_OVERRIDES.map(name => [name, process.env[name]]))
  t.after(() => {
    dropCliOverrides()
    for (const [name, value] of Object.entries(before)) if (value !== undefined) process.env[name] = value
  })
  for (const name of CLI_OVERRIDES) process.env[name] = '/session/cli'

  const env = cleanKernelEnv({ HOME: '/home' })
  for (const name of CLI_OVERRIDES) {
    assert.equal(name in env, false, name)
    assert.equal(process.env[name], '/session/cli', 'the environment of the test itself is left alone')
    assert.equal(cleanKernelEnv({ [name]: '/chosen/cli' })[name], '/chosen/cli')
  }
  assert.equal(env.PATH, process.env.PATH)
  assert.equal(env.HOME, '/home')
})

test('#436 every variable that hands a CLI to an engine is on the list', () => {
  const companions = registry.list().map(manifest => manifest._meta['infinite-code'].follow?.companion?.env).filter(Boolean)
  assert.deepEqual([...CLI_OVERRIDES].sort(), companions.sort())
})

test('#436 with stubEngines as PATH the model discovery of a kernel starts no engine of this machine', { timeout: 60_000 }, async t => {
  const { root, defer } = tempDir(t, 'ic-k436-engines-')
  const bin = stubEngines(join(root, 'bin'))
  // What a kernel does by itself three seconds after its start.
  const service = createHarnessDiscoveryService({
    registry, workspaceDir: root, home: root, env: { HOME: root, PATH: bin }, log: { info() {}, warn() {} }, watchIntervalMs: 0,
  })
  defer(() => service.dispose())
  const loop = setInterval(() => {}, 1000) // a kernel listens, here nothing else waits for the timers of a probe
  defer(() => clearInterval(loop))
  const probed = await service.refreshAll()
  // Without its stand-in an engine is missing here, or found where the host has it.
  assert.deepEqual(probed.map(({ id }) => id).sort(), registry.list().map(({ id }) => id).sort())
  for (const { id, entry } of probed) assert.equal(dirname(entry.binaryPath), bin, id)
})
