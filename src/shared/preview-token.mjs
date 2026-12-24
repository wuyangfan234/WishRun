// #359 Capability URLs for artifact previews. /preview and /artifact are outside the /api login guard and the kernel
// may listen on the LAN, so the URL itself is the credential: <version>.<expiry ms>.<HMAC-SHA256>, bound to one
// artifact and one version, valid for an hour. Every failure looks the same to the caller.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const PREVIEW_TTL_MS = 60 * 60 * 1000
export const PREVIEW_KEY_FILE = 'artifact-preview.key'
const TOKEN_RE = /^([1-9]\d{0,8})\.(\d{13})\.([A-Za-z0-9_-]{43})$/
const KEY_RE = /^[0-9a-f]{64}$/

export function createPreviewSigner({ dataDir, now = Date.now }) {
  const file = join(dataDir, PREVIEW_KEY_FILE)

  // Read on every use, so deleting the file revokes all links at once.
  function readKey() {
    let text
    try { text = readFileSync(file, 'utf8').trim() } catch (err) {
      if (err?.code === 'ENOENT') return ''
      throw err
    }
    if (process.platform !== 'win32' && (statSync(file).mode & 0o077)) chmodSync(file, 0o600)
    if (!KEY_RE.test(text)) throw new Error(`产物预览密钥文件已损坏，请删除后重试：${PREVIEW_KEY_FILE}`)
    return text
  }

  function ensureKey() {
    const existing = readKey()
    if (existing) return existing
    try {
      writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err // another process created it first
    }
    return readKey()
  }

  const mac = (key, artifactId, version, expiresAt) =>
    createHmac('sha256', Buffer.from(key, 'hex')).update(`artifact-preview\n${artifactId}\n${version}\n${expiresAt}`).digest('base64url')

  return {
    sign(artifactId, version) {
      const expiresAt = now() + PREVIEW_TTL_MS
      return { token: `${version}.${expiresAt}.${mac(ensureKey(), artifactId, version, expiresAt)}`, expiresAt }
    },
    /** The version the token opens for this artifact, or 0. */
    verify(artifactId, token) {
      const [, version, expiresAt, given] = TOKEN_RE.exec(String(token || '')) || []
      const key = given && readKey()
      if (!key) return 0
      const matches = timingSafeEqual(Buffer.from(given), Buffer.from(mac(key, artifactId, version, expiresAt)))
      return matches && Number(expiresAt) > now() ? Number(version) : 0
    },
  }
}

/** `viewUrl` opens in a tab (a shell page around the sandboxed frame). `frameUrl` is only for an iframe `src`. */
export function previewUrls(artifactId, token) {
  return { viewUrl: `/artifact/${artifactId}/${token}`, frameUrl: `/preview/${artifactId}/${token}/` }
}
