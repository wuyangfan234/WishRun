// #377 The source of one public release, for scripts/deploy-release.mjs --tag.
//
// A public release (#383) is an annotated tag vX.Y.Z and a GitHub Release without files of its own. So the one
// thing to download is the archive GitHub makes from the tag, and nobody publishes a checksum for it. What can be
// checked is the content: the commit behind the tag names a Git tree id, which covers every path, mode and byte.
// gitTreeId() computes it from the unpacked files. The SHA-256 of the download is only recorded, never called verified.
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BRAND_NAME } from '../shared/brand.mjs'
import { VERSION } from '../shared/version.mjs'
import { PUBLIC_API, PUBLIC_REPO } from './update-check.mjs'

/** The only form a public release has. No pre-releases and nothing that needs escaping in a URL. */
export const RELEASE_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const COMMIT = /^[0-9a-f]{40}$/
const API_HOSTS = Object.freeze(['api.github.com'])
/** github.com redirects a tag archive to codeload.github.com. Nothing else ever serves it. */
const ARCHIVE_HOSTS = Object.freeze(['github.com', 'codeload.github.com'])
const MAX_REDIRECTS = 3
const RETRY_DELAYS_MS = Object.freeze([1000, 4000])
const API_TIMEOUT_MS = 15_000
const STALL_MS = 30_000
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024 // about 6 MB today; a limit only so that a wrong answer cannot fill the disk

const transient = message => Object.assign(new Error(message), { transient: true })

/** Runs `attempt` again after a failure that may pass by itself. */
async function retrying(attempt, delays) {
  for (let i = 0; ; i += 1) {
    try {
      return await attempt()
    } catch (err) {
      if (!err.transient || i >= delays.length) throw err
      await sleep(delays[i])
    }
  }
}

/** GET that follows redirects itself, so that every hop has to be an allowed host. */
async function request(start, { fetchImpl, hosts, accept, signal }) {
  let url = start
  for (let hop = 0; ; hop += 1) {
    const { protocol, hostname, port, username, password } = new URL(url)
    if (protocol !== 'https:' || port || username || password || !hosts.includes(hostname)) {
      throw new Error(`下载地址不在白名单内（${protocol}//${hostname}${port && `:${port}`}），已拒绝。只接受 ${hosts.join('、')} 的 HTTPS 地址`)
    }
    let res
    try {
      res = await fetchImpl(url, {
        method: 'GET', credentials: 'omit', redirect: 'manual', signal,
        headers: { Accept: accept, 'User-Agent': `${BRAND_NAME}/${VERSION}` },
      })
    } catch (err) {
      throw transient(signal.aborted ? `${hostname} 响应超时` : `无法连接 ${hostname}（${err?.cause?.code || err?.message || err}）`)
    }
    if (res.status === 200) return res
    await res.body?.cancel()
    if (res.status < 300 || res.status > 399) {
      if (res.status === 403 || res.status === 429) throw new Error(`GitHub 限制了访问次数（HTTP ${res.status}），请过一小时再试`)
      throw Object.assign(new Error(`${hostname} 返回 HTTP ${res.status}`), { status: res.status, transient: res.status >= 500 })
    }
    const location = res.headers.get('location')
    if (!location || hop === MAX_REDIRECTS) throw new Error(`${hostname} 的重定向无效或次数过多`)
    url = new URL(location, url).href
  }
}

/** The commit a release tag points to, and the tree id its content must have. */
export async function resolveRelease(tag, { fetchImpl = globalThis.fetch, delays = RETRY_DELAYS_MS } = {}) {
  if (!RELEASE_TAG.test(tag)) throw new Error(`${tag} 不是 vX.Y.Z 形式的正式版标签`)
  const api = path => retrying(async () => {
    const signal = AbortSignal.timeout(API_TIMEOUT_MS)
    const res = await request(`${PUBLIC_API}/git/${path}`, { fetchImpl, hosts: API_HOSTS, accept: 'application/vnd.github+json', signal })
    try {
      return await res.json()
    } catch (err) {
      throw transient(signal.aborted ? 'api.github.com 响应超时' : `api.github.com 的应答不完整（${err.message}）`)
    }
  }, delays)
  let object
  try {
    object = (await api(`ref/tags/${tag}`))?.object
  } catch (err) {
    throw err.status === 404 ? new Error(`公开仓 ${PUBLIC_REPO} 没有标签 ${tag}`) : err
  }
  if (object?.type === 'tag' && COMMIT.test(object.sha)) object = (await api(`tags/${object.sha}`))?.object
  const commit = object?.type === 'commit' && COMMIT.test(object.sha) ? await api(`commits/${object.sha}`) : null
  if (!commit || commit.sha !== object.sha || !COMMIT.test(commit.tree?.sha)) throw new Error(`GitHub 没有给出标签 ${tag} 对应的提交`)
  return { tag, commit: commit.sha, tree: commit.tree.sha, url: `https://github.com/${PUBLIC_REPO}/archive/refs/tags/${tag}.tar.gz` }
}

/**
 * Downloads `url` to `file`. onProgress gets { received, total } with total null when the server does not say, which is
 * what GitHub does for archives it has to make first.
 */
export function downloadArchive(url, file, { fetchImpl = globalThis.fetch, delays = RETRY_DELAYS_MS, stallMs = STALL_MS, onProgress = () => {} } = {}) {
  return retrying(async () => {
    const stalled = new AbortController()
    const watch = setTimeout(() => stalled.abort(), stallMs)
    const signal = AbortSignal.any([stalled.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)])
    let out
    try {
      const res = await request(url, { fetchImpl, hosts: ARCHIVE_HOSTS, accept: '*/*', signal })
      const length = Number(res.headers.get('content-length'))
      const total = length > 0 && !res.headers.get('content-encoding') ? length : null
      const hash = createHash('sha256')
      let received = 0
      out = await open(file, 'w', 0o600)
      onProgress({ received, total })
      for await (const chunk of res.body) {
        watch.refresh()
        received += chunk.length
        if (received > MAX_ARCHIVE_BYTES) throw new Error(`下载内容超过 ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB，已中止`)
        hash.update(chunk)
        await out.appendFile(chunk)
        onProgress({ received, total })
      }
      if (!received || (total && received !== total)) throw transient(`下载不完整（收到 ${received} 字节${total ? `，应为 ${total}` : ''}）`)
      return { bytes: received, sha256: hash.digest('hex') }
    } catch (err) {
      if (signal.aborted) throw transient(stalled.signal.aborted ? `下载中断：${stallMs / 1000} 秒没有收到数据` : '下载超时')
      // What fetch throws when the connection breaks half way, as opposed to our own errors above and a full disk.
      throw err instanceof TypeError ? transient(`下载中断（${err.cause?.code || err.message}）`) : err
    } finally {
      clearTimeout(watch)
      await out?.close()
    }
  }, delays)
}

const objectId = (type, body) => createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest()

function treeObject(dir) {
  const entries = readdirSync(dir).map(name => {
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isDirectory()) return { name, mode: '40000', order: `${name}/`, id: treeObject(path) }
    if (stat.isSymbolicLink()) return { name, mode: '120000', order: name, id: objectId('blob', Buffer.from(readlinkSync(path))) }
    return { name, mode: stat.mode & 0o100 ? '100755' : '100644', order: name, id: objectId('blob', readFileSync(path)) }
  })
  // Git orders entries by bytes, a directory as if its name ended in a slash.
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.order), Buffer.from(b.order)))
  return objectId('tree', Buffer.concat(entries.flatMap(e => [Buffer.from(`${e.mode} ${e.name}\0`), e.id])))
}

/** What `git write-tree` would say for exactly the files in `dir`. */
export const gitTreeId = dir => treeObject(dir).toString('hex')
