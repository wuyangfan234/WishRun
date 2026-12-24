// Run with node scripts/readme-shots.mjs. Never connect to an existing workbench.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DB_FILENAME, openCoreDb } from '../src/core/db.mjs'
import { runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import { hasSecret } from '../src/shared/redact.mjs'
import {
  acquireRenderLock, fetchBounded, findChromium, freePorts, launchChromium, openPage, rpc, sleep, startKernel, stop, waitFor,
} from '../test/helpers/real-render.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const command = 'node check.mjs'

// An independent throwaway repository supplies both the actual patch and the test output.
async function exampleChange(root) {
  const repoPath = join(root, 'aurora-labs')
  const worktreePath = join(root, 'favorites')
  const branchName = 'feature/favorites'
  mkdirSync(repoPath)
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid', ...args],
    { cwd, encoding: 'utf8' }).trim()
  git(repoPath, 'init', '-q', '-b', 'trunk')
  writeFileSync(join(repoPath, 'sky.mjs'), `export function selectStars(stars) {
  return stars
}
`)
  git(repoPath, 'add', 'sky.mjs')
  git(repoPath, 'commit', '-qm', 'Start sky catalog')
  const baseSha = git(repoPath, 'rev-parse', 'HEAD')
  git(repoPath, 'worktree', 'add', '-q', '-b', branchName, worktreePath)
  writeFileSync(join(worktreePath, 'sky.mjs'), `export function selectStars(stars, favoritesOnly = false) {
  if (!favoritesOnly) return stars
  return stars.filter(star => star.favorite)
}
`)
  writeFileSync(join(worktreePath, 'check.mjs'), `import assert from 'node:assert/strict'
import { selectStars } from './sky.mjs'

const first = { id: 3, favorite: true }
const last = { id: 2, favorite: true }
const sky = [first, { id: 1 }, last]
assert.deepEqual(selectStars(sky, true), [first, last])
assert.deepEqual(selectStars([], true), [])
assert.deepEqual(selectStars(sky), [first, { id: 1 }, last])
console.log('通过  ·  收藏筛选 / 空星表 / 恢复全部')
`)
  git(worktreePath, 'add', 'sky.mjs', 'check.mjs')
  git(worktreePath, 'commit', '-qm', 'Filter favorites')
  const reviewSha = git(worktreePath, 'rev-parse', 'HEAD')
  const testGate = await runDeterministicTestGate({ command, cwd: worktreePath })
  assert.equal(testGate.executed, true, testGate.summary)
  assert.equal(testGate.exitCode, 0, testGate.outputTail)
  assert.ok(testGate.outputTail.includes('通过  ·  收藏筛选 / 空星表 / 恢复全部'), testGate.outputTail)
  console.log(command, testGate.summary)
  return { repoPath, worktreePath, branchName, baseSha, reviewSha, testGate }
}

// seed, render and compress are reused by scripts/site-assets.mjs so the site and README share one capture.
export async function seed({ base, dataDir }, root) {
  const call = async (name, input) => {
    const { result, error } = await rpc(base, name, input)
    assert.ok(result, name + ' ' + JSON.stringify(error))
    return result
  }
  // Check the server identity before the first write, even if another process took the port.
  const info = await waitFor(async () => (await fetchBounded(base + '/api/system/info')).json(), 'temporary kernel')
  assert.equal(info.dbPath, join(dataDir, DB_FILENAME))
  await call('save-settings', { onboardingCompleted: true })
  const { repoPath, ...change } = await exampleChange(root)
  const routes = [
    { id: 'swift', harness: 'Firefly-acp', model: 'sky-mini', effort: 'low' },
    { id: 'draft', harness: 'Skylight-acp', model: 'sky-air', effort: 'medium' },
    { id: 'focus', harness: 'Skylight-acp', model: 'sky-pro', effort: 'high' },
    { id: 'audit', harness: 'Firefly-acp', model: 'sky-max', effort: 'xhigh' },
  ]
  await call('save-agent', { id: 'agent-chief', name: '星图总管', modelConfigs: routes })
  await call('save-agent', { id: 'agent-builder', name: '织光', modelConfigs: [routes[1]] })
  await call('save-agent', { id: 'agent-reviewer', name: '巡星', modelConfigs: [routes[3]] })
  const { project } = await call('add-project', {
    name: 'aurora-labs', accent: '#136f62', repoPath, defaultBranch: 'trunk', testCommand: command,
    ownerAgentId: 'agent-builder', reviewerAgentId: 'agent-reviewer', autoDispatch: false,
  })
  const projectId = project.id
  await call('create-topic', { projectId, title: '观测手册与新手引导', autopilot: false })
  const { topic } = await call('create-topic', {
    projectId, title: '星图收藏', activeConfigId: 'focus', autopilot: false,
  })
  const topicId = topic.id
  const create = async (title, kind, extra = {}) =>
    (await call('create-todo', { projectId, topicId, title, kind, ...extra })).todo.id
  const ready = await create('梳理星表字段与亮度分级', 'research')
  const detail = await create('星图支持只看收藏', 'code', {
    spec: '开启「只看收藏」后隐藏未标星的天体。关闭筛选时，恢复原来的顺序。',
  })
  const active = await create('记住上次浏览的星区', 'code')
  const gestures = await create('调研单手缩放手势', 'research')
  await create('为收藏列表添加空状态', 'code', { dependsOn: [detail] })
  await create('编写夜间观测指南', 'content')

  // --no-engine cannot advance cards or answer messages. Use only the temporary DB for these
  // fictional display states. No engine events, usage, sessions or tool logs are synthesized.
  const db = openCoreDb({ dataDir })
  try {
    db.updateTodo(ready, { phase: 'done' })
    db.updateTodo(active, { phase: 'building' })
    db.updateTodo(gestures, { phase: 'building' })
    db.updateTodo(detail, {
      ...change, phase: 'review',
      review: { verdict: 'APPROVED', summary: '示例审查 · 过滤保留原始顺序，空列表也能正常返回。',
        reviewerAgentId: 'agent-reviewer', reviewedAt: Date.now(), headSha: change.reviewSha },
    })
    db.appendTopicMessage(topicId, { role: 'user', content: '今晚要带新手观星。能让大家提前选好想看的星星，到现场一键找到吗？' })
    db.appendTopicMessage(topicId, { role: 'assistant', content: `**白天选星，入夜后只看收藏。**

- 星图上点星标，随时加入或移出收藏。
- 开启筛选后保留星表顺序，方便按观测路线查找。
- 下次打开图鉴，回到上次浏览的星区。` })
    db.appendTopicMessage(topicId, { role: 'user', content: '先做筛选和位置记忆。没有收藏时，给一个回到完整星图的入口。' })
    db.appendTopicMessage(topicId, { role: 'assistant', content: `**收藏筛选已进入验收**，改动和测试结果见 #2。

位置记忆和手势调研可以并行。等筛选合入，再接上空列表的「查看全部」按钮。` })
  } finally { db.close() }
  const { diffs, headSha, clean } = await call('get-todo-diffs', { todoId: detail })
  assert.equal(headSha, change.reviewSha)
  assert.equal(clean, true)
  assert.equal(diffs.length, 2)
  const check = diffs.find(d => d.path === 'check.mjs')
  assert.equal(check?.additions, 10)
  console.log('示例提交', headSha, 'check.mjs', check.hunk.split('\n').find(line => line.startsWith('index ')))
  console.log('临时项目 1 · 话题 2 · Agent 3 · 任务卡 6 · diff', diffs.map(d => d.path))
  return { topicId, detail, headSha }
}

export async function render({ evaluate, send }, base, { topicId, detail, headSha }) {
  const shots = new Map()
  const wait = expr => waitFor(() => evaluate(expr), 10000, expr)
  const click = selector => evaluate(`document.querySelector('${selector}').click()`)
  const capture = async name => {
    await evaluate('document.fonts.ready.then(() => true)')
    await sleep(450)
    const text = await evaluate('document.body.innerText')
    assert.ok(!hasSecret(text) && !/https?:\/\/|\/Users\/|\/home\/|127\.0\.0\.1|localhost|\/api\//i.test(text), '页面含敏感文本')
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    shots.set(name, Buffer.from(data, 'base64'))
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
  for (const theme of ['dark', 'light']) {
    await send('Page.navigate', { url: base + '/?theme=' + theme + '&topic=' + topicId })
    await wait(`document.documentElement.dataset.theme === '${theme}' && document.querySelectorAll('[data-flip-id]').length === 6 && document.body.innerText.includes('收藏筛选已进入验收')`)
    assert.equal(await evaluate('new Set([...document.querySelectorAll("[data-flip-id]")].map(el => el.dataset.lane)).size'), 4)
    await capture('board-' + theme)
  }
  await click('[data-testid="topic-model-capsule"]')
  const pinned = `document.querySelector('.ic-model-option')?.matches('[aria-selected=true][data-config-id=focus]') &&
    document.querySelector('.ic-model-option-sub').innerText.startsWith('high')`
  await wait(pinned)
  // Search through the real input to exclude the host-specific list of uninstalled CLIs.
  await send('Input.insertText', { text: 'sky' })
  await wait(`${pinned} && document.querySelector('[data-testid=model-picker-search]').value === 'sky' &&
    !document.querySelector('[data-testid=model-picker-missing]') &&
    document.querySelectorAll('.ic-model-option').length === 4`)
  await capture('composer-model')
  await click('[data-testid="topic-model-capsule"]')
  await click(`[data-flip-id="${detail}"]`)
  await wait(`document.querySelector('[data-testid=todo-review-badge]')?.innerText === 'APPROVED' && document.querySelector('[data-testid=todo-test-gate-card]')?.innerText.includes('exit=0')`)
  assert.ok(await evaluate(`document.querySelector('[data-testid=todo-review-card]').innerText.includes('${headSha.slice(0, 8)}')`))
  await capture('card-detail')
  await evaluate(`[...document.querySelectorAll('.ic-drawer .ic-tab-btn')].find(el => el.innerText.includes('差异 (2)')).click()`)
  await wait(`document.querySelectorAll('.ic-diff-pre').length === 2`)
  await capture('card-diff')
  return shots
}

export function compress(input) {
  // Palette compression only. Keep every pixel at the original 2x resolution.
  return execFileSync('python3', ['-c', `
import sys
from PIL import Image
im = Image.open(sys.stdin.buffer).convert("RGB")
im.quantize(colors=256, dither=0).save(sys.stdout.buffer, format="PNG", optimize=True)
`], { input })
}

// A failed child can still have completed the atomic exchange before it exited.
function exchangeDirectories(staged, out, run) {
  run('python3', ['-c', `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
src, dst = map(os.fsencode, sys.argv[1:])
if sys.platform == "darwin":
    result = libc.renamex_np(src, dst, 2)  # RENAME_SWAP
elif sys.platform == "linux":
    result = libc.renameat2(-100, src, -100, dst, 2)  # AT_FDCWD, RENAME_EXCHANGE
else:
    sys.exit("当前平台不支持原子交换截图目录")
if result != 0:
    err = ctypes.get_errno()
    raise OSError(err, os.strerror(err))
`, staged, out])
}

const names = ['board-dark', 'board-light', 'card-detail', 'card-diff', 'composer-model']
const filenames = names.map(name => name + '.png')

function galleryState(dir) {
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return null
  assert.ok(stat.isDirectory(), '截图路径必须是普通目录')
  // accessSync alone also succeeds for a privileged user on a read-only directory.
  if (!(stat.mode & 0o222)) throw Object.assign(new Error('截图目录没有清理权限 ' + dir), { code: 'EACCES' })
  accessSync(dir, constants.W_OK | constants.X_OK)
  const files = readdirSync(dir).sort().map(name => {
    const file = join(dir, name)
    const entry = lstatSync(file)
    assert.ok(entry.isFile() && filenames.includes(name), '拒绝覆盖额外文件 ' + name)
    return { name, ino: entry.ino, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') }
  })
  return { dev: stat.dev, ino: stat.ino, mode: stat.mode, files }
}

function sameDirectory(path, original) {
  const current = lstatSync(path, { throwIfNoEntry: false })
  return current?.isDirectory() && current.dev === original.dev && current.ino === original.ino
}

function verifyPrepared(dir, prepared, expected) {
  const actual = galleryState(dir)
  assert.ok(actual?.dev === prepared.dev && actual.ino === prepared.ino, '暂存目录身份已变更')
  assert.deepEqual(actual.files.map(file => file.name), filenames, '暂存截图集合已变更')
  for (const file of actual.files) {
    assert.equal(file.sha256, expected.get(file.name), '暂存截图内容已变更 ' + file.name)
  }
}

// Inspect both names after an error, including a child killed just after rename.
// Only exchange a known pair. Never infer restoration from a child's exit status.
function recoverGallery({ staged, out, prepared, previous, backupPath, run }, cause) {
  let status = '交换状态不明'
  let rollbackError
  try {
    const swapped = sameDirectory(staged, previous) && sameDirectory(out, prepared)
    if (swapped) {
      status = '已交换，尚未确认回滚'
      try {
        exchangeDirectories(staged, out, run)
      } catch (error) {
        rollbackError = error
      }
    }
    if (!sameDirectory(out, previous) || !sameDirectory(staged, prepared)) {
      throw rollbackError || new Error('两侧目录身份与发布前不符')
    }
    status = swapped ? '目录已回滚' : '目录未交换'
    const restored = galleryState(out)
    assert.deepEqual(restored, previous,
      `原图库校验不一致，现有 ${restored?.files.length ?? 0} 张，原有 ${previous.files.length} 张`)
    return status
  } catch (error) {
    const paths = `正式目录 ${out}，暂存目录 ${staged}` + (backupPath ? '，保留 ZIP 备份 ' + backupPath : '')
    throw new AggregateError([cause, error],
      `${status}，无法确认完整恢复。请核对${paths}。${error.message}。发布错误为 ${cause.message}`)
  }
}

function removeGallery(dir, files) {
  for (const file of files) rmSync(join(dir, file), { force: true })
  rmdirSync(dir)
}

// Keep one complete backup until every old file is gone. A ZIP can be unlinked atomically.
function archiveGallery(dir, files, run) {
  const archive = dir + '.zip'
  run('python3', ['-c', `
import os, sys, zipfile
with zipfile.ZipFile(sys.argv[2], 'x') as archive:
    for name in sys.argv[3:]:
        archive.write(os.path.join(sys.argv[1], name), name)
`, dir, archive, ...files])
  return archive
}

export function publishShots(shots, out, compressPng = compress, run = execFileSync) {
  assert.deepEqual([...shots.keys()].sort(), names, '必须一次发布完整的五张截图')
  mkdirSync(dirname(out), { recursive: true })
  const previous = galleryState(out)
  const staged = mkdtempSync(join(dirname(out), '.readme-'))
  const prepared = lstatSync(staged)
  const expected = new Map()
  let discardStaged = true
  try {
    for (const [name, input] of shots) {
      const png = compressPng(input)
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2880, 1800])
      assert.ok(png.length <= 400000, name + ' exceeds 400 KB')
      if (!sameDirectory(staged, prepared)) {
        return { published: false, backupPath: null, reason: '暂存目录身份已变更 ' + staged }
      }
      const filename = name + '.png'
      expected.set(filename, createHash('sha256').update(png).digest('hex'))
      writeFileSync(join(staged, filename), png, { flag: 'wx' })
      console.log(name, png.length)
    }
    try {
      verifyPrepared(staged, prepared, expected)
    } catch (error) {
      discardStaged = false
      return { published: false, backupPath: null, reason: `${error.message}，取消发布并保留暂存目录 ${staged}` }
    }
    assert.deepEqual(galleryState(out), previous, '压缩期间目标图库已变更，取消发布')
    chmodSync(staged, previous ? previous.mode & 0o777 : 0o755)
    if (!previous) {
      renameSync(staged, out)
      return { published: true, backupPath: null }
    }

    const files = previous.files.map(file => file.name)
    let backupPath
    discardStaged = false
    try {
      exchangeDirectories(staged, out, run)
      assert.deepEqual(galleryState(staged), previous, '交换时原图库已变更')
      backupPath = archiveGallery(staged, files, run)
      assert.deepEqual(galleryState(staged), previous, '备份时原图库已变更')
      verifyPrepared(out, prepared, expected)
    } catch (error) {
      const status = recoverGallery({ staged, out, prepared, previous, backupPath, run }, error)
      discardStaged = true
      if (backupPath) rmSync(backupPath)
      throw new Error(`${status}，原图库已核验完整 ${out}。发布错误为 ${error.message}`, { cause: error })
    }

    // The new gallery is committed. A partial cleanup must never cause a rollback.
    try {
      removeGallery(staged, files)
      rmSync(backupPath)
      return { published: true, backupPath: null }
    } catch (error) {
      console.warn('截图已发布，旧图清理失败，完整备份保留在 ' + backupPath, error.message)
      return { published: true, backupPath }
    }
  } finally {
    // Only discard our own staging directory, never a swapped-out original.
    if (discardStaged && sameDirectory(staged, prepared)) removeGallery(staged, filenames)
  }
}

async function main() {
  const binary = findChromium()
  assert.ok(binary, '请将 INFINITE_CODE_CHROMIUM 设为本机 Chromium 可执行文件路径')
  const release = await acquireRenderLock()
  const home = process.env.HOME
  let root, kernel, browser, page
  try {
    root = mkdtempSync(join(tmpdir(), 'ic-readme-'))
    const [port, mcpPort] = await freePorts(2)
    for (const key of Object.keys(process.env)) if (/^(GIT_|INFINITE_CODE_)/.test(key)) delete process.env[key]
    Object.assign(process.env, { HOME: root, INFINITE_CODE_HOME: root, INFINITE_CODE_HOST: '127.0.0.1' })
    kernel = startKernel({ repo, root, port, mcpPort })
    const fixture = await seed(kernel, root)
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const shots = await render(page, kernel.base, fixture)
    if (home) process.env.HOME = home
    const result = publishShots(shots, join(repo, 'docs/assets/readme'))
    if (!result.published) throw new Error(result.reason)
  } finally {
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    release()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
