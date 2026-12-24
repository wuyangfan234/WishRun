// @tier unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openCoreDb } from '../src/core/db.mjs'
import { t, writeLocale } from '../frontend/src/lib/i18n/index.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

test('#126 quota auto-refresh setting defaults, validates allowed intervals, persists, and survives unrelated saves', () => {
  const dir = makeTempRoot('ic-quota-auto-refresh-')
  let db
  try {
    db = openCoreDb({ dataDir: dir })
    assert.equal(db.getSettings().quotaAutoRefreshMin, 15)
    for (const value of [0, 5, 10, 15, 20, 30]) {
      assert.equal(db.updateSettings({ quotaAutoRefreshMin: value }).quotaAutoRefreshMin, value)
    }
    for (const value of [1, 4, 31, 5.5, 'bad', null, false, '', [], [5], '10']) {
      assert.equal(db.updateSettings({ quotaAutoRefreshMin: value }).quotaAutoRefreshMin, 30, `reject ${JSON.stringify(value)}`)
    }
    assert.equal(db.updateSettings({ maxConcurrentBuilds: 3 }).quotaAutoRefreshMin, 30)
    db.close()
    db = openCoreDb({ dataDir: dir })
    assert.equal(db.getSettings().quotaAutoRefreshMin, 30)
  } finally {
    db?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#126 quota auto-refresh control has the six intervals and localized copy', () => {
  const component = readFileSync(new URL('../frontend/src/components/QuotaView.jsx', import.meta.url), 'utf8')
  assert.match(component, /data-testid="quota-auto-refresh"/)
  assert.match(component, /\[0, 5, 10, 15, 20, 30\]/)
  assert.match(component, /quota\.autoRefreshVisibleOnly/)
  writeLocale('en')
  assert.equal(t('quota.autoRefreshVisibleOnly'), 'Automatic refresh runs only while this page is active and visible')
  assert.equal(t('quota.autoRefreshOff'), 'Off')
  writeLocale('zh')
})
