// @tier integration @area projects
// GitHub badge next to project names: slug validation, link safety, and
// "never an interactive <a> inside a <button>" in every place the badge is mounted.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { parseGithubSlug, projectGithubMeta } from '../frontend/src/lib/project-github.js'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(path.join(root, rel), 'utf8')

function memStorage() {
  const map = new Map()
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) }
}

test('projectGithubMeta: standard owner/repo builds a fixed https://github.com URL', () => {
  assert.deepEqual(projectGithubMeta({ githubRepo: 'octo/demo-repo' }), {
    slug: 'octo/demo-repo',
    url: 'https://github.com/octo/demo-repo',
    title: '打开 GitHub 仓库：octo/demo-repo',
  })
  assert.equal(projectGithubMeta({ githubRepo: 'acme/web-app' }).url, 'https://github.com/acme/web-app')
  assert.equal(projectGithubMeta({ githubRepo: 'a-b/c.d_e-f' }).slug, 'a-b/c.d_e-f')
})

test('projectGithubMeta: bilingual tooltip switches cleanly between zh and en', () => {
  const store = memStorage()
  try {
    writeLocale('en', store)
    assert.deepEqual(projectGithubMeta({ githubRepo: 'octo/demo-repo' }), {
      slug: 'octo/demo-repo',
      url: 'https://github.com/octo/demo-repo',
      title: 'Open GitHub repository: octo/demo-repo',
    })
  } finally {
    writeLocale('zh', store)
  }
  assert.equal(projectGithubMeta({ githubRepo: 'octo/demo-repo' }).title, '打开 GitHub 仓库：octo/demo-repo')
})

test('projectGithubMeta: trims surrounding whitespace and strips a trailing .git', () => {
  assert.equal(projectGithubMeta({ githubRepo: '  octo/demo-repo  ' }).slug, 'octo/demo-repo')
  assert.equal(projectGithubMeta({ githubRepo: 'octo/demo-repo.git' }).url, 'https://github.com/octo/demo-repo')
  assert.equal(projectGithubMeta({ githubRepo: ' acme/web-app.GIT\n' }).slug, 'acme/web-app')
  assert.equal(projectGithubMeta({ githubRepo: 'owner/.git' }), null, 'nothing left after stripping .git')
})

test('projectGithubMeta: unbound / empty / null / non-string return null', () => {
  for (const p of [undefined, null, {}, { githubRepo: '' }, { githubRepo: '   ' }, { githubRepo: null }, { githubRepo: 42 }, { githubRepo: ['a/b'] }]) {
    assert.equal(projectGithubMeta(p), null, JSON.stringify(p))
  }
})

test('projectGithubMeta: local/* placeholder is not a GitHub repo', () => {
  assert.equal(projectGithubMeta({ githubRepo: 'local/foo' }), null)
  assert.equal(projectGithubMeta({ githubRepo: 'LOCAL/local-demo' }), null)
})

test('projectGithubMeta: rejects protocols, javascript:, extra path segments and odd characters', () => {
  const bad = [
    'javascript:alert(1)',
    'javascript:alert(1)/x',
    'https://github.com/octo/demo-repo',
    'github.com/octo/demo-repo',
    'git@github.com:octo/demo-repo.git',
    'octo/demo-repo/tree/main',
    'a/b/c',
    '/octo/demo-repo',
    'octo/demo-repo/',
    'octo',
    'oc to/demo-repo',
    'octo/demo repo',
    'octo/demo-repo?x=1',
    'octo/demo-repo#readme',
    'octo/<img>',
    'owner/"onmouseover=alert(1)',
    '-owner/repo',
    'owner_name/repo',
    'owner/..',
    'owner/.',
    '../etc',
    `${'a'.repeat(40)}/repo`,
  ]
  for (const v of bad) assert.equal(projectGithubMeta({ githubRepo: v }), null, v)
  assert.equal(parseGithubSlug('javascript:alert(1)'), null)
})

test('ProjectGithubBadge source: safe external link, stops propagation, span when not interactive', () => {
  const src = read('frontend/src/components/ProjectGithubBadge.jsx')
  // solid 14px Octocat path (fill=currentColor), not a Lucide outline icon
  assert.doesNotMatch(src, /from 'lucide-react'/)
  assert.match(src, /<GithubMark size=\{14\} \/>/)
  assert.match(src, /viewBox="0 0 16 16" fill="currentColor"/)
  assert.match(src, /GITHUB_MARK_PATH = 'M8 0c4\.42 0 8 3\.58 8 8/)
  assert.match(src, /target="_blank"/)
  assert.match(src, /rel="noopener noreferrer"/)
  assert.match(src, /onClick=\{e => e\.stopPropagation\(\)\}/)
  assert.match(src, /onKeyDown=\{e => e\.stopPropagation\(\)\}/)
  assert.match(src, /href=\{meta\.url\}/)
  assert.match(src, /interactive = true/)
  assert.match(src, /data-testid="project-github-link"/)
  assert.match(src, /data-testid="project-github-badge"/)
})

// Walk the JSX text and report, for every badge element, how many <button> elements are open around it.
// Comments are stripped first so prose such as "inside a <button>" cannot skew the depth.
function badgeMounts(src) {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const out = []
  const re = /<button\b|<\/button>|<ProjectGithubBadge\b[^>]*\/>/g
  let depth = 0
  for (const m of code.matchAll(re)) {
    if (m[0] === '</button>') depth--
    else if (m[0].startsWith('<button')) depth++
    else {
      const interactive = !/interactive=\{false\}/.test(m[0])
      out.push({ tag: m[0], depth, interactive })
    }
  }
  return out
}

test('mounts: Sidebar / SettingsView / KanbanBoard use the badge, interactive only outside <button>', () => {
  const expect = {
    'frontend/src/components/Sidebar.jsx': { interactive: 1, passive: 2 },
    'frontend/src/components/SettingsView.jsx': { interactive: 1, passive: 0 },
    'frontend/src/components/KanbanBoard.jsx': { interactive: 0, passive: 1 },
  }
  for (const [file, want] of Object.entries(expect)) {
    const src = read(file)
    assert.match(src, /^import ProjectGithubBadge from '\.\/ProjectGithubBadge\.jsx'$/m, file)
    const mounts = badgeMounts(src)
    assert.equal(mounts.filter(m => m.interactive).length, want.interactive, `${file} interactive mounts`)
    assert.equal(mounts.filter(m => !m.interactive).length, want.passive, `${file} passive mounts`)
    for (const m of mounts) {
      if (m.interactive) assert.equal(m.depth, 0, `${file}: interactive badge must not sit inside a <button>: ${m.tag}`)
      else assert.equal(m.depth, 1, `${file}: passive badges are the ones mounted inside a <button>: ${m.tag}`)
    }
  }
  // the interactive sidebar mount lives in the div[role="button"] project row, not a real <button>
  const sb = read('frontend/src/components/Sidebar.jsx')
  const row = sb.slice(sb.indexOf('const renderProjectRow'), sb.indexOf('const renderArchivedRow'))
  assert.match(row, /role="button"/)
  assert.match(row, /<ProjectGithubBadge project=\{p\} interactive \/>/)
  // board card: the badge sits after the project name inside the card chip
  const board = read('frontend/src/components/KanbanBoard.jsx')
  assert.match(board, /<span>\{projectLabel\}<\/span>\s*\{\/\*[^*]*\*\/\}\s*<ProjectGithubBadge project=\{project\} interactive=\{false\} \/>\s*<\/span>/)
})

test('CSS block: before the #81 mobile block, token colours only, badge never shrinks, card label keeps its ellipsis', () => {
  const css = read('frontend/src/styles/app.css')
  const start = css.indexOf('/* GitHub badge next to project names')
  const k81 = css.indexOf('#81 Mobile touch targets')
  // sits before the #81 mobile media block, which must stay the last rule of app.css
  assert.ok(start > 0 && k81 > start)
  const nextSection = css.indexOf('/* ====', start)
  const end = nextSection > start && nextSection < k81 ? nextSection : k81
  const block = css.slice(start, end)
  assert.match(block, /\.ic-project-gh-badge \{[^}]*flex-shrink: 0;/)
  // 24x24 hit box folded back by -5px margins, 14px glyph, no faded opacity
  assert.match(block, /\.ic-project-gh-badge \{[^}]*width: 24px;[^}]*height: 24px;[^}]*margin: -5px;/)
  assert.match(block, /\.ic-project-gh-badge > \.ic-project-gh-mark \{[^}]*width: 14px;[^}]*height: 14px;/)
  assert.match(block, /\.ic-project-gh-badge \{[^}]*color: var\(--text-secondary\);/)
  assert.doesNotMatch(block, /opacity:/, 'no faded opacity on the mark')
  assert.doesNotMatch(block.match(/\.ic-project-gh-badge \{[^}]*\}/)[0], /transition:[^;]*(?<![-\w])color\b/, 'colour is not animated')
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(block), false, 'no colour literals')
  // board card chip: plain 14px box (the chip clips overflow), and the name keeps ellipsis now that it is not :last-child
  assert.match(block, /\.ic-todo-card-project > \.ic-project-gh-badge \{[^}]*width: 14px;[^}]*height: 14px;/)
  assert.match(block, /\.ic-todo-card-project > \.ic-project-avatar \+ span \{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*min-width: 0;/)
})

test('real React SSR: link vs span, hidden when unbound or invalid', async t => {
  const frontendDir = path.join(root, 'frontend')
  if (!existsSync(path.join(frontendDir, 'node_modules/esbuild'))) {
    t.skip('frontend/node_modules not installed')
    return
  }
  const req = createRequire(path.join(frontendDir, 'package.json'))
  const esbuild = req('esbuild')
  const tmp = makeTempRoot('ic-gh-badge-')
  try {
    const outFile = path.join(tmp, 'badge-ssr.cjs')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          "import ProjectGithubBadge from './src/components/ProjectGithubBadge.jsx'",
          'export const render = props => renderToStaticMarkup(React.createElement(ProjectGithubBadge, props))',
        ].join('\n'),
        resolveDir: frontendDir,
        loader: 'jsx',
      },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      jsx: 'automatic',
      loader: { '.css': 'empty' },
      outfile: outFile,
      logLevel: 'silent',
    })
    const { render } = createRequire(import.meta.url)(outFile)
    const link = render({ project: { githubRepo: 'octo/demo-repo.git' } })
    assert.match(link, /^<a /)
    assert.match(link, /class="ic-project-gh-badge is-link"/)
    assert.match(link, /href="https:\/\/github\.com\/octo\/demo-repo"/)
    assert.match(link, /target="_blank"/)
    assert.match(link, /rel="noopener noreferrer"/)
    assert.match(link, /title="打开 GitHub 仓库：octo\/demo-repo"/)
    assert.match(link, /aria-label="打开 GitHub 仓库：octo\/demo-repo"/)
    assert.match(link, /<svg class="ic-project-gh-mark" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"/)
    const span = render({ project: { githubRepo: 'acme/web-app' }, interactive: false })
    assert.match(span, /^<span class="ic-project-gh-badge" title="打开 GitHub 仓库：acme\/web-app"/)
    assert.equal(/<a\b|href=/.test(span), false)
    for (const githubRepo of ['', 'local/local-demo', 'javascript:alert(1)', 'a/b/c']) {
      assert.equal(render({ project: { githubRepo } }), '', githubRepo)
    }
    assert.equal(render({ project: null }), '')
  } finally {
    removeTempRoot(tmp)
  }
})
