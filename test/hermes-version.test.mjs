// @tier integration @area engine
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { harnessVersionLabel } from '../frontend/src/lib/harness-matrix.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const manifest = createHarnessRegistry().get('hermes-acp')

test('#129 #347 get-state shows the installed version as last seen, refresh and launcher replacement reread it without ACP', async t => {
  const dir = makeTempRoot('ic-version-')
  const old = process.env.INFINITE_CODE_HERMES_BIN
  const marker = join(dir, 'executed')
  const wrapper = join(dir, 'hermes')
  const tree = join(dir, 'hermes-agent')
  const bin = join(tree, '.hermes', 'bin')
  const stamp = join(tree, 'install-stamp.json')
  fs.mkdirSync(bin, { recursive: true })
  const target = join(bin, 'hermes')
  fs.writeFileSync(target, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 })
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${target}" "$@"\n`, { mode: 0o755 })
  fs.writeFileSync(stamp, JSON.stringify({ displayVersion: '1.0.4' }))
  process.env.INFINITE_CODE_HERMES_BIN = wrapper
  let reads = 0
  const open = fs.openSync
  t.mock.method(fs, 'openSync', (path, ...args) => {
    if (String(path) === fs.realpathSync.native(stamp)) reads++
    return open(path, ...args)
  })
  syncBuiltinESMExports()
  let core
  try {
    const registry = { list: () => [manifest], get: () => manifest }
    core = createCoreEngine({ dataDir: dir, workspaceDir: dir, registry, harnessAutoProbe: false,
      adapters: { hermes: { agentInfo: { version: '0.9.0' } } },
      discoverHarnessFn: async () => ({ ok: true, stage: 'local', models: [] }) })
    const row = async () => (await core.dispatchRpc('get-state')).harnesses[0]
    const reread = async () => (await core.dispatchRpc('get-diagnostics')).harnesses[0] // looks at the installation now
    assert.equal((await row()).version, '1.0.0')
    assert.equal((await row()).status.installedVersion, '1.0.4')
    assert.equal(harnessVersionLabel(await row()), 'v1.0.4')
    assert.equal(reads, 1)
    const refreshed = await core.dispatchRpc('refresh-harnesses', { id: manifest.id })
    assert.equal(refreshed.harnesses[0].status.installedVersion, '1.0.4')
    assert.equal(reads, 2)
    fs.appendFileSync(target, '# upgrade\n')
    assert.equal((await reread()).status.installedVersion, '1.0.4')
    assert.equal(reads, 3)
    fs.writeFileSync(stamp, JSON.stringify({ baseVersion: '1.0.5' }))
    assert.equal(harnessVersionLabel(await reread()), 'v1.0.5')
    assert.equal(harnessVersionLabel(await row()), 'v1.0.5')
    fs.writeFileSync(stamp, '{')
    assert.equal((await reread()).status.installedVersion, '')
    assert.equal(harnessVersionLabel(await row()), '清单版本 v1.0.0')
    assert.equal(fs.existsSync(marker), false)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    if (old === undefined) delete process.env.INFINITE_CODE_HERMES_BIN
    else process.env.INFINITE_CODE_HERMES_BIN = old
    await core?.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
