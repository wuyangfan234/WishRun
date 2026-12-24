// @tier integration @area ops shell
// #57 品牌与信息架构：顶栏去版本号（保留实时流状态点）、去顶栏「添加项目」、句内产品名（#79 起为 WishRun）、
// 项目头像组件（首字 + accent，四处统一）。源码文本断言 + lib 纯函数断言 + 已提交 web/dist 断言；
// 若本机装了 frontend/node_modules，再对 ProjectAvatar 做一次真 SSR（react-dom/server）。
import { zhSource } from './helpers/zh-source.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = rel => zhSource(readFileSync(join(root, rel), 'utf8'))

const app = read('frontend/src/App.jsx')
const sidebar = read('frontend/src/components/Sidebar.jsx')
const settings = read('frontend/src/components/SettingsView.jsx')
const diagnostics = read('frontend/src/components/DiagnosticsView.jsx')
const onboarding = read('frontend/src/components/OnboardingModal.jsx')
const projectModal = read('frontend/src/components/ProjectModal.jsx')
const css = read('frontend/src/styles/app.css')
const tokens = read('frontend/src/styles/tokens.css')
const distJs = read('web/dist/app.js')
const distCss = read('web/dist/app.css')

// ---------- ① 顶栏 ----------
test('#57 top bar: no version text, live-stream dot kept with a readable state', () => {
  const brand = app.slice(app.indexOf('<div className="ic-topbar-brand">'), app.indexOf('<div className="ic-topbar-context">'))
  assert.ok(brand.length > 0, 'top-bar brand block found')
  assert.doesNotMatch(brand, /\bv\{/, 'no `v{…version}` text in the top-bar brand')
  assert.doesNotMatch(brand, /version\s*\|\||'0\.1\.0'/, 'no version fallback in the top-bar brand')
  assert.doesNotMatch(app, /'0\.1\.0'/, 'App.jsx no longer hard-codes a version fallback')
  assert.match(brand, /<span className=\{`ic-sse-dot \$\{sseStatus\}`\} \/>/, 'ic-sse-dot class driver unchanged')
  assert.match(brand, /title=\{`实时流：\$\{sseStatusLabel\(sseStatus\)\}`\}/)
  assert.match(brand, /aria-label=\{`实时流：\$\{sseStatusLabel\(sseStatus\)\}`\}/)
  assert.match(brand, /data-sse-status=\{sseStatus\}/)
  assert.match(brand, /<span className="ic-brand-name">\{WORKBENCH_NAME\}<\/span>/, 'Chinese workbench wordmark')
  // The three states openWorkbenchStream reports each get a distinct label.
  const labels = /SSE_STATUS_LABELS = \{([^}]*)\}/.exec(app)?.[1] || ''
  for (const k of ['connected', 'reconnecting', 'disconnected']) assert.match(labels, new RegExp(`${k}: '[^']+'`))
  const values = [...labels.matchAll(/: '([^']+)'/g)].map(m => m[1])
  assert.equal(new Set(values).size, 3)
  const api = read('frontend/src/lib/api.js')
  for (const k of ['connected', 'reconnecting', 'disconnected']) assert.match(api, new RegExp(`onStatus\\?\\.\\('${k}'\\)`))
})

test('#57 version stays readable in 诊断与额度', () => {
  assert.match(diagnostics, /工作台版本<\/span>\s*<span className="ic-stat-value ic-mono">v\{diag\?\.version \|\| '—'\}<\/span>/)
})

// ---------- ② 新建项目入口 ----------
test('#57 top bar has no 添加项目 button; settings keeps 新建项目; empty states still create the first project', () => {
  assert.doesNotMatch(app, /ic-topbar-add-project/)
  assert.doesNotMatch(app, /添加项目/)
  assert.doesNotMatch(sidebar, /新建 \/ 导入项目/, 'sidebar section head / rail flyout no longer carry a + new-project button')
  assert.match(settings, /data-testid="settings-add-project"[\s\S]{0,120}<span>新建项目<\/span>/)
  // empty-state entries (only rendered with zero projects)
  assert.match(sidebar, /projects\.length === 0 \? \(\s*<button type="button" className="ic-nav-item ic-sb-empty-row" onClick=\{onAddProject\}>/)
  assert.match(sidebar, /添加首个项目/)
  assert.match(app, /isEmptyWorkbench \? \([\s\S]*?data-testid="empty-add-project"[\s\S]*?新建项目[\s\S]*?\) : \(\s*<WorkbenchView/)
  assert.doesNotMatch(distJs, /ic-topbar-add-project/, 'web/dist rebuilt without the top-bar button')
  assert.match(distJs, /topbar-sse-status/)
  assert.match(distJs, /empty-add-project/)
})

// ---------- ③ 产品名 ----------
test('#57/#79 workbench title and loading screen use WishRun; service identifiers untouched', () => {
  assert.match(read('web/dist/index.html'), /<title>WishRun · 念起，即行。<\/title>/)
  assert.equal((app.match(/无法连接 WishRun 服务/g) || []).length, 2)
  assert.doesNotMatch(app, /无法连接 infinite-code/)
  assert.match(app, /正在唤醒\{WORKBENCH_NAME\}…/)
  assert.match(app, /\?\.label \|\| WORKBENCH_NAME\)/)
  assert.match(app, /<h2 className="ic-canvas-empty-title">\{WORKBENCH_SLOGAN\}<\/h2>/)
  assert.match(onboarding, /notify\?\.\(`\$\{WORKBENCH_NAME\}已就绪`, 'success'\)/)
  assert.match(diagnostics, /\{diag\?\.brand \|\| 'WishRun'\}/)
  // identifiers / non-sentence strings stay lower-case
  assert.match(diagnostics, /服务名：\{diag\?\.mcpServerName \|\| 'infinite-code'\}/, 'MCP server name fallback is an identifier')
  // ProjectModal belongs to #60 (its placeholder may change there); #57 must not rename anything in it.
  assert.doesNotMatch(projectModal, /Infinite-Code/)
  assert.equal(JSON.parse(read('package.json')).name, 'infinite-code')
  // #79 display brand is WishRun everywhere in the bundle; the old display names are gone.
  const distText = distJs.replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  assert.ok((distJs.match(/WishRun/g) || []).length >= 5)
  assert.ok(distText.includes('念起，即行。'))
  assert.ok(distText.includes('Wish it. Run it.'))
  // #81 旧主 Slogan 不得残留在 bundle 里。
  assert.doesNotMatch(distText, /你只管许愿|Make a wish\. Watch the project run\./)
  assert.doesNotMatch(distText, /无限工作台|Infinite Code|Infinite-Code|Wishrun/)
})

// ---------- ④ 项目头像 ----------
test('#57 all four project markers use <ProjectAvatar> with the same size', () => {
  for (const [name, src] of [['Sidebar', sidebar], ['SettingsView', settings]]) {
    assert.doesNotMatch(src, /ic-project-dot/, `${name} no longer renders .ic-project-dot`)
    assert.match(src, /import ProjectAvatar from '\.\/ProjectAvatar\.jsx'/)
  }
  const uses = [...sidebar.matchAll(/<ProjectAvatar project=\{p\} size="(\w+)" \/>/g), ...settings.matchAll(/<ProjectAvatar project=\{p\} size="(\w+)" \/>/g)]
  assert.equal(uses.length, 4, 'sidebar list + rail flyout + topic-assign menu + settings row')
  assert.deepEqual([...new Set(uses.map(m => m[1]))], ['sm'])
  assert.match(sidebar, /<span className="ic-sb-icon">\s*<ProjectAvatar project=\{p\} size="sm" \/>/)
  assert.match(sidebar, /data-testid=\{`topic-assign-\$\{p\.id\}`\}[\s\S]{0,200}<ProjectAvatar project=\{p\} size="sm" \/>/)
  assert.match(settings, /<div className="ic-project-row-main">\s*<ProjectAvatar project=\{p\} size="sm" \/>/)
})

const avatarUrl = pathToFileURL(join(root, 'frontend/src/lib/project-avatar.js')).href
const lib = existsSync(join(root, 'frontend/src/lib/project-avatar.js')) ? await import(avatarUrl) : null

test('#57 projectInitial: first letter, upper-cased; CJK first char; empty → ""', () => {
  assert.ok(lib, 'frontend/src/lib/project-avatar.js exists')
  const i = lib.projectInitial
  assert.equal(i({ name: 'infinite-code' }), 'I')
  assert.equal(i({ displayName: 'zen trade', name: 'x' }), 'Z')
  assert.equal(i({ displayName: '', name: 'oasis' }), 'O')
  assert.equal(i({ name: '星图库' }), '星')
  assert.equal(i({ name: '  会展运营知识库' }), '会')
  assert.equal(i({ name: '@scope/pkg' }), 'S', 'skips leading punctuation')
  assert.equal(i({ name: '9lives' }), '9')
  assert.equal(i({ name: '🚀' }), '🚀', 'no letter → first code point, not a broken surrogate')
  assert.equal(i({ name: '' }), '')
  assert.equal(i({ name: '   ' }), '')
  assert.equal(i(null), '')
})

test('#57 avatar colour: accent background, ink/paper token picked by worst-case contrast', async () => {
  assert.ok(lib, 'frontend/src/lib/project-avatar.js exists')
  const { PROJECT_ACCENTS } = await import(pathToFileURL(join(root, 'frontend/src/lib/api.js')).href)
  for (const accent of [...PROJECT_ACCENTS, '#3b82f6']) {
    const m = lib.projectAvatarModel({ name: 'x', accent }, 'sm')
    assert.equal(m.background, accent)
    assert.ok(m.color === 'var(--avatar-ink)' || m.color === 'var(--avatar-paper)', m.color)
    const p = lib.pickAvatarTone(accent)
    assert.equal(p.worst[p.tone], Math.max(p.worst.ink, p.worst.paper), `${accent} picks the better token`)
    assert.ok(p.worst[p.tone] >= 3, `${accent} chosen contrast ${p.worst[p.tone].toFixed(2)} >= 3.0 in both themes`)
  }
  assert.equal(lib.projectAvatarModel({ name: 'x', accent: '#67B970' }).color, 'var(--avatar-ink)', 'light green → dark text')
  assert.equal(lib.projectAvatarModel({ name: 'x', accent: '#245232' }).color, 'var(--avatar-paper)', 'deep green → light text')
  assert.equal(lib.projectAvatarModel({ name: 'x', accent: '#fff' }).tone, 'ink')
  assert.equal(lib.projectAvatarModel({ name: 'x', accent: '#123' }).tone, 'paper')
})

test('#57 avatar fallbacks: missing / invalid accent and empty name are deterministic', () => {
  assert.ok(lib, 'frontend/src/lib/project-avatar.js exists')
  for (const accent of [undefined, null, '', 'red', 'var(--x)', '#12345', 'url(javascript:1)', '#3b82f6;color:red']) {
    const m = lib.projectAvatarModel({ name: 'oasis', accent }, 'sm')
    assert.equal(m.tone, 'fallback', String(accent))
    assert.equal(m.background, 'var(--accent-block)')
    assert.equal(m.color, 'var(--text-on-accent)')
    assert.equal(m.initial, 'O', 'still draws the initial')
  }
  const empty = lib.projectAvatarModel({ name: '', accent: '#67B970' })
  assert.equal(empty.initial, '', 'empty name → component draws the folder glyph, never an empty block')
  assert.equal(empty.label, '未命名项目')
})

test('#57 avatar sizes: sm 20 / md 24 / numeric clamp', () => {
  assert.ok(lib, 'frontend/src/lib/project-avatar.js exists')
  assert.equal(lib.projectAvatarSize('sm'), 20)
  assert.equal(lib.projectAvatarSize('md'), 24)
  assert.equal(lib.projectAvatarSize(32), 32)
  assert.equal(lib.projectAvatarSize(undefined), 20)
  assert.equal(lib.projectAvatarSize(4), 20)
  assert.equal(lib.projectAvatarSize('huge'), 20)
})

test('#57 luminance table matches --avatar-ink / --avatar-paper in tokens.css', () => {
  assert.ok(lib, 'frontend/src/lib/project-avatar.js exists')
  const defaults = [...tokens.matchAll(/--avatar-(ink|paper):\s*(#[0-9A-Fa-f]{6});/g)]
  const byName = { ink: [], paper: [] }
  for (const m of defaults) byName[m[1]].push(m[2])
  assert.equal(byName.ink.length, 2, 'light + dark --avatar-ink only (no palette overrides)')
  assert.equal(byName.paper.length, 2)
  for (const k of ['ink', 'paper']) {
    const lum = byName[k].map(h => lib.relativeLuminance(lib.parseHexColor(h)))
    lum.forEach((l, idx) => assert.ok(Math.abs(l - lib.AVATAR_TEXT_LUMINANCE[k][idx]) < 0.0006, `${k}[${idx}] ${l} vs table`))
  }
})

// ---------- ⑤ 样式 ----------
test('#57 css block sits before #81, token colours only, mirrored in web/dist', () => {
  const i57 = css.indexOf(' * #57 Project avatar')
  const i81 = css.indexOf(' * #81 Mobile touch targets')
  assert.ok(i57 > 0 && i81 > i57, '#57 block before #81')
  const block = css.slice(i57, i81)
  assert.doesNotMatch(block.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-fA-F]{3,8}\b|rgba?\(/, 'no hard-coded colour')
  assert.match(block, /\.ic-project-avatar \{[^}]*width: var\(--pa-size\);[^}]*font-size: calc\(var\(--pa-size\) \* 0\.55\);/)
  assert.match(distCss, /\.ic-project-avatar\{/)
  assert.match(distCss, /\.ic-sb-icon>\.ic-project-avatar\{margin:-2px\}/)
})

// ---------- 真 SSR（需要 frontend/node_modules；没有就跳过） ----------
const esbuildPath = join(root, 'frontend/node_modules/esbuild/lib/main.js')
const canSsr = existsSync(esbuildPath) && existsSync(join(root, 'frontend/node_modules/react-dom/server.js'))
test('#57 SSR ProjectAvatar markup (initial, colours, size, folder fallback)', { skip: !canSsr && 'frontend/node_modules not installed' }, async () => {
  const esbuild = await import(pathToFileURL(esbuildPath).href)
  const dir = makeTempRoot('ic-k57-ssr-')
  try {
    const entry = join(dir, 'entry.jsx')
    writeFileSync(entry, `
      import React from 'react'
      import { renderToStaticMarkup } from 'react-dom/server'
      import ProjectAvatar from ${JSON.stringify(join(root, 'frontend/src/components/ProjectAvatar.jsx'))}
      export const out = [
        renderToStaticMarkup(<ProjectAvatar project={{ name: 'infinite-code', accent: '#67B970' }} size="sm" />),
        renderToStaticMarkup(<ProjectAvatar project={{ displayName: '星图库', accent: '#245232' }} size="md" />),
        renderToStaticMarkup(<ProjectAvatar project={{ name: 'x' }} />),
        renderToStaticMarkup(<ProjectAvatar project={{ name: '' , accent: '#67B970'}} />),
      ]`)
    const outfile = join(dir, 'out.mjs')
    await esbuild.build({
      entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile, jsx: 'automatic', logLevel: 'silent',
      nodePaths: [join(root, 'frontend/node_modules')],
      // react-dom/server (CJS) requires node builtins; give the ESM bundle a real require.
      banner: { js: "import { createRequire as __k57cr } from 'node:module'; const require = __k57cr(import.meta.url);" },
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    const { out } = await import(pathToFileURL(outfile).href)
    assert.match(out[0], /--pa-size:20px;background:#67B970;color:var\(--avatar-ink\)/)
    assert.match(out[0], /<span class="ic-project-avatar-glyph">I<\/span>/)
    assert.match(out[1], /--pa-size:24px;background:#245232;color:var\(--avatar-paper\)/)
    assert.match(out[1], />星<\/span>/)
    assert.match(out[2], /background:var\(--accent-block\);color:var\(--text-on-accent\)/)
    assert.match(out[2], /data-tone="fallback"/)
    assert.match(out[3], /<svg[^>]*lucide-folder/, 'empty name renders the folder glyph')
    assert.doesNotMatch(out.join(''), /ic-project-avatar-glyph"><\/span>/, 'never an empty glyph')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
