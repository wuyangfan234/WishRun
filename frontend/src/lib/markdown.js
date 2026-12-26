import { t as translate } from './i18n/index.js'
// Zero-dependency, XSS-safe Markdown parser, HTML escaper, URL sanitizer, and cross-network file/image resolver.
// Shared between React renderer (RichContent.jsx) and Node unit tests (no JSX / no DOM required).
import {
  buildLocalFileUrl,
  classifyLocalFile,
  fileBasename,
  isHostLocalRef,
  normalizeKernelApiUrl,
  splitLocalRef,
} from '../../../src/shared/local-file-kinds.mjs'
import { isVisualFence, matchFenceOpen, readFence } from '../../../src/shared/visual-block.mjs'

const SAFE_LINK_RE = /^(?:https?:\/\/|\/(?![/\\])|#)/i
const ATTACHMENT_SCHEME_RE = /^attachment:\/\/([A-Za-z0-9_-]{4,64})(?:[?#].*)?$/i
const ATTACHMENT_PATH_RE = /^\/api\/attachments\/([A-Za-z0-9_-]{4,64})(?:[?#].*)?$/i
const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i
const RELATIVE_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i
const HAS_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const UNSAFE_URL_CHAR_RE = /["'<>\s]/
const UNSAFE_LOCAL_CHAR_RE = /["'<>\t\r\n]/

export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function cleanUrlInput(rawUrl, { allowSpaces = false } = {}) {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) return ''
  // Reject any embedded ASCII control characters (prevents java\tscript: smuggling)
  if (CONTROL_CHAR_RE.test(trimmed)) return ''
  // Strip optional angle brackets <url>
  const unwrapped = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1).trim() : trimmed
  const badRe = allowSpaces ? UNSAFE_LOCAL_CHAR_RE : UNSAFE_URL_CHAR_RE
  if (!unwrapped || badRe.test(unwrapped)) return ''
  return unwrapped
}

function joinNormalizedRepoRel(repoBaseDir, relPath) {
  const cleanRel = String(relPath || '').replace(/\\/g, '/')
  const parts = []
  for (const seg of String(repoBaseDir || '').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') return ''
    parts.push(seg)
  }
  for (const seg of cleanRel.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (parts.length === 0) return ''
      parts.pop()
    } else {
      parts.push(seg)
    }
  }
  return parts.join('/')
}

export function isSafeLink(url) {
  const clean = cleanUrlInput(url)
  return Boolean(clean) && SAFE_LINK_RE.test(clean)
}

export function resolveImageSrc(rawUrl, { projectId = '', baseDir = '', repoBaseDir = '' } = {}) {
  const originalUrl = String(rawUrl || '').trim()
  if (!originalUrl || CONTROL_CHAR_RE.test(originalUrl)) {
    return { ok: false, reason: 'unsafe', src: '', kind: 'blocked', originalUrl, external: false }
  }

  const candidateLoose = cleanUrlInput(originalUrl, { allowSpaces: true })
  if (!candidateLoose) {
    return { ok: false, reason: 'unsafe', src: '', kind: 'blocked', originalUrl, external: false }
  }

  // Host filesystem paths (/Users/example/..., /tmp/..., file:///..., ~/...) → same-origin /api/local-file proxy
  if (isHostLocalRef(candidateLoose) && !candidateLoose.includes('\\')) {
    const split = splitLocalRef(candidateLoose)
    if (split?.path && !split.path.includes('\\')) {
      return {
        ok: true,
        src: buildLocalFileUrl(split.path),
        metaUrl: buildLocalFileUrl(split.path, { meta: true }),
        downloadUrl: buildLocalFileUrl(split.path, { download: true }),
        localPath: split.path,
        kind: 'local-file',
        originalUrl,
        external: false,
      }
    }
    return { ok: false, reason: 'unsafe', src: '', kind: 'blocked', originalUrl, external: false }
  }

  const normalized = normalizeKernelApiUrl(candidateLoose)
  const clean = cleanUrlInput(normalized)

  if (clean) {
    const attScheme = ATTACHMENT_SCHEME_RE.exec(clean)
    if (attScheme) {
      const id = encodeURIComponent(attScheme[1])
      return {
        ok: true,
        src: `/api/attachments/${id}`,
        metaUrl: `/api/attachments/${id}?meta=1`,
        downloadUrl: `/api/attachments/${id}?download=1`,
        kind: 'attachment',
        originalUrl,
        external: false,
      }
    }

    const attPath = ATTACHMENT_PATH_RE.exec(clean)
    if (attPath) {
      const id = encodeURIComponent(attPath[1])
      return {
        ok: true,
        src: `/api/attachments/${id}`,
        metaUrl: `/api/attachments/${id}?meta=1`,
        downloadUrl: `/api/attachments/${id}?download=1`,
        kind: 'attachment',
        originalUrl,
        external: false,
      }
    }

    if (/^https?:\/\//i.test(clean)) {
      return { ok: true, src: clean, kind: 'external', originalUrl, external: true }
    }

    if (DATA_IMAGE_RE.test(clean)) {
      return { ok: true, src: clean, kind: 'data', originalUrl, external: false }
    }

    // Root-relative local web path (e.g. /web/logo.svg, /api/repo-asset?..., /api/local-file?...)
    // Reject protocol-relative //host and backslash-prefixed /\host (browsers normalize /\ to //)
    if (clean.startsWith('/') && !clean.startsWith('//') && !clean.startsWith('/\\') && !clean.includes('\\')) {
      const pathPart = clean.split(/[?#]/)[0]
      if (pathPart.split('/').some(seg => seg === '..')) {
        return { ok: false, reason: 'unsafe', src: '', kind: 'blocked', originalUrl, external: false }
      }
      const isLocalApi = pathPart === '/api/local-file'
      return {
        ok: true,
        src: clean,
        ...(isLocalApi ? {
          metaUrl: `${clean}${clean.includes('?') ? '&' : '?'}meta=1`,
          downloadUrl: `${clean}${clean.includes('?') ? '&' : '?'}download=1`,
        } : {}),
        kind: 'local',
        originalUrl,
        external: false,
      }
    }
  }

  // Relative image path (e.g. ./docs/arch.png, assets/flow.svg, or ../shots/a.png inside a previewed Markdown file)
  if (!HAS_SCHEME_RE.test(candidateLoose) && !candidateLoose.startsWith('//') && !candidateLoose.startsWith('/') && !candidateLoose.includes('\\')) {
    const pathOnly = candidateLoose.split(/[?#]/)[0]
    if (pathOnly && RELATIVE_IMAGE_EXT_RE.test(pathOnly)) {
      if (baseDir) {
        return {
          ok: true,
          src: buildLocalFileUrl(pathOnly, { base: baseDir }),
          metaUrl: buildLocalFileUrl(pathOnly, { base: baseDir, meta: true }),
          downloadUrl: buildLocalFileUrl(pathOnly, { base: baseDir, download: true }),
          localPath: pathOnly,
          kind: 'local-file',
          originalUrl,
          external: false,
        }
      }
      const stripped = repoBaseDir ? joinNormalizedRepoRel(repoBaseDir, pathOnly) : pathOnly.replace(/^(?:\.\/)+/, '')
      const segments = stripped.split('/')
      if (stripped && !segments.some(seg => seg === '..' || seg === '.')) {
        if (projectId) {
          const url = `/api/repo-asset?projectId=${encodeURIComponent(projectId)}&path=${encodeURIComponent(stripped)}`
          return {
            ok: true,
            src: url,
            downloadUrl: buildLocalFileUrl(stripped, { projectId, download: true }),
            localPath: stripped,
            kind: 'repo',
            originalUrl,
            external: false,
          }
        }
        return { ok: false, reason: 'missing_project', src: '', kind: 'repo', originalUrl, external: false }
      }
    }
  }

  return { ok: false, reason: 'unsafe', src: '', kind: 'blocked', originalUrl, external: false }
}

/**
 * Resolve a Markdown link target for cross-network in-app viewing (images, Markdown, code, PDF, sandboxed HTML,
 * streaming audio/video, and downloadable binaries) while keeping external links & anchor links safe.
 */
export function resolveLinkTarget(rawHref, { projectId = '', baseDir = '', repoBaseDir = '' } = {}) {
  const originalHref = String(rawHref || '').trim()
  if (!originalHref || CONTROL_CHAR_RE.test(originalHref)) {
    return { kind: 'blocked', originalHref }
  }
  const loose = cleanUrlInput(originalHref, { allowSpaces: true })
  if (!loose) return { kind: 'blocked', originalHref }

  // 1) Host local filesystem path (/Users/example/..., /tmp/..., file:///..., ~/...)
  if (isHostLocalRef(loose) && !loose.includes('\\')) {
    const split = splitLocalRef(loose)
    if (!split?.path || split.path.includes('\\')) return { kind: 'blocked', originalHref }
    const info = classifyLocalFile(split.path)
    return {
      kind: 'local-file',
      fileKind: info.kind,
      fileLabel: info.label,
      name: fileBasename(split.path),
      localPath: split.path,
      baseDir: '',
      projectId: '',
      url: buildLocalFileUrl(split.path),
      metaUrl: buildLocalFileUrl(split.path, { meta: true }),
      downloadUrl: buildLocalFileUrl(split.path, { download: true }),
      lineStart: split.lineStart,
      lineEnd: split.lineEnd,
      originalHref,
    }
  }

  const normalized = normalizeKernelApiUrl(loose)
  const strict = cleanUrlInput(normalized)

  if (strict) {
    const attMatch = ATTACHMENT_SCHEME_RE.exec(strict) || ATTACHMENT_PATH_RE.exec(strict)
    if (attMatch) {
      const id = encodeURIComponent(attMatch[1])
      return {
        kind: 'attachment',
        id: attMatch[1],
        name: attMatch[1],
        url: `/api/attachments/${id}`,
        metaUrl: `/api/attachments/${id}?meta=1`,
        downloadUrl: `/api/attachments/${id}?download=1`,
        originalHref,
      }
    }

    if (strict.startsWith('/api/local-file?')) {
      try {
        const u = new URL(strict, 'http://127.0.0.1')
        const p = u.searchParams.get('path') || ''
        if (p) {
          const b = u.searchParams.get('base') || ''
          const pid = u.searchParams.get('projectId') || ''
          const split = splitLocalRef(p)
          const cleanP = split?.path || p
          const info = classifyLocalFile(cleanP)
          return {
            kind: 'local-file',
            fileKind: info.kind,
            fileLabel: info.label,
            name: fileBasename(cleanP),
            localPath: cleanP,
            baseDir: b,
            projectId: pid,
            url: buildLocalFileUrl(cleanP, { base: b, projectId: pid }),
            metaUrl: buildLocalFileUrl(cleanP, { base: b, projectId: pid, meta: true }),
            downloadUrl: buildLocalFileUrl(cleanP, { base: b, projectId: pid, download: true }),
            lineStart: split?.lineStart || 0,
            lineEnd: split?.lineEnd || 0,
            originalHref,
          }
        }
      } catch {}
    }

    if (strict.startsWith('#') && isSafeLink(strict)) {
      return { kind: 'hash', href: strict, originalHref }
    }

    if (isSafeLink(strict)) {
      return { kind: 'external', href: strict, originalHref }
    }
  }

  // 2) Relative file link inside a previewed local document (`baseDir`) or associated project (`projectId`)
  if ((baseDir || projectId) && !HAS_SCHEME_RE.test(loose) && !loose.startsWith('/') && !loose.includes('\\')) {
    const split = splitLocalRef(loose)
    if (split?.path && !split.path.endsWith('/')) {
      const info = classifyLocalFile(split.path)
      if (baseDir) {
        return {
          kind: 'local-file',
          fileKind: info.kind,
          fileLabel: info.label,
          name: fileBasename(split.path),
          localPath: split.path,
          baseDir,
          projectId: '',
          url: buildLocalFileUrl(split.path, { base: baseDir }),
          metaUrl: buildLocalFileUrl(split.path, { base: baseDir, meta: true }),
          downloadUrl: buildLocalFileUrl(split.path, { base: baseDir, download: true }),
          lineStart: split.lineStart,
          lineEnd: split.lineEnd,
          originalHref,
        }
      }
      const joined = joinNormalizedRepoRel(repoBaseDir, split.path)
      if (joined) {
        return {
          kind: 'local-file',
          fileKind: info.kind,
          fileLabel: info.label,
          name: fileBasename(joined),
          localPath: joined,
          baseDir: '',
          projectId,
          url: buildLocalFileUrl(joined, { projectId }),
          metaUrl: buildLocalFileUrl(joined, { projectId, meta: true }),
          downloadUrl: buildLocalFileUrl(joined, { projectId, download: true }),
          lineStart: split.lineStart,
          lineEnd: split.lineEnd,
          originalHref,
        }
      }
    }
  }

  return { kind: 'blocked', originalHref }
}

export function isSafeImage(url, opts = {}) {
  return resolveImageSrc(url, opts).ok
}

function parseLinkTarget(rawInsideParens) {
  const s = String(rawInsideParens || '').trim()
  if (!s) return { url: '', title: '' }
  if (s.startsWith('<')) {
    const close = s.indexOf('>')
    if (close > 1) {
      const url = s.slice(1, close).trim()
      const rest = s.slice(close + 1).trim()
      const tm = /^(?:"([^"]*)"|'([^']*)')$/.exec(rest)
      return { url, title: tm ? (tm[1] || tm[2] || '') : '' }
    }
  }
  // Support optional quoted title: url "title" or url 'title'
  const m = /^(\S+)(?:\s+(?:"([^"]*)"|'([^']*)'))?$/.exec(s)
  if (m) return { url: m[1], title: m[2] || m[3] || '' }
  // Local filesystem paths may legally contain spaces (e.g. `/Users/example/2026 年/report.pdf`)
  const tm = /^(.+?)\s+(?:"([^"]*)"|'([^']*)')$/.exec(s)
  const candidate = tm ? tm[1].trim() : s
  const title = tm ? (tm[2] || tm[3] || '') : ''
  if (isHostLocalRef(candidate) || !HAS_SCHEME_RE.test(candidate)) {
    return { url: candidate, title }
  }
  return { url: s, title: '' }
}

/**
 * Scan balanced parentheses for Markdown link/image destination starting at index `openParenIdx`.
 * Returns `{ raw, endIdx }` or `null`. Linear time, no catastrophic backtracking.
 */
function readBalancedDestination(text, openParenIdx) {
  if (text[openParenIdx] !== '(') return null
  let depth = 0
  for (let i = openParenIdx; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) {
      i++
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) {
        return { raw: text.slice(openParenIdx + 1, i), endIdx: i + 1 }
      }
    }
  }
  return null
}

/**
 * Tokenize inline Markdown without evaluating any raw HTML.
 * Returns array of tokens:
 *   { type: 'text', value }
 * | { type: 'code', value }
 * | { type: 'bold', value, children }
 * | { type: 'italic', value, children }
 * | { type: 'strike', value, children }
 * | { type: 'mark', value, children }
 * | { type: 'link', label, href, title }
 * | { type: 'image', alt, src, title }
 * Bold / italic / strike / mark keep `value` (raw inner text) and add `children`: the inner text parsed again (code /
 * links / nested emphasis). Depth is capped at INLINE_MAX_DEPTH; at the cap the inner text stays one plain text
 * token, so hostile input cannot recurse unboundedly. Closing ** / ~~ / * are searched outside backtick code
 * spans (a delimiter inside `code` never closes the emphasis).
 */
export const INLINE_MAX_DEPTH = 4

// Inline code short enough (wide CJK / emoji count double) to stay on one line without risking overflow even in a
// 390px bubble ("17:15–17:45", "npm run build:web"); RichContent marks it so CSS keeps it unbroken.
export const SHORT_INLINE_CODE_MAX = 28

export function isShortInlineCode(value, max = SHORT_INLINE_CODE_MAX) {
  let width = 0
  for (const ch of String(value ?? '')) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u.test(ch) ? 2 : 1
    if (width > max) return false
  }
  return width > 0
}

function indexOutsideCode(text, delim, from) {
  for (let j = from; j < text.length; j++) {
    if (text[j] === '`') {
      const closeTick = text.indexOf('`', j + 1)
      if (closeTick > j + 1) { j = closeTick; continue }
    }
    if (text.startsWith(delim, j)) return j
  }
  return -1
}

function endOfEquals(text, i) {
  while (text[i] === '=') i++
  return i
}

/**
 * #430 Highlight `==text==`: both delimiters are exactly two "=", hug the text and sit on one line. The renderer is
 * shared by specs, logs and documents, so a "==" glued to ASCII text on both sides (`rc==0`, `x=="a"`, `?t=ab==&u=1`)
 * is a comparison or a URL query, never a delimiter.
 */
function opensMark(text, start, end) {
  const next = text[end] || ''
  return end - start === 2 && /\S/.test(next) && !(/\w/.test(text[start - 1] || '') && /[!-~]/.test(next))
}

/** Index of the "==" that closes a highlight before `lineEnd`, or -1. Code spans, links and images are stepped over. */
function findMarkClose(text, from, lineEnd) {
  for (let j = from; j < lineEnd; j++) {
    if (text[j] === '`') {
      const closeTick = text.indexOf('`', j + 1)
      if (closeTick > j + 1) j = closeTick
    } else if (text[j] === '[') {
      const closeBracket = text.indexOf(']', j + 1)
      const dest = closeBracket !== -1 && readBalancedDestination(text, closeBracket + 1)
      if (dest) j = dest.endIdx - 1
    } else if (text[j] === '=') {
      const end = endOfEquals(text, j)
      const prev = text[j - 1]
      if (end - j === 2 && /\S/.test(prev) && !(/\w/.test(text[end] || '') && /[!-~]/.test(prev))) return j
      j = end - 1
    }
  }
  return -1
}

function emphasisChildren(inner, depth) {
  return depth < INLINE_MAX_DEPTH ? parseInlineTokens(inner, depth + 1) : [{ type: 'text', value: inner }]
}

export function parseInlineTokens(source, depth = 0) {
  const text = String(source || '')
  if (!text) return []
  const tokens = []
  let i = 0
  let plainStart = 0
  let lineEnd = -1
  let noMarkBefore = 0

  const flushPlain = upTo => {
    if (upTo > plainStart) {
      tokens.push({ type: 'text', value: text.slice(plainStart, upTo) })
    }
  }

  while (i < text.length) {
    const ch = text[i]

    // Inline image: ![alt](url "title")
    if (ch === '!' && text[i + 1] === '[') {
      const closeBracket = text.indexOf(']', i + 2)
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const dest = readBalancedDestination(text, closeBracket + 1)
        if (dest) {
          flushPlain(i)
          const { url, title } = parseLinkTarget(dest.raw)
          tokens.push({ type: 'image', alt: text.slice(i + 2, closeBracket), src: url, title })
          i = dest.endIdx
          plainStart = i
          continue
        }
      }
    }

    // Inline link: [label](href "title")
    if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1)
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const dest = readBalancedDestination(text, closeBracket + 1)
        if (dest) {
          flushPlain(i)
          const { url, title } = parseLinkTarget(dest.raw)
          tokens.push({ type: 'link', label: text.slice(i + 1, closeBracket), href: url, title })
          i = dest.endIdx
          plainStart = i
          continue
        }
      }
    }

    // Inline code: `code`
    if (ch === '`') {
      const closeTick = text.indexOf('`', i + 1)
      if (closeTick > i + 1) {
        flushPlain(i)
        tokens.push({ type: 'code', value: text.slice(i + 1, closeTick) })
        i = closeTick + 1
        plainStart = i
        continue
      }
    }

    // Bold: **text**
    if (ch === '*' && text[i + 1] === '*') {
      const closeBold = indexOutsideCode(text, '**', i + 2)
      if (closeBold > i + 2) {
        flushPlain(i)
        const value = text.slice(i + 2, closeBold)
        tokens.push({ type: 'bold', value, children: emphasisChildren(value, depth) })
        i = closeBold + 2
        plainStart = i
        continue
      }
    }

    // Strikethrough: ~~text~~
    if (ch === '~' && text[i + 1] === '~') {
      const closeStrike = indexOutsideCode(text, '~~', i + 2)
      if (closeStrike > i + 2) {
        flushPlain(i)
        const value = text.slice(i + 2, closeStrike)
        tokens.push({ type: 'strike', value, children: emphasisChildren(value, depth) })
        i = closeStrike + 2
        plainStart = i
        continue
      }
    }

    // Highlight: ==text==
    if (ch === '=') {
      const open = endOfEquals(text, i)
      if (i >= noMarkBefore && opensMark(text, i, open)) {
        if (lineEnd < open) {
          const newline = text.indexOf('\n', open)
          lineEnd = newline === -1 ? text.length : newline
        }
        const closeMark = findMarkClose(text, open, lineEnd)
        if (closeMark !== -1) {
          flushPlain(i)
          const value = text.slice(open, closeMark)
          tokens.push({ type: 'mark', value, children: emphasisChildren(value, depth) })
          i = closeMark + 2
          plainStart = i
          continue
        }
        noMarkBefore = lineEnd // nothing closes on this line, so a row of stray "==" is scanned once
      }
      i = open
      continue
    }

    // Italic: *text* (single asterisk, not followed by space)
    if (ch === '*' && text[i + 1] !== '*' && text[i + 1] !== ' ' && text[i + 1] !== undefined) {
      const closeItalic = indexOutsideCode(text, '*', i + 1)
      if (closeItalic > i + 1 && text[closeItalic - 1] !== ' ') {
        flushPlain(i)
        const value = text.slice(i + 1, closeItalic)
        tokens.push({ type: 'italic', value, children: emphasisChildren(value, depth) })
        i = closeItalic + 1
        plainStart = i
        continue
      }
    }

    i++
  }

  flushPlain(text.length)
  return tokens
}

function matchStandaloneImageLine(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('![')) return null
  const closeBracket = trimmed.indexOf(']', 2)
  if (closeBracket === -1 || trimmed[closeBracket + 1] !== '(') return null
  const dest = readBalancedDestination(trimmed, closeBracket + 1)
  if (!dest || dest.endIdx !== trimmed.length) return null
  const { url, title } = parseLinkTarget(dest.raw)
  return { alt: trimmed.slice(2, closeBracket), src: url, title }
}

/** Drop up to `indent` leading spaces (the opening fence's indent), keep deeper nesting. */
function stripFenceIndent(line, indent) {
  let n = 0
  while (n < indent && line[n] === ' ') n++
  return line.slice(n)
}

function isTableStart(lines, idx) {
  if (idx + 1 >= lines.length) return false
  return lines[idx].includes('|') && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[idx + 1])
}

export function parseBlocks(source) {
  const lines = String(source || '').replace(/\r\n/g, '\n').split('\n')
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }

    // Fenced code block (pairing rules: readFence in src/shared/visual-block.mjs, which the kernel shares)
    // Also indented fences (up to 3 spaces, e.g. under a list item) and 4+ backtick fences; the body loses the
    // opening fence's indent.
    const fence = readFence(lines, i)
    if (fence) {
      const code = lines.slice(fence.bodyStart, fence.bodyEnd).map(row => stripFenceIndent(row, fence.indent)).join('\n')
      blocks.push({ type: 'code', lang: fence.lang, code, ...(isVisualFence(fence) && { visual: true }) })
      i = fence.end
      continue
    }

    // Standalone image block (avoids wrapping block media inside <p>)
    const imgLine = matchStandaloneImageLine(line)
    if (imgLine) {
      blocks.push({ type: 'image', alt: imgLine.alt, src: imgLine.src, title: imgLine.title })
      i++
      continue
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ type: 'hr' })
      i++
      continue
    }

    // Headings (H1..H6)
    const h = /^(#{1,6})\s+(.+)$/.exec(line)
    if (h) {
      blocks.push({ type: 'heading', level: h[1].length, text: h[2].trim() })
      i++
      continue
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const buf = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''))
        i++
      }
      blocks.push({ type: 'quote', text: buf.join('\n') })
      continue
    }

    // Markdown Table (header | separator | rows)
    if (isTableStart(lines, i)) {
      const parseRow = raw => raw.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
      const headers = parseRow(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(parseRow(lines[i]))
        i++
      }
      blocks.push({ type: 'table', headers, rows })
      continue
    }

    // Unordered / task list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const raw = lines[i].replace(/^\s*[-*+]\s+/, '')
        const task = /^\[([ xX])\]\s+(.*)$/.exec(raw)
        if (task) {
          items.push({ task: true, checked: task[1].toLowerCase() === 'x', text: task[2] })
        } else {
          items.push({ task: false, text: raw })
        }
        i++
      }
      blocks.push({ type: 'ul', items })
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = []
      // A list split by an indented code block keeps counting (2., 3., ...).
      const start = Number(/^\s*(\d+)\./.exec(line)[1])
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i++
      }
      blocks.push(start > 1 && start < 1e6 ? { type: 'ol', items, start } : { type: 'ol', items })
      continue
    }

    // Paragraph (stop at next block delimiter)
    const buf = [line]
    i++
    while (
      i < lines.length
      && lines[i].trim()
      && !/^```/.test(lines[i])
      && !matchFenceOpen(lines[i]) // an indented fence ends the paragraph
      && !matchStandaloneImageLine(lines[i])
      && !/^#{1,6}\s+/.test(lines[i])
      && !/^\s*>\s?/.test(lines[i])
      && !isTableStart(lines, i)
      && !/^\s*[-*+]\s+/.test(lines[i])
      && !/^\s*\d+\.\s+/.test(lines[i])
      && !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i])
    ) {
      buf.push(lines[i])
      i++
    }
    blocks.push({ type: 'p', text: buf.join('\n') })
  }

  return blocks
}

function renderInlineToHtml(text, opts = {}) {
  return renderInlineTokensToHtml(parseInlineTokens(text), opts)
}

// Emphasis renders its parsed children (every leaf still escapeHtml'd).
function renderEmphasisHtml(tag, tok, opts, attrs = '') {
  const inner = Array.isArray(tok.children) ? renderInlineTokensToHtml(tok.children, opts) : escapeHtml(tok.value)
  return `<${tag}${attrs}>${inner}</${tag}>`
}

function renderInlineTokensToHtml(tokens, opts = {}) {
  return tokens.map(tok => {
    if (tok.type === 'text') return escapeHtml(tok.value)
    if (tok.type === 'code') return `<code>${escapeHtml(tok.value)}</code>`
    if (tok.type === 'bold') return renderEmphasisHtml('strong', tok, opts)
    if (tok.type === 'italic') return renderEmphasisHtml('em', tok, opts)
    if (tok.type === 'strike') return renderEmphasisHtml('del', tok, opts)
    if (tok.type === 'mark') return renderEmphasisHtml('mark', tok, opts, ' class="ic-md-mark"')
    if (tok.type === 'link') {
      const target = resolveLinkTarget(tok.href, opts)
      if (target.kind === 'local-file' || target.kind === 'attachment') {
        return `<a href="${escapeHtml(target.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(tok.label)}</a>`
      }
      if (target.kind === 'external' || target.kind === 'hash') {
        return `<a href="${escapeHtml(target.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(tok.label)}</a>`
      }
      return `<span>${escapeHtml(tok.label)}</span>`
    }
    if (tok.type === 'image') {
      const resolved = resolveImageSrc(tok.src, opts)
      if (!resolved.ok) return translate('markdown.spanImageLinkBlockedSpan')
      return `<img src="${escapeHtml(resolved.src)}" alt="${escapeHtml(tok.alt || '')}" referrerpolicy="no-referrer" />`
    }
    return ''
  }).join('')
}

/**
 * Pure escaped HTML serialization for testing/auditing XSS safety.
 * Note: React UI uses pure React elements (RichContent.jsx) and never innerHTML.
 */
export function renderMarkdownToSafeHtml(source, opts = {}) {
  return parseBlocks(source).map(block => {
    if (block.type === 'code') {
      return `<pre><code data-lang="${escapeHtml(block.lang)}">${escapeHtml(block.code)}</code></pre>`
    }
    if (block.type === 'image') {
      const resolved = resolveImageSrc(block.src, opts)
      if (!resolved.ok) return translate('markdown.divImageLinkBlockedDiv')
      return `<img src="${escapeHtml(resolved.src)}" alt="${escapeHtml(block.alt || '')}" referrerpolicy="no-referrer" />`
    }
    if (block.type === 'hr') return '<hr />'
    if (block.type === 'heading') {
      const lv = Math.min(6, Math.max(1, block.level))
      return `<h${lv}>${renderInlineToHtml(block.text, opts)}</h${lv}>`
    }
    if (block.type === 'quote') return `<blockquote>${renderInlineToHtml(block.text, opts)}</blockquote>`
    if (block.type === 'table') {
      const ths = block.headers.map(h => `<th>${renderInlineToHtml(h, opts)}</th>`).join('')
      const trs = block.rows.map(r => `<tr>${r.map(c => `<td>${renderInlineToHtml(c, opts)}</td>`).join('')}</tr>`).join('')
      return `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`
    }
    if (block.type === 'ul') {
      const lis = block.items.map(it => (
        it.task
          ? `<li><input type="checkbox"${it.checked ? ' checked' : ''} disabled />${renderInlineToHtml(it.text, opts)}</li>`
          : `<li>${renderInlineToHtml(it.text, opts)}</li>`
      )).join('')
      return `<ul>${lis}</ul>`
    }
    if (block.type === 'ol') {
      const start = Number.isInteger(block.start) && block.start > 1 ? ` start="${block.start}"` : ''
      return `<ol${start}>${block.items.map(it => `<li>${renderInlineToHtml(it, opts)}</li>`).join('')}</ol>`
    }
    return `<p>${renderInlineToHtml(block.text, opts)}</p>`
  }).join('\n')
}
