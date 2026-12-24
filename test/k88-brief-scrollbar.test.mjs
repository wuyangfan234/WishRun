// @tier unit
// #88 简报滚动条可见 + 底部渐隐提示。只读样式文本（源码 + 已提交的 web/dist/app.css），锁两件事：
// ① 标准属性 scrollbar-width / scrollbar-color 只能留在 @supports not selector(::-webkit-scrollbar) 里。
//    在 macOS Chromium 上，元素一旦设了标准属性，::-webkit-scrollbar 就被忽略、退回 overlay（槽位 0）；
//    evidence/k88 的反事实实测：无条件加 thin/auto 后 offsetWidth - clientWidth 从 8 变成 0。
// ② 底部渐隐 = sticky ::after，贴可视底边（bottom = -padding-bottom），颜色只走 token。
// 渲染几何（槽位 ≥6、渐隐贴底、390 卡片不压输入区）由 evidence/k88/render-probe.py 守护。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../frontend/src/styles/app.css', import.meta.url), 'utf8')
const dist = readFileSync(new URL('../web/dist/app.css', import.meta.url), 'utf8')

// Strip every `@supports not selector(::-webkit-scrollbar) { ... }` block (one nesting level) from a stylesheet.
function withoutWebkitFallback(css) {
  return css.replace(/@supports not selector\(::-webkit-scrollbar\)\s*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, '')
}

function briefBodyRules(css) {
  return [...css.matchAll(/\.ic-brief-body(?![-\w])([^{,]*)\{([^}]*)\}/g)].map(m => ({ sel: m[1].trim(), body: m[2] }))
}

for (const [name, css] of [['source', src], ['web/dist', dist]]) {
  test(`#88 ${name}: standard scrollbar props on .ic-brief-body only inside the non-webkit fallback`, () => {
    assert.match(css, /@supports not selector\(::-webkit-scrollbar\)\s*\{\s*\.ic-brief-body\s*\{[^}]*scrollbar-color:\s*var\(--text-muted\) transparent/)
    for (const r of briefBodyRules(withoutWebkitFallback(css))) {
      assert.doesNotMatch(r.body, /scrollbar-(width|color)\s*:/, `.ic-brief-body${r.sel} sets a standard scrollbar prop unconditionally`)
    }
    const width = briefBodyRules(css).find(r => r.sel === '::-webkit-scrollbar')
    assert.ok(width && /width:\s*8px/.test(width.body), 'webkit scrollbar keeps its 8px gutter')
    const thumb = briefBodyRules(css).find(r => r.sel === '::-webkit-scrollbar-thumb')
    assert.ok(thumb && /background:\s*var\(--text-muted\)/.test(thumb.body), 'thumb colour is a token')
  })

  test(`#88 ${name}: bottom fade is a sticky ::after flush with the visible bottom, token colours only`, () => {
    const body = briefBodyRules(css).find(r => r.sel === '')
    assert.match(body.body, /padding:\s*2px var\(--space-4\) var\(--space-3\)/, 'padding-bottom stays var(--space-3) (12px)')
    const after = briefBodyRules(css).find(r => r.sel === '::after' || r.sel === ':after')
    assert.ok(after, '.ic-brief-body::after exists')
    assert.match(after.body, /position:\s*sticky/)
    assert.match(after.body, /bottom:\s*calc\(-1 \* var\(--space-3\)\)/, 'bottom offset cancels the padding-bottom')
    assert.match(after.body, /margin-top:\s*calc\(-1 \* var\(--space-2\)\)/, 'cancels the flex gap')
    assert.match(after.body, /linear-gradient\(to bottom,\s*transparent,\s*var\(--surface-raised\) 60%\)/)
    assert.match(after.body, /pointer-events:\s*none/)
    assert.doesNotMatch(after.body, /#[0-9a-fA-F]{3,8}\b|rgba?\(/, 'no hard-coded colour')
    assert.doesNotMatch(body.body + after.body, /mask-image/, 'no mask: it would fade the scrollbar thumb too')
  })
}

test('#88 tokens: space-3 token is 12px (the padding-bottom the fade offsets)', () => {
  const tokens = readFileSync(new URL('../frontend/src/styles/tokens.css', import.meta.url), 'utf8')
  assert.match(tokens, /--space-3:\s*12px;/)
})
