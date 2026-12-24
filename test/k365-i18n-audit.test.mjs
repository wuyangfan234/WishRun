// @tier integration @area settings
// #365: the recorded i18n review (#36) is a closed list of verdicts. Its order and line numbers no longer matter, and
// cards do not append to it any more, so two cards adding texts cannot conflict there.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { auditKeys, reviewProblems } from '../scripts/audit-i18n-shared-keys.mjs'
import { allowedSharedKeys } from './helpers/i18n-shared-allowlist.mjs'

const report = JSON.parse(readFileSync(new URL('./fixtures/recorded/k36-i18n-shared-keys.json', import.meta.url), 'utf8'))

test('#365 词条审查记录与顺序、行号和新增词条无关，失效的替代词条与未批准的跨模块引用仍会报出', async () => {
  const live = await auditKeys()
  assert.deepEqual(reviewProblems(report, live, allowedSharedKeys), [])
  const moved = report.toReversed().map(row => ({ ...row, sites: row.sites.map(site => ({ ...site, line: site.line + 7 })) }))
  assert.deepEqual(reviewProblems(moved, live, allowedSharedKeys), [])
  assert.deepEqual(reviewProblems(report, [...live, { key: 'k365.new', zh: '新', en: 'New', sites: [{ file: 'frontend/src/A.jsx', line: 1 }] }], allowedSharedKeys), [])

  const split = report.find(row => row.verdict === 'split')
  const gone = split.replacements[0]
  assert.ok(reviewProblems(report, live.filter(row => row.key !== gone), allowedSharedKeys).some(p => p.includes(`replacement ${gone} is not in the dictionary`)))
  assert.deepEqual(reviewProblems([...report, report[0]], live, allowedSharedKeys), [`${report[0].key}: recorded twice`])
  assert.deepEqual(reviewProblems([{ key: 'a.b', verdict: 'keep', reason: ' ' }], [], {}), ['a.b: verdict without a valid reason'])
  const shared = { key: 'k365.shared', sites: ['A', 'B'].map(name => ({ file: `frontend/src/${name}.jsx`, line: 1 })) }
  assert.deepEqual(reviewProblems([], [shared], {}), ['k365.shared: shared by frontend/src/A.jsx, frontend/src/B.jsx without approval'])
  assert.deepEqual(reviewProblems([], [shared], { 'k365.shared': ['A.jsx', 'B.jsx'] }), [])
})
