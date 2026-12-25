// @tier integration @area ops
// #377 The in-app update from the click to the end, with the real deploy-release and deploy-watchdog processes in the
// private world of test/helpers/release-sandbox.mjs. Only two things stand in for the outside: GitHub, whose answers
// come from the repo of the sandbox, and launchd.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSelfUpdater } from '../src/core/self-update.mjs'
import { isProcessAlive } from '../src/lock.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { put, releaseSandbox } from './helpers/release-sandbox.mjs'

const posixTest = (name, fn) => test(name, { skip: process.platform === 'win32' && 'POSIX only' }, fn)
const DEPLOY = new URL('../scripts/deploy-release.mjs', import.meta.url)

// The deploy-release.mjs that the kernel under test starts: the real one, with another fetch.
const deployWithFakeGithub = `import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const answers = JSON.parse(readFileSync(new URL('../github.json', import.meta.url), 'utf8'))
globalThis.fetch = async url => {
  const a = answers[url]
  if (!a) return new Response('{}', { status: 404 })
  if (a.hang) return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1000)); setInterval(() => {}, 1000) } }))
  if (a.location) return new Response(null, { status: 302, headers: { location: a.location } })
  return a.file ? new Response(readFileSync(a.file)) : Response.json(a)
}
process.argv[1] = fileURLToPath(${JSON.stringify(DEPLOY.href)})
if (!process.argv.includes('--build-only')) process.argv.push('--err-log', answers.errLog, '--window', '60', '--stable', '1')
await import(${JSON.stringify(DEPLOY.href)})
`

async function setup(t) {
  const k = await releaseSandbox(t, 'ic-k377-')
  const live = await k.live()
  const app = join(k.root, 'app')
  put(app, { 'scripts/deploy-release.mjs': deployWithFakeGithub })
  const update = { updateAvailable: true }
  // npm passes this on. The cache of the person running the tests stays as it is.
  const cache = process.env.npm_config_cache
  process.env.npm_config_cache = join(k.root, 'npm-cache')
  t.after(() => { if (cache === undefined) delete process.env.npm_config_cache; else process.env.npm_config_cache = cache })

  /** Makes `version` the latest public release. archive: the commit the download holds. says: the version in its package.json. */
  function publish(version, mode, { archive, hang, says = version } = {}) {
    const tag = `v${version}`
    const sha = k.commit(mode, {
      'package.json': JSON.stringify({ name: 'fake', version: says, scripts: { 'build:web': 'node frontend/build.mjs' } }),
      // A package that npm ci installs without a network. Its install script must not run.
      'frontend/package.json': JSON.stringify({ name: 'web', version: '1.0.0', dependencies: { dep: 'file:../vendor/dep' } }),
      'frontend/package-lock.json': JSON.stringify({
        name: 'web', version: '1.0.0', lockfileVersion: 3, requires: true,
        packages: { '': { name: 'web', version: '1.0.0', dependencies: { dep: 'file:../vendor/dep' } }, '../vendor/dep': { name: 'dep', version: '1.0.0', hasInstallScript: true }, 'node_modules/dep': { resolved: '../vendor/dep', link: true } },
      }),
      'vendor/dep/package.json': JSON.stringify({ name: 'dep', version: '1.0.0', scripts: { install: 'touch ../../installed-script-ran' } }),
      'vendor/dep/index.js': 'from the release',
    })
    const file = join(k.root, `${tag}.tar.gz`)
    k.git('archive', '--format=tar.gz', `--prefix=WishRun-${version}/`, '--output', file, archive ?? sha)
    const api = 'https://api.github.com/repos/wuyangfan234/WishRun/git'
    const url = `https://github.com/wuyangfan234/WishRun/archive/refs/tags/${tag}.tar.gz`
    writeFileSync(join(app, 'github.json'), JSON.stringify({
      errLog: k.errLog,
      [`${api}/ref/tags/${tag}`]: { object: { type: 'tag', sha: 'f'.repeat(40) } },
      [`${api}/tags/${'f'.repeat(40)}`]: { object: { type: 'commit', sha } },
      [`${api}/commits/${sha}`]: { sha, tree: { sha: k.git('rev-parse', `${sha}^{tree}`) } },
      [url]: { location: `https://codeload.github.com/${tag}` },
      [`https://codeload.github.com/${tag}`]: hang ? { hang } : { file },
    }))
    Object.assign(update, { latestVersion: version, latestTag: tag })
    return sha
  }
  /** The updater as the kernel of `commit` has it. */
  function kernel(commit) {
    const updater = createSelfUpdater({
      dataDir: k.dataDir, getUpdate: () => ({ ...update }), log: null, root: app, layout: { releases: k.releases, commit }, platform: 'darwin',
      restartArgs: () => ['--restart-command', `/bin/kill -USR2 ${process.pid}`], probeUp: async () => ({ pid: process.pid, sha: commit }), idlePollMs: 20,
    })
    updater.setPort(k.port)
    t.after(() => updater.stop())
    return updater
  }
  const recordFile = join(k.dataDir, 'self-update.json')
  const record = () => JSON.parse(readFileSync(recordFile, 'utf8'))
  /** Every state on the way, up to the hand-over and then as the kernel `after` sees it. */
  async function follow(updater, after) {
    const seen = []
    const note = s => { if (seen.at(-1)?.phase !== s.phase || seen.at(-1)?.step !== s.step) seen.push(s); return s }
    const final = s => ['succeeded', 'rolled_back', 'failed'].includes(s.phase) && s
    const first = await waitUntil(() => { const s = note(updater.getStatus()); return final(s) || (existsSync(recordFile) && record().report && s) }, { timeoutMs: 60_000, label: 'the hand-over' })
    const last = final(first) || await waitUntil(() => final(note(kernel(after).getStatus())), { timeoutMs: 60_000, label: 'the end' })
    return { seen, last, phases: [...new Set(seen.map(s => s.phase))] }
  }
  return { ...k, live, publish, kernel, follow, record, recordFile }
}

posixTest('#377 一键更新成功：下载公开版、核对目录树、构建、切换，由新内核确认结果', async t => {
  const k = await setup(t)
  const next = k.publish('99.0.0', 'ok')
  const u = k.kernel(k.live.sha)
  await u.act({ action: 'start', version: '99.0.0' })
  const { seen, last, phases } = await k.follow(u, next)
  assert.equal(last.phase, 'succeeded', JSON.stringify(last.failure))
  const order = ['downloading', 'verifying', 'installing', 'switching', 'restarting', 'verifying_health', 'succeeded']
  assert.deepEqual(phases, order.filter(p => phases.includes(p)), 'never backwards')
  for (const p of ['downloading', 'installing', 'switching', 'verifying_health']) assert.ok(phases.includes(p), p)
  const size = last.download.received
  assert.ok(size > 0)
  assert.ok(seen.filter(s => s.phase === 'downloading' && s.download).every(s => s.download.total === null), 'the server gave no size')

  assert.equal(k.current(), next)
  assert.equal((await k.up(next)).sha, next)
  const meta = JSON.parse(readFileSync(join(k.releases, next, '.release-meta.json'), 'utf8'))
  assert.deepEqual([meta.source.tag, meta.source.commit, meta.source.officialSha256], ['v99.0.0', next, null])
  assert.deepEqual(last.archive, { url: meta.source.url, tree: k.git('rev-parse', `${next}^{tree}`), sha256: meta.source.archiveSha256, official: null })
  assert.equal(JSON.parse(readFileSync(join(k.releases, next, 'web/dist/app.js'), 'utf8')).dep, 'from the release')
  assert.ok(!existsSync(join(k.releases, next, 'installed-script-ran')) && !existsSync(join(k.releases, next, 'frontend/node_modules')))
  assert.deepEqual(k.leftovers(), [])
  assert.equal(k.git('status', '--porcelain'), '', 'the repo was not touched')
})

posixTest('#377 新版起不来：自动回滚并保留原因；再更新到不可逆的版本，旧版也起不来时如实报失败', async t => {
  const k = await setup(t)
  const u = k.kernel(k.live.sha)
  k.publish('99.0.0', 'crash')
  await u.act({ action: 'start', version: '99.0.0' })
  const crashed = (await k.follow(u, k.live.sha)).last
  assert.deepEqual([crashed.phase, crashed.failure.stage, crashed.failure.exitCode, crashed.database.restoreRequired], ['rolled_back', 'verifying_health', 3, false])
  assert.equal(k.current(), k.live.sha)
  await k.up(k.live.sha)

  k.publish('99.0.1', 'irreversible')
  const again = k.kernel(k.live.sha)
  await again.act({ action: 'start', version: '99.0.1' })
  const { last } = await k.follow(again, k.live.sha)
  assert.deepEqual([last.phase, last.failure.exitCode, last.database.restoreRequired], ['failed', 4, true])
  assert.match(last.failure.message, /DB_MIGRATION_FAILED[\s\S]*回滚后：DB_SCHEMA_NEWER/)
  assert.match(last.failure.log, /migration_failed/)
  assert.match(last.commands.find(c => c.id === 'restore').command, /restore-backup\.mjs' --group '.+deploy-/)
  assert.equal(k.current(), k.live.sha)
})

posixTest('#377 内容不符、版本不符、标签不存在：不切换、不重启、不留文件', async t => {
  const k = await setup(t)
  const u = k.kernel(k.live.sha)
  const before = readdirSync(k.releases).filter(name => name !== 'reports').sort()
  const attempt = async version => {
    await u.act({ action: 'start', version })
    return (await k.follow(u)).last
  }
  k.publish('99.0.0', 'ok', { archive: k.live.sha })
  const tampered = await attempt('99.0.0')
  assert.deepEqual([tampered.phase, tampered.failure.stage, tampered.failure.exitCode], ['failed', 'verifying', 1])
  assert.match(tampered.failure.message, /与标签 v99\.0\.0 的提交不一致，已丢弃/)

  k.publish('99.0.1', 'ok', { says: '99.0.0' })
  assert.match((await attempt('99.0.1')).failure.message, /package\.json 写的是 99\.0\.0/)
  k.publish('99.0.2', 'ok')
  writeFileSync(join(k.root, 'app', 'github.json'), '{}')
  const missing = await attempt('99.0.2')
  assert.match(missing.failure.message, /公开仓 .+ 没有标签 v99\.0\.2/)
  assert.equal(missing.failure.stage, 'downloading')

  assert.deepEqual(readdirSync(k.releases).filter(name => name !== 'reports').sort(), before)
  assert.deepEqual([k.current(), (await k.up(k.live.sha)).pid], [k.live.sha, k.live.pid])
})

posixTest('#377 下载中取消：真实脚本和它的子进程都结束，残留被清理', async t => {
  const k = await setup(t)
  k.publish('99.0.0', 'ok', { hang: true })
  const u = k.kernel(k.live.sha)
  await u.act({ action: 'start', version: '99.0.0' })
  await waitUntil(() => u.getStatus().download, { timeoutMs: 20_000, label: 'the download' })
  const pid = k.record().childPid
  assert.ok(isProcessAlive(pid) && k.leftovers().some(name => name.includes('staging')))
  assert.equal((await u.act({ action: 'cancel' })).phase, 'available')
  assert.ok(!isProcessAlive(pid))
  await waitUntil(() => !k.leftovers().some(name => name.includes('staging')), { label: 'the staging directory is gone' })
  assert.deepEqual([k.current(), (await k.up(k.live.sha)).pid], [k.live.sha, k.live.pid])

  // The lock of the killed script does not block the next one.
  const next = k.publish('99.0.0', 'ok')
  await u.act({ action: 'start', version: '99.0.0' })
  assert.equal((await k.follow(u, next)).last.phase, 'succeeded')
})
