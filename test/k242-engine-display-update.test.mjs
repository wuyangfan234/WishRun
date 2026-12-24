// @tier integration @area engine
// #242 Engine display & one-click update verification:
//   - Local static engine logos (coverage of all 15 manifests, provenance/license, zero hex literals, SSR a11y & fallback)
//   - Version comparison, declarative update specs, install-origin safety classification (npm/native/.app/homebrew/env/readonly/follow-off/pin)
//   - Official version checks with graceful offline/timeout/429 degradation and cache TTL
//   - Update lock, in-flight busy guard, output redaction, restart hygiene (no stale 'updating'), #188 delta quietness
//   - Real fake-CLI + orchestrator E2E: upgrade + #229 follow switch & preflight verdict, preflight failure no-fallback,
//     command failure/timeout, concurrent lock & queue pause/resume, and INFINITE_CODE_FOLLOW_LOCAL=0 compatibility.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'
import { createFileGate, waitUntil as waitFor } from './helpers/deterministic.mjs'
import { createCoreEngine, MCP_SERVER_NAME } from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createHarnessAdapters, createHarnessRegistry, createProtocolAdapterBuilder } from '../src/harness/registry.mjs'
import { createStreamJsonAdapter } from '../src/harness/stream-json/adapter.mjs'
import { createHermesAcpAdapter } from '../src/adapters/hermes-acp.mjs'
import { clearCliVersionCache } from '../src/harness/cli-version.mjs'
import { clearInstallIdentityCache } from '../src/harness/install-identity.mjs'
import {
  HARNESS_UPDATE_SPECS,
  OFFICIAL_NPM_REGISTRY,
  classifyUpdateCapability,
  compareHarnessVersions,
  inferNpmPrefix,
  isAppBundlePath,
  isHomebrewPath,
  normalizeVersion,
} from '../src/harness/update-specs.mjs'
import {
  createHarnessUpdateService,
  sanitizePersistedUpdateEntry,
  sanitizeUpdateOutput,
} from '../src/harness/update-service.mjs'
import { stateDigest } from '../src/shared/state-delta.mjs'
import { ENGINE_LOGO_SPECS, FALLBACK_ENGINE_LOGO, resolveEngineLogoSpec } from '../frontend/src/lib/engine-logos.js'
import { HARNESS_UPDATE_UI, harnessUpdateView } from '../frontend/src/lib/harness-matrix.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'

const REPO = fileURLToPath(new URL('../', import.meta.url))
const HARNESSES_DIR = join(REPO, 'harnesses')
const FAKE_AGENT = join(REPO, 'test/fixtures/fake-acp-agent.mjs')
const CAPS = JSON.stringify({ loadSession: false, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } })

function makeTemp(prefix = 'ic-k242-') {
  return makeTempRoot(prefix)
}

function localStore() {
  const data = new Map()
  return { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) }
}

function writeFakeKimi(binDir, { version = '1.0.0', nextVersion = '2.0.0', broken = false, nextBroken = false, updateGate, failUpdate = false, leakSecret = '', wireLog = '' } = {}) {
  const target = join(binDir, 'kimi')
  const marker = join(binDir, '.kimi-state.json')
  writeFileSync(marker, JSON.stringify({ version, broken }), 'utf8')
  const script = `#!/bin/sh
# kimi-version: ${version}
if [ "$1" = "--version" ]; then
  echo "kimi ${version}"
  exit 0
fi
if [ "$1" = "upgrade" ]; then
  ${updateGate ? updateGate.shWait(`test -f "${updateGate.releasePath}" || exit 1`) : ''}
  ${leakSecret ? `echo "registry auth ${leakSecret}" >&2` : ''}
  ${failUpdate ? 'echo "upgrade failed: simulated error" >&2; exit 2' : `
  cat > "${target}.next" <<'INNER_EOF'
#!/bin/sh
# kimi-version: ${nextVersion}
if [ "$1" = "--version" ]; then
  echo "kimi ${nextVersion}"
  exit 0
fi
export FAKE_ACP_VERSION='${nextVersion}'
export FAKE_ACP_CAPS='${CAPS}'
export FAKE_ACP_LIST=1
${wireLog ? `export FAKE_ACP_LOG='${wireLog}'` : ''}
${nextBroken ? 'export FAKE_ACP_EXIT_AT_START=3' : ''}
exec "${process.execPath}" "${FAKE_AGENT}" "$@"
INNER_EOF
  chmod 755 "${target}.next"
  mv "${target}.next" "${target}"
  echo "Successfully upgraded kimi ${version} -> ${nextVersion}"
  exit 0`}
fi
export FAKE_ACP_VERSION='${version}'
export FAKE_ACP_CAPS='${CAPS}'
export FAKE_ACP_LIST=1
${wireLog ? `export FAKE_ACP_LOG='${wireLog}'` : ''}
${broken ? 'export FAKE_ACP_EXIT_AT_START=3' : ''}
exec "${process.execPath}" "${FAKE_AGENT}" "$@"
`
  writeFileSync(`${target}.next`, script, { mode: 0o755 })
  renameSync(`${target}.next`, target)
  return target
}

function writeFakeNpmPackage(rootDir, binDir, { pkgName, binName, version, nextVersion = '' } = {}) {
  const prefix = join(rootDir, 'npm-prefix')
  const pkgDir = join(prefix, 'lib', 'node_modules', ...pkgName.split('/'))
  const prefixBin = join(prefix, 'bin')
  mkdirSync(pkgDir, { recursive: true })
  mkdirSync(prefixBin, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, version, bin: { [binName]: 'cli.mjs' } }) + '\n')
  const entry = join(pkgDir, 'cli.mjs')
  writeFileSync(entry, `#!/bin/sh
# pkg-version: ${version}
if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi
export FAKE_ACP_VERSION='${version}'
export FAKE_ACP_CAPS='${CAPS}'
export FAKE_ACP_LIST=1
exec "${process.execPath}" "${FAKE_AGENT}" "$@"
`, { mode: 0o755 })
  const link = join(binDir, binName)
  try { rmSync(link, { force: true }) } catch {}
  symlinkSync(entry, link)

  // Fake npm binary that updates the target package in its exact --prefix directory.
  const npmBin = join(binDir, 'npm')
  const targetVer = nextVersion || version
  writeFileSync(npmBin, `#!/bin/sh
prefix=""
pkg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) prefix="$2"; shift 2 ;;
    install|-g|--registry) [ "$1" = "--registry" ] && shift 2 || shift 1 ;;
    *@latest) pkg="\${1%@latest}"; shift 1 ;;
    *) shift 1 ;;
  esac
done
if [ -z "$prefix" ] || [ -z "$pkg" ]; then echo "missing prefix or pkg" >&2; exit 2; fi
pdir="$prefix/lib/node_modules/$pkg"
mkdir -p "$pdir"
printf '{"name":"%s","version":"%s","bin":{"%s":"cli.mjs"}}\\n' "$pkg" "${targetVer}" "${binName}" > "$pdir/package.json"
cat > "$pdir/cli.mjs.next" <<'INNER_EOF'
#!/bin/sh
# pkg-version: ${targetVer}
if [ "$1" = "--version" ]; then echo "${targetVer}"; exit 0; fi
export FAKE_ACP_VERSION='${targetVer}'
export FAKE_ACP_CAPS='${CAPS}'
export FAKE_ACP_LIST=1
exec "${process.execPath}" "${FAKE_AGENT}" "$@"
INNER_EOF
chmod 755 "$pdir/cli.mjs.next"
mv "$pdir/cli.mjs.next" "$pdir/cli.mjs"
echo "added 1 package: $pkg@${targetVer} in $prefix"
exit 0
`, { mode: 0o755 })
  return { prefix, pkgDir, entry, link, npmBin }
}

// ============================================================================
// 1. Engine logos: coverage, provenance, zero hex literals, SSR a11y & fallback
// ============================================================================
test('k242 logos: 15 of the 17 registered manifests have local vector logos with provenance, token colors, and SSR fallback; grok-acp and pi-rpc are on the fallback icon', async () => {
  const reg = createHarnessRegistry({ dir: HARNESSES_DIR, log: { info() {}, warn() {}, error() {} } })
  const manifests = reg.list()
  assert.equal(manifests.length, 17)

  const seenKeys = new Set()
  // #356 and #358 added these without touching frontend/, so they show the generic terminal icon for now. Listed by
  // name: adding its logo turns this red and the entry goes away; any other manifest still needs a logo of its own.
  const LOGO_PENDING = ['grok-acp', 'pi-rpc']
  for (const id of LOGO_PENDING) {
    const m = manifests.find(x => x.id === id)
    assert.ok(m, `${id} is not registered`)
    assert.equal(ENGINE_LOGO_SPECS[id], undefined, `${id} has a logo now: remove it from LOGO_PENDING`)
    assert.equal(resolveEngineLogoSpec({ harnessId: id, engine: m._meta['infinite-code'].engine }).isFallback, true)
  }
  for (const m of manifests.filter(x => !LOGO_PENDING.includes(x.id))) {
    const spec = ENGINE_LOGO_SPECS[m.id]
    assert.ok(spec, `missing logo spec for ${m.id}`)
    assert.ok(!seenKeys.has(spec.key), `duplicate logo key ${spec.key}`)
    seenKeys.add(spec.key)
    assert.ok(spec.brand && spec.owner && spec.source, `missing provenance on ${m.id}`)
    assert.match(spec.license, /^Apache-2\.0\b/)
    assert.ok(Array.isArray(spec.shapes) && spec.shapes.length > 0, `empty shapes on ${m.id}`)
    for (const shape of spec.shapes) {
      for (const attr of ['fill', 'stroke']) {
        if (!shape[attr] || shape[attr] === 'none') continue
        assert.match(shape[attr], /^var\(--[a-z0-9-]+\)$/, `logo shape ${attr} must use tokens.css variable: ${m.id}`)
      }
    }

    // Resolves by both harness id and runtime engine name.
    const byId = resolveEngineLogoSpec({ harnessId: m.id })
    assert.equal(byId.key, spec.key)
    assert.equal(Boolean(byId.isFallback), false)
    const engine = m._meta?.['infinite-code']?.engine
    const byEngine = resolveEngineLogoSpec({ engine })
    assert.equal(byEngine.key, spec.key, `engine alias ${engine} must resolve to ${spec.key}`)
    assert.equal(Boolean(byEngine.isFallback), false)
  }

  // Fallback for unknown engine.
  const unknown = resolveEngineLogoSpec({ harnessId: 'mystery-acp', engine: 'mystery' })
  assert.equal(unknown.key, FALLBACK_ENGINE_LOGO.key)
  assert.equal(unknown.isFallback, true)

  // Static check: zero hardcoded color literals in logo module and component (ignoring line comments).
  for (const rel of ['frontend/src/lib/engine-logos.js', 'frontend/src/components/EngineLogo.jsx']) {
    const src = readFileSync(join(REPO, rel), 'utf8').replace(/\/\/[^\n]*/g, '')
    assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b/, `${rel} must not contain hex colors`)
    assert.doesNotMatch(src, /\brgba?\s*\(/, `${rel} must not contain rgb/rgba colors`)
    assert.doesNotMatch(src, /https?:\/\//, `${rel} must not depend on external URLs`)
  }

  // SSR render verification (ZH & EN, known & fallback & missing) via frontend esbuild.
  const frontendDir = join(REPO, 'frontend')
  const req = createRequire(join(frontendDir, 'package.json'))
  const esbuild = req('esbuild')
  const tmpSsr = makeTemp('ic-k242-ssr-')
  try {
    const outfile = join(tmpSsr, 'engine-logo.cjs')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          "import EngineLogo from './src/components/EngineLogo.jsx'",
          "import { writeLocale } from './src/lib/i18n/index.js'",
          'export const render = (props, locale = "zh") => {',
          '  const data = new Map()',
          '  const store = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) }',
          '  writeLocale(locale, store)',
          '  try { return renderToStaticMarkup(React.createElement(EngineLogo, props)) }',
          '  finally { writeLocale("zh", store) }',
          '}',
        ].join('\n'),
        resolveDir: frontendDir,
        loader: 'jsx',
      },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      jsx: 'automatic',
      outfile,
      logLevel: 'silent',
    })
    const { render } = req(outfile)
    const htmlKnown = render({ harnessId: 'claude-acp', name: 'Claude Code', size: 26 }, 'zh')
    assert.match(htmlKnown, /data-engine-logo="claude-acp"/)
    assert.doesNotMatch(htmlKnown, /data-fallback=/)
    assert.match(htmlKnown, /role="img"/)
    assert.match(htmlKnown, /aria-label="Claude Code 引擎图标"/)
    assert.match(htmlKnown, /<title>Claude Code 引擎图标<\/title>/)

    const htmlFallback = render({ harnessId: 'unknown-cli', name: 'Mystery', missing: true }, 'zh')
    assert.match(htmlFallback, /ic-engine-logo is-missing/)
    assert.match(htmlFallback, /data-engine-logo="fallback"/)
    assert.match(htmlFallback, /data-fallback="true"/)

    const htmlEn = render({ harnessId: 'kimi-acp', name: 'Kimi Code' }, 'en')
    assert.match(htmlEn, /aria-label="Kimi Code engine logo"/)
    assert.match(htmlEn, /<title>Kimi Code engine logo<\/title>/)
  } finally {
    removeTempRoot(tmpSsr)
  }
})

// ============================================================================
// 2. Version comparison & update spec / capability classification
// ============================================================================
test('k242 specs: version comparator handles SemVer, pre-releases, large majors, and invalid input', () => {
  assert.equal(normalizeVersion('v2.1.304'), '2.1.304')
  assert.equal(normalizeVersion('0.2.2-rc.6'), '0.2.2-rc.6')
  assert.equal(normalizeVersion('not-a-version'), '')

  assert.equal(compareHarnessVersions('1.0.0', '1.0.1'), -1)
  assert.equal(compareHarnessVersions('v2.0.0', '2.0.0'), 0)
  assert.equal(compareHarnessVersions('0.2.2-rc.6', '0.2.2-rc.5'), 1)
  assert.equal(compareHarnessVersions('0.2.2', '0.2.2-rc.6'), 1)
  assert.equal(compareHarnessVersions('3000.17.16', '3000.17.15'), 1)
  assert.equal(compareHarnessVersions('1.0.0+build1', '1.0.0+build2'), 0)
  assert.equal(compareHarnessVersions('2026.04.1', 'invalid'), null)
  assert.equal(compareHarnessVersions('', '1.0.0'), null)
})

test('k242 specs: every registered manifest has an update spec and install-origin safety rules hold', () => {
  const reg = createHarnessRegistry({ dir: HARNESSES_DIR, log: { info() {}, warn() {}, error() {} } })
  for (const m of reg.list()) {
    assert.ok(HARNESS_UPDATE_SPECS[m.id], `missing HARNESS_UPDATE_SPECS for ${m.id}`)
  }

  assert.equal(isAppBundlePath('/Applications/DeepSeek Harness.app/Contents/MacOS/dsh'), true)
  assert.equal(isAppBundlePath('/Users/alice/.local/bin/dsh'), false)
  assert.equal(isHomebrewPath('/opt/homebrew/Cellar/opencode/1.2.0/bin/opencode'), true)
  assert.equal(isHomebrewPath('/usr/local/Caskroom/codex/1.0/codex'), true)
  assert.equal(isHomebrewPath('/Users/alice/.npm-global/bin/qwen'), false)
  assert.equal(inferNpmPrefix('/Users/alice/.nvm/versions/node/v22/lib/node_modules/@qwen-code/qwen-code/cli.js', '@qwen-code/qwen-code'), '/Users/alice/.nvm/versions/node/v22')

  const alwaysWritable = () => {}
  const neverWritable = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) }
  const fakeNpm = name => (name === 'npm' ? '/usr/local/bin/npm' : null)

  // 1) Writable official npm global package -> canUpdate=true with exact --prefix (and --registry for cline).
  const clineM = reg.get('cline-acp')
  const clineCap = classifyUpdateCapability(clineM, { source: 'local', found: true, binaryPath: '/Users/alice/.npm-global/bin/cline', follow: true }, {
    checkAccess: alwaysWritable,
    findBin: fakeNpm,
    identityFn: () => ({ real: '/Users/alice/.npm-global/lib/node_modules/cline/bin/cline.js', packageName: 'cline', version: '3.0.76' }),
  })
  assert.equal(clineCap.canUpdate, true)
  assert.equal(clineCap.installOrigin, 'npm')
  assert.deepEqual(clineCap.exec.args, ['install', '-g', '--prefix', '/Users/alice/.npm-global', 'cline@latest', '--registry', OFFICIAL_NPM_REGISTRY])

  // 2) Read-only npm prefix -> manual (readonly, never sudo!).
  const clineRo = classifyUpdateCapability(clineM, { source: 'local', found: true, binaryPath: '/usr/bin/cline', follow: true }, {
    checkAccess: neverWritable,
    findBin: fakeNpm,
    identityFn: () => ({ real: '/usr/lib/node_modules/cline/bin/cline.js', packageName: 'cline', version: '3.0.76' }),
  })
  assert.equal(clineRo.canUpdate, false)
  assert.equal(clineRo.installOrigin, 'readonly')
  assert.match(clineRo.manualReason, /无写权限|sudo/)
  assert.ok(clineRo.manualCommand.includes('npm install -g cline@latest'))

  // 3) Native whitelisted self-updater (claude & kimi) -> writable ok, readonly rejected.
  const kimiM = reg.get('kimi-acp')
  const kimiOk = classifyUpdateCapability(kimiM, { source: 'local', found: true, binaryPath: '/Users/alice/.kimi-code/bin/kimi', follow: true }, {
    checkAccess: alwaysWritable,
    identityFn: () => ({ real: '/Users/alice/.kimi-code/bin/kimi', packageName: '' }),
  })
  assert.equal(kimiOk.canUpdate, true)
  assert.equal(kimiOk.installOrigin, 'native')
  assert.deepEqual(kimiOk.exec.args, ['upgrade', '--yes'])

  const kimiRo = classifyUpdateCapability(kimiM, { source: 'local', found: true, binaryPath: '/opt/kimi/bin/kimi', follow: true }, {
    checkAccess: neverWritable,
    identityFn: () => ({ real: '/opt/kimi/bin/kimi', packageName: '' }),
  })
  assert.equal(kimiRo.canUpdate, false)
  assert.equal(kimiRo.installOrigin, 'readonly')

  // 4) macOS .app bundle -> manual (app-bundle).
  const dshM = reg.get('dsh-acp')
  const dshApp = classifyUpdateCapability(dshM, { source: 'local', found: true, binaryPath: '/usr/local/bin/dsh', follow: true }, {
    checkAccess: alwaysWritable,
    identityFn: () => ({ real: '/Applications/DeepSeek Harness.app/Contents/MacOS/dsh', packageName: '' }),
  })
  assert.equal(dshApp.canUpdate, false)
  assert.equal(dshApp.installOrigin, 'app-bundle')

  // 5) Homebrew -> manual (homebrew) with brewCommand.
  const openM = reg.get('opencode-acp')
  const openBrew = classifyUpdateCapability(openM, { source: 'local', found: true, binaryPath: '/opt/homebrew/bin/opencode', follow: true }, {
    checkAccess: alwaysWritable,
    identityFn: () => ({ real: '/opt/homebrew/Cellar/opencode/1.19.6/bin/opencode', packageName: '' }),
  })
  assert.equal(openBrew.canUpdate, false)
  assert.equal(openBrew.installOrigin, 'homebrew')
  assert.equal(openBrew.manualCommand, 'brew upgrade opencode')

  // 6) Explicit companion env -> manual (explicit-env).
  const claudeM = reg.get('claude-acp')
  const claudeExplicit = classifyUpdateCapability(claudeM, {
    source: 'pin',
    found: true,
    follow: true,
    companion: { env: 'CLAUDE_CODE_EXECUTABLE', path: '/custom/claude', explicit: true },
  }, { checkAccess: alwaysWritable })
  assert.equal(claudeExplicit.canUpdate, false)
  assert.equal(claudeExplicit.installOrigin, 'explicit-env')
  assert.match(claudeExplicit.manualReason, /CLAUDE_CODE_EXECUTABLE/)

  // 7) INFINITE_CODE_FOLLOW_LOCAL=0 -> manual (follow-off) for ACP harnesses.
  const kimiFollowOff = classifyUpdateCapability(kimiM, { source: 'local', found: true, binaryPath: '/Users/alice/.kimi-code/bin/kimi', follow: false }, {
    checkAccess: alwaysWritable,
  })
  assert.equal(kimiFollowOff.canUpdate, false)
  assert.equal(kimiFollowOff.installOrigin, 'follow-off')

  // 8) Pin-only (not locally installed) -> manual (pin).
  const qwenM = reg.get('qwen-acp')
  const qwenPin = classifyUpdateCapability(qwenM, { source: 'pin', found: false, follow: true }, { checkAccess: alwaysWritable })
  assert.equal(qwenPin.canUpdate, false)
  assert.equal(qwenPin.installOrigin, 'pin')

  // 9) Inherently manual engines -> manual with copyable command.
  for (const [id, expectedCmd] of [
    ['hermes-acp', 'hermes update'],
    ['antigravity-cli', 'agy update'],
    ['devin-acp', 'devin update'],
    ['cursor-cli', 'cursor-agent update'],
    ['zcode-cli', 'git pull && pnpm bootstrap && pnpm build:zcode'],
  ]) {
    const m = reg.get(id)
    const cap = classifyUpdateCapability(m, { source: 'local', found: true, binaryPath: `/Users/alice/.local/bin/${id}`, follow: true }, {
      checkAccess: alwaysWritable,
      identityFn: () => ({ real: `/Users/alice/.local/bin/${id}`, packageName: '' }),
    })
    assert.equal(cap.canUpdate, false, `${id} must be manual-only`)
    assert.equal(cap.manualCommand, expectedCmd)
    assert.ok(cap.manualReason.length > 0)
  }
})

// ============================================================================
// 3. Output redaction, restart hygiene & frontend state projection
// ============================================================================
test('k242 hygiene: output redacts tokens/ANSI, persisted state strips stale updating/checking across restarts', () => {
  const tokenNpm = 'npm_' + 'A1b2C3d4E5f6G7h8I9j0'
  const tokenSk = 's' + 'k-live_1234567890abcdefghijklmnop'
  const tokenGh = 'gh' + 'p_1234567890abcdefghijklmnop'
  const raw = `\x1b[31mERR!\x1b[0m token=${tokenNpm} key=${tokenSk} gh=${tokenGh} https://user:secretpass@registry.example.test/ //registry.npmjs.org/:_authToken=topsecret123`
  const clean = sanitizeUpdateOutput(raw)
  assert.ok(!clean.includes('\x1b'))
  assert.ok(!clean.includes(tokenNpm))
  assert.ok(!clean.includes(tokenSk))
  assert.ok(!clean.includes(tokenGh))
  assert.ok(!clean.includes('secretpass'))
  assert.ok(!clean.includes('topsecret123'))
  assert.ok(clean.includes('<redacted>'))

  // Stale in-flight states on disk are stripped completely on load (even when paired with an older lastOutcome).
  const staleUpdating = sanitizePersistedUpdateEntry({
    state: 'updating',
    lastOutcome: 'updating',
    latestVersion: '2.0.0',
    checkedAt: 1000,
    startedAt: 2000,
    finishedAt: 0,
    error: 'stale',
  })
  assert.equal(staleUpdating.lastOutcome, '')
  assert.equal(staleUpdating.startedAt, 0)
  assert.equal(staleUpdating.latestVersion, '2.0.0')

  const staleUpdatingWithPrior = sanitizePersistedUpdateEntry({
    state: 'updating',
    lastOutcome: 'failed',
    latestVersion: '2.0.0',
    checkedAt: 1000,
    startedAt: 2000,
    finishedAt: 1500,
    error: 'prior failure',
    preflightState: 'failed',
  })
  assert.equal(staleUpdatingWithPrior.lastOutcome, '')
  assert.equal(staleUpdatingWithPrior.startedAt, 0)
  assert.equal(staleUpdatingWithPrior.finishedAt, 0)
  assert.equal(staleUpdatingWithPrior.error, '')
  assert.equal(staleUpdatingWithPrior.preflightState, '')

  const staleChecking = sanitizePersistedUpdateEntry({
    state: 'checking',
    lastOutcome: 'checking',
    latestVersion: '1.5.0',
    checkedAt: 3000,
  })
  assert.equal(staleChecking.lastOutcome, '')
  assert.equal(staleChecking.latestVersion, '1.5.0')

  const goodSucceeded = sanitizePersistedUpdateEntry({
    lastOutcome: 'succeeded',
    fromVersion: '1.0.0',
    toVersion: '2.0.0',
    startedAt: 1000,
    finishedAt: 2000,
    preflightState: 'ok',
    targetIdentity: 'id-abc',
  })
  assert.equal(goodSucceeded.lastOutcome, 'succeeded')
  assert.equal(goodSucceeded.fromVersion, '1.0.0')
  assert.equal(goodSucceeded.toVersion, '2.0.0')
  assert.equal(goodSucceeded.preflightState, 'ok')

  // Verify frontend view-model covers every state in both ZH and EN.
  const baseH = { id: 'kimi-acp', status: { state: 'available', installed: true } }
  const fmt = () => '12:34:56'
  for (const [locale, expectedAvail] of [['zh', '有更新'], ['en', 'Update available']]) {
    const store = localStore()
    try {
      writeLocale(locale, store)
      const vAvail = harnessUpdateView({ ...baseH, status: { ...baseH.status, update: { state: 'available', canUpdate: true, latestVersion: '2.0.0', updateAvailable: true, command: 'kimi upgrade --yes' } } }, { formatTime: fmt })
      assert.equal(vAvail.badge.text, expectedAvail)
      assert.equal(vAvail.latestLabel, '→ v2.0.0')
      assert.equal(vAvail.button.primary, true)

      for (const phase of ['running-command', 'switching', 'preflighting']) {
        const vUpd = harnessUpdateView({ ...baseH, status: { ...baseH.status, update: { state: 'updating', phase, canUpdate: true } } }, { formatTime: fmt })
        assert.equal(vUpd.button.disabled, true)
        assert.ok(vUpd.detail.text.length > 0)
      }

      const vOk = harnessUpdateView({ ...baseH, status: { ...baseH.status, update: { state: 'succeeded', canUpdate: true, fromVersion: '1.0.0', toVersion: '2.0.0', finishedAt: 1700000000000 } } }, { formatTime: fmt })
      assert.match(vOk.detail.text, /v1\.0\.0.*v2\.0\.0.*12:34:56/)
      assert.equal(vOk.button, null)

      const vFail = harnessUpdateView({ ...baseH, status: { ...baseH.status, update: { state: 'failed', canUpdate: true, fromVersion: '1.0.0', toVersion: '3.0.0', error: '新版本预检失败（未回退旧版本）：exit 3', outputTail: 'boom', finishedAt: 1700000000000 } } }, { formatTime: fmt })
      assert.equal(vFail.badge.tone, 'danger')
      assert.equal(vFail.button.disabled, false)
      assert.equal(vFail.detail.outputTail, 'boom')

      const vMan = harnessUpdateView({ ...baseH, status: { ...baseH.status, update: { state: 'manual', canUpdate: false, manualReason: 'Hermes 使用 Git 与 Python 虚拟环境并管理网关服务，请用自带命令更新', manualCommand: 'hermes update' } } }, { formatTime: fmt })
      assert.equal(vMan.button, null)
      assert.equal(vMan.manualCommand.text, 'hermes update')
      if (locale === 'en') assert.doesNotMatch(vMan.detail.text, /\p{Script=Han}/u)

      const vUnknownErr = harnessUpdateView({ ...baseH, status: { ...baseH.status, update: { state: 'unknown', canUpdate: true, checkError: 'HTTP 429' } } }, { formatTime: fmt })
      assert.match(vUnknownErr.detail.text, /HTTP 429/)
      assert.ok(vUnknownErr.button)
      assert.ok(HARNESS_UPDATE_UI.checkToast([{ status: { update: { updateAvailable: true } } }]).includes('1'))
    } finally {
      writeLocale('zh', store)
    }
  }
})

// ============================================================================
// 4. Version checking: npm, GitHub, 429/timeout/offline degradation & caching
// ============================================================================
test('k242 check: npm/GitHub registry checks, graceful 429/timeout/offline degradation, and 30m cache TTL', async () => {
  const root = makeTemp('ic-k242-chk-')
  try {
    const bin = join(root, 'bin')
    const dataDir = join(root, 'data')
    mkdirSync(bin, { recursive: true })
    symlinkSync(process.execPath, join(bin, 'node'))
    writeFakeKimi(bin, { version: '1.0.0' })
    writeFakeNpmPackage(root, bin, { pkgName: '@qwen-code/qwen-code', binName: 'qwen', version: '0.29.8' })

    const reg = createHarnessRegistry({ dir: HARNESSES_DIR, log: { info() {}, warn() {}, error() {} } })
    const fakeAdapter = { followStatus: () => ({ enabled: true }) }
    let now = 1_700_000_000_000
    let fetchCalls = 0
    let mode = 'ok'

    const fetchImpl = async (url, opts) => {
      fetchCalls += 1
      if (mode === '429') return { status: 429, body: { cancel: async () => {} } }
      if (mode === 'offline') throw new Error('ECONNREFUSED')
      if (mode === 'timeout') {
        return await new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })
      }
      if (url.includes('registry.npmjs.org/@qwen-code/qwen-code/latest')) {
        return { status: 200, json: async () => ({ version: '0.30.1' }) }
      }
      if (url.includes('api.github.com/repos/MoonshotAI/kimi-code/releases/latest')) {
        return { status: 200, json: async () => ({ tag_name: 'v2.0.0', draft: false }) }
      }
      return { status: 404, body: { cancel: async () => {} } }
    }

    // The CLI lookup also searches fixed host directories such as /opt/homebrew/bin, so an engine really installed on
    // this machine would add a fetch. Only the two engines faked above take part.
    const faked = { ...reg, list: () => reg.list().filter(m => ['kimi-acp', 'qwen-acp'].includes(m.id)) }
    const svc = createHarnessUpdateService({
      dataDir,
      registry: faked,
      getAdapter: () => fakeAdapter,
      env: { PATH: bin, HOME: root },
      home: root,
      clock: () => now,
      fetchImpl,
      checkTimeoutMs: 120,
      checkCacheTtlMs: 30 * 60 * 1000,
      log: { info() {}, warn() {}, error() {} },
    })

    // First check fetches both locally installed engines.
    const r1 = await svc.checkUpdates({ force: false })
    assert.equal(r1.find(x => x.id === 'kimi-acp').latestVersion, '2.0.0')
    assert.equal(r1.find(x => x.id === 'qwen-acp').latestVersion, '0.30.1')
    assert.equal(fetchCalls, 2)

    const stKimi = svc.statusFor(reg.get('kimi-acp'), { currentVersion: '1.0.0', adapter: fakeAdapter })
    assert.equal(stKimi.state, 'available')
    assert.equal(stKimi.updateAvailable, true)
    assert.equal(stKimi.latestVersion, '2.0.0')

    const stQwen = svc.statusFor(reg.get('qwen-acp'), { currentVersion: '0.30.1', adapter: fakeAdapter })
    assert.equal(stQwen.state, 'up-to-date')
    assert.equal(stQwen.updateAvailable, false)

    // Within TTL (force: false) -> hits cache, 0 extra fetches.
    now += 60_000
    const r2 = await svc.checkUpdates({ force: false })
    assert.equal(fetchCalls, 2)
    assert.equal(r2.every(x => x.cached), true)

    // Rate-limit (429) on forced check -> does NOT throw, records checkError, keeps gracefully usable state.
    mode = '429'
    const r429 = await svc.checkUpdates({ id: 'kimi-acp', force: true })
    assert.equal(r429[0].checkError, 'HTTP 429')

    // Timeout -> degrades cleanly to Timeout.
    mode = 'timeout'
    const rTo = await svc.checkUpdates({ id: 'qwen-acp', force: true })
    assert.equal(rTo[0].checkError, 'Timeout')

    // Offline -> degrades cleanly to Offline.
    mode = 'offline'
    const rOff = await svc.checkUpdates({ id: 'kimi-acp', force: true })
    assert.equal(rOff[0].checkError, 'Offline')

    // Restart with stale 'updating' injected into disk state file -> sanitized on load.
    const stateFile = join(dataDir, 'harness-update-state.json')
    writeFileSync(stateFile, JSON.stringify({
      version: 1,
      entries: {
        'kimi-acp': { state: 'updating', lastOutcome: 'updating', latestVersion: '2.0.0', checkedAt: now, startedAt: now },
      },
    }))
    const svc2 = createHarnessUpdateService({
      dataDir,
      registry: reg,
      getAdapter: () => fakeAdapter,
      env: { PATH: bin, HOME: root },
      home: root,
      fetchImpl,
      log: { info() {}, warn() {}, error() {} },
    })
    const afterRestart = svc2.statusFor(reg.get('kimi-acp'), { currentVersion: '1.0.0', adapter: fakeAdapter })
    assert.notEqual(afterRestart.state, 'updating')
    assert.equal(afterRestart.state, 'available')
  } finally {
    removeTempRoot(root)
  }
})

async function bootTestKernel({ root, dataDir, ws, bin, home, env = {}, harnessUpdateFetch = undefined, harnessUpdateTimeoutMs = undefined }) {
  clearCliVersionCache()
  clearInstallIdentityCache()
  const silentLog = { info() {}, warn() {}, error() {} }
  const fullEnv = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, USERPROFILE: home, ...env }
  const registry = createHarnessRegistry({ dir: HARNESSES_DIR, log: silentLog })
  const events = []
  let core = null
  const bridge = createMcpBridge({
    getTools: () => core?.tools || new Map(),
    makeRun: identity => ({ identity: { userId: 1, profile: 'default', ...identity }, signal: AbortSignal.timeout(30_000) }),
    log: silentLog,
    serverName: MCP_SERVER_NAME,
  })
  await bridge.listen(0, '127.0.0.1')
  const adapters = createHarnessAdapters({
    registry,
    log: silentLog,
    build: m => {
      const common = {
        cwd: ws,
        mcpListed: ({ sessionId, since, waitMs, signal }) => bridge.whenToolsListed(sessionId, since, waitMs, { signal }),
        log: silentLog,
      }
      if (m.id === 'hermes-acp') {
        return createHermesAcpAdapter({ ...common, command: 'hermes', args: ['acp', '--accept-hooks'] })
      }
      return createProtocolAdapterBuilder({
        acp: manifest => createAcpAdapter({ manifest, ...common }),
        'stream-json': manifest => createStreamJsonAdapter({ manifest, cwd: ws, log: silentLog, mcpListed: common.mcpListed }),
      })(m)
    },
  })
  const mcpTokens = new Map()
  const runtime = createSessionRuntime({
    dataDir,
    adapters,
    defaultAgent: 'kimi',
    log: silentLog,
    defaultCwd: ws,
    mcpServerName: MCP_SERVER_NAME,
    emitPluginEvent: (type, data) => core?.handleRuntimeEvent?.({ type, data }),
    mcpUrlFor: sid => {
      const key = String(sid)
      let tok = mcpTokens.get(key)
      if (!tok) {
        tok = bridge.issueToken({ sessionId: key, userId: 1, profile: 'default' })
        mcpTokens.set(key, tok)
      }
      return bridge.urlFor(tok)
    },
    onSessionRemoved: sid => { mcpTokens.delete(String(sid)); bridge.revokeSession(String(sid)) },
  })
  core = createCoreEngine({
    dataDir,
    workspaceDir: ws,
    runtime,
    bridge,
    registry,
    adapters,
    defaultHarness: 'kimi-acp',
    emitEvent: (type, data) => events.push({ type, data }),
    log: silentLog,
    discoveryEnv: fullEnv,
    discoveryHome: home,
    harnessWatchIntervalMs: 60_000,
    harnessUpdateFetch,
    harnessUpdateTimeoutMs,
    quotaProbe: async () => ({ status: 'ok' }),
  })
  return {
    core,
    events,
    rpc: (name, payload = {}) => core.dispatchRpc(name, payload),
    async close() {
      try { core.beginShutdown?.() } catch {}
      try { await core.dispose() } catch {}
      try { await runtime.dispose?.() } catch {}
      for (const a of adapters.values()) { try { await a.dispose?.() } catch {} }
      try { await bridge.close() } catch {}
    },
  }
}

// ============================================================================
// 5. Real orchestrator + fake ACP CLIs: E2E update lifecycle, lock, busy guard,
//    post-update #229 follow switch + preflight verdict, failure/no-fallback,
//    command redaction/timeout, #188 quiet delta, follow=0
// ============================================================================
test('k242 e2e: real orchestrator + fake CLI update lifecycle, concurrency lock, busy guard, follow+preflight verdict & delta quietness', { timeout: 90_000 }, async () => {
  const root = makeTemp('ic-k242-e2e-')
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const ws = join(root, 'ws')
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(ws, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))

  const wireLog = join(root, 'wire.jsonl')
  const turnGate = createFileGate(root, 'busy-turn')
  const updateGate = createFileGate(root, 'kimi-update')
  writeFakeKimi(bin, { version: '1.0.0', nextVersion: '2.0.0', updateGate, wireLog })
  writeFakeNpmPackage(root, bin, { pkgName: '@qwen-code/qwen-code', binName: 'qwen', version: '0.29.8', nextVersion: '0.30.0' })

  const envBackup = { PATH: process.env.PATH, HOME: process.env.HOME, INFINITE_CODE_FOLLOW_LOCAL: process.env.INFINITE_CODE_FOLLOW_LOCAL }
  process.env.PATH = `${bin}:/usr/bin:/bin`
  process.env.HOME = home
  delete process.env.INFINITE_CODE_FOLLOW_LOCAL

  const fetchImpl = async url => {
    if (url.includes('MoonshotAI/kimi-code/releases/latest')) return { status: 200, json: async () => ({ tag_name: 'v2.0.0' }) }
    if (url.includes('@qwen-code/qwen-code/latest')) return { status: 200, json: async () => ({ version: '0.30.0' }) }
    return { status: 404, body: { cancel: async () => {} } }
  }

  let k = null
  try {
    k = await bootTestKernel({ root, dataDir, ws, bin, home, harnessUpdateFetch: fetchImpl })
    const { rpc, events } = k

    // Configure chief on kimi-acp.
    const initState = await rpc('get-state', {})
    const chief = initState.agents.find(a => a.role === 'chief')
    const [primary, ...rest] = chief.modelConfigs?.length ? chief.modelConfigs : [{ id: 'cfg-primary' }]
    await rpc('save-agent', { id: chief.id, modelConfigs: [{ ...primary, harness: 'kimi-acp', provider: '', model: '', effort: '', profile: '', baseUrl: '', customModel: false }, ...rest] })
    const { topic } = await rpc('create-topic', { title: 'k242 update e2e' })

    // Run turn 1 on 1.0.0 to establish an active ACP process + idle session.
    await rpc('send-topic-message', { topicId: topic.id, content: 'hello-v1' })
    await waitFor(async () => {
      const { messages } = await rpc('list-topic-messages', { topicId: topic.id, limit: 20 })
      return messages.some(m => m.role === 'assistant' && /v=1\.0\.0/.test(String(m.content || '')))
    }, 20_000, 'turn 1 on 1.0.0')

    // Check updates -> kimi 1.0.0 -> 2.0.0 available; qwen 0.29.8 -> 0.30.0 available.
    await rpc('check-harness-updates', { force: true })
    const beforeState = await rpc('get-state', {})
    const kimiBefore = beforeState.harnesses.find(h => h.id === 'kimi-acp')
    const qwenBefore = beforeState.harnesses.find(h => h.id === 'qwen-acp')
    assert.equal(kimiBefore.status.update.state, 'available')
    assert.equal(kimiBefore.status.update.latestVersion, '2.0.0')
    assert.equal(kimiBefore.status.update.canUpdate, true)
    assert.equal(qwenBefore.status.update.state, 'available')
    assert.equal(qwenBefore.status.update.installOrigin, 'npm')
    assert.equal(qwenBefore.status.update.canUpdate, true)

    // #188 quiet invariant: two consecutive get-state calls produce identical harnesses digest, and delta omits unchanged harnesses.
    const sA = await rpc('get-state', {})
    const sB = await rpc('get-state', {})
    assert.equal(stateDigest(sA.harnesses), stateDigest(sB.harnesses), '#188 harnesses digest must stay stable across reads with status.update present')
    const deltaQuiet = await rpc('get-state', {
      delta: { known: { todos: [], topics: [], sections: { harnesses: stateDigest(sA.harnesses) } } },
    })
    assert.equal('harnesses' in deltaQuiet, false, '#188 delta must omit harnesses when status.update has not changed')

    // A) Keep the actual ACP prompt in flight through the busy rejection.
    await rpc('send-topic-message', { topicId: topic.id, content: `busy-check ${turnGate.promptTokens}` })
    await turnGate.waitReady()
    assert.ok((await rpc('get-state', {})).topics.find(t => t.id === topic.id)?.running)
    await assert.rejects(
      () => rpc('update-harness', { id: 'kimi-acp' }),
      err => err.code === 'HARNESS_UPDATE_BUSY' && err.status === 409,
    )
    turnGate.release()
    await waitFor(async () => {
      const { messages } = await rpc('list-topic-messages', { topicId: topic.id, limit: 20 })
      return messages.some(m => m.role === 'assistant' && /v=1\.0\.0/.test(String(m.content || '')) && String(m.content).includes('busy-check'))
    }, 20_000, 'busy turn finished undisturbed')
    await waitFor(async () => !(await rpc('get-state', {})).topics.find(t => t.id === topic.id)?.running, 10_000, 'topic idle')

    // B) Hold the upgrade command until the parallel Qwen update completes.
    //    - same-engine second update -> 409 HARNESS_UPDATE_IN_PROGRESS
    //    - probe-harness on same engine -> 409 HARNESS_UPDATE_IN_PROGRESS
    //    - send-topic-message on same engine -> 409 HARNESS_UPDATE_IN_PROGRESS
    //    - disk state file NEVER writes 'updating'
    //    - different engine (qwen-acp) updates in parallel cleanly!
    const started = await rpc('update-harness', { id: 'kimi-acp', wait: false })
    assert.equal(started.started, true)
    assert.equal(started.update.state, 'updating')
    await updateGate.waitReady()

    // Disk file check while updating: must not persist 'updating'.
    const diskRaw = readFileSync(join(dataDir, 'harness-update-state.json'), 'utf8')
    assert.ok(!diskRaw.includes('"updating"'), 'disk persistence must never record updating')

    await assert.rejects(
      () => rpc('update-harness', { id: 'kimi-acp' }),
      err => err.code === 'HARNESS_UPDATE_IN_PROGRESS' && err.status === 409,
    )
    await assert.rejects(
      () => rpc('probe-harness', { id: 'kimi-acp' }),
      err => err.code === 'HARNESS_UPDATE_IN_PROGRESS' && err.status === 409,
    )
    await assert.rejects(
      () => rpc('send-topic-message', { topicId: topic.id, content: 'blocked-during-update' }),
      err => err.code === 'HARNESS_UPDATE_IN_PROGRESS' && err.status === 409,
    )

    // Parallel update on a DIFFERENT engine (qwen-acp npm prefix update) succeeds concurrently!
    const qwenUpd = await rpc('update-harness', { id: 'qwen-acp', wait: true })
    assert.equal(qwenUpd.status.update.state, 'succeeded')
    assert.equal(qwenUpd.status.update.fromVersion, '0.29.8')
    assert.equal(qwenUpd.status.update.toVersion, '0.30.0')
    assert.equal(qwenUpd.status.update.preflightState, 'ok')
    assert.equal((await rpc('get-state', {})).harnesses.find(h => h.id === 'kimi-acp').status.update.state, 'updating')
    updateGate.release()

    // Wait for kimi update + #229 follow switch + preflight to finish.
    await waitFor(async () => {
      const st = await rpc('get-state', {})
      const u = st.harnesses.find(h => h.id === 'kimi-acp')?.status?.update
      return u && u.state !== 'updating'
    }, 20_000, 'kimi update finished')

    const afterOk = (await rpc('get-state', {})).harnesses.find(h => h.id === 'kimi-acp').status
    assert.equal(afterOk.update.state, 'succeeded')
    assert.equal(afterOk.update.fromVersion, '1.0.0')
    assert.equal(afterOk.update.toVersion, '2.0.0')
    assert.equal(afterOk.update.preflightState, 'ok')
    assert.ok(events.some(e => e.type === 'core.harnesses.updated'), 'SSE core.harnesses.updated must fire')

    // Next turn MUST run on 2.0.0!
    await rpc('send-topic-message', { topicId: topic.id, content: 'hello-v2' })
    await waitFor(async () => {
      const { messages } = await rpc('list-topic-messages', { topicId: topic.id, limit: 20 })
      return messages.some(m => m.role === 'assistant' && /v=2\.0\.0/.test(String(m.content || '')) && String(m.content).includes('hello-v2'))
    }, 20_000, 'turn on 2.0.0 after update')
    await waitFor(async () => !(await rpc('get-state', {})).topics.find(t => t.id === topic.id)?.running, 10_000, 'topic idle after v2')

    // C) Post-update preflight failure (2.0.0 -> 3.0.0 broken): command exits 0, preflight fails, NO fallback to 2.0.0!
    writeFakeKimi(bin, { version: '2.0.0', nextVersion: '3.0.0', nextBroken: true, wireLog })
    const failedPreflight = await rpc('update-harness', { id: 'kimi-acp', wait: true })
    assert.equal(failedPreflight.status.update.state, 'failed')
    assert.equal(failedPreflight.status.update.preflightState, 'failed')
    assert.match(failedPreflight.status.update.error, /预检失败|未回退/)
    assert.equal(failedPreflight.status.follow.preflight.state, 'failed')

    // Subsequent turn MUST fail (never silently fall back to 2.0.0).
    await rpc('send-topic-message', { topicId: topic.id, content: 'after-broken-v3' })
    await waitFor(async () => !(await rpc('get-state', {})).topics.find(t => t.id === topic.id)?.running, 15_000, 'broken turn settled')
    const msgsAfterBroken = (await rpc('list-topic-messages', { topicId: topic.id, limit: 30 })).messages
    assert.equal(msgsAfterBroken.some(m => m.role === 'assistant' && String(m.content).includes('after-broken-v3')), false, 'must NOT fall back to 2.0.0')

    // D) Command failure with secret redaction.
    const leaked = 'npm_' + 'SecretToken1234567890'
    writeFakeKimi(bin, { version: '3.0.0', failUpdate: true, leakSecret: leaked, wireLog })
    const failedCmd = await rpc('update-harness', { id: 'kimi-acp', wait: true })
    assert.equal(failedCmd.status.update.state, 'failed')
    assert.equal(failedCmd.status.update.preflightState, 'skipped')
    assert.equal(failedCmd.status.update.exitCode, 2)
    assert.ok(!failedCmd.status.update.outputTail.includes(leaked), 'outputTail must redact secret')
    assert.ok(!failedCmd.status.update.error.includes(leaked), 'error must redact secret')
    assert.ok(failedCmd.status.update.outputTail.includes('<redacted>'))
  } finally {
    if (!turnGate.isReleased()) turnGate.release()
    if (!updateGate.isReleased()) updateGate.release()
    if (k) await k.close()
    process.env.PATH = envBackup.PATH
    process.env.HOME = envBackup.HOME
    if (envBackup.INFINITE_CODE_FOLLOW_LOCAL === undefined) delete process.env.INFINITE_CODE_FOLLOW_LOCAL
    else process.env.INFINITE_CODE_FOLLOW_LOCAL = envBackup.INFINITE_CODE_FOLLOW_LOCAL
    removeTempRoot(root)
  }
})

test('k242 timeout & follow-off: hanging command times out cleanly; INFINITE_CODE_FOLLOW_LOCAL=0 blocks ACP kernel update without breaking follow-off', { timeout: 30_000 }, async () => {
  const root = makeTemp('ic-k242-to-')
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const ws = join(root, 'ws')
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(ws, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))
  const timeoutGate = createFileGate(root, 'command-timeout')
  writeFakeKimi(bin, { version: '1.0.0', updateGate: timeoutGate })

  const envBackup = { PATH: process.env.PATH, HOME: process.env.HOME, INFINITE_CODE_FOLLOW_LOCAL: process.env.INFINITE_CODE_FOLLOW_LOCAL }
  process.env.PATH = `${bin}:/usr/bin:/bin`
  process.env.HOME = home
  delete process.env.INFINITE_CODE_FOLLOW_LOCAL

  let k = null
  let kOff = null
  try {
    // 1) Hanging command hits commandTimeoutMs and releases lock cleanly.
    k = await bootTestKernel({ root, dataDir, ws, bin, home, harnessUpdateTimeoutMs: 500 })
    const resTo = await k.rpc('update-harness', { id: 'kimi-acp', wait: true })
    assert.equal(resTo.status.update.state, 'failed')
    assert.equal(resTo.status.update.preflightState, 'skipped')
    assert.match(resTo.status.update.error, /超时/)
    await k.close()
    k = null

    // 2) INFINITE_CODE_FOLLOW_LOCAL=0 -> follow.enabled=false and update returns HARNESS_UPDATE_MANUAL_ONLY.
    process.env.INFINITE_CODE_FOLLOW_LOCAL = '0'
    const dataOff = join(root, 'data-off')
    mkdirSync(dataOff, { recursive: true })
    kOff = await bootTestKernel({ root, dataDir: dataOff, ws, bin, home, env: { INFINITE_CODE_FOLLOW_LOCAL: '0' } })
    const stOff = (await kOff.rpc('get-state', {})).harnesses.find(h => h.id === 'kimi-acp').status
    assert.equal(stOff.follow.enabled, false)
    assert.equal(stOff.update.canUpdate, false)
    assert.equal(stOff.update.state, 'manual')
    assert.equal(stOff.update.installOrigin, 'follow-off')
    await assert.rejects(
      () => kOff.rpc('update-harness', { id: 'kimi-acp' }),
      err => err.code === 'HARNESS_UPDATE_MANUAL_ONLY' && err.status === 409,
    )
  } finally {
    timeoutGate.release()
    if (k) await k.close()
    if (kOff) await kOff.close()
    process.env.PATH = envBackup.PATH
    process.env.HOME = envBackup.HOME
    if (envBackup.INFINITE_CODE_FOLLOW_LOCAL === undefined) delete process.env.INFINITE_CODE_FOLLOW_LOCAL
    else process.env.INFINITE_CODE_FOLLOW_LOCAL = envBackup.INFINITE_CODE_FOLLOW_LOCAL
    removeTempRoot(root)
  }
})

test('k242 no-engine & queue pause: --no-engine rejects with HARNESS_UPDATE_UNAVAILABLE; queued cards wait for engine update lock and resume automatically', { timeout: 45_000 }, async () => {
  const root = makeTemp('ic-k242-q-')
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  const dataNoEng = join(root, 'data-noeng')
  const dataQ = join(root, 'data-q')
  const ws = join(root, 'ws')
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(dataNoEng, { recursive: true })
  mkdirSync(dataQ, { recursive: true })
  mkdirSync(ws, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))
  const updateGate = createFileGate(root, 'queued-update')
  writeFakeKimi(bin, { version: '1.0.0', nextVersion: '2.0.0', updateGate })

  const envBackup = { PATH: process.env.PATH, HOME: process.env.HOME, INFINITE_CODE_FOLLOW_LOCAL: process.env.INFINITE_CODE_FOLLOW_LOCAL }
  process.env.PATH = `${bin}:/usr/bin:/bin`
  process.env.HOME = home
  delete process.env.INFINITE_CODE_FOLLOW_LOCAL

  let coreNoEng = null
  let k = null
  try {
    // 1) --no-engine: canUpdate=false, state='manual', RPC rejects with 409 HARNESS_UPDATE_UNAVAILABLE.
    const reg = createHarnessRegistry({ dir: HARNESSES_DIR, log: { info() {}, warn() {}, error() {} } })
    coreNoEng = createCoreEngine({
      dataDir: dataNoEng,
      workspaceDir: ws,
      registry: reg,
      adapters: null,
      log: { info() {}, warn() {}, error() {} },
      discoveryEnv: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
      discoveryHome: home,
    })
    const stNoEng = (await coreNoEng.dispatchRpc('get-state', {})).harnesses.find(h => h.id === 'kimi-acp').status
    assert.equal(stNoEng.update.canUpdate, false)
    assert.equal(stNoEng.update.state, 'manual')
    await assert.rejects(
      () => coreNoEng.dispatchRpc('update-harness', { id: 'kimi-acp' }),
      err => err.code === 'HARNESS_UPDATE_UNAVAILABLE' && err.status === 409,
    )
    await coreNoEng.dispose()
    coreNoEng = null

    // 2) Queued non-code card targeting kimi-acp stays queued during kimi update and dispatches automatically after release.
    k = await bootTestKernel({ root, dataDir: dataQ, ws, bin, home })
    const st0 = await k.rpc('get-state', {})
    const builder = st0.agents.find(a => a.role === 'builder')
    const [bPrimary, ...bRest] = builder.modelConfigs?.length ? builder.modelConfigs : [{ id: 'cfg-b1' }]
    await k.rpc('save-agent', { id: builder.id, modelConfigs: [{ ...bPrimary, harness: 'kimi-acp', provider: '', model: '', effort: '', profile: '', baseUrl: '', customModel: false }, ...bRest] })

    const projDir = join(root, 'workspace-proj')
    mkdirSync(projDir, { recursive: true })
    const { project } = await k.rpc('add-project', { name: 'K242 Queue Test', mode: 'workspace', repoPath: projDir, autoDispatch: true })

    // The CLI holds the lock throughout a real queue drain.
    const upd = await k.rpc('update-harness', { id: 'kimi-acp', wait: false })
    assert.equal(upd.update.state, 'updating')
    await updateGate.waitReady()

    // Enqueue a card on kimi while the lock is held.
    const { todo } = await k.rpc('create-todo', {
      projectId: project.id,
      title: 'Queued during engine update',
      spec: 'Wait for engine update to finish then run on v2.0.0.',
      kind: 'question',
      agentId: builder.id,
    })
    // Place card in queued state while update holds the lock; verify drain skips it until the lock releases.
    k.core.db.updateTodo(todo.id, { phase: 'queued' })
    k.core.db.enqueueTodoBuild({ todoId: todo.id, projectId: project.id, configId: bPrimary.id })
    assert.deepEqual(await k.core.orchestrator.drainTodoQueue(), [])
    const during = (await k.rpc('get-state', {})).todos.find(t => t.id === todo.id)
    assert.equal(during.phase, 'queued', 'queued card must stay queued while engine update holds lock')
    assert.ok(k.core.db.listTodoQueue().some(row => row.todoId === todo.id))
    updateGate.release()

    // Once kimi update completes & releases lock, onLockReleased drains the queue automatically!
    await waitFor(async () => {
      const s = await k.rpc('get-state', {})
      const u = s.harnesses.find(h => h.id === 'kimi-acp')?.status?.update
      const card = s.todos.find(t => t.id === todo.id)
      return u?.state === 'succeeded' && card && card.phase !== 'queued'
    }, 20_000, 'queued card auto-dispatched after update lock released')
  } finally {
    if (!updateGate.isReleased()) updateGate.release()
    if (coreNoEng) await coreNoEng.dispose()
    if (k) await k.close()
    process.env.PATH = envBackup.PATH
    process.env.HOME = envBackup.HOME
    if (envBackup.INFINITE_CODE_FOLLOW_LOCAL === undefined) delete process.env.INFINITE_CODE_FOLLOW_LOCAL
    else process.env.INFINITE_CODE_FOLLOW_LOCAL = envBackup.INFINITE_CODE_FOLLOW_LOCAL
    removeTempRoot(root)
  }
})
