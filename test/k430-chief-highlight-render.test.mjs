// @tier render @area topics
// k430 The highlight in the real chat page: its colour follows the palette, it is visible yet soft in every palette and
// theme, readable (links too) on every surface it can sit on, wrapped inside a phone bubble, and without any effect on
// line height or page width. Fixture data is fictional.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { settleFrames } from './helpers/deterministic.mjs'
import { deltaE2000, hueDistance, oklch } from './helpers/k83-hue.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const skip = !findChromium() && 'no Chromium/Chrome binary found'
const REPLY = [
  '底栏三个入口都能直达。',
  '底栏==三个入口==都能直达。',
  '==待你拍板：选 A 今晚部署手机导航，选 B 并入周一的版本一起发，两种都要重启一次==，等你回复。',
  '## 部署==窗口==',
  '**先看==风险==**，再看 `rc==0` 和 [说明](https://example.com/?t=ab==)。',
  '> 引用里的==关键数字 412==，==见 [说明](https://example.com/)==',
  '| 方案 | 影响 |\n|---|---|\n| ==A== | ==重启一次== |',
  '```\n==代码块==\n```',
].join('\n\n')

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: 'star-atlas', displayName: '星图手册', autoDispatch: false })
    db.createTopic({ id: 'nav', title: '手机导航改版', projectId: 'atlas' })
    const at = Date.now() - 60_000
    db.appendTopicMessage('nav', { id: 'ask', role: 'user', content: '先说==能不能今晚上线==。', createdAt: at })
    db.appendTopicMessage('nav', { id: 'reply', role: 'assistant', content: REPLY, createdAt: at + 1000 })
  } finally {
    db.close()
  }
}

// Colours as painted: every background from the page down to the element is laid over the previous one.
const FACTS = `(() => {
  const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })
  const paint = colors => { ctx.clearRect(0, 0, 1, 1); for (const c of colors) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1) } return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3) }
  const lum = rgb => rgb.map(c => c / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
  const marks = [...document.querySelectorAll('.ic-chat-messages mark')].map(el => {
    const css = getComputedStyle(el), host = getComputedStyle(el.parentElement), chain = []
    for (let n = el; n; n = n.parentElement) chain.unshift(getComputedStyle(n).backgroundColor)
    const bg = paint(chain), box = el.closest('.ic-msg-bubble').getBoundingClientRect()
    return {
      text: el.textContent, cls: el.className, user: !!el.closest('.ic-msg.user'), background: css.backgroundColor,
      painted: '#' + bg.map(v => v.toString(16).padStart(2, '0')).join(''),
      text_contrast: Math.min(...[el, ...el.querySelectorAll('a')].map(n => ratio(paint([...chain, getComputedStyle(n).color]), bg))), wash: ratio(bg, paint(chain.slice(0, -1))),
      same_type: css.fontWeight === host.fontWeight && css.fontSize === host.fontSize && css.lineHeight === host.lineHeight,
      plain: css.borderTopWidth === '0px' && css.boxShadow === 'none', clone: css.boxDecorationBreak || css.webkitBoxDecorationBreak,
      lines: el.getClientRects().length, inside: [...el.getClientRects()].every(r => r.left >= box.left && r.right <= box.right),
    }
  })
  const lines = [...document.querySelectorAll('.ic-msg.assistant .ic-md-p')].slice(0, 2).map(p => p.getBoundingClientRect().height)
  const stream = document.querySelector('.ic-chat-messages')
  const accent = '#' + paint([getComputedStyle(document.documentElement).getPropertyValue('--accent-border')]).map(v => v.toString(16).padStart(2, '0')).join('')
  return { marks, lines, accent, overflow: [document.documentElement.scrollWidth - innerWidth, stream.scrollWidth - stream.clientWidth] }
})()`

renderTest('k430 总管回复的高亮：底色随主题色变化，5 套配色明暗都看得见、读得清，长短语在 390px 气泡内折行，行高与页面宽度不变', { skip, timeout: 90_000 },
  signal => withPhonePage(signal, seed, async ({ evaluate, wait, size, go }) => {
    for (const [width, height] of [[390, 844], [1280, 900]]) {
      await size(width, height)
      await go('&topic=nav')
      await wait("document.querySelectorAll('.ic-chat-messages mark').length === 9")
      await evaluate(`document.querySelectorAll('[data-testid="msg-expand-toggle"][aria-expanded="false"]').forEach(b => b.click())`)
      const washes = { light: [], dark: [] }
      for (const { id } of PALETTES) for (const theme of ['light', 'dark']) {
        const label = `${width} ${id} ${theme}`
        await evaluate(`Object.assign(document.documentElement.dataset, ${JSON.stringify({ palette: id, theme })}) && true`)
        await wait("document.getAnimations().every(a => a.playState !== 'running' || a.effect.getComputedTiming().iterations === Infinity)")
        await settleFrames(evaluate)
        const { marks, lines, accent, overflow } = await evaluate(FACTS)
        assert.deepEqual(marks.map(m => m.text), ['能不能今晚上线', '三个入口', '待你拍板：选 A 今晚部署手机导航，选 B 并入周一的版本一起发，两种都要重启一次', '窗口', '风险', '关键数字 412', '见 说明', 'A', '重启一次'], label)
        for (const m of marks) {
          const detail = `${label} ${JSON.stringify(m)}`
          assert.equal(m.cls, 'ic-md-mark', detail)
          assert.ok(m.text_contrast >= 4.5, detail)
          // The accent fill of the user's own bubble leaves less room; there it only has to be seen.
          assert.ok(m.user ? m.wash >= 1.04 : m.wash >= 1.05 && m.wash <= 1.8, `soft but visible: ${detail}`)
          assert.ok(m.background !== 'rgb(255, 255, 0)' && m.same_type && m.plain && m.inside && m.clone === 'clone', detail)
        }
        // The colour belongs to the palette: same hue as its accent (玄墨 is grey), and no two palettes look alike.
        const { painted } = marks[1], colour = oklch(painted)
        if (id === 'graphite') assert.ok(colour.C < 0.02, `${label}: ${painted} is grey`)
        else assert.ok(colour.C >= 0.02 && hueDistance(colour.h, oklch(accent).h) <= 25, `${label}: ${painted} follows ${accent}`)
        for (const other of washes[theme]) assert.ok(deltaE2000(painted, other.painted) >= 8, `${label}: ${painted} against ${JSON.stringify(other)}`)
        washes[theme].push({ id, painted })
        assert.ok(width > 390 || marks[2].lines > 1, `${label}: the long phrase wraps`)
        assert.equal(lines[0], lines[1], `${label}: a highlighted line is as high as a plain one`)
        assert.ok(overflow.every(px => px <= 0), `${label}: ${overflow}`)
      }
    }
  }))
