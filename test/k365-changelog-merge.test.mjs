// @tier integration @area merge
// #365 CHANGELOG 自动合并规则：只认“两边都只是在同一处加了整条目”，其余一律当冲突。输入是真的 git merge-file 输出。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHANGELOG_MARKER_SIZE, isChangelogPath, mergeChangelogEntries } from '../src/core/changelog-merge.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const BASE = '# 日志\n\n## [Unreleased]\n\n### Added\n\n- **#1 旧甲**　说明甲\n- **#2 旧乙**　说明乙\n\n### Fixed\n\n- **#3 旧丙**　说明丙\n'
const top = (entry, section = 'Added') => BASE.replace(`### ${section}\n\n`, `### ${section}\n\n${entry}`)

function mergeFile(t, onBase, before, onBranch) {
  const { root } = tempDir(t, 'ic-k365-changelog-')
  for (const [name, text] of Object.entries({ onBase, before, onBranch })) writeFileSync(join(root, name), text)
  const r = spawnSync('git', ['merge-file', '-p', '--diff3', `--marker-size=${CHANGELOG_MARKER_SIZE}`, 'onBase', 'before', 'onBranch'], { cwd: root, encoding: 'utf8' })
  assert.ok(r.status > 0 && r.status < 128, `夹具必须真的冲突：${r.status} ${r.stderr}`)
  return mergeChangelogEntries(r.stdout)
}

test('#365 两边各自加整条目：都留下，本卡在前，相同的只留一条，续行跟着条目走', t => {
  assert.deepEqual(mergeFile(t, top('- **#11 主**　m\n'), BASE, top('- **#12 卡**　c\n')), {
    text: top('- **#12 卡**　c\n- **#11 主**　m\n'), fromBranch: 1, fromBase: 1,
  })
  assert.deepEqual(
    mergeFile(t, top('- **#11 主**　m\n  续行 m\n- **#10 同**　x\n'), BASE, top('- **#12 卡**　c\n  - 子项 c\n- **#10 同**　x\n')),
    { text: top('- **#12 卡**　c\n  - 子项 c\n- **#10 同**　x\n- **#11 主**　m\n  续行 m\n'), fromBranch: 2, fromBase: 1 },
  )
  // Two hunks, one per section.
  const two = (a, b) => top(a).replace('### Fixed\n\n', `### Fixed\n\n${b}`)
  assert.deepEqual(mergeFile(t, two('- a\n', '- b\n'), BASE, two('- c\n', '- d\n')), { text: two('- c\n- a\n', '- d\n- b\n'), fromBranch: 2, fromBase: 2 })
})

test('#365 不是单纯加条目的一律拒绝：改或删旧条目、带标题或段落、同一条目两种写法、夹着冲突标记', t => {
  const mine = top('- **#12 卡**　c\n')
  const refused = {
    改旧条目: [BASE.replace('说明甲', '主改了甲'), BASE.replace('说明甲', '卡改了甲')],
    一边改旧条目一边加新条目: [BASE.replace('- **#1 旧甲**　说明甲', '- **#1 旧甲**　改写'), mine.replace('- **#1 旧甲**　说明甲', '- **#1 旧甲**　改写成别的')],
    一边删旧条目: [top('- **#11 主**　m\n').replace('- **#1 旧甲**　说明甲\n', ''), mine],
    加了标题: [top('- **#11 主**　m\n\n### Changed\n\n- **#13**　x\n'), mine],
    加了段落: [top('一段说明\n'), mine],
    同一条目两种写法: [top('- **#12 卡**　另一种说法\n'), mine],
    没有首行的续行: [top('  续行\n'), mine],
  }
  for (const [name, [onBase, onBranch]] of Object.entries(refused)) assert.equal(mergeFile(t, onBase, BASE, onBranch), null, name)
  assert.equal(mergeChangelogEntries(`${'<'.repeat(CHANGELOG_MARKER_SIZE)} a\n- x\n`), null, '没有结尾的冲突块')
  // Conflict markers somebody committed are ordinary text, not our markers.
  assert.equal(mergeFile(t, top('<<<<<<< HEAD\n- x\n'), BASE, mine), null)
})

test('#365 只管名叫 CHANGELOG.md 的文件', () => {
  for (const path of ['CHANGELOG.md', 'packages/a/CHANGELOG.md']) assert.equal(isChangelogPath(path), true, path)
  for (const path of ['changelog.md', 'CHANGELOG.md.bak', 'docs/OLD-CHANGELOG.md', 'src/changelog.mjs', '']) assert.equal(isChangelogPath(path), false, path)
})
