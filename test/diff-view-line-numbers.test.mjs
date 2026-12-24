// @tier integration @area todos
// Task drawer diff viewer: old / new line-number columns, a separate +/- sign column (an added "- item" line no
// longer reads "+-"), the raw git header folded away, and a remembered long-line wrap toggle. Pure parser checks,
// a server-side render of DiffLines against the real frontend sources, and the drawer / style / copy wiring.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DIFF_WRAP_KEY, parseDiffLines, readDiffWrap, writeDiffWrap } from '../frontend/src/lib/diff-view.js'
import { clampDiffEntry } from '../src/core/diff-budget.mjs'
import en from '../frontend/src/lib/i18n/en.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const memoryStore = (initial = {}) => {
  const map = new Map(Object.entries(initial))
  return { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)) }
}
const row = r => [r.kind, r.sign, r.text, r.oldNo, r.newNo]

const HEADER = ['diff --git a/docs/a.md b/docs/a.md', 'index 1111111..2222222 100644', '--- a/docs/a.md', '+++ b/docs/a.md']

test('parseDiffLines: git header folded out, old / new line numbers, +/- in its own column', () => {
  const hunk = [
    ...HEADER,
    '@@ -9,3 +9,4 @@ ## Title', ' context', '-- old item', '+- new item', '+- another', ' tail', '\\ No newline at end of file', '',
  ].join('\n')
  const parsed = parseDiffLines(hunk)
  assert.deepEqual(parsed.meta, HEADER)
  assert.deepEqual(parsed.rows.map(row), [
    ['hunk', '', '@@ -9,3 +9,4 @@ ## Title', null, null],
    ['ctx', '', 'context', 9, 9],
    ['del', '-', '- old item', 10, null],
    ['add', '+', '- new item', null, 10],
    ['add', '+', '- another', null, 11],
    ['ctx', '', 'tail', 11, 12],
    ['note', '', '\\ No newline at end of file', null, null],
  ])
  assert.equal(parsed.maxLineNo, 12)
})

test('parseDiffLines: several hunks, CRLF, a later file header, raw snippets and empty input', () => {
  const parsed = parseDiffLines(['@@ -1,2 +1,2 @@', '-a', '+b', ' c', '@@ -40 +40,2 @@', ' x', '+y'].join('\r\n'))
  assert.deepEqual(parsed.meta, [])
  assert.deepEqual(parsed.rows.map(row), [
    ['hunk', '', '@@ -1,2 +1,2 @@', null, null],
    ['del', '-', 'a', 1, null],
    ['add', '+', 'b', null, 1],
    ['ctx', '', 'c', 2, 2],
    ['hunk', '', '@@ -40 +40,2 @@', null, null],
    ['ctx', '', 'x', 40, 40],
    ['add', '+', 'y', null, 41],
  ])
  assert.equal(parsed.maxLineNo, 41)

  const twoFiles = parseDiffLines([...HEADER, '@@ -1 +1 @@', '-a', '+b', 'diff --git a/z b/z', 'index 3..4 100644', '@@ -5 +5 @@', '-p', '+q'].join('\n'))
  assert.deepEqual(twoFiles.meta, HEADER, 'only the leading header is folded')
  assert.deepEqual(twoFiles.rows.filter(r => r.kind === 'meta').map(r => r.text), ['diff --git a/z b/z', 'index 3..4 100644'])
  assert.deepEqual(twoFiles.rows.at(-1), { kind: 'add', sign: '+', text: 'q', oldNo: null, newNo: 5 })

  assert.deepEqual(parseDiffLines('+x\n-y').rows.map(r => [r.kind, r.sign, r.oldNo, r.newNo]), [['add', '+', null, null], ['del', '-', null, null]], 'no @@: body without numbers')
  assert.deepEqual(parseDiffLines(''), { meta: [], rows: [], maxLineNo: 0 })
  assert.deepEqual(parseDiffLines(null), { meta: [], rows: [], maxLineNo: 0 })
})

test('parseDiffLines: the kernel truncation marker is a note, not a numbered context line', () => {
  const lines = ['@@ -1,5 +1,5 @@', ' one', ' two', ' three', ' four', ' five']
  const clamped = clampDiffEntry({ path: 'src/a.js', hunk: lines.join('\n') }, 10_000, 3).hunk
  assert.match(clamped, /\n\.\.\. \(3 more lines truncated\)$/, 'fixture comes from the real budget clamp')
  const parsed = parseDiffLines(clamped)
  assert.deepEqual(parsed.rows.at(-1), { kind: 'note', sign: '', text: '... (3 more lines truncated)', oldNo: null, newNo: null })
  assert.equal(parsed.maxLineNo, 2)
})

test('wrap preference: on by default, remembered, storage errors fall back to on', () => {
  assert.equal(DIFF_WRAP_KEY, 'infinite-code:diff-wrap')
  assert.equal(readDiffWrap(memoryStore()), true)
  const store = memoryStore()
  assert.equal(writeDiffWrap(false, store), false)
  assert.equal(store.getItem(DIFF_WRAP_KEY), '0')
  assert.equal(readDiffWrap(store), false)
  assert.equal(writeDiffWrap(true, store), true)
  assert.equal(readDiffWrap(store), true)
  assert.equal(readDiffWrap({ getItem() { throw new Error('blocked') } }), true)
  assert.equal(writeDiffWrap(false, { setItem() { throw new Error('blocked') } }), false, 'a failed write keeps the in-memory choice')
  assert.equal(readDiffWrap(undefined), true)
})

test('DiffLines renders number / sign / code columns, a folded git header and the wrap state', async t => {
  const frontendDir = join(ROOT, 'frontend')
  if (!existsSync(join(frontendDir, 'node_modules/esbuild'))) {
    t.skip('frontend/node_modules not installed')
    return
  }
  const esbuild = createRequire(join(frontendDir, 'package.json'))('esbuild')
  const tmp = makeTempRoot('ic-diff-lines-')
  try {
    const outfile = join(tmp, 'diff-lines.cjs')
    const hunk = [...HEADER, '@@ -1,1 +1,2 @@', ' a', '+- b', '-<script>x</script>'].join('\n')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          "import DiffLines from './src/components/DiffLines.jsx'",
          `const hunk = ${JSON.stringify(hunk)}`,
          'export const wrapped = renderToStaticMarkup(React.createElement(DiffLines, { hunk }))',
          'export const scrolled = renderToStaticMarkup(React.createElement(DiffLines, { hunk, wrap: false }))',
          "export const plain = renderToStaticMarkup(React.createElement(DiffLines, { hunk: '+x' }))",
        ].join('\n'),
        resolveDir: frontendDir,
        loader: 'jsx',
      },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      jsx: 'automatic',
      outfile,
      logLevel: 'silent',
    })
    const { wrapped, scrolled, plain } = createRequire(import.meta.url)(outfile)
    assert.match(wrapped, /^<div class="ic-diff-body is-wrap" style="--ic-diff-ln-ch:2" data-testid="diff-body" data-wrap="1">/)
    assert.match(wrapped, /<details class="ic-diff-meta" data-testid="diff-git-header"><summary>Git 头信息（4 行）<\/summary><pre>diff --git a\/docs\/a\.md b\/docs\/a\.md\nindex/)
    assert.doesNotMatch(wrapped, /<details[^>]* open/, 'git header folded by default')
    assert.match(wrapped, /<div class="ic-diff-row add"><span class="ic-diff-ln" aria-hidden="true"><\/span><span class="ic-diff-ln" aria-hidden="true">2<\/span><span class="ic-diff-sign" aria-hidden="true">\+<\/span><span class="ic-diff-code">- b<\/span><\/div>/)
    assert.match(wrapped, /<div class="ic-diff-row ctx"><span class="ic-diff-ln" aria-hidden="true">1<\/span><span class="ic-diff-ln" aria-hidden="true">1<\/span><span class="ic-diff-sign" aria-hidden="true"><\/span><span class="ic-diff-code">a<\/span><\/div>/)
    assert.match(wrapped, /<span class="ic-diff-code">&lt;script&gt;x&lt;\/script&gt;<\/span>/, 'code is escaped text')
    assert.doesNotMatch(wrapped, /ic-diff-line/, 'old whole-line markup is gone')
    assert.match(scrolled, /^<div class="ic-diff-body" style="--ic-diff-ln-ch:2" data-testid="diff-body" data-wrap="0">/)
    assert.doesNotMatch(plain, /<details/, 'no header, nothing to fold')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('task drawer uses DiffLines with a remembered wrap toggle; styles and copy are wired', () => {
  const drawer = read('frontend/src/components/TodoDetailDrawer.jsx')
  assert.match(drawer, /import DiffLines from '\.\/DiffLines\.jsx'/)
  assert.match(drawer, /import \{ readDiffWrap, writeDiffWrap \} from '\.\.\/lib\/diff-view\.js'/)
  assert.match(drawer, /const \[diffWrap, setDiffWrap\] = useState\(\(\) => readDiffWrap\(\)\)/)
  assert.match(drawer, /<DiffLines hunk=\{file\.hunk\} wrap=\{wrap\} \/>/)
  assert.match(drawer, /wrap=\{diffWrap\}/)
  assert.match(drawer, /data-testid="btn-diff-wrap"/)
  assert.match(drawer, /aria-pressed=\{diffWrap\}/)
  assert.match(drawer, /onClick=\{\(\) => setDiffWrap\(prev => writeDiffWrap\(!prev\)\)\}/)
  assert.doesNotMatch(drawer, /className="ic-diff-pre">\s*\{lines\.map/, 'old whole-line <pre> rendering removed from the drawer')

  const css = read('frontend/src/styles/app.css')
  const rule = sel => {
    const at = css.indexOf(`\n${sel} {`)
    assert.ok(at >= 0, `${sel} rule exists`)
    return css.slice(at, css.indexOf('}', at))
  }
  assert.match(rule('.ic-diff-row'), /grid-template-columns: var\(--ic-diff-ln-w\) var\(--ic-diff-ln-w\) 22px minmax\(0, 1fr\);/)
  assert.match(rule('.ic-diff-body.is-wrap .ic-diff-code'), /white-space: pre-wrap;\s*overflow-wrap: anywhere;/)
  assert.match(rule('.ic-diff-body:not(.is-wrap) .ic-diff-rows'), /grid-template-columns: minmax\(max-content, 1fr\);/,
    'wrap off: the row track grows to the longest line (a 100% minimum would stop at the scroller width)')
  assert.match(rule('.ic-diff-ln'), /user-select: none;/)
  assert.match(rule('.ic-diff-sign'), /user-select: none;/)
  assert.match(rule('.ic-diff-row.add'), /background: var\(--diff-add-bg\);/)
  assert.match(rule('.ic-diff-row.del'), /background: var\(--diff-del-bg\);/)
  const block = css.slice(css.indexOf('\n.ic-diff-body {'), css.indexOf('\n.ic-diff-wrap-toggle.is-on {'))
  assert.doesNotMatch(block, /#[0-9a-f]{3,8}\b|rgba?\(/i, 'theme tokens only, no color literals')

  assert.equal(zh['card.diffWrapLines'], '自动换行')
  assert.equal(en['card.diffWrapLines'], 'Wrap lines')
  assert.ok(zh['card.diffWrapHint'] && en['card.diffWrapHint'])
  assert.equal(zh['diffView.gitHeader'], 'Git 头信息（{count} 行）')
  assert.equal(en['diffView.gitHeader'], 'Git header ({count} lines)')
})
