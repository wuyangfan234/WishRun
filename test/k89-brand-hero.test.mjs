// @tier integration @area shell
// Orbital Saturn new-topic empty-state Brand hero (方案 A · 星环母星).
// Locks: tokens only (no hex / rgb / hsl), pure CSS motion (no SMIL / JS timers), prefers-reduced-motion stop,
// zero colliding SVG ids across sibling instances, WorkbenchView mounts the borderless hero stage & ambient aurora,
// and keeps NoTopicsIllustration when no topic is selected.
import { zhSource } from './helpers/zh-source.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => zhSource(readFileSync(join(ROOT, rel), 'utf8'))
const ILLUS = 'frontend/src/components/BrandIllustrations.jsx'
const HEX = /#[0-9a-f]{3}(?:[0-9a-f]{3})?(?![0-9a-z_-])/gi
const RAW_COLOUR = /\b(?:rgba?|hsla?)\s*\(/gi

function heroSource() {
  const src = read(ILLUS)
  const start = src.indexOf('const HERO_CSS =')
  assert.ok(start > 0, 'BrandIllustrations.jsx must define HERO_CSS')
  const fn = src.indexOf('export function BrandHeroIllustration', start)
  assert.ok(fn > start, 'BrandHeroIllustration must be exported')
  const next = src.indexOf('\nexport function', fn + 1)
  return src.slice(start, next < 0 ? undefined : next)
}

test('Orbital Saturn BrandHeroIllustration: tokens only, CSS-only motion with reduced-motion stop', () => {
  const body = heroSource()
  assert.deepEqual(body.match(HEX) || [], [], 'hero source must not hard-code hex colours')
  assert.deepEqual(body.match(RAW_COLOUR) || [], [], 'hero source must not hard-code rgb()/hsl() colours')
  const vars = [...new Set([...body.matchAll(/var\(\s*(--[a-z0-9-]+)\s*\)/gi)].map(m => m[1]))].sort()
  for (const v of vars) assert.match(v, /^--(illust-[a-z-]+|brand-[a-z-]+|surface-[a-z-]+)$/, `${v} is not a semantic token`)
  assert.doesNotMatch(body, /<animate|<set\b|setInterval|setTimeout|requestAnimationFrame|useEffect|useState/, 'no SMIL or JS-driven motion')
  assert.match(body, /@media \(prefers-reduced-motion: reduce\)/, 'reduced motion must pause all animations')
})

test('WorkbenchView: new-topic empty state uses Orbital Saturn hero stage + 3-state aurora, pick-a-topic keeps NoTopicsIllustration', () => {
  const src = read('frontend/src/components/WorkbenchView.jsx')
  assert.match(src, /className="ic-chief-aurora"/)
  assert.match(src, /data-testid="chief-empty-hero"/)
  assert.match(src, /<h2 className="ic-hero-title">\{WORKBENCH_SLOGAN\}<\/h2>/)
  assert.match(src, /说出目标，我来安排开发、测试和审查。/)
  assert.match(src, /<BrandHeroIllustration size=\{126\} boosted=\{composerFocused\} \/>/)
  assert.match(src, /<NoTopicsIllustration size=\{76\} \/>/)
  assert.equal((src.match(/<BrandHeroIllustration\b/g) || []).length, 1)
  assert.equal((src.match(/<NoTopicsIllustration\b/g) || []).length, 1)
})

test('Orbital Saturn BrandHeroIllustration SSR: square aria-hidden SVG with zero raw colors or duplicate ids across siblings', async t => {
  const frontendDir = join(ROOT, 'frontend')
  if (!existsSync(join(frontendDir, 'node_modules/esbuild'))) {
    t.skip('frontend/node_modules not installed')
    return
  }
  const esbuild = createRequire(join(frontendDir, 'package.json'))('esbuild')
  const tmp = makeTempRoot('ic-k89-')
  try {
    const outfile = join(tmp, 'hero.cjs')
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          "import { BrandHeroIllustration } from './src/components/BrandIllustrations.jsx'",
          'export const one = (s, b) => renderToStaticMarkup(React.createElement(BrandHeroIllustration, { size: s, boosted: b }))',
          'export const pair = () => renderToStaticMarkup(React.createElement(React.Fragment, null, React.createElement(BrandHeroIllustration, { size: 126 }), React.createElement(BrandHeroIllustration, { size: 126 })))',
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
    const { one, pair } = createRequire(import.meta.url)(outfile)
    const html = one(126, false)
    const boosted = one(126, true)
    assert.match(html, /^<svg[^>]*width="126"[^>]*height="126"[^>]*viewBox="0 0 160 160"[^>]*aria-hidden="true"/)
    assert.match(boosted, /class="ic-brand-hero is-boosted"/)
    assert.deepEqual(html.match(HEX) || [], [])
    assert.deepEqual(html.match(RAW_COLOUR) || [], [])
    const ids = [...pair().matchAll(/\bid="([^"]+)"/g)].map(m => m[1])
    assert.ok(ids.length >= 8, 'expected scoped defs ids on sibling hero instances')
    assert.equal(new Set(ids).size, ids.length, `colliding SVG ids across sibling instances: ${ids.join(', ')}`)
    assert.match(html, /data-part="ring-outer"/)
    assert.match(html, /data-part="ring-back"/)
    assert.match(html, /data-part="planet-body"/)
    assert.match(html, /data-part="ring-front"/)
    assert.match(html, /data-part="ring-pulse"/)
    assert.match(html, /data-part="moon-primary"/)
    assert.match(html, /data-part="moon-secondary"/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

const JUNK = /(^|\/)(\.![0-9]+!|\._|\.DS_Store$|~\$|\.~lock\.)|~$|\.sw[op]$/
test('#89 no OS / editor junk files tracked, nor on disk under evidence/k89', () => {
  const git = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
  if (git.status === 0) {
    const bad = git.stdout.split('\0').filter(Boolean).filter(f => JUNK.test(f))
    assert.deepEqual(bad, [], 'junk files tracked by git')
  }
  const dir = join(ROOT, 'evidence/k89')
  const walk = d => readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))
  const bad = existsSync(dir) ? walk(dir).map(f => relative(ROOT, f)).filter(f => JUNK.test(f)) : []
  assert.deepEqual(bad, [], 'junk files under evidence/k89')
})
