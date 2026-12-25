// @tier unit @area ops settings
// #377 What the page makes of an answer of get-self-update, and of no answer. test/k377-self-update-render.test.mjs looks
// at the page itself.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UPDATE_STEPS, selfUpdateView, sidebarUpdate } from '../frontend/src/lib/self-update.js'
import { t, writeLocale } from '../frontend/src/lib/i18n/index.js'
import { SELF_UPDATE_PHASES } from '../src/core/self-update.mjs'

const status = (phase, more) => ({ phase, step: null, to: { version: '9.9.9' }, support: { ok: true }, download: null, finishedAt: 0, ...more })
const view = (s, offlineSince = 0, now = 1000) => selfUpdateView({ status: s, offlineSince }, { now, loadedAt: 500 })

test('#377 页面认得内核的每个阶段，每个阶段都有文案', () => {
  const kinds = Object.fromEntries(SELF_UPDATE_PHASES.map(phase => [phase, view(status(phase)).kind]))
  const { idle, available, succeeded, failed, rolled_back: rolledBack, ...active } = kinds
  assert.deepEqual([idle, available, succeeded, failed, rolledBack], ['none', 'offer', 'done', 'failed', 'failed'])
  assert.deepEqual(new Set(Object.values(active)), new Set(['active']))
  for (const locale of ['en', 'zh']) {
    writeLocale(locale)
    for (const phase of Object.keys(active)) {
      const { label, tone } = sidebarUpdate({ status: status(phase), offlineSince: 0 })
      assert.equal(tone, 'busy')
      assert.doesNotMatch(label, /selfUpdate\./, `${locale} ${phase}`)
    }
  }
  assert.deepEqual(UPDATE_STEPS.filter(step => !(step in active)), [])
})

test('#377 进度只在总大小已知时按字节显示', () => {
  const downloading = download => view(status('downloading', { download })).fraction
  assert.deepEqual([null, { received: 5, total: null }, { received: 5, total: 0 }, { received: 5, total: 10 }, { received: 12, total: 10 }].map(downloading), [null, null, null, 0.5, 1])
  assert.equal(view(status('installing', { download: { received: 10, total: 10 } })).fraction, null, 'the download is over')
  assert.equal(view(status('waiting_idle')).step, UPDATE_STEPS.indexOf('switching'))
  assert.equal(view(status('rolling_back')).step, -1)
})

test('#377 内核没有应答：切换之后算重启中，之前只算断线，五分钟后提示人工查看', () => {
  assert.deepEqual([view(status('switching'), 1).phase, view(status('verifying_health'), 1).phase, view(status('downloading'), 1).phase], ['restarting', 'restarting', 'downloading'])
  assert.equal(view(status('switching'), 1).offline, true)
  assert.equal(view(status('switching'), 1, 5 * 60_000).stuck, false)
  assert.equal(view(status('switching'), 1, 5 * 60_000 + 2).stuck, true)
  assert.equal(view(status('succeeded'), 1).kind, 'done', 'a final state does not go back')
})

test('#377 侧栏：能自己更新才给按钮，否则仍是 Release 链接；更新前打开的页面才提示刷新', () => {
  const release = { updateAvailable: true, latestVersion: '9.9.9', releaseUrl: 'https://github.com/x' }
  const line = (s, r = release) => sidebarUpdate({ status: s, offlineSince: 0 }, r)
  assert.deepEqual(line(status('available')), { tone: 'offer', action: 'start', label: t('selfUpdate.badgeStart', { version: '9.9.9' }) })
  for (const s of [null, status('available', { support: { ok: false, reason: 'checkout' } })]) {
    assert.deepEqual([line(s).action, line(s).href], ['link', release.releaseUrl])
    assert.equal(line(s, { ...release, updateAvailable: false }), null)
    assert.equal(line(s, null), null)
  }
  assert.equal(line(status('succeeded', { finishedAt: Infinity })).action, 'reload')
  assert.equal(selfUpdateView({ status: status('succeeded', { finishedAt: 499 }) }, { loadedAt: 500 }).reload, false)
  assert.notEqual(line(status('failed')).label, line(status('rolled_back')).label)
})
