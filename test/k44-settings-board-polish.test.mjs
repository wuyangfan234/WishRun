// @tier unit
// #44 Four behaviour fixes: done-lane empty state under a filter, save bar clearing after clamped saves,
// rollback of immediate-save selects on failure, and exact number search.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { applyBoardFilters, laneEmptyText, todoMatchesQuery } from '../frontend/src/lib/board-view.js'
import {
  buildSettingsPatch,
  diffDraftKeys,
  draftsFromSettings,
  rollbackDrafts,
  savedDraftKeys,
  syncDraftsAfterSave,
} from '../frontend/src/lib/settings-view.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(path.join(root, rel), 'utf8')

test('done lane under a filter reports older matches instead of "no match"', () => {
  assert.equal(laneEmptyText('done', { filtered: true, olderCount: 3 }), '近 7 天无匹配，另有 3\u00a0张更早完成')
  assert.equal(laneEmptyText('done', { filtered: true, olderCount: 0 }), '没有符合筛选条件的任务')
  // Other lanes have no time window: the filtered text is unchanged.
  assert.equal(laneEmptyText('todo', { filtered: true, olderCount: 5 }), '没有符合筛选条件的任务')
  // Unfiltered texts stay as they were.
  assert.equal(laneEmptyText('done', { filtered: false, olderCount: 2 }), '近 7 天没有完成的任务')
  assert.equal(laneEmptyText('done', { filtered: false, olderCount: 0 }), '还没有完成的任务')
  assert.equal(laneEmptyText('todo', {}), '没有等待开始的任务')
})

test('filtered empty done lane offers 看全部 (window only) next to 清除筛选', () => {
  const src = read('frontend/src/components/KanbanBoard.jsx')
  const start = src.indexOf('lane-empty-')
  const block = src.slice(start, src.indexOf(") : col.id === 'todo'", start))
  assert.match(block, /data-testid="lane-done-show-all"/)
  assert.match(block, /onClick=\{\(\) => setDoneWindow\('all'\)\}/)
  assert.match(block, /onClick=\{onClearFilters\}/)
  // 看全部 must not clear the filter.
  const showAll = block.slice(block.indexOf('lane-done-show-all') - 300, block.indexOf('lane-done-show-all'))
  assert.doesNotMatch(showAll, /onClearFilters/)
  assert.doesNotMatch(src, /function laneEmptyText/, 'the lane text lives in lib/board-view.js so it is unit-tested')
})

test('number search is exact: #41 hits 41 and never 410; bare 41 also hits 41', () => {
  const c41 = { number: 41, title: '设置页收口' }
  const c410 = { number: 410, title: '看板细节' }
  const c7 = { number: 7, title: '升级到 2041 版' }
  assert.equal(todoMatchesQuery(c41, '#41'), true)
  assert.equal(todoMatchesQuery(c410, '#41'), false)
  assert.equal(todoMatchesQuery(c41, '41'), true)
  assert.equal(todoMatchesQuery(c410, '41'), false)
  assert.equal(todoMatchesQuery(c410, '#410'), true)
  assert.equal(todoMatchesQuery(c41, '#4'), false)
  // #N is a number lookup only; a bare number still finds titles that contain it.
  assert.equal(todoMatchesQuery(c7, '#41'), false)
  assert.equal(todoMatchesQuery(c7, '2041'), true)
  // Title / assignee substring and multi-term AND are unchanged.
  assert.equal(todoMatchesQuery(c41, '设置'), true)
  assert.equal(todoMatchesQuery(c41, '收口 主程', '北辰主程'), true)
  assert.equal(todoMatchesQuery(c41, '#41 设置'), true)
  assert.equal(todoMatchesQuery(c41, '#41 看板'), false)
  assert.equal(todoMatchesQuery({ title: 'x' }, '#41'), false)
  const hits = applyBoardFilters([c41, c410, c7], { search: '#41' }).map(t => t.number)
  assert.deepEqual(hits, [41])
})

test('save bar clears after a clamped save: drafts take the stored values', () => {
  const before = { buildStallWarnMs: 10 * 60000, buildStallHealMs: 30 * 60000, buildStallCooldownMs: 5 * 60000, retentionDays: 30, contextWarnPercent: 80 }
  const base = draftsFromSettings(before)
  // User types heal 5 (≤ warn 10), retention 999 and warn% 5: all are clamped on save.
  const drafts = { ...base, buildStallHealMin: '5', retentionDays: '999', contextWarnPercent: '5' }
  const dirty = diffDraftKeys(drafts, base)
  assert.deepEqual(dirty.sort(), ['buildStallHealMin', 'contextWarnPercent', 'retentionDays'])
  const patch = buildSettingsPatch(drafts, dirty)
  const stored = { ...before, ...patch }
  assert.equal(stored.buildStallHealMs, 11 * 60000)
  assert.equal(stored.retentionDays, 365)
  assert.equal(stored.contextWarnPercent, 10)
  const nextBase = draftsFromSettings(stored)
  // Old behaviour: drafts untouched → the save bar keeps counting these fields.
  assert.notDeepEqual(diffDraftKeys(drafts, nextBase), [])
  const synced = syncDraftsAfterSave(drafts, dirty, stored)
  assert.deepEqual(diffDraftKeys(synced, nextBase), [])
  assert.equal(synced.buildStallHealMin, '11')
  assert.equal(synced.retentionDays, '365')
  assert.equal(synced.contextWarnPercent, '10')
})

test('sync only touches saved keys; stall fields are saved together', () => {
  assert.deepEqual(savedDraftKeys(['buildStallHealMin']).sort(), ['buildStallCooldownMin', 'buildStallHealMin', 'buildStallWarnMin'])
  assert.deepEqual(savedDraftKeys(['charter']), ['charter'])
  const drafts = { charter: 'typed', retentionDays: '50', maxConcurrentBuilds: '3' }
  const out = syncDraftsAfterSave(drafts, ['retentionDays'], { retentionDays: 40, charter: 'server' })
  assert.equal(out.retentionDays, '40')
  assert.equal(out.charter, 'typed', 'an unsaved field the user is still editing is kept')
  assert.equal(syncDraftsAfterSave(drafts, ['retentionDays'], null), drafts)
})

test('failed immediate save rolls the select back to the saved value', () => {
  const base = draftsFromSettings({ chiefAgentId: 'agent-chief', defaultHarness: 'hermes-acp' })
  const drafts = { ...base, chiefAgentId: 'agent-other', charter: 'editing' }
  const out = rollbackDrafts(drafts, { chiefAgentId: 'agent-other' }, base)
  assert.equal(out.chiefAgentId, 'agent-chief')
  assert.equal(out.charter, 'editing')
  const h = rollbackDrafts({ ...base, defaultHarness: 'codex-acp' }, { defaultHarness: 'codex-acp' }, base)
  assert.equal(h.defaultHarness, 'hermes-acp')
  // Switches are not drafts: nothing to roll back, nothing added.
  assert.deepEqual(rollbackDrafts(base, { memoryEnabled: true }, base), base)
})

test('SettingsView wires the sync after save and the rollback on failure', () => {
  const src = read('frontend/src/components/SettingsView.jsx')
  const saveNow = src.slice(src.indexOf('const saveNow = async'), src.indexOf('const handleSaveDrafts'))
  assert.match(saveNow, /catch \(err\) \{[\s\S]*setDrafts\(prev => rollbackDrafts\(prev, patch, baseRef\.current\)\)/)
  const saveDrafts = src.slice(src.indexOf('const handleSaveDrafts'), src.indexOf('const handleRetentionCleanup'))
  assert.match(saveDrafts, /setDrafts\(prev => syncDraftsAfterSave\(prev, dirtyKeys, res\.state\?\.settings \|\| res\.settings\)\)/)
})
