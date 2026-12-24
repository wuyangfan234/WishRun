// @tier unit
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

/** Directories skipped when walking the repository.
 *  - Build / VCS / dependency / local scratch directories do not hold tracked self-authored scripts.
 *  - `.agents/skills/tone-ui` is an explicitly excluded third-party bundled skill
 *    (`.agents/skills/tone-ui/scripts/tone.mjs` is an upstream bundle outside this repo's own launch paths). */
const EXCLUDED_DIR_PREFIXES = Object.freeze([
  '.git',
  'node_modules',
  'frontend/node_modules',
  'web/dist',
  '.local',
  'evidence/tmp',
  '.agents/skills/tone-ui',
])

/** This guard file embeds synthetic unmuted snippets to self-test detection. */
const EXCLUDED_FILES = new Set(['test/browser-launch-mute-audio.test.mjs'])

const CODE_EXTS = new Set(['.py', '.mjs', '.js', '.cjs', '.ts', '.jsx', '.tsx', '.sh'])

const PLAYWRIGHT_LAUNCH_RE =
  /(?<![\w$])(?:(?:[\w$]+\.)*(?:chromium|firefox|webkit|browser_type|browserType|puppeteer)\.(?:launch|launch_persistent_context|launchPersistentContext|launch_server|launchServer)|(?:launch_persistent_context|launchPersistentContext))\s*\(/g

const DIRECT_SPAWN_RE =
  /(?<![\w$])(?:spawn|spawnSync|execFile|execFileSync|Popen|subprocess\.run)\s*\(/g

const CHROME_SPAWN_INDICATOR_RE =
  /(['"`])--headless(?:=[^'"`]*)?\1|(['"`])--remote-debugging-port(?:=[^'"`]*)?|(['"`])[^'"`]*(?:Google Chrome|Chromium\.app|chromium-browser|google-chrome(?:-stable)?|chrome-headless-shell)[^'"`]*\3/

const PREFILTER_RE =
  /launch|spawn|execFile|Popen|subprocess\.run|--headless|--remote-debugging-port|Google Chrome|Chromium\.app|chromium-browser|google-chrome|chrome-headless-shell/

const JS_REGEX_BEFORE_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'await', 'yield', 'new', 'else', 'do',
])

function isExcludedDir(relPosix) {
  return EXCLUDED_DIR_PREFIXES.some(prefix => relPosix === prefix || relPosix.startsWith(`${prefix}/`))
}

function isScannableFile(relPosix) {
  if (EXCLUDED_FILES.has(relPosix)) return false
  const ext = extname(relPosix).toLowerCase()
  if (CODE_EXTS.has(ext)) return true
  // Extensionless executables in .agents/tools/ (e.g. board-sync-bench, site-perf-probe).
  if (relPosix.startsWith('.agents/tools/') && !ext) return true
  return false
}

function collectFiles(root, dir = root, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    const rel = relative(root, abs).split(sep).join('/')
    if (entry.isDirectory()) {
      if (isExcludedDir(rel)) continue
      collectFiles(root, abs, out)
    } else if (entry.isFile() && isScannableFile(rel)) {
      out.push(rel)
    }
  }
  return out
}

function blankPreservingNewlines(text) {
  return text.replace(/[^\n]/g, ' ')
}

/** Produce equal-length views of Python source:
 *  - `noComments`: `# ...` comments replaced with spaces, string literals kept intact.
 *  - `codeOnly`: comments AND string literal contents replaced with spaces. */
function maskPython(src) {
  const noComments = []
  const codeOnly = []
  const n = src.length
  let i = 0
  while (i < n) {
    const ch = src[i]
    if (ch === '#') {
      let j = i
      while (j < n && src[j] !== '\n') j += 1
      const blanks = ' '.repeat(j - i)
      noComments.push(blanks)
      codeOnly.push(blanks)
      i = j
      continue
    }
    // Optional Python string prefix (r, b, u, f, rf, br, etc.) immediately before a quote.
    let prefixLen = 0
    if (/[rRbBuUfF]/.test(ch) && (i === 0 || !/[\w]/.test(src[i - 1]))) {
      if (i + 1 < n && (src[i + 1] === '"' || src[i + 1] === "'")) {
        prefixLen = 1
      } else if (
        i + 2 < n &&
        /[rRbBuUfF]/.test(src[i + 1]) &&
        (src[i + 2] === '"' || src[i + 2] === "'")
      ) {
        prefixLen = 2
      }
    }
    const qStart = i + prefixLen
    if (qStart < n && (src[qStart] === '"' || src[qStart] === "'")) {
      const q = src[qStart]
      const triple = src[qStart + 1] === q && src[qStart + 2] === q
      const delim = triple ? q.repeat(3) : q
      let j = qStart + delim.length
      while (j < n) {
        if (src[j] === '\\') {
          j += 2
          continue
        }
        if (triple) {
          if (src.startsWith(delim, j)) {
            j += 3
            break
          }
        } else if (src[j] === q || src[j] === '\n') {
          if (src[j] === q) j += 1
          break
        }
        j += 1
      }
      const slice = src.slice(i, j)
      noComments.push(slice)
      codeOnly.push(blankPreservingNewlines(slice))
      i = j
      continue
    }
    noComments.push(ch)
    codeOnly.push(ch)
    i += 1
  }
  return { noComments: noComments.join(''), codeOnly: codeOnly.join('') }
}

/** Produce equal-length views of JS/TS source:
 *  - `noComments`: `//` and `/* ... * /` comments replaced with spaces, strings/templates/regexes kept intact.
 *  - `codeOnly`: comments, strings, regexes, and template literal text segments replaced with spaces
 *    while keeping `${ ... }` code expressions visible so nested calls and parens stay balanced. */
function maskJs(src) {
  const noComments = []
  const codeOnly = []
  const n = src.length
  let i = 0
  let prevToken = 'op'
  const templateBraceDepths = []

  const emitRaw = s => { noComments.push(s); codeOnly.push(s) }
  const emitComment = s => { const b = blankPreservingNewlines(s); noComments.push(b); codeOnly.push(b) }
  const emitLiteral = s => { noComments.push(s); codeOnly.push(blankPreservingNewlines(s)) }

  const scanTemplateChunk = start => {
    let j = start
    while (j < n) {
      if (src[j] === '\\') { j += 2; continue }
      if (src[j] === '`') {
        emitLiteral(src.slice(start, j + 1))
        prevToken = 'expr'
        return j + 1
      }
      if (src[j] === '$' && src[j + 1] === '{') {
        emitLiteral(src.slice(start, j + 2))
        templateBraceDepths.push(0)
        prevToken = 'op'
        return j + 2
      }
      j += 1
    }
    emitLiteral(src.slice(start, n))
    return n
  }

  while (i < n) {
    const ch = src[i]
    if (ch === '/' && src[i + 1] === '/') {
      let j = i + 2
      while (j < n && src[j] !== '\n') j += 1
      emitComment(src.slice(i, j))
      i = j
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      const j = end === -1 ? n : end + 2
      emitComment(src.slice(i, j))
      i = j
      continue
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === ch || src[j] === '\n') {
          if (src[j] === ch) j += 1
          break
        }
        j += 1
      }
      emitLiteral(src.slice(i, j))
      prevToken = 'expr'
      i = j
      continue
    }
    if (ch === '`') {
      emitLiteral('`')
      i = scanTemplateChunk(i + 1)
      continue
    }
    if (ch === '/' && prevToken === 'op') {
      let j = i + 1
      let inClass = false
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === '[') inClass = true
        else if (src[j] === ']') inClass = false
        else if (src[j] === '/' && !inClass) { j += 1; break }
        j += 1
      }
      while (j < n && /[a-z]/i.test(src[j])) j += 1
      emitLiteral(src.slice(i, j))
      prevToken = 'expr'
      i = j
      continue
    }
    if (ch === '{') {
      if (templateBraceDepths.length) templateBraceDepths[templateBraceDepths.length - 1] += 1
      emitRaw(ch)
      prevToken = 'op'
      i += 1
      continue
    }
    if (ch === '}') {
      if (templateBraceDepths.length) {
        const depth = templateBraceDepths[templateBraceDepths.length - 1]
        if (depth === 0) {
          templateBraceDepths.pop()
          emitLiteral('}')
          i = scanTemplateChunk(i + 1)
          continue
        }
        templateBraceDepths[templateBraceDepths.length - 1] = depth - 1
      }
      emitRaw(ch)
      prevToken = 'op'
      i += 1
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < n && /[\w$]/.test(src[j])) j += 1
      const word = src.slice(i, j)
      emitRaw(word)
      prevToken = JS_REGEX_BEFORE_KEYWORDS.has(word) ? 'op' : 'expr'
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < n && /[\w.]/.test(src[j])) j += 1
      emitRaw(src.slice(i, j))
      prevToken = 'expr'
      i = j
      continue
    }
    emitRaw(ch)
    if (ch === ')' || ch === ']') prevToken = 'expr'
    else if (!/\s/.test(ch)) prevToken = 'op'
    i += 1
  }
  return { noComments: noComments.join(''), codeOnly: codeOnly.join('') }
}

function maskShell(src) {
  const noComments = []
  const codeOnly = []
  const n = src.length
  let i = 0
  let inSingle = false
  let inDouble = false
  while (i < n) {
    const ch = src[i]
    if (!inSingle && !inDouble && ch === '#' && (i === 0 || /\s/.test(src[i - 1]))) {
      let j = i
      while (j < n && src[j] !== '\n') j += 1
      const b = ' '.repeat(j - i)
      noComments.push(b)
      codeOnly.push(b)
      i = j
      continue
    }
    if (ch === '\\' && !inSingle && i + 1 < n) {
      noComments.push(ch, src[i + 1])
      codeOnly.push(inDouble ? '  ' : ch + src[i + 1])
      i += 2
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      noComments.push(ch)
      codeOnly.push(' ')
      i += 1
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      noComments.push(ch)
      codeOnly.push(' ')
      i += 1
      continue
    }
    noComments.push(ch)
    codeOnly.push(inSingle || inDouble ? (ch === '\n' ? '\n' : ' ') : ch)
    i += 1
  }
  return { noComments: noComments.join(''), codeOnly: codeOnly.join('') }
}

function findMatchingParen(codeOnly, openIdx) {
  let depth = 0
  for (let i = openIdx; i < codeOnly.length; i += 1) {
    if (codeOnly[i] === '(') depth += 1
    else if (codeOnly[i] === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function lineNumberAt(text, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) if (text[i] === '\n') line += 1
  return line
}

const MUTE_AUDIO_LITERAL_RE = /(['"`])--mute-audio\1/

function stripIgnoreDefaultArgs(expr) {
  return expr.replace(
    /\bignore_default_args\s*=\s*\[[^\]]*\]|\bignoreDefaultArgs\s*:\s*\[[^\]]*\]|(['"])ignore_default_args\1\s*:\s*\[[^\]]*\]/g,
    '',
  )
}

function hasMuteAudioLiteral(expr) {
  return MUTE_AUDIO_LITERAL_RE.test(stripIgnoreDefaultArgs(expr))
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function latestVarScope(varName, prefixCode, prefixNoComments, isPython) {
  const name = escapeRegExp(varName)
  const assignRe = isPython
    ? new RegExp(`(?:^|[;\\n])[ \\t]*(?:${name}\\s*=(?!=)|for\\b[^:\\n]*\\b${name}\\b[^:\\n]*\\bin\\b)`, 'g')
    : new RegExp(`(?:^|[;\\n])[ \\t]*(?:(?:const|let|var)\\s+)?${name}\\s*=(?!=)`, 'g')
  let lastAssignStart = -1
  for (const m of prefixCode.matchAll(assignRe)) lastAssignStart = m.index
  if (lastAssignStart === -1) return null
  return {
    code: prefixCode.slice(lastAssignStart),
    noComments: prefixNoComments.slice(lastAssignStart),
  }
}

/** Check whether an options/kwargs variable referenced by a launch call carries `--mute-audio`
 *  from its most recent assignment up to the call site, without a later overwrite of `args`. */
function varCarriesMuteAudio(varName, prefixCode, prefixNoComments, isPython) {
  const scope = latestVarScope(varName, prefixCode, prefixNoComments, isPython)
  if (!scope) return false
  const name = escapeRegExp(varName)
  const scopeCode = scope.code
  const scopeNoComments = scope.noComments

  // If a later direct overwrite of varName['args'] / varName.args occurred, only inspect from that overwrite onward
  // so an earlier `--mute-audio` cannot survive an overwrite, while a later `.append('--mute-audio')` still counts.
  const overwriteRe = isPython
    ? new RegExp(`\\b${name}\\s*\\[\\s*['"]args['"]\\s*\\]\\s*=(?!=)`, 'g')
    : new RegExp(`\\b${name}(?:\\.args|\\s*\\[\\s*['"]args['"]\\s*\\])\\s*=(?!=)`, 'g')
  let lastOverwriteIdx = -1
  for (const m of scopeNoComments.matchAll(overwriteRe)) lastOverwriteIdx = m.index
  const effectiveCode = lastOverwriteIdx === -1 ? scopeCode : scopeCode.slice(lastOverwriteIdx)
  const effectiveNoComments = lastOverwriteIdx === -1 ? scopeNoComments : scopeNoComments.slice(lastOverwriteIdx)

  // Extract only statements in the effective scope that mention this variable (assignment + updates).
  const stmtRe = new RegExp(`\\b${name}\\b`)
  let sawMute = false
  let pos = 0
  for (const rawLine of effectiveNoComments.split('\n')) {
    const codeLine = effectiveCode.slice(pos, pos + rawLine.length)
    pos += rawLine.length + 1
    if (stmtRe.test(codeLine) && hasMuteAudioLiteral(rawLine)) sawMute = true
  }
  // Also allow multi-line dict/object/array literal assignments starting at the assignment/overwrite `=`.
  if (!sawMute) {
    const eqIdx = effectiveCode.indexOf('=')
    if (eqIdx !== -1) {
      let openIdx = eqIdx + 1
      while (openIdx < effectiveCode.length && /\s/.test(effectiveCode[openIdx])) openIdx += 1
      const open = effectiveCode[openIdx]
      const close = open === '{' ? '}' : open === '[' ? ']' : open === '(' ? ')' : null
      if (close) {
        let depth = 0
        for (let i = openIdx; i < effectiveCode.length; i += 1) {
          if (effectiveCode[i] === open) depth += 1
          else if (effectiveCode[i] === close) {
            depth -= 1
            if (depth === 0) {
              sawMute = hasMuteAudioLiteral(effectiveNoComments.slice(openIdx, i + 1))
              break
            }
          }
        }
      }
    }
  }
  return sawMute
}

function splitTopLevelArgs(argsCode) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < argsCode.length; i += 1) {
    const ch = argsCode[i]
    if (ch === '(' || ch === '[' || ch === '{') depth += 1
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1
    else if (ch === ',' && depth === 0) {
      parts.push(argsCode.slice(start, i))
      start = i + 1
    }
  }
  parts.push(argsCode.slice(start))
  return parts
}

function collectReferencedVars(callArgsCode, isPython) {
  const vars = new Set()
  if (isPython) {
    for (const m of callArgsCode.matchAll(/\*\*\s*([A-Za-z_]\w*)/g)) vars.add(m[1])
    for (const m of callArgsCode.matchAll(/\bargs\s*=\s*([A-Za-z_]\w*)/g)) vars.add(m[1])
  } else {
    const single = callArgsCode.match(/^\s*([A-Za-z_$][\w$]*)\s*$/)
    if (single) vars.add(single[1])
    for (const m of callArgsCode.matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)/g)) vars.add(m[1])
    for (const m of callArgsCode.matchAll(/\bargs\s*:\s*([A-Za-z_$][\w$]*)/g)) vars.add(m[1])
  }
  return [...vars]
}

/** Audit one source file and return `{ launches, violations }` (per-call-site). */
export function auditSource(file, source) {
  if (!PREFILTER_RE.test(source)) return { launches: [], violations: [] }
  const ext = extname(file).toLowerCase()
  const isPython = ext === '.py'
  const isShell = ext === '.sh'

  if (isShell) {
    const { noComments } = maskShell(source)
    const launches = []
    const violations = []
    const lines = noComments.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (/(?:google-chrome|Google Chrome|Chromium\.app|chromium-browser|chrome-headless-shell)/.test(line) &&
          /--headless|--remote-debugging-port/.test(line)) {
        const entry = { file, line: i + 1, kind: 'shell-chrome', muted: /(?:^|\s|['"])--mute-audio(?:\s|['"]|$)/.test(line) }
        launches.push(entry)
        if (!entry.muted) violations.push(entry)
      }
    }
    return { launches, violations }
  }

  const { noComments, codeOnly } = isPython ? maskPython(source) : maskJs(source)
  const launches = []
  const violations = []

  const checkCall = (match, kind, requireChromeIndicator) => {
    const openParen = match.index + match[0].length - 1
    const closeParen = findMatchingParen(codeOnly, openParen)
    if (closeParen === -1) return
    const callArgsNoComments = noComments.slice(openParen + 1, closeParen)
    const callArgsCode = codeOnly.slice(openParen + 1, closeParen)
    const prefixCode = codeOnly.slice(0, match.index)
    const prefixNoComments = noComments.slice(0, match.index)
    let extraSpawnVars = []
    if (requireChromeIndicator) {
      let isChromeSpawn = CHROME_SPAWN_INDICATOR_RE.test(callArgsNoComments)
      if (!isChromeSpawn) {
        // Also catch `const args = ['--headless=new', ...]; spawn(bin, args)` / `Popen(cmd)`.
        const topArgs = splitTopLevelArgs(callArgsCode).slice(0, 2)
        for (const arg of topArgs) {
          const idMatch = arg.match(/^\s*([A-Za-z_$][\w$]*)\s*$/)
          if (!idMatch) continue
          const scope = latestVarScope(idMatch[1], prefixCode, prefixNoComments, isPython)
          if (scope && CHROME_SPAWN_INDICATOR_RE.test(scope.noComments)) {
            isChromeSpawn = true
            extraSpawnVars.push(idMatch[1])
          }
        }
      }
      if (!isChromeSpawn) return
    }

    let muted = hasMuteAudioLiteral(callArgsNoComments)
    if (!muted) {
      const candidateVars = [...new Set([...collectReferencedVars(callArgsCode, isPython), ...extraSpawnVars])]
      for (const varName of candidateVars) {
        if (varCarriesMuteAudio(varName, prefixCode, prefixNoComments, isPython)) {
          muted = true
          break
        }
      }
    }
    const entry = { file, line: lineNumberAt(source, match.index), kind, muted }
    launches.push(entry)
    if (!muted) violations.push(entry)
  }

  for (const m of codeOnly.matchAll(PLAYWRIGHT_LAUNCH_RE)) checkCall(m, 'playwright', false)
  for (const m of codeOnly.matchAll(DIRECT_SPAWN_RE)) checkCall(m, 'direct-spawn', true)

  launches.sort((a, b) => a.line - b.line)
  violations.sort((a, b) => a.line - b.line)
  return { launches, violations }
}

/** Audit an entire directory tree. */
export function auditTree(root = REPO_ROOT) {
  const files = collectFiles(root).sort()
  const launches = []
  const violations = []
  for (const file of files) {
    const source = readFileSync(join(root, file), 'utf8')
    const r = auditSource(file, source)
    launches.push(...r.launches)
    violations.push(...r.violations)
  }
  return { scannedFiles: files.length, launches, violations }
}

test('static guard catches missing --mute-audio across Python, JS and direct spawn while ignoring comments/docs', () => {
  const badCases = [
    ['bad-py-bare.py', 'with sync_playwright() as p:\n    b = p.chromium.launch(headless=True)\n'],
    ['bad-py-args.py', 'b = p.chromium.launch(headless=True, args=["--use-mock-keychain"])\n'],
    ['bad-py-kw.py', 'kw = {"headless": True}\nb = p.chromium.launch(**kw)\n'],
    ['bad-py-kw-reassigned.py', 'kw = {"args": ["--mute-audio"]}\nkw = {"headless": True}\nb = p.chromium.launch(**kw)\n'],
    ['bad-py-kw-overwritten.py', 'kw = {"headless": True, "args": ["--mute-audio"]}\nkw["args"] = ["--disable-gpu"]\nb = p.chromium.launch(**kw)\n'],
    ['bad-py-comment-only.py', '# "--mute-audio"\nb = p.chromium.launch(headless=True)  # --mute-audio\n'],
    ['bad-py-ignore-only.py', 'b = p.chromium.launch(headless=True, ignore_default_args=["--mute-audio"])\n'],
    ['bad-py-second-call.py', 'a = p.chromium.launch(args=["--mute-audio"])\nb = p.chromium.launch(headless=True)\n'],
    ['bad-py-persistent.py', 'ctx = p.chromium.launch_persistent_context("/tmp/p", headless=True)\n'],
    ['bad-js-pw.mjs', 'const b = await chromium.launch({ executablePath: bin, args: ["--use-mock-keychain"] })\n'],
    ['bad-js-spawn.mjs', 'spawn(binary, ["--headless=new", `--remote-debugging-port=${port}`])\n'],
    ['bad-js-spawn-var.mjs', 'const args = ["--headless=new", `--remote-debugging-port=${port}`]\nspawn(binary, args)\n'],
    ['bad-js-comment.mjs', 'spawn(binary, ["--headless=new", /* "--mute-audio" */ "--disable-gpu"])\n'],
  ]
  for (const [name, src] of badCases) {
    const r = auditSource(name, src)
    assert.ok(r.launches.length >= 1, `${name}: expected at least 1 detected launch`)
    assert.ok(r.violations.length >= 1, `${name}: expected violation for missing --mute-audio`)
  }

  const goodCases = [
    ['good-py-direct.py', 'b = p.chromium.launch(headless=True, args=["--mute-audio"])\n'],
    ['good-py-existing-args.py', 'b = p.chromium.launch(args=["--host-resolver-rules=MAP a 127.0.0.1", "--mute-audio"])\n'],
    ['good-py-kw.py', 'kw = {"headless": True, "args": ["--mute-audio"]}\nkw["executable_path"] = exe\nb = p.chromium.launch(**kw)\n'],
    ['good-py-kw-append.py', 'kw = {"headless": True}\nkw["args"] = ["--disable-gpu"]\nkw["args"].append("--mute-audio")\nb = p.chromium.launch(**kw)\n'],
    ['good-py-merge-kw.py', 'b = p.chromium.launch(headless=True, **{**kw, "args": [*(kw.get("args") or []), "--mute-audio"]})\n'],
    ['good-py-ignore.py', 'b = p.chromium.launch(headless=True, ignore_default_args=["--hide-scrollbars"], args=["--mute-audio"])\n'],
    ['good-py-comment-and-docstring.py', '"""Example: p.chromium.launch(headless=True)"""\n# p.chromium.launch(headless=True)\n'],
    ['good-js-pw.mjs', 'const b = await chromium.launch({ executablePath: bin, args: ["--use-mock-keychain", "--mute-audio"] })\n'],
    ['good-js-spawn.mjs', 'spawn(binary, ["--headless=new", `--remote-debugging-port=${port}`, "--mute-audio"])\n'],
    ['good-js-spawn-var.mjs', 'const args = ["--headless=new", "--mute-audio"]\nspawn(binary, args)\n'],
    ['good-js-non-chrome-spawn.mjs', 'spawn(process.execPath, ["main.mjs", "--no-engine"])\n'],
    ['good-js-comment-and-string.mjs', '// chromium.launch({})\nconst note = "p.chromium.launch(headless=True)"\n'],
  ]
  for (const [name, src] of goodCases) {
    const r = auditSource(name, src)
    assert.deepEqual(r.violations, [], `${name}: unexpected violations ${JSON.stringify(r.violations)}`)
  }
})

test('every self-authored Chromium/Chrome launch path passes --mute-audio (excluding third-party tone-ui bundle)', () => {
  const { launches, violations } = auditTree(REPO_ROOT)
  const report = violations.map(v => `${v.file}:${v.line} (${v.kind})`).join('\n')
  assert.deepEqual(violations, [], `Browser launch calls missing --mute-audio:\n${report}`)

  // Always present in both the development repo and the exported public tree.
  const files = new Set(launches.map(l => l.file))
  assert.ok(files.has('scripts/a3-screenshot.py'), 'guard must cover scripts/a3-screenshot.py')
  assert.ok(files.has('test/helpers/real-render.mjs'), 'guard must cover test/helpers/real-render.mjs')
  assert.equal(files.has('.agents/skills/tone-ui/scripts/tone.mjs'), false, 'third-party tone-ui bundle is explicitly excluded')

  // evidence/ is excluded from the public export tree; when present, guard must cover all probe scripts.
  if (existsSync(join(REPO_ROOT, 'evidence'))) {
    const evidenceFiles = [...files].filter(f => f.startsWith('evidence/'))
    assert.ok(evidenceFiles.length >= 55, `expected >= 55 evidence browser scripts, saw ${evidenceFiles.length}`)
  }
})
