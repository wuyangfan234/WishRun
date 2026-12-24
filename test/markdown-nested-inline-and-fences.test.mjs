// @tier integration @area topics
// Markdown renderer: emphasis that contains inline code, inline-code line breaking, and fenced code blocks that are
// indented under list items (up to 3 spaces) or use 4+ backticks. Column-0 ``` fences keep their old behaviour.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as markdown from '../frontend/src/lib/markdown.js'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(root, rel), 'utf8')
const css = read('frontend/src/styles/app.css')
const rich = read('frontend/src/components/RichContent.jsx')

const esbuildPath = join(root, 'frontend/node_modules/esbuild/lib/main.js')
const canSsr = existsSync(esbuildPath) && existsSync(join(root, 'frontend/node_modules/react-dom/server.js'))

/** Bundle a tiny JSX entry against the real frontend sources and return its exports (node, SSR). */
async function ssr(source) {
  const esbuild = await import(pathToFileURL(esbuildPath).href)
  const dir = makeTempRoot('ic-md-ssr-')
  try {
    const entry = join(dir, 'entry.jsx')
    writeFileSync(entry, source)
    const outfile = join(dir, 'out.mjs')
    await esbuild.build({
      entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile, jsx: 'automatic', logLevel: 'silent',
      nodePaths: [join(root, 'frontend/node_modules')],
      banner: { js: "import { createRequire as __mdcr } from 'node:module'; const require = __mdcr(import.meta.url);" },
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    return await import(pathToFileURL(outfile).href)
  } finally {
    removeTempRoot(dir)
  }
}

// ---------- emphasis with inline code ----------
test('bold / strike / italic parse inline code and links inside; closing delimiters are not searched inside code', () => {
  const toks = markdown.parseInlineTokens('a **run `npm test` now** ~~old `x`~~ *it `y`*')
  const bold = toks.find(t => t.type === 'bold')
  assert.equal(bold?.value, 'run `npm test` now', 'raw value is kept')
  assert.deepEqual(bold?.children?.map(t => t.type), ['text', 'code', 'text'])
  assert.deepEqual(toks.find(t => t.type === 'strike')?.children?.map(t => [t.type, t.value]), [['text', 'old '], ['code', 'x']])
  assert.deepEqual(toks.find(t => t.type === 'italic')?.children?.map(t => t.type), ['text', 'code'])

  const html = markdown.renderMarkdownToSafeHtml('**run `npm run build:web` and read [the docs](https://example.com/a)** and ~~`old-command`~~')
  assert.match(html, /<strong>run <code>npm run build:web<\/code> and read <a href="https:\/\/example\.com\/a"[^>]*>the docs<\/a><\/strong>/)
  assert.match(html, /<del><code>old-command<\/code><\/del>/)
  assert.doesNotMatch(html, /`/, 'no raw backticks left in the HTML export')
  assert.match(markdown.renderMarkdownToSafeHtml('**a `**` b**'), /<strong>a <code>\*\*<\/code> b<\/strong>/, '** inside code does not close the bold')
})

test('emphasis children stay escaped and the nesting depth is capped', () => {
  const xss = markdown.renderMarkdownToSafeHtml('**<img src=x onerror=alert(1)> `<script>` [x](javascript:alert(1))**')
  assert.doesNotMatch(xss, /<img|<script|href="javascript/i)
  assert.equal(markdown.INLINE_MAX_DEPTH, 4)
  const deep = '**~~*'.repeat(400) + '`x`' + '*~~**'.repeat(400)
  const t0 = Date.now()
  const out = markdown.renderMarkdownToSafeHtml(deep)
  assert.ok(Date.now() - t0 < 2000 && out.length > 0, 'malformed deep nesting returns quickly')
  let depth = 0
  for (let tok = markdown.parseInlineTokens(deep)[0]; tok?.children; tok = tok.children.find(c => c.children)) depth++
  assert.ok(depth <= markdown.INLINE_MAX_DEPTH + 1, `recursion depth is capped (${depth})`)
})

test('RichContent renders inline code inside bold / strike as <code> and marks short spans', { skip: !canSsr && 'frontend/node_modules not installed' }, async () => {
  const { out } = await ssr(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import RichContent from ${JSON.stringify(join(root, 'frontend/src/components/RichContent.jsx'))}
    export const out = renderToStaticMarkup(<RichContent content={'**back up \`npm run build:web\` first** ~~\`17:15–17:45\`~~ and \`' + 'a/'.repeat(30) + '\`'} />)
  `)
  assert.match(out, /<strong>back up <code class="ic-md-inline-code is-short">npm run build:web<\/code> first<\/strong>/)
  assert.match(out, /<del><code class="ic-md-inline-code is-short">17:15–17:45<\/code><\/del>/)
  assert.match(out, /<code class="ic-md-inline-code">(a\/){30}<\/code>/, 'long code is not marked short (it may still wrap)')
  assert.doesNotMatch(out.replace(/<code[^>]*>[^<]*<\/code>/g, ''), /`/)
})

// ---------- inline code line breaking ----------
test('inline code: clone decoration in chat bubbles only, short spans never break, width counts wide characters double', () => {
  assert.equal(markdown.isShortInlineCode('17:15–17:45'), true)
  assert.equal(markdown.isShortInlineCode('npm run build:web'), true)
  assert.equal(markdown.isShortInlineCode('frontend/src/components/TodoDetailDrawer.jsx'), false)
  assert.equal(markdown.isShortInlineCode('中文'.repeat(8)), false, '16 CJK characters count as width 32')
  assert.equal(markdown.isShortInlineCode(''), false)
  const rule = css.match(/\n\.ic-md-inline-code \{([^}]*)\}/)
  assert.ok(rule, '.ic-md-inline-code rule exists')
  assert.match(rule[1], /overflow-wrap: anywhere;/)
  // Cloned fragments overshoot the text column by padding + border; only the padded chat bubble absorbs that,
  // so the base rule (also used by the card timeline) must not clone.
  assert.doesNotMatch(rule[1], /box-decoration-break/)
  const bubble = css.match(/\n\.ic-msg-bubble \.ic-md-inline-code \{([^}]*)\}/)
  assert.ok(bubble, '.ic-msg-bubble .ic-md-inline-code rule exists')
  assert.match(bubble[1], /-webkit-box-decoration-break: clone;/)
  assert.match(bubble[1], /\bbox-decoration-break: clone;/)
  assert.match(css, /\n\.ic-md-inline-code\.is-short \{\s*white-space: nowrap;\s*\}/)
})

// ---------- indented / long fences ----------
const NESTED_STEPS = [
  '1. Build it:',
  '   ```bash',
  '   cd ~/projects/app',
  '   npm run build:web && npm test',
  '     # deeper lines keep their extra indent',
  '   ```',
  '2. Reload the page',
].join('\n')

test('a ```bash fence indented 3 spaces under a list item is one code block; the ordered list keeps counting', () => {
  const blocks = markdown.parseBlocks(NESTED_STEPS)
  assert.deepEqual(blocks.map(b => b.type), ['ol', 'code', 'ol'])
  assert.equal(blocks[1].lang, 'bash')
  assert.equal(blocks[1].code, 'cd ~/projects/app\nnpm run build:web && npm test\n  # deeper lines keep their extra indent')
  assert.equal(blocks[2].start, 2)
  assert.equal(blocks[0].start, undefined, 'a list starting at 1 keeps the old shape')
  const html = markdown.renderMarkdownToSafeHtml(NESTED_STEPS)
  assert.match(html, /<pre><code data-lang="bash">cd ~\/projects\/app\nnpm run build:web &amp;&amp; npm test/)
  assert.match(html, /<ol start="2"><li>Reload the page<\/li><\/ol>/)
  assert.doesNotMatch(html, /```/)
  assert.match(rich, /<ol key=\{idx\} className="ic-md-list" start=\{block\.start > 1 \? block\.start : undefined\}>/)
})

test('fences indented 1-3 spaces open a code block (also under bullets and after a paragraph); 4 spaces stay text', () => {
  for (const pad of [' ', '  ', '   ']) {
    const blocks = markdown.parseBlocks(`- step\n${pad}\`\`\`js\n${pad}const a = 1\n${pad}\`\`\``)
    assert.deepEqual(blocks.map(b => b.type), ['ul', 'code'], JSON.stringify(pad))
    assert.equal(blocks[1].code, 'const a = 1')
  }
  const p = markdown.parseBlocks('Some text\n  ```sh\n  ls\n  ```\nThe end')
  assert.deepEqual(p.map(b => [b.type, b.text ?? b.code]), [['p', 'Some text'], ['code', 'ls'], ['p', 'The end']])
  const four = markdown.parseBlocks('- step\n    ```js\n    const a = 1\n    ```')
  assert.equal(four.some(b => b.type === 'code'), false, 'a 4-space indented fence is not a fence (CommonMark)')
})

test('a 4+ backtick fence closes only on a fence at least as long, so it can wrap ``` examples', () => {
  const blocks = markdown.parseBlocks('````md\n```js\ninner()\n```\n````\nAfter')
  assert.deepEqual(blocks.map(b => b.type), ['code', 'p'])
  assert.equal(blocks[0].lang, 'md')
  assert.equal(blocks[0].code, '```js\ninner()\n```')
  const nested = markdown.parseBlocks('1. Example\n   `````\n   ````\n   x\n   ````\n   `````')
  assert.equal(nested[1].code, '````\nx\n````')
})

test('no regression: column-0 fences, inline triple backticks, unclosed fences and escaping', () => {
  assert.deepEqual(markdown.parseBlocks('```js\nconst a = 1\n```'), [{ type: 'code', lang: 'js', code: 'const a = 1' }])
  assert.deepEqual(markdown.parseBlocks('text ```inline``` more').map(b => b.type), ['p'])
  assert.deepEqual(markdown.parseBlocks('   ```\n   tail').map(b => [b.type, b.code]), [['code', 'tail']], 'an unclosed fence runs to the end (as at column 0)')
  const html = markdown.renderMarkdownToSafeHtml('- x\n  ```html\n  <img src=x onerror=alert(1)>\n  ```')
  assert.match(html, /<pre><code data-lang="html">&lt;img src=x onerror=alert\(1\)&gt;<\/code><\/pre>/)
  assert.doesNotMatch(html, /<img/)
})

test('a closing fence is never indented deeper than its opener (a diff context line " ```" does not close)', () => {
  const src = '```diff\n@@ -1,3 +1,3 @@\n ```\n-old\n+new\n```\n## After\nBody'
  assert.deepEqual(markdown.parseBlocks(src), [
    { type: 'code', lang: 'diff', code: '@@ -1,3 +1,3 @@\n ```\n-old\n+new' },
    { type: 'heading', level: 2, text: 'After' },
    { type: 'p', text: 'Body' },
  ])
})

test('a cut-off indented fence stops before the next column-0 heading, so later code / prose pairing does not flip', () => {
  assert.deepEqual(markdown.parseBlocks('- step\n   ```bash\n   echo 1\n## Results\nBody'), [
    { type: 'ul', items: [{ task: false, text: 'step' }] },
    { type: 'code', lang: 'bash', code: 'echo 1' },
    { type: 'heading', level: 2, text: 'Results' },
    { type: 'p', text: 'Body' },
  ])
  assert.deepEqual(markdown.parseBlocks('1. streaming\n   ```sh\n   ls\n   pwd').map(b => [b.type, b.code]), [['ol', undefined], ['code', 'ls\npwd']],
    'without a heading after it, an unclosed indented fence still renders to the end (streaming)')
  assert.deepEqual(markdown.parseBlocks('1. step\n   ```bash\n   echo 1\n## Raw JSON\n```json\n{"a":1}\n```\nEnd'), [
    { type: 'ol', items: ['step'] },
    { type: 'code', lang: 'bash', code: 'echo 1' },
    { type: 'heading', level: 2, text: 'Raw JSON' },
    { type: 'code', lang: 'json', code: '{"a":1}' },
    { type: 'p', text: 'End' },
  ])
})

test('a column-0 ````text line without a closing fence stays text and does not swallow the rest', () => {
  const blocks = markdown.parseBlocks('````text\n## Summary\n```\nx\n```\n')
  assert.deepEqual(blocks.map(b => b.type), ['p', 'heading', 'code'])
  assert.equal(blocks[0].text, '````text')
  assert.equal(blocks[2].code, 'x')
})
