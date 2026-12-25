// @tier integration @area ops
// #377 src/core/release-source.mjs: which release, from where, and whether what arrived is it. GitHub is a function here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RELEASE_TAG, downloadArchive, gitTreeId, resolveRelease } from '../src/core/release-source.mjs'
import { put } from './helpers/release-sandbox.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const [TAG_OBJECT, COMMIT, TREE] = ['a', 'b', 'c'].map(c => c.repeat(40))
const API = 'https://api.github.com/repos/wuyangfan234/WishRun/git'
const ARCHIVE = 'https://github.com/wuyangfan234/WishRun/archive/refs/tags/v1.2.3.tar.gz'
const CODELOAD = 'https://codeload.github.com/wuyangfan234/WishRun/tar.gz/refs/tags/v1.2.3'
const redirect = (location, status = 302) => new Response(null, { status, headers: { location } })

/** answers: URL → a function making the response, or a list of them used up in order (the last one stays). */
function github(answers) {
  const calls = []
  return {
    calls,
    async fetchImpl(url, options) {
      calls.push({ url, ...options })
      const answer = answers[url]
      if (!answer) throw new Error(`unexpected request: ${url}`)
      return (Array.isArray(answer) ? (answer.length > 1 ? answer.shift() : answer[0]) : answer)(options)
    },
  }
}
const annotated = {
  [`${API}/ref/tags/v1.2.3`]: () => Response.json({ object: { type: 'tag', sha: TAG_OBJECT } }),
  [`${API}/tags/${TAG_OBJECT}`]: () => Response.json({ object: { type: 'commit', sha: COMMIT } }),
  [`${API}/commits/${COMMIT}`]: () => Response.json({ sha: COMMIT, tree: { sha: TREE } }),
}

test('#377 只认 vX.Y.Z 正式版标签', async () => {
  for (const tag of ['v0.2.12', 'v10.0.0']) assert.match(tag, RELEASE_TAG)
  const { fetchImpl, calls } = github({})
  for (const tag of ['0.2.12', 'v1.2', 'v01.2.3', 'v1.2.3-rc.1', 'v1.2.3+build', 'v1.2.3/../x', 'v1.2.3\n', '--output=x', 'latest', '']) {
    assert.doesNotMatch(tag, RELEASE_TAG)
    await assert.rejects(resolveRelease(tag, { fetchImpl }), /不是 vX\.Y\.Z/)
  }
  assert.equal(calls.length, 0)
})

test('#377 标签解析到提交和目录树，请求不带凭据', async () => {
  const { fetchImpl, calls } = github(annotated)
  assert.deepEqual(await resolveRelease('v1.2.3', { fetchImpl }), { tag: 'v1.2.3', commit: COMMIT, tree: TREE, url: ARCHIVE })
  assert.equal(calls.length, 3)
  for (const call of calls) {
    assert.deepEqual([call.method, call.credentials, call.redirect], ['GET', 'omit', 'manual'])
    assert.deepEqual(Object.keys(call.headers).sort(), ['Accept', 'User-Agent'])
  }
  const light = github({ ...annotated, [`${API}/ref/tags/v1.2.3`]: () => Response.json({ object: { type: 'commit', sha: COMMIT } }) })
  assert.equal((await resolveRelease('v1.2.3', light)).commit, COMMIT)
  assert.equal(light.calls.length, 2)
})

test('#377 标签不存在、应答不可信或限流时给出原因，不重试', async () => {
  const ref = `${API}/ref/tags/v1.2.3`
  const cases = [
    [{ [ref]: () => new Response('{}', { status: 404 }) }, /没有标签 v1\.2\.3/],
    [{ [ref]: () => new Response('{}', { status: 403 }) }, /限制了访问次数/],
    [{ [ref]: () => new Response('{}', { status: 429 }) }, /限制了访问次数/],
    [{ [ref]: () => Response.json({ object: { type: 'tree', sha: TREE } }) }, /没有给出标签/],
    [{ [ref]: () => Response.json({ object: { type: 'commit', sha: '../../x' } }) }, /没有给出标签/],
    [{ ...annotated, [`${API}/commits/${COMMIT}`]: () => Response.json({ sha: TAG_OBJECT, tree: { sha: TREE } }) }, /没有给出标签/],
    [{ [ref]: () => redirect('https://api.github.com.evil.example/x') }, /不在白名单内/],
  ]
  for (const [answers, message] of cases) {
    const gh = github(answers)
    await assert.rejects(resolveRelease('v1.2.3', { ...gh, delays: [0, 0] }), message)
    assert.ok(gh.calls.length <= 3 && new Set(gh.calls.map(c => c.url)).size === gh.calls.length, 'asked once each')
  }
})

test('#377 下载只经过白名单里的 HTTPS 地址', async t => {
  const { root } = tempDir(t, 'ic-k377-')
  const file = join(root, 'a.tar.gz')
  for (const location of [
    'http://codeload.github.com/x', 'https://evil.example/x', 'https://codeload.github.com.evil.example/x', 'https://codeload.github.com:8443/x',
    'https://user:pw@codeload.github.com/x', 'https://127.0.0.1/x', 'file:///etc/hosts', '//evil.example/x', 'https://api.github.com/x',
  ]) {
    const gh = github({ [ARCHIVE]: () => redirect(location) })
    await assert.rejects(downloadArchive(ARCHIVE, file, { ...gh, delays: [0] }), err => {
      assert.match(err.message, /不在白名单内/, location)
      assert.doesNotMatch(err.message, /user|pw/)
      return true
    })
    assert.equal(gh.calls.length, 1, `${location} was never requested`)
  }
  const loop = github({ [ARCHIVE]: () => redirect(ARCHIVE) })
  await assert.rejects(downloadArchive(ARCHIVE, file, { ...loop, delays: [0] }), /重定向无效或次数过多/)
  assert.equal(loop.calls.length, 4)
})

test('#377 下载进度：没有总大小时不编造，记录真实 SHA-256', async t => {
  const { root } = tempDir(t, 'ic-k377-')
  const file = join(root, 'a.tar.gz')
  const body = Buffer.from('0123456789')
  const stream = () => new ReadableStream({ start(c) { c.enqueue(body.subarray(0, 4)); c.enqueue(body.subarray(4)); c.close() } })
  for (const [headers, total] of [[{}, null], [{ 'content-length': '10' }, 10], [{ 'content-length': '7', 'content-encoding': 'gzip' }, null]]) {
    const seen = []
    const gh = github({ [ARCHIVE]: () => redirect(CODELOAD), [CODELOAD]: () => new Response(stream(), { headers }) })
    const r = await downloadArchive(ARCHIVE, file, { ...gh, onProgress: p => seen.push(p) })
    assert.deepEqual(r, { bytes: 10, sha256: createHash('sha256').update(body).digest('hex') })
    assert.deepEqual(readFileSync(file), body)
    assert.deepEqual(seen, [0, 4, 10].map(received => ({ received, total })))
  }
})

test('#377 下载中断会有限重试，从头写起；不能自愈的错误不重试', async t => {
  const { root } = tempDir(t, 'ic-k377-')
  const file = join(root, 'a.tar.gz')
  const good = () => new Response('good')
  const failures = {
    'connection refused': [() => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }) }, /无法连接 github\.com（ECONNRESET）/],
    'HTTP 502': [() => new Response('', { status: 502 }), /HTTP 502/],
    'cut short': [() => new Response('half', { headers: { 'content-length': '10' } }), /下载不完整（收到 4 字节，应为 10）/],
    'empty': [() => new Response(new Uint8Array(0)), /下载不完整/],
    'broken stream': [() => new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('half')) }, pull(c) { c.error(new TypeError('terminated')) } })), /下载中断（terminated）/],
    'stalled': [({ signal }) => new Response(new ReadableStream({ start(c) { signal.addEventListener('abort', () => c.error(signal.reason)) } })), /秒没有收到数据/],
  }
  for (const [name, [failure, message]] of Object.entries(failures)) {
    // The stall limit is wall clock and also covers our own file writes. On a busy machine 50 ms can pass before any other
    // failure is seen, and it is then reported as a stall. So only the case that waits for the limit gets a short one.
    const stallMs = name === 'stalled' ? 50 : undefined
    const again = github({ [ARCHIVE]: [failure, good] })
    assert.equal((await downloadArchive(ARCHIVE, file, { ...again, delays: [0], stallMs })).bytes, 4, name)
    assert.equal(readFileSync(file, 'utf8'), 'good', name)
    const never = github({ [ARCHIVE]: failure })
    await assert.rejects(downloadArchive(ARCHIVE, file, { ...never, delays: [0, 0], stallMs }), message, name)
    assert.equal(never.calls.length, 3, name)
  }
  const missing = github({ [ARCHIVE]: () => new Response('', { status: 404 }) })
  await assert.rejects(downloadArchive(ARCHIVE, file, { ...missing, delays: [0] }), /HTTP 404/)
  assert.equal(missing.calls.length, 1)
})

test('#377 目录树校验值与 git 一致，任何改动都会变', { skip: process.platform === 'win32' && 'POSIX only' }, t => {
  const { root } = tempDir(t, 'ic-k377-')
  const repo = join(root, 'repo')
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  mkdirSync(repo)
  // The names are what Git's order is about: `a` is a directory and sorts as `a/`, after `a-b` and `a.txt`.
  put(repo, { 'a/x': '1', 'a-b': '2', 'a.txt': '3', 'a0': '4', '中文 名.md': '5', 'run.sh': '#!/bin/sh\n', 'empty': '', 'z/deep/er': Buffer.from([0, 255, 10]) })
  chmodSync(join(repo, 'run.sh'), 0o755)
  symlinkSync('a/x', join(repo, 'link'))
  git('init', '-q')
  git('add', '-A')
  const tree = git('write-tree')
  const unpacked = join(root, 'unpacked')
  mkdirSync(unpacked)
  execFileSync('/bin/sh', ['-c', `git -C "$1" archive --format=tar ${tree} | tar -xf - -C "$2"`, 'sh', repo, unpacked])
  assert.equal(gitTreeId(unpacked), tree)

  const undo = [
    [() => writeFileSync(join(unpacked, 'a/x'), '1 '), () => writeFileSync(join(unpacked, 'a/x'), '1')],
    [() => chmodSync(join(unpacked, 'a.txt'), 0o755), () => chmodSync(join(unpacked, 'a.txt'), 0o644)],
  ]
  for (const [change, back] of undo) {
    change()
    assert.notEqual(gitTreeId(unpacked), tree)
    back()
    assert.equal(gitTreeId(unpacked), tree)
  }
  writeFileSync(join(unpacked, 'extra'), '')
  assert.notEqual(gitTreeId(unpacked), tree)
})
