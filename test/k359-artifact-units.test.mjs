// @tier unit
// #359 Building blocks of published artifacts: signed preview links, the ZIP writer and the self-containment check.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { findUnbundledRefs } from '../src/core/artifacts.mjs'
import { createPreviewSigner, PREVIEW_KEY_FILE, PREVIEW_TTL_MS, previewUrls } from '../src/shared/preview-token.mjs'
import { createZipWriter } from '../src/shared/zip.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const ID = 'art-0123abcd'

test('#359 预览令牌：绑定产物、版本与到期时间，过期、篡改、换版本、换产物一律无效', t => {
  const { root: dataDir } = tempDir(t, 'ic-k359-token-')
  let clock = 1_800_000_000_000
  const signer = createPreviewSigner({ dataDir, now: () => clock })
  const { token, expiresAt } = signer.sign(ID, 3)
  assert.equal(expiresAt, clock + PREVIEW_TTL_MS)
  assert.equal(PREVIEW_TTL_MS, 60 * 60 * 1000)
  assert.equal(signer.verify(ID, token), 3)

  const [version, expiry, mac] = token.split('.')
  const flipped = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1)
  for (const bad of [
    `2.${expiry}.${mac}`, `${version}.${Number(expiry) + 1}.${mac}`, `${version}.${expiry}.${flipped}`,
    `${version}.${expiry}`, `${version}.${expiry}.`, `0${version}.${expiry}.${mac}`, `${token}x`, '', undefined,
  ]) assert.equal(signer.verify(ID, bad), 0, String(bad))
  assert.equal(signer.verify('art-0123abce', token), 0, 'another artifact')

  clock = expiresAt - 1
  assert.equal(signer.verify(ID, token), 3, 'last valid millisecond')
  clock = expiresAt
  assert.equal(signer.verify(ID, token), 0, 'expired')
  assert.deepEqual(previewUrls(ID, token), { viewUrl: `/artifact/${ID}/${token}`, frameUrl: `/preview/${ID}/${token}/` })
})

test('#359 预览密钥：0600 落盘、重启后沿用，删除密钥即作废全部链接，损坏时报错', t => {
  const { root: dataDir } = tempDir(t, 'ic-k359-key-')
  const file = join(dataDir, PREVIEW_KEY_FILE)
  assert.equal(createPreviewSigner({ dataDir }).verify(ID, `1.1800000000000.${'A'.repeat(43)}`), 0, 'no key yet')
  const { token } = createPreviewSigner({ dataDir }).sign(ID, 1)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(createPreviewSigner({ dataDir }).verify(ID, token), 1, 'a restarted kernel accepts the link')
  rmSync(file)
  assert.equal(createPreviewSigner({ dataDir }).verify(ID, token), 0)
  createPreviewSigner({ dataDir }).sign(ID, 1)
  assert.equal(createPreviewSigner({ dataDir }).verify(ID, token), 0, 'a new key does not revive old links')
  writeFileSync(file, 'broken')
  assert.throws(() => createPreviewSigner({ dataDir }).sign(ID, 1), /密钥文件已损坏/)
})

// Independent reader: walks the central directory and cross-checks every local header.
function readZip(zip) {
  const end = zip.length - 22
  assert.equal(zip.readUInt32LE(end), 0x06054b50)
  const count = zip.readUInt16LE(end + 10)
  const entries = new Map()
  let at = zip.readUInt32LE(end + 16)
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50)
    const nameLength = zip.readUInt16LE(at + 28)
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength)
    const local = zip.readUInt32LE(at + 42)
    assert.equal(zip.readUInt32LE(local), 0x04034b50)
    assert.deepEqual(zip.subarray(local + 4, local + 28), zip.subarray(at + 6, at + 30), `${name}: headers agree`)
    const start = local + 30 + nameLength
    const packed = zip.subarray(start, start + zip.readUInt32LE(at + 20))
    const data = zip.readUInt16LE(at + 10) === 8 ? inflateRawSync(packed) : Buffer.from(packed)
    assert.equal(data.length, zip.readUInt32LE(at + 24))
    assert.equal(crc32(data), zip.readUInt32LE(at + 16), `${name}: CRC`)
    entries.set(name, { data, method: zip.readUInt16LE(at + 10), utf8: Boolean(zip.readUInt16LE(at + 8) & 0x0800), date: zip.readUInt16LE(at + 14), time: zip.readUInt16LE(at + 12) })
    at += 46 + nameLength
  }
  assert.equal(at, end)
  return entries
}

test('#359 ZIP：压缩与存储条目、中文名、空文件、空目录都能读回且 CRC 一致，时间戳按北京时间', async () => {
  const chunks = []
  const zip = createZipWriter(chunk => { chunks.push(chunk) }, { mtimeMs: Date.UTC(2026, 11, 31, 17, 30, 10) })
  const noise = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
  await zip.addDirectory('空目录')
  await zip.add('index.html', Buffer.from('<p>你好</p>'.repeat(500)))
  await zip.add('资源/图 1.bin', noise)
  await zip.add('empty.txt', Buffer.alloc(0))
  const size = await zip.finish()
  const bytes = Buffer.concat(chunks)
  assert.equal(size, bytes.length)
  const entries = readZip(bytes)
  assert.deepEqual([...entries.keys()], ['空目录/', 'index.html', '资源/图 1.bin', 'empty.txt'])
  assert.equal(entries.get('index.html').data.toString(), '<p>你好</p>'.repeat(500))
  assert.deepEqual(entries.get('资源/图 1.bin').data, noise)
  assert.deepEqual([...entries.values()].map(e => e.method), [0, 8, 0, 0], 'incompressible and empty entries are stored')
  assert.ok([...entries.values()].every(e => e.utf8))
  const { date, time } = entries.get('index.html')
  assert.deepEqual([1980 + (date >> 9), (date >> 5) & 15, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2], [2027, 1, 1, 1, 30, 10])
})

test('#359 自包含检查：外站脚本、样式、图片、模块与 import map 都被找出，普通链接和文本不误报', () => {
  const remote = html => findUnbundledRefs(html).remote
  for (const [html, url] of [
    ['<script src="https://cdn.example/a.js"></script>', 'https://cdn.example/a.js'],
    ["<SCRIPT defer src='//cdn.example/a.js'></SCRIPT>", '//cdn.example/a.js'],
    ['<script src=http://cdn.example/a.js></script>', 'http://cdn.example/a.js'],
    ['<link rel="stylesheet" href="https://cdn.example/a.css">', 'https://cdn.example/a.css'],
    ['<link href="https://fonts.example/css2?family=A" rel=stylesheet>', 'https://fonts.example/css2?family=A'],
    ['<img srcset="a.png 1x, https://img.example/b.png 2x">', 'https://img.example/b.png'],
    ['<iframe src="https://video.example/embed"></iframe>', 'https://video.example/embed'],
    ['<style>@import url("https://cdn.example/a.css");</style>', 'https://cdn.example/a.css'],
    ['<script type="module">import React from "https://esm.example/react"</script>', 'https://esm.example/react'],
    ['<script type="module">const m = await import("https://esm.example/x")</script>', 'https://esm.example/x'],
    ['<script type="importmap">{"imports":{"react":"https://esm.example/react"}}</script>', 'https://esm.example/react'],
  ]) assert.deepEqual(remote(html), [url], html)
  assert.deepEqual(findUnbundledRefs(`
    <a href="https://example.com">site</a><link rel="canonical" href="https://example.com/">
    <!-- <script src="https://cdn.example/a.js"></script> -->
    <script>const text = '<script src="https://cdn.example/a.js">'; const api = "https://example.com"</script>
    <script src="./app.js"></script><img src="data:image/png;base64,AA"><p>https://example.com</p>
  `), { remote: [], rooted: [] })
  assert.deepEqual(findUnbundledRefs('<script type="module" src="/assets/index.js"></script><link rel="stylesheet" href="/assets/index.css">').rooted,
    ['/assets/index.js', '/assets/index.css'])
})
