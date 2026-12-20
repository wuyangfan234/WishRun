#!/usr/bin/env node
// Error-code registry scanner, validator, and anchor synchronizer (#240).
// Zero third-party dependencies: tokenizes ESM source under src/**/*.mjs, resolves each error-code literal
// to a line-independent symbol anchor (`src/<path>.mjs#<symbolPath>`), validates src/shared/errors.mjs and
// docs/errors.md, and can sync drifted/migrated anchors.
//
// Usage:
//   node scripts/errors-registry.mjs [--check] [--repo <dir>] [--json]
//   node scripts/errors-registry.mjs --sync [--dry-run] [--repo <dir>] [--json]
import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const REGISTRY_FILE = 'src/shared/errors.mjs'
export const DOC_FILE = 'docs/errors.md'
export const DEFAULT_MAX_REMEDY_LENGTH = 80

// Stable line-independent anchor format: `src/<posix-path>.mjs#<symbolPath>` (or `#<module>` for module top-level).
export const ANCHOR_RE = /^(src\/(?:(?!\.\.)[^\s#|\\:])+\.mjs)#([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*|<module>)$/
export const LEGACY_LINE_ANCHOR_RE = /^src\/.+\.mjs:\d+$/

export function parseAnchor(anchor) {
  if (typeof anchor !== 'string') return null
  const m = ANCHOR_RE.exec(anchor)
  if (!m) return null
  return { file: m[1], symbol: m[2] }
}

const CONTROL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'throw', 'new',
  'else', 'do', 'try', 'finally', 'case', 'default', 'delete', 'void', 'typeof',
  'await', 'yield', 'import', 'export', 'class', 'function', 'super', 'in', 'of', 'instanceof',
])

const REGEX_BEFORE_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof',
  'new', 'of', 'await', 'yield', 'else', 'do', 'export', 'default',
])

const REGEX_BEFORE_PUNCTS = new Set([
  '(', '[', '{', ',', ';', ':', '?', '!', '~', '=',
  '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=',
  '==', '!=', '===', '!==', '<', '>', '<=', '>=', '<<', '>>', '>>>',
  '+', '-', '*', '/', '%', '**', '&', '|', '^', '&&', '||', '??', '=>', '...',
])

const MULTI_PUNCTS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
  '==', '!=', '<=', '>=', '<<', '>>', '**', '&&', '||', '??', '++', '--',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '=>', '?.',
]

const EXPR_BEFORE_BRACE_PUNCTS = new Set([
  '(', '[', ',', ':', '?', '=', '&&', '||', '??', '...',
])

const EXPR_BEFORE_BRACE_KEYWORDS = new Set([
  'return', 'throw', 'yield', 'await', 'in', 'of',
])

const EXPR_CONTINUE_PUNCTS = new Set([
  '.', '?.', '(', '[', '?', ':', '&&', '||', '??', '+', '-', '*', '/', '%', '**',
  '&', '|', '^', '==', '!=', '===', '!==', '<', '>', '<=', '>=', '=>', '=',
])

/**
 * Tokenize an ESM JS file, skipping comments and whitespace while accurately handling
 * strings, nested template literals (`${...}`), and regex literals vs division.
 */
export function tokenizeJs(source, fileLabel = '<memory>') {
  const tokens = []
  const n = source.length
  let i = 0
  let line = 1
  const templateBraceStack = []
  let braceDepth = 0
  const parenStack = [] // 'ctrl' | 'switch' | 'other'
  const braceKindStack = [] // 'block' | 'switch' | 'expr' | 'template'

  const prevToken = () => tokens[tokens.length - 1] || null
  const expectsRegex = () => {
    const prev = prevToken()
    if (!prev) return true
    if (prev.type === 'template_head' || prev.type === 'template_middle') return true
    if (prev.type === 'ident') return REGEX_BEFORE_KEYWORDS.has(prev.value)
    if (prev.type === 'punct') {
      if (prev.value === ')') return prev.afterCtrlParen === true
      if (prev.value === '}') return prev.closedBlock === true
      if (prev.value === ']' || prev.value === '++' || prev.value === '--') return false
      return REGEX_BEFORE_PUNCTS.has(prev.value)
    }
    return false
  }

  if (source.startsWith('#!')) {
    while (i < n && source[i] !== '\n') i++
  }

  function scanTemplateContinuation(startIdx, startLine, isHead) {
    let cur = startIdx
    let curLine = startLine
    let buf = ''
    while (cur < n) {
      const ch = source[cur]
      if (ch === '\\') {
        if (cur + 1 < n) {
          if (source[cur + 1] === '\n') curLine++
          buf += source[cur] + source[cur + 1]
          cur += 2
          continue
        }
      }
      if (ch === '`') {
        cur++
        tokens.push({ type: isHead ? 'template' : 'template_tail', value: buf, line: startLine, endLine: curLine })
        i = cur
        line = curLine
        return
      }
      if (ch === '$' && source[cur + 1] === '{') {
        cur += 2
        braceDepth++
        templateBraceStack.push(braceDepth)
        braceKindStack.push('template')
        tokens.push({ type: isHead ? 'template_head' : 'template_middle', value: buf, line: startLine, endLine: curLine })
        i = cur
        line = curLine
        return
      }
      if (ch === '\n') curLine++
      buf += ch
      cur++
    }
    throw new Error(`${fileLabel}: unterminated template literal at line ${startLine}`)
  }

  while (i < n) {
    const ch = source[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') { i++; continue }
    if (ch === '\n') { line++; i++; continue }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const startLine = line
      i += 2
      let closed = false
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') { i += 2; closed = true; break }
        if (source[i] === '\n') line++
        i++
      }
      if (!closed) throw new Error(`${fileLabel}: unterminated block comment at line ${startLine}`)
      continue
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch
      const startLine = line
      i++
      let val = ''
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\') {
          i++
          if (i < n) {
            if (source[i] === '\n') line++
            else if (source[i] === 'n') val += '\n'
            else if (source[i] === 'r') val += '\r'
            else if (source[i] === 't') val += '\t'
            else val += source[i]
            i++
          }
          continue
        }
        if (source[i] === '\n') line++
        val += source[i]
        i++
      }
      if (i >= n) throw new Error(`${fileLabel}: unterminated string at line ${startLine}`)
      i++
      tokens.push({ type: 'string', value: val, line: startLine })
      continue
    }
    if (ch === '`') {
      const startLine = line
      i++
      scanTemplateContinuation(i, startLine, true)
      continue
    }
    if (ch === '/' && expectsRegex()) {
      const startLine = line
      i++
      let inClass = false
      let body = ''
      let closed = false
      while (i < n) {
        const c = source[i]
        if (c === '\\') {
          if (i + 1 >= n) break
          body += c + source[i + 1]
          i += 2
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) { i++; closed = true; break }
        else if (c === '\n') break
        body += c
        i++
      }
      if (!closed) throw new Error(`${fileLabel}: unterminated regex literal at line ${startLine}`)
      while (i < n && /[a-zA-Z]/.test(source[i])) i++
      tokens.push({ type: 'regex', value: body, line: startLine })
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] || ''))) {
      const start = i
      const startLine = line
      if (ch === '0' && /[xXbBoO]/.test(source[i + 1] || '')) {
        i += 2
        while (i < n && /[0-9a-fA-F_]/.test(source[i])) i++
      } else {
        while (i < n && /[0-9_]/.test(source[i])) i++
        if (source[i] === '.' && source[i + 1] !== '.') {
          i++
          while (i < n && /[0-9_]/.test(source[i])) i++
        }
        if (source[i] === 'e' || source[i] === 'E') {
          i++
          if (source[i] === '+' || source[i] === '-') i++
          while (i < n && /[0-9_]/.test(source[i])) i++
        }
      }
      if (source[i] === 'n') i++
      tokens.push({ type: 'number', value: source.slice(start, i), line: startLine })
      continue
    }
    if (/[A-Za-z_$]/.test(ch) || ch.charCodeAt(0) > 127) {
      const start = i
      const startLine = line
      i++
      while (i < n && (/[A-Za-z0-9_$]/.test(source[i]) || source.charCodeAt(0) > 127)) i++
      tokens.push({ type: 'ident', value: source.slice(start, i), line: startLine })
      continue
    }
    if (ch === '}' && templateBraceStack.length && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
      templateBraceStack.pop()
      braceKindStack.pop()
      braceDepth--
      const startLine = line
      i++
      scanTemplateContinuation(i, startLine, false)
      continue
    }
    let matched = null
    for (const p of MULTI_PUNCTS) {
      if (source.startsWith(p, i)) { matched = p; break }
    }
    const p = matched || ch
    const startLine = line
    const prev = prevToken()
    const tok = { type: 'punct', value: p, line: startLine }
    if (p === '(') {
      if (prev && prev.type === 'ident' && (prev.value === 'if' || prev.value === 'while' || prev.value === 'for' || prev.value === 'with')) {
        parenStack.push('ctrl')
      } else if (prev && prev.type === 'ident' && prev.value === 'switch') {
        parenStack.push('switch')
      } else {
        parenStack.push('other')
      }
    } else if (p === ')') {
      const kind = parenStack.pop()
      if (kind === 'ctrl') tok.afterCtrlParen = true
      if (kind === 'switch') tok.afterSwitchParen = true
    } else if (p === '{') {
      braceDepth++
      const inSwitch = braceKindStack[braceKindStack.length - 1] === 'switch'
      if (prev?.afterSwitchParen) {
        braceKindStack.push('switch')
        tok.isExprBrace = false
      } else if (inSwitch && prev?.type === 'punct' && prev.value === ':') {
        braceKindStack.push('block')
        tok.isExprBrace = false
      } else {
        const isExpr = Boolean(prev && (
          (prev.type === 'punct' && EXPR_BEFORE_BRACE_PUNCTS.has(prev.value)) ||
          (prev.type === 'ident' && EXPR_BEFORE_BRACE_KEYWORDS.has(prev.value)) ||
          (prev.type === 'ident' && prev.value === 'default' && tokens[tokens.length - 2]?.type === 'ident' && tokens[tokens.length - 2].value === 'export')
        ))
        braceKindStack.push(isExpr ? 'expr' : 'block')
        tok.isExprBrace = isExpr
      }
    } else if (p === '}') {
      braceDepth--
      const kind = braceKindStack.pop()
      if (kind === 'block' || kind === 'switch') tok.closedBlock = true
    }
    tokens.push(tok)
    i += p.length
  }

  if (braceDepth !== 0 || parenStack.length !== 0 || templateBraceStack.length !== 0) {
    throw new Error(`${fileLabel}: unbalanced delimiters (brace=${braceDepth}, paren=${parenStack.length}, template=${templateBraceStack.length})`)
  }
  return tokens
}

function skipBalanced(tokens, startIdx, openP, closeP) {
  let depth = 0
  for (let i = startIdx; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.type === 'punct' && t.value === openP) depth++
    else if (t.type === 'punct' && t.value === closeP) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Scan one ESM source file for error-code literals and their enclosing symbol paths.
 *
 * Enclosing symbol rules:
 *   1. Named function declarations / expressions (`function foo() {}`)
 *   2. Named class declarations / expressions (`class Foo {}`)
 *   3. Anonymous default-exported functions/classes (`export default function() {}` -> `default`)
 *   4. Class methods, object method shorthands, and object property functions (`foo() {}`, `foo: () => ...`)
 *   5. Block/module variable bindings to functions, arrows, or classes (`const foo = () => ...`),
 *      plus module top-level constants and `const UPPER_SNAKE = ...` constants inside functions
 *   6. Fallback `<module>` when outside any named declaration
 */
export function scanSourceFile(file, source) {
  const tokens = tokenizeJs(source, file)
  const hits = []
  const symbolDefs = new Map() // fullSymbol -> number[]
  const frames = []
  const delimStack = [] // '{' | '(' | '[' | 'tpl'
  let braceDepth = 0
  let parenDepth = 0
  let bracketDepth = 0
  const braceAnnotations = new Map() // tokenIndex -> { symbol, isClass, defLine }
  const consumedMinusIndices = new Set()

  const currentSymbolPath = () => {
    const parts = []
    for (const f of frames) {
      if (f.symbol) parts.push(f.symbol)
    }
    return parts.length ? parts.join('.') : '<module>'
  }

  const recordSymbolDef = (sym, line) => {
    const base = frames.filter(f => f.symbol).map(f => f.symbol)
    const full = [...base, sym].join('.')
    if (!symbolDefs.has(full)) symbolDefs.set(full, [])
    symbolDefs.get(full).push(line)
  }

  function matchRhsCallableOrClass(rhsIdx) {
    let j = rhsIdx
    if (tokens[j]?.type === 'ident' && tokens[j].value === 'async') j++
    if (tokens[j]?.type === 'ident' && tokens[j].value === 'function') {
      let k = j + 1
      if (tokens[k]?.type === 'punct' && tokens[k].value === '*') k++
      if (tokens[k]?.type === 'ident') k++
      if (tokens[k]?.type === 'punct' && tokens[k].value === '(') {
        const closeP = skipBalanced(tokens, k, '(', ')')
        if (closeP !== -1 && tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '{') {
          return { kind: 'block', braceIdx: closeP + 1, isClass: false }
        }
      }
    }
    if (tokens[rhsIdx]?.type === 'ident' && tokens[rhsIdx].value === 'class') {
      let k = rhsIdx + 1
      let p = 0
      let b = 0
      while (k < tokens.length) {
        const t = tokens[k]
        if (t.type === 'punct' && t.value === '(') p++
        else if (t.type === 'punct' && t.value === ')') p--
        else if (t.type === 'punct' && t.value === '[') b++
        else if (t.type === 'punct' && t.value === ']') b--
        else if (p === 0 && b === 0 && t.type === 'punct' && t.value === '{') {
          return { kind: 'block', braceIdx: k, isClass: true }
        }
        k++
      }
    }
    if (tokens[j]?.type === 'ident' && tokens[j + 1]?.type === 'punct' && tokens[j + 1].value === '=>') {
      if (tokens[j + 2]?.type === 'punct' && tokens[j + 2].value === '{') {
        return { kind: 'block', braceIdx: j + 2, isClass: false }
      }
      return { kind: 'expr', arrowIdx: j + 1 }
    }
    if (tokens[j]?.type === 'punct' && tokens[j].value === '(') {
      const closeP = skipBalanced(tokens, j, '(', ')')
      if (closeP !== -1 && tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '=>') {
        if (tokens[closeP + 2]?.type === 'punct' && tokens[closeP + 2].value === '{') {
          return { kind: 'block', braceIdx: closeP + 2, isClass: false }
        }
        return { kind: 'expr', arrowIdx: closeP + 1 }
      }
    }
    return null
  }

  function popExprFramesBefore(i) {
    const tok = tokens[i]
    const prev = tokens[i - 1]
    while (frames.length && frames[frames.length - 1].kind === 'expr') {
      const top = frames[frames.length - 1]
      if (braceDepth !== top.baseBrace || parenDepth !== top.baseParen || bracketDepth !== top.baseBracket) break
      if (!top.started) break
      if (tok.type === 'punct' && (tok.value === ';' || tok.value === ',' || tok.value === '}' || tok.value === ')' || tok.value === ']')) {
        frames.pop()
        continue
      }
      if (prev && tok.line > prev.line) {
        const prevEndsExpr = (
          prev.type === 'ident' || prev.type === 'number' || prev.type === 'string' ||
          prev.type === 'template' || prev.type === 'template_tail' || prev.type === 'regex' ||
          (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '}' || prev.value === '++' || prev.value === '--'))
        )
        const curContinuesExpr = (
          (tok.type === 'punct' && EXPR_CONTINUE_PUNCTS.has(tok.value)) ||
          (tok.type === 'ident' && (tok.value === 'in' || tok.value === 'instanceof'))
        )
        if (prevEndsExpr && !curContinuesExpr) {
          frames.pop()
          continue
        }
      }
      break
    }
  }

  function registerBinding(declKind, nameIdx, eqIdx) {
    const varName = tokens[nameIdx].value
    const defLine = tokens[nameIdx].line
    const rhsIdx = eqIdx + 1
    const callable = matchRhsCallableOrClass(rhsIdx)
    if (callable?.kind === 'block') {
      if (!braceAnnotations.has(callable.braceIdx)) {
        braceAnnotations.set(callable.braceIdx, { symbol: varName, isClass: callable.isClass, defLine })
      }
      return
    }
    if (callable?.kind === 'expr') {
      recordSymbolDef(varName, defLine)
      frames.push({
        kind: 'expr',
        symbol: varName,
        baseBrace: braceDepth,
        baseParen: parenDepth,
        baseBracket: bracketDepth,
        startAfterIdx: callable.arrowIdx,
        started: false,
      })
      return
    }
    const isTopLevel = braceDepth === 0
    const isUpperConst = declKind === 'const' && /^[A-Z][A-Z0-9_]*$/.test(varName)
    if (isTopLevel || isUpperConst) {
      recordSymbolDef(varName, defLine)
      frames.push({
        kind: 'expr',
        symbol: varName,
        baseBrace: braceDepth,
        baseParen: parenDepth,
        baseBracket: bracketDepth,
        startAfterIdx: eqIdx,
        started: false,
      })
    }
  }

  // Track active `const`/`let`/`var` declaration list so comma-separated bindings also register cleanly.
  let activeDecl = null // { declKind, baseBrace, baseParen, baseBracket }

  for (let i = 0; i < tokens.length; i++) {
    popExprFramesBefore(i)
    const tok = tokens[i]
    const prev = tokens[i - 1] || null
    const next = tokens[i + 1] || null

    if (activeDecl) {
      if (braceDepth === activeDecl.baseBrace && parenDepth === activeDecl.baseParen && bracketDepth === activeDecl.baseBracket) {
        if (tok.type === 'punct' && (tok.value === ';' || tok.value === '}')) {
          activeDecl = null
        } else if (tok.type === 'punct' && tok.value === ',') {
          if (tokens[i + 1]?.type === 'ident' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '=') {
            registerBinding(activeDecl.declKind, i + 1, i + 2)
          }
        } else if (prev && tok.line > prev.line) {
          const prevEndsExpr = (
            prev.type === 'ident' || prev.type === 'number' || prev.type === 'string' ||
            prev.type === 'template' || prev.type === 'template_tail' || prev.type === 'regex' ||
            (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '}'))
          )
          const curContinuesExpr = (
            (tok.type === 'punct' && (EXPR_CONTINUE_PUNCTS.has(tok.value) || tok.value === ',')) ||
            (tok.type === 'ident' && (tok.value === 'in' || tok.value === 'instanceof'))
          )
          if (prevEndsExpr && !curContinuesExpr) activeDecl = null
        }
      }
    }

    for (let f = frames.length - 1; f >= 0; f--) {
      if (frames[f].kind === 'expr' && !frames[f].started && i > frames[f].startAfterIdx) {
        frames[f].started = true
      }
    }

    // 1. Named function declaration / expression: `function [*] name(...) {`
    if (tok.type === 'ident' && tok.value === 'function' && (!prev || (prev.value !== '.' && prev.value !== '?.'))) {
      let k = i + 1
      if (tokens[k]?.type === 'punct' && tokens[k].value === '*') k++
      if (tokens[k]?.type === 'ident') {
        const fnName = tokens[k].value
        const defLine = tokens[k].line
        if (tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === '(') {
          const closeP = skipBalanced(tokens, k + 1, '(', ')')
          if (closeP !== -1 && tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '{') {
            if (!braceAnnotations.has(closeP + 1)) {
              braceAnnotations.set(closeP + 1, { symbol: fnName, isClass: false, defLine })
            }
          }
        }
      }
    }

    // 2. Named class declaration / expression: `class Name [extends ...] {`
    if (tok.type === 'ident' && tok.value === 'class' && (!prev || (prev.value !== '.' && prev.value !== '?.'))) {
      if (next?.type === 'ident' && next.value !== 'extends') {
        const clsName = next.value
        const defLine = next.line
        let k = i + 2
        let p = 0
        let b = 0
        while (k < tokens.length) {
          const t = tokens[k]
          if (t.type === 'punct' && t.value === '(') p++
          else if (t.type === 'punct' && t.value === ')') p--
          else if (t.type === 'punct' && t.value === '[') b++
          else if (t.type === 'punct' && t.value === ']') b--
          else if (p === 0 && b === 0 && t.type === 'punct' && t.value === '{') {
            if (!braceAnnotations.has(k)) {
              braceAnnotations.set(k, { symbol: clsName, isClass: true, defLine })
            }
            break
          }
          k++
        }
      }
    }

    // 3. Anonymous default export: `export default [async] function() {}` / `export default () => ...` / `export default class {}`
    if (tok.type === 'ident' && tok.value === 'default' && prev?.type === 'ident' && prev.value === 'export' && braceDepth === 0) {
      const callable = matchRhsCallableOrClass(i + 1)
      if (callable?.kind === 'block') {
        // Only annotate as `default` if it is anonymous (named default export already got annotated by step 1/2).
        const rhs0 = tokens[i + 1]
        const rhs1 = tokens[i + 2]
        const isNamedFn = (rhs0?.value === 'function' && rhs1?.type === 'ident') ||
          (rhs0?.value === 'async' && rhs1?.value === 'function' && tokens[i + 3]?.type === 'ident')
        const isNamedClass = rhs0?.value === 'class' && rhs1?.type === 'ident' && rhs1.value !== 'extends'
        if (!isNamedFn && !isNamedClass && !braceAnnotations.has(callable.braceIdx)) {
          braceAnnotations.set(callable.braceIdx, { symbol: 'default', isClass: callable.isClass, defLine: tok.line })
        }
      } else if (callable?.kind === 'expr') {
        recordSymbolDef('default', tok.line)
        frames.push({
          kind: 'expr',
          symbol: 'default',
          baseBrace: braceDepth,
          baseParen: parenDepth,
          baseBracket: bracketDepth,
          startAfterIdx: callable.arrowIdx,
          started: false,
        })
      }
    }

    // 4. Variable declaration at module top-level or inside a block (not inside `for (...)` parens or object literal keys)
    const topBraceForDecl = [...frames].reverse().find(f => f.kind === 'brace')
    const inBlockOrModule = (delimStack.length === 0 || delimStack[delimStack.length - 1] === '{') && !topBraceForDecl?.isObject
    if (inBlockOrModule && tok.type === 'ident' && (tok.value === 'const' || tok.value === 'let' || tok.value === 'var') &&
        (!prev || (prev.value !== '.' && prev.value !== '?.')) && next?.value !== ':') {
      activeDecl = { declKind: tok.value, baseBrace: braceDepth, baseParen: parenDepth, baseBracket: bracketDepth }
      if (next?.type === 'ident' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '=') {
        registerBinding(tok.value, i + 1, i + 2)
      }
    }

    // 5. Class method / Object method shorthand & Object property function
    const topBrace = [...frames].reverse().find(f => f.kind === 'brace')
    const inClassOrObject = topBrace && (topBrace.isClass || topBrace.isObject) && delimStack[delimStack.length - 1] === '{'
    if (inClassOrObject && tok.type === 'ident' && !CONTROL_KEYWORDS.has(tok.value)) {
      const atMemberStart = !prev || (
        (prev.type === 'punct' && (prev.value === '{' || prev.value === ',' || prev.value === ';' || prev.value === '}' || prev.value === '*')) ||
        (prev.type === 'ident' && (prev.value === 'async' || prev.value === 'static' || prev.value === 'get' || prev.value === 'set'))
      )
      if (atMemberStart) {
        if (next?.type === 'punct' && next.value === '(') {
          const closeP = skipBalanced(tokens, i + 1, '(', ')')
          if (closeP !== -1 && tokens[closeP + 1]?.type === 'punct' && tokens[closeP + 1].value === '{') {
            if (!braceAnnotations.has(closeP + 1)) {
              braceAnnotations.set(closeP + 1, { symbol: tok.value, isClass: false, defLine: tok.line })
            }
          }
        }
        if (topBrace.isObject && next?.type === 'punct' && next.value === ':') {
          const callable = matchRhsCallableOrClass(i + 2)
          if (callable?.kind === 'block') {
            if (!braceAnnotations.has(callable.braceIdx)) {
              braceAnnotations.set(callable.braceIdx, { symbol: tok.value, isClass: callable.isClass, defLine: tok.line })
            }
          } else if (callable?.kind === 'expr') {
            recordSymbolDef(tok.value, tok.line)
            frames.push({
              kind: 'expr',
              symbol: tok.value,
              baseBrace: braceDepth,
              baseParen: parenDepth,
              baseBracket: bracketDepth,
              startAfterIdx: callable.arrowIdx,
              started: false,
            })
          }
        }
      }
    }

    // 6. Error-code literal recognition
    const sym = currentSymbolPath()
    const anchor = `${file}#${sym}`
    const isCodeProp = tok.type === 'ident' && tok.value === 'code' &&
      (!prev || (prev.value !== '.' && prev.value !== '?.')) &&
      next?.type === 'punct' && next.value === ':'
    const isCodeAssign = tok.type === 'ident' && tok.value === 'code' &&
      prev?.type === 'punct' && prev.value === '.' &&
      next?.type === 'punct' && next.value === '='
    if (isCodeProp || isCodeAssign) {
      const v1 = tokens[i + 2]
      const v2 = tokens[i + 3]
      if (v1?.type === 'punct' && v1.value === '-' && v2?.type === 'number' && /^\d+$/.test(v2.value)) {
        consumedMinusIndices.add(i + 2)
        hits.push({ code: -Number(v2.value), file, symbol: sym, anchor, line: tok.line })
      } else if (v1?.type === 'number' && /^\d+$/.test(v1.value)) {
        hits.push({ code: Number(v1.value), file, symbol: sym, anchor, line: tok.line })
      } else if (v1?.type === 'string' && /^[A-Z][A-Z0-9_]*$/.test(v1.value)) {
        hits.push({ code: v1.value, file, symbol: sym, anchor, line: tok.line })
      }
    }
    if (!consumedMinusIndices.has(i) && tok.type === 'punct' && tok.value === '-' && next?.type === 'number' && /^32\d{3}$/.test(next.value)) {
      const isBinaryMinus = prev && (
        prev.type === 'number' || prev.type === 'string' || prev.type === 'template' || prev.type === 'template_tail' ||
        (prev.type === 'ident' && !REGEX_BEFORE_KEYWORDS.has(prev.value)) ||
        (prev.type === 'punct' && (prev.value === ')' || prev.value === ']'))
      )
      if (!isBinaryMinus) {
        hits.push({ code: -Number(next.value), file, symbol: sym, anchor, line: tok.line })
      }
    }

    // 7. Track delimiter & frame stacks
    if (tok.type === 'template_head') {
      braceDepth++
      delimStack.push('tpl')
      frames.push({ kind: 'brace', symbol: null, isClass: false, isObject: false })
    } else if (tok.type === 'template_tail') {
      while (frames.length && frames[frames.length - 1].kind === 'expr') frames.pop()
      braceDepth--
      delimStack.pop()
      frames.pop()
    } else if (tok.type === 'punct') {
      if (tok.value === '(') {
        parenDepth++
        delimStack.push('(')
      } else if (tok.value === ')') {
        parenDepth--
        delimStack.pop()
      } else if (tok.value === '[') {
        bracketDepth++
        delimStack.push('[')
      } else if (tok.value === ']') {
        bracketDepth--
        delimStack.pop()
      } else if (tok.value === '{') {
        const ann = braceAnnotations.get(i) || null
        if (ann?.symbol) recordSymbolDef(ann.symbol, ann.defLine)
        braceDepth++
        delimStack.push('{')
        frames.push({
          kind: 'brace',
          symbol: ann?.symbol || null,
          isClass: Boolean(ann?.isClass),
          isObject: !ann && Boolean(tok.isExprBrace),
        })
      } else if (tok.value === '}') {
        while (frames.length && frames[frames.length - 1].kind === 'expr') frames.pop()
        braceDepth--
        delimStack.pop()
        frames.pop()
      }
    }
  }

  return { hits, symbolDefs }
}

/**
 * Scan all `src/**\/*.mjs` files under `repoRoot` in sorted POSIX path order.
 */
export function scanSourceTree(repoRoot, { excludeFiles = [REGISTRY_FILE] } = {}) {
  const excluded = new Set(excludeFiles)
  const srcRoot = join(repoRoot, 'src')
  const files = readdirSync(srcRoot, { recursive: true })
    .map(f => `src/${String(f).split('\\').join('/')}`)
    .filter(f => f.endsWith('.mjs') && !excluded.has(f))
    .sort()

  const hits = []
  const firstByCode = new Map()
  const hitsByCode = new Map()
  const fileSymbols = new Map()

  for (const file of files) {
    const source = readFileSync(join(repoRoot, file), 'utf8')
    const { hits: fileHits, symbolDefs } = scanSourceFile(file, source)
    fileSymbols.set(file, symbolDefs)
    for (const h of fileHits) {
      hits.push(h)
      if (!firstByCode.has(h.code)) firstByCode.set(h.code, h)
      if (!hitsByCode.has(h.code)) hitsByCode.set(h.code, [])
      hitsByCode.get(h.code).push(h)
    }
  }

  return { files, hits, firstByCode, hitsByCode, fileSymbols }
}

/**
 * Parse the error-code table in section 1 of `docs/errors.md`.
 */
export function parseDocTable(docText) {
  const rows = []
  const lines = String(docText || '').split('\n')
  let inTable = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (inTable && !line.startsWith('|')) break
    if (!line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map(c => c.trim())
    if (cells[0] === '稳定名' || (cells[0] && /^-+$/.test(cells[0]))) {
      inTable = true
      continue
    }
    inTable = true
    const [name = '', code = '', kind = '', meaning = '', remedy = '', firstSeen = ''] = cells
    rows.push({
      name,
      code,
      kind,
      meaning,
      remedy,
      firstSeen,
      line: i + 1,
      columnCount: cells.length,
    })
  }
  return rows
}

const entryKey = e => JSON.stringify([e.name, String(e.code), e.kind, e.meaning, e.remedy, e.firstSeen])

/**
 * Validate error-code registry entries, `docs/errors.md` table, and scanned `src/` anchors.
 * Returns `{ ok, issues, scan }`. Every issue carries structured locator fields + human-readable `message`.
 */
export function validateErrorRegistry({
  repoRoot = '',
  errors,
  errorCodes = null,
  maxRemedyLength = DEFAULT_MAX_REMEDY_LENGTH,
  docText = null,
  scan = null,
} = {}) {
  const issues = []
  const add = issue => issues.push(issue)

  if (!Array.isArray(errors) || errors.length === 0) {
    add({ kind: 'registry_empty', message: `${REGISTRY_FILE}: ERRORS registry must be a non-empty array` })
    return { ok: false, issues, scan }
  }

  const resolvedScan = scan || (repoRoot ? scanSourceTree(repoRoot) : null)
  const resolvedDocText = docText !== null ? docText : (repoRoot ? readFileSync(join(repoRoot, DOC_FILE), 'utf8') : null)

  // 1. Validate registry structure, duplicates, and anchor syntax.
  const seenNames = new Map()
  const seenCodes = new Map()
  const registeredByCode = new Map()
  const registeredByName = new Map()

  for (let idx = 0; idx < errors.length; idx++) {
    const e = errors[idx]
    const label = e?.name || `ERRORS[${idx}]`

    if (!e || typeof e !== 'object') {
      add({ kind: 'invalid_entry', name: label, message: `${label}: entry must be an object` })
      continue
    }
    if (typeof e.name !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(e.name)) {
      add({ kind: 'invalid_entry', name: label, message: `${label}: stable name must be UPPER_SNAKE` })
    } else if (seenNames.has(e.name)) {
      add({
        kind: 'duplicate_name',
        name: e.name,
        message: `${REGISTRY_FILE}: duplicate error name '${e.name}' (entries #${seenNames.get(e.name) + 1} and #${idx + 1})`,
      })
    } else {
      seenNames.set(e.name, idx)
      registeredByName.set(e.name, e)
    }

    const validCode = e.kind === 'jsonrpc'
      ? Number.isInteger(e.code)
      : (e.kind === 'internal' && typeof e.code === 'string' && e.code.length > 0)
    if (!validCode) {
      add({ kind: 'invalid_entry', name: label, code: e.code, message: `${label}: kind '${e.kind}' does not match code value ${JSON.stringify(e.code)}` })
    } else if (seenCodes.has(e.code)) {
      add({
        kind: 'duplicate_code',
        name: e.name,
        code: e.code,
        message: `${REGISTRY_FILE}: duplicate error code ${JSON.stringify(e.code)} shared by '${seenCodes.get(e.code)}' and '${e.name}'`,
      })
    } else {
      seenCodes.set(e.code, e.name)
      registeredByCode.set(e.code, e)
    }

    if (typeof e.meaning !== 'string' || !e.meaning.trim() || e.meaning.includes('|')) {
      add({ kind: 'invalid_entry', name: label, message: `${label}: meaning must be non-empty and must not contain '|'` })
    }
    if (typeof e.remedy !== 'string' || !e.remedy.trim() || e.remedy.includes('|')) {
      add({ kind: 'invalid_entry', name: label, message: `${label}: remedy must be non-empty and must not contain '|'` })
    } else if (e.remedy.length > maxRemedyLength) {
      add({ kind: 'invalid_entry', name: label, message: `${label}: remedy exceeds ${maxRemedyLength} chars (got ${e.remedy.length})` })
    }

    if (errorCodes && typeof e.name === 'string' && errorCodes[e.name] !== e.code) {
      add({ kind: 'invalid_entry', name: label, code: e.code, message: `${label}: ERROR_CODES['${e.name}'] does not match entry code` })
    }

    if (typeof e.firstSeen !== 'string' || !e.firstSeen.trim()) {
      add({ kind: 'missing_anchor', name: label, code: e.code, message: `${label}: firstSeen anchor is missing or empty` })
    } else if (!ANCHOR_RE.test(e.firstSeen)) {
      const hint = LEGACY_LINE_ANCHOR_RE.test(e.firstSeen)
        ? 'line-number anchor is disallowed; migrate to stable `src/<path>.mjs#<symbol>` format'
        : 'expected `src/<path>.mjs#<symbol>` format'
      add({
        kind: 'invalid_anchor_format',
        name: label,
        code: e.code,
        anchor: e.firstSeen,
        message: `${label}: invalid firstSeen anchor '${e.firstSeen}' (${hint})`,
      })
    }
  }

  // 2. Validate against scanned src/ tree.
  if (resolvedScan) {
    const { hits, firstByCode, hitsByCode, fileSymbols } = resolvedScan

    // Unregistered code literals in src/ (report once per unregistered code at its first occurrence).
    const reportedUnregistered = new Set()
    for (const h of hits) {
      if (!registeredByCode.has(h.code) && !reportedUnregistered.has(h.code)) {
        reportedUnregistered.add(h.code)
        add({
          kind: 'unregistered_code',
          code: h.code,
          anchor: h.anchor,
          file: h.file,
          line: h.line,
          message: `unregistered error code ${JSON.stringify(h.code)} at ${h.anchor} (line ${h.line}); register in ${REGISTRY_FILE} and ${DOC_FILE}`,
        })
      }
    }

    // Check every registered entry's usage and anchor integrity.
    for (const e of errors) {
      if (!e || typeof e !== 'object') continue
      const label = e.name || String(e.code)
      const first = firstByCode.get(e.code)
      const codeHits = hitsByCode.get(e.code) || []

      if (!first) {
        add({
          kind: 'unused_entry',
          name: e.name,
          code: e.code,
          anchor: e.firstSeen,
          message: `${label} (${JSON.stringify(e.code)}): no longer appears in src/; remove stale entry or fix source`,
        })
        continue
      }

      // Check whether the first occurrence itself sits in an ambiguous (duplicate-named) symbol within its file.
      const firstSymDefs = first.symbol === '<module>'
        ? [first.line]
        : (fileSymbols.get(first.file)?.get(first.symbol) || [])
      if (firstSymDefs.length > 1) {
        add({
          kind: 'anchor_ambiguous',
          name: e.name,
          code: e.code,
          anchor: first.anchor,
          file: first.file,
          line: first.line,
          message: `${label}: symbol anchor '${first.anchor}' is ambiguous (${firstSymDefs.length} definitions in ${first.file} at lines ${firstSymDefs.join(', ')})`,
        })
      }

      const parsed = parseAnchor(e.firstSeen)
      if (!parsed) continue // already reported missing_anchor / invalid_anchor_format

      const targetFileSymbols = fileSymbols.get(parsed.file)
      if (!targetFileSymbols) {
        add({
          kind: 'anchor_file_missing',
          name: e.name,
          code: e.code,
          anchor: e.firstSeen,
          actual: first.anchor,
          file: first.file,
          line: first.line,
          message: `${label}: anchor file '${parsed.file}' does not exist in src/ (current first occurrence: ${first.anchor} line ${first.line})`,
        })
        continue
      }

      if (parsed.symbol !== '<module>') {
        const defs = targetFileSymbols.get(parsed.symbol) || []
        if (defs.length === 0) {
          add({
            kind: 'anchor_symbol_missing',
            name: e.name,
            code: e.code,
            anchor: e.firstSeen,
            actual: first.anchor,
            file: first.file,
            line: first.line,
            message: `${label}: anchor symbol '${parsed.symbol}' not found in ${parsed.file} (renamed or removed; current first occurrence: ${first.anchor} line ${first.line})`,
          })
          continue
        }
        if (defs.length > 1 && e.firstSeen !== first.anchor) {
          add({
            kind: 'anchor_ambiguous',
            name: e.name,
            code: e.code,
            anchor: e.firstSeen,
            file: parsed.file,
            line: defs[0],
            message: `${label}: anchor '${e.firstSeen}' is ambiguous (${defs.length} definitions in ${parsed.file} at lines ${defs.join(', ')})`,
          })
        }
      }

      const hitAtAnchor = codeHits.find(h => h.anchor === e.firstSeen)
      if (!hitAtAnchor) {
        add({
          kind: 'anchor_code_missing',
          name: e.name,
          code: e.code,
          anchor: e.firstSeen,
          actual: first.anchor,
          file: first.file,
          line: first.line,
          message: `${label}: error code ${JSON.stringify(e.code)} not found inside anchor '${e.firstSeen}' (current first occurrence: ${first.anchor} line ${first.line})`,
        })
        continue
      }

      if (e.firstSeen !== first.anchor) {
        add({
          kind: 'anchor_not_first',
          name: e.name,
          code: e.code,
          anchor: e.firstSeen,
          actual: first.anchor,
          file: first.file,
          line: first.line,
          message: `${label}: firstSeen '${e.firstSeen}' is not the first occurrence (actual first occurrence: ${first.anchor} line ${first.line})`,
        })
      }
    }
  }

  // 3. Validate docs/errors.md table parity & uniqueness.
  if (resolvedDocText !== null) {
    const docRows = parseDocTable(resolvedDocText)
    const docNames = new Map()
    const docCodes = new Map()

    for (const row of docRows) {
      if (row.columnCount !== 6) {
        add({
          kind: 'doc_invalid_row',
          name: row.name,
          file: DOC_FILE,
          line: row.line,
          message: `${DOC_FILE}:${row.line}: expected 6 table columns, got ${row.columnCount}`,
        })
        continue
      }
      if (!row.firstSeen) {
        add({
          kind: 'missing_anchor',
          name: row.name,
          file: DOC_FILE,
          line: row.line,
          message: `${DOC_FILE}:${row.line}: missing firstSeen anchor for '${row.name}'`,
        })
      } else if (!ANCHOR_RE.test(row.firstSeen)) {
        add({
          kind: 'invalid_anchor_format',
          name: row.name,
          anchor: row.firstSeen,
          file: DOC_FILE,
          line: row.line,
          message: `${DOC_FILE}:${row.line}: invalid firstSeen anchor '${row.firstSeen}' for '${row.name}'`,
        })
      }
      if (docNames.has(row.name)) {
        add({
          kind: 'doc_duplicate_name',
          name: row.name,
          file: DOC_FILE,
          line: row.line,
          message: `${DOC_FILE}:${row.line}: duplicate error name '${row.name}' (first seen at line ${docNames.get(row.name)})`,
        })
      } else {
        docNames.set(row.name, row.line)
      }
      if (docCodes.has(row.code)) {
        add({
          kind: 'doc_duplicate_code',
          name: row.name,
          code: row.code,
          file: DOC_FILE,
          line: row.line,
          message: `${DOC_FILE}:${row.line}: duplicate error code '${row.code}' (first seen at line ${docCodes.get(row.code)})`,
        })
      } else {
        docCodes.set(row.code, row.line)
      }
    }

    const docByName = new Map(docRows.map(r => [r.name, r]))
    for (const e of errors) {
      if (!e || typeof e.name !== 'string') continue
      const row = docByName.get(e.name)
      if (!row) {
        add({
          kind: 'doc_mismatch',
          name: e.name,
          file: DOC_FILE,
          message: `${DOC_FILE}: missing row for registered error '${e.name}'`,
        })
      } else if (entryKey(row) !== entryKey(e)) {
        const diffFields = []
        if (String(row.code) !== String(e.code)) diffFields.push('code')
        if (row.kind !== e.kind) diffFields.push('kind')
        if (row.meaning !== e.meaning) diffFields.push('meaning')
        if (row.remedy !== e.remedy) diffFields.push('remedy')
        if (row.firstSeen !== e.firstSeen) diffFields.push('firstSeen')
        add({
          kind: 'doc_mismatch',
          name: e.name,
          file: DOC_FILE,
          line: row.line,
          message: `${DOC_FILE}:${row.line}: entry '${e.name}' differs from ${REGISTRY_FILE} in [${diffFields.join(', ')}]`,
        })
      }
    }
    for (const row of docRows) {
      if (!registeredByName.has(row.name)) {
        add({
          kind: 'doc_mismatch',
          name: row.name,
          file: DOC_FILE,
          line: row.line,
          message: `${DOC_FILE}:${row.line}: undocumented/extra row '${row.name}' not present in ${REGISTRY_FILE}`,
        })
      }
    }
  }

  return { ok: issues.length === 0, issues, scan: resolvedScan }
}

async function importRegistryModule(repoRoot) {
  const href = `${pathToFileURL(join(repoRoot, REGISTRY_FILE)).href}?t=${Date.now()}-${Math.random().toString(36).slice(2)}`
  return import(href)
}

export async function loadAndValidateRepo(repoRoot) {
  const mod = await importRegistryModule(repoRoot)
  const docText = readFileSync(join(repoRoot, DOC_FILE), 'utf8')
  return validateErrorRegistry({
    repoRoot,
    errors: mod.ERRORS,
    errorCodes: mod.ERROR_CODES,
    maxRemedyLength: mod.MAX_REMEDY_LENGTH ?? DEFAULT_MAX_REMEDY_LENGTH,
    docText,
  })
}

const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Sync `firstSeen` symbol anchors in `src/shared/errors.mjs` and `docs/errors.md` from current `src/`.
 * Refuses to write if the source tree has unregistered codes, unused entries, duplicate entries, or ambiguous anchors.
 */
export async function syncErrorRegistry(repoRoot, { write = true } = {}) {
  const mod = await importRegistryModule(repoRoot)
  const errors = mod.ERRORS
  const scan = scanSourceTree(repoRoot)
  const blockers = []

  const seenNames = new Set()
  const seenCodes = new Set()
  for (const e of errors) {
    if (seenNames.has(e.name)) blockers.push(`duplicate error name '${e.name}' in ${REGISTRY_FILE}`)
    seenNames.add(e.name)
    if (seenCodes.has(e.code)) blockers.push(`duplicate error code ${JSON.stringify(e.code)} in ${REGISTRY_FILE}`)
    seenCodes.add(e.code)
  }

  const registeredCodes = new Set(errors.map(e => e.code))
  for (const [code, h] of scan.firstByCode) {
    if (!registeredCodes.has(code)) {
      blockers.push(`unregistered error code ${JSON.stringify(code)} at ${h.anchor} (line ${h.line})`)
    }
  }
  for (const e of errors) {
    const first = scan.firstByCode.get(e.code)
    if (!first) {
      blockers.push(`registered error '${e.name}' (${JSON.stringify(e.code)}) no longer appears in src/`)
      continue
    }
    const defs = first.symbol === '<module>' ? [first.line] : (scan.fileSymbols.get(first.file)?.get(first.symbol) || [])
    if (defs.length > 1) {
      blockers.push(`ambiguous symbol anchor '${first.anchor}' for '${e.name}' (${defs.length} definitions at lines ${defs.join(', ')})`)
    }
  }
  let regText = readFileSync(join(repoRoot, REGISTRY_FILE), 'utf8')
  let docText = readFileSync(join(repoRoot, DOC_FILE), 'utf8')
  const docRows = parseDocTable(docText)
  const docSeenNames = new Set()
  const docSeenCodes = new Set()
  for (const row of docRows) {
    if (row.columnCount !== 6) blockers.push(`${DOC_FILE}:${row.line}: expected 6 table columns, got ${row.columnCount}`)
    if (docSeenNames.has(row.name)) blockers.push(`${DOC_FILE}:${row.line}: duplicate error name '${row.name}'`)
    docSeenNames.add(row.name)
    if (docSeenCodes.has(row.code)) blockers.push(`${DOC_FILE}:${row.line}: duplicate error code '${row.code}'`)
    docSeenCodes.add(row.code)
  }
  if (blockers.length) {
    return { ok: false, blockers, changes: [], wrote: false }
  }
  const origReg = regText
  const origDoc = docText
  const changes = []

  for (const e of errors) {
    const targetAnchor = scan.firstByCode.get(e.code).anchor
    const regRe = new RegExp(`(name:\\s*(['"])${escapeRe(e.name)}\\2[^\\n]*?firstSeen:\\s*)(?:'([^']*)'|"([^"]*)")`)
    const regMatch = regText.match(regRe)
    if (!regMatch) {
      return { ok: false, blockers: [`could not locate firstSeen field for '${e.name}' in ${REGISTRY_FILE}`], changes, wrote: false }
    }
    const docRe = new RegExp(`^(\\|\\s*${escapeRe(e.name)}\\s*\\|(?:[^|\\n]*\\|){4}\\s*)([^|\\n]*?)(\\s*\\|)$`, 'm')
    const docMatch = docText.match(docRe)
    if (!docMatch) {
      return { ok: false, blockers: [`could not locate table row for '${e.name}' in ${DOC_FILE}`], changes, wrote: false }
    }

    const quote = regMatch[3] !== undefined ? '\'' : '"'
    const oldReg = regMatch[3] ?? regMatch[4]
    const oldDoc = docMatch[2].trim()
    if (oldReg !== targetAnchor || oldDoc !== targetAnchor) {
      regText = regText.replace(regRe, `$1${quote}${targetAnchor}${quote}`)
      docText = docText.replace(docRe, `$1${targetAnchor}$3`)
      changes.push({ name: e.name, from: oldReg, docFrom: oldDoc, to: targetAnchor })
    }
  }

  const regChanged = regText !== origReg
  const docChanged = docText !== origDoc
  if (write && (regChanged || docChanged)) {
    if (regChanged) writeFileSync(join(repoRoot, REGISTRY_FILE), regText, 'utf8')
    if (docChanged) writeFileSync(join(repoRoot, DOC_FILE), docText, 'utf8')
  }

  if (write) {
    const check = await loadAndValidateRepo(repoRoot)
    if (!check.ok) {
      return { ok: false, blockers: check.issues.map(i => i.message), changes, wrote: regChanged || docChanged }
    }
  }
  return { ok: true, blockers: [], changes, wrote: Boolean(write && (regChanged || docChanged)) }
}

const USAGE = [
  'Usage: node scripts/errors-registry.mjs [--check | --sync] [--dry-run] [--repo <dir>] [--json]',
  '',
  '  --check     Validate src/shared/errors.mjs, docs/errors.md, and src/**/*.mjs anchors (default).',
  '  --sync      Update firstSeen symbol anchors in src/shared/errors.mjs and docs/errors.md.',
  '  --dry-run   With --sync, report planned anchor updates without modifying files.',
  '  --repo DIR  Target repository root (default: repo containing this script).',
  '  --json      Print machine-readable JSON output.',
].join('\n')

export function parseCliArgs(argv = []) {
  let mode = 'check'
  let dryRun = false
  let json = false
  let help = false
  let repoRoot = resolve(fileURLToPath(new URL('../', import.meta.url)))
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') help = true
    else if (arg === '--check') mode = 'check'
    else if (arg === '--sync') mode = 'sync'
    else if (arg === '--dry-run') dryRun = true
    else if (arg === '--json') json = true
    else if (arg === '--repo') {
      if (i + 1 >= argv.length) return { error: 'missing value for --repo' }
      repoRoot = resolve(argv[++i])
    } else if (arg.startsWith('--repo=')) {
      repoRoot = resolve(arg.slice('--repo='.length))
    } else {
      return { error: `unknown option: ${arg}` }
    }
  }
  return { mode, dryRun, json, help, repoRoot, error: '' }
}

export async function runCli(argv = [], { stdout = process.stdout, stderr = process.stderr } = {}) {
  const parsed = parseCliArgs(argv)
  if (parsed.help) {
    stdout.write(`${USAGE}\n`)
    return 0
  }
  if (parsed.error) {
    stderr.write(`[errors-registry] ${parsed.error}\n${USAGE}\n`)
    return 2
  }

  if (parsed.mode === 'sync') {
    const res = await syncErrorRegistry(parsed.repoRoot, { write: !parsed.dryRun })
    if (parsed.json) {
      stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    } else if (!res.ok) {
      stderr.write(`[errors-registry] sync refused (${res.blockers.length} blocker(s)):\n`)
      for (const b of res.blockers) stderr.write(`  - ${b}\n`)
    } else {
      const verb = parsed.dryRun ? 'would update' : 'updated'
      for (const c of res.changes) stdout.write(`${c.name}: ${c.from} -> ${c.to}\n`)
      stdout.write(`[errors-registry] ${verb} ${res.changes.length} anchor(s)\n`)
    }
    return res.ok ? 0 : 1
  }

  const res = await loadAndValidateRepo(parsed.repoRoot)
  if (parsed.json) {
    stdout.write(`${JSON.stringify({ ok: res.ok, count: res.issues.length, issues: res.issues }, null, 2)}\n`)
  } else if (res.ok) {
    stdout.write(`[errors-registry] OK (${res.scan.files.length} source files, ${res.scan.firstByCode.size} codes)\n`)
  } else {
    stderr.write(`[errors-registry] FAILED (${res.issues.length} issue(s)):\n`)
    for (const issue of res.issues) stderr.write(`  - [${issue.kind}] ${issue.message}\n`)
  }
  return res.ok ? 0 : 1
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  process.exitCode = await runCli(process.argv.slice(2))
}
