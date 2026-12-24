// @tier integration @area files
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { makeTempRoot } from './helpers/temp-dir.mjs'

// #78: the default home read roots are a fixed public list. Machine-local mounts (e.g. a NAS share) are opt-in
// through `$INFINITE_CODE_HOME/read-roots` or `INFINITE_CODE_EXTRA_FILE_ROOTS`; nothing extra by default.
const DEFAULT_HOME_ROOTS = [
  'projects',
  '.hermes/cache',
  '.hermes/workspace',
  '.hermes/skills',
  '.hermes-web-ui/plugins/global/plugin-data',
  'Documents',
  'Desktop',
  'Downloads',
  'Pictures',
]
const LOCAL_MOUNT = 'nas-share'
const moduleUrl = new URL('../src/local-files.mjs', import.meta.url).href

// Fresh process per scenario: the local config file is read once per process.
function probe({ home, kernelHome, env = {} }) {
  const code = `import { resolveAllowedReadRoots, resolveSafeLocalFile, localReadRoots } from ${JSON.stringify(moduleUrl)}
    import { closeSync } from 'node:fs'
    import { sep } from 'node:path'
    const home = ${JSON.stringify(home)}
    const roots = resolveAllowedReadRoots({ homeDir: home })
    // Drop ambient roots that contain the fixture (tmpdir, /tmp) so they cannot mask a missing root.
    const allowedRoots = roots.filter(p => !home.startsWith(p + sep))
    let readable = false
    try {
      const entry = resolveSafeLocalFile({ rawPath: home + '/${LOCAL_MOUNT}/note.md', homeDir: home, allowedRoots })
      closeSync(entry.fd)
      readable = true
    } catch (e) { readable = e.reason }
    console.log(JSON.stringify({ roots, readable, local: localReadRoots() }))`
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { ...process.env, INFINITE_CODE_EXTRA_FILE_ROOTS: '', INFINITE_CODE_HOME: kernelHome, ...env },
  }))
}

function setup(t) {
  const root = realpathSync.native(makeTempRoot('ic-roots-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  for (const rel of [...DEFAULT_HOME_ROOTS, LOCAL_MOUNT, 'Music']) mkdirSync(join(home, rel), { recursive: true })
  writeFileSync(join(home, LOCAL_MOUNT, 'note.md'), '# note')
  const kernelHome = join(root, 'kernel-home')
  mkdirSync(kernelHome)
  return { home, kernelHome }
}

const homeRoots = (roots, home) => roots.filter(p => p.startsWith(home + sep)).map(p => relative(home, p).split(sep).join('/')).sort()

test('#78 default read roots: exactly the public home list, no machine-local mount', t => {
  const { home, kernelHome } = setup(t)
  const out = probe({ home, kernelHome })
  assert.deepEqual(out.local, [])
  assert.deepEqual(homeRoots(out.roots, home), [...DEFAULT_HOME_ROOTS].sort())
  assert.equal(out.readable, 'outside_root')
})

test('#78 read-roots file under $INFINITE_CODE_HOME adds a home-relative mount; other defaults unchanged', t => {
  const { home, kernelHome } = setup(t)
  writeFileSync(join(kernelHome, 'read-roots'), `# machine-local\n${LOCAL_MOUNT}  # NAS\n\n~/${LOCAL_MOUNT}\n`)
  const out = probe({ home, kernelHome })
  assert.deepEqual(out.local, [LOCAL_MOUNT, `~/${LOCAL_MOUNT}`])
  assert.deepEqual(homeRoots(out.roots, home), [...DEFAULT_HOME_ROOTS, LOCAL_MOUNT].sort())
  assert.equal(out.readable, true)
})

test('#78 INFINITE_CODE_EXTRA_FILE_ROOTS env adds the mount without a config file', t => {
  const { home, kernelHome } = setup(t)
  const out = probe({ home, kernelHome, env: { INFINITE_CODE_EXTRA_FILE_ROOTS: join(home, LOCAL_MOUNT) } })
  assert.deepEqual(homeRoots(out.roots, home), [...DEFAULT_HOME_ROOTS, LOCAL_MOUNT].sort())
  assert.equal(out.readable, true)
})

test('#78 configured roots still go through the sensitive-path guard', t => {
  const { home, kernelHome } = setup(t)
  writeFileSync(join(kernelHome, 'read-roots'), `${LOCAL_MOUNT}\n`)
  writeFileSync(join(home, LOCAL_MOUNT, '.env'), 'TOKEN=x')
  const code = `import { resolveSafeLocalFile } from ${JSON.stringify(moduleUrl)}
    try { resolveSafeLocalFile({ rawPath: ${JSON.stringify(join(home, LOCAL_MOUNT, '.env'))}, homeDir: ${JSON.stringify(home)} }); console.log('open') }
    catch (e) { console.log(e.reason) }`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8', env: { ...process.env, INFINITE_CODE_EXTRA_FILE_ROOTS: '', INFINITE_CODE_HOME: kernelHome },
  }).trim()
  assert.equal(out, 'sensitive')
})
