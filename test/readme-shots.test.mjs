// @tier integration @area ops
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { publishShots } from '../scripts/readme-shots.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

// Use already compressed PNGs so these failure paths need neither Chromium nor Pillow.
const names = ['board-dark', 'board-light', 'card-detail', 'card-diff', 'composer-model']
const pngs = names.map(name => [name, readFileSync(new URL('../docs/assets/readme/' + name + '.png', import.meta.url))])

function fixture(t) {
  const root = makeTempRoot('ic-shots-test-')
  const out = join(root, 'readme')
  mkdirSync(out)
  t.after(() => {
    chmodSync(out, 0o755)
    rmSync(root, { recursive: true, force: true })
  })
  const inode = statSync(out).ino
  const original = new Map(names.map(name => [name + '.png', 'original ' + name]))
  for (const [file, content] of original) writeFileSync(join(out, file), content)
  function addNote() {
    original.set('notes.txt', 'keep this note')
    writeFileSync(join(out, 'notes.txt'), original.get('notes.txt'))
  }
  function checkOriginal() {
    assert.equal(statSync(out).ino, inode)
    assert.deepEqual(readdirSync(root), ['readme'])
    assert.deepEqual(readdirSync(out).sort(), [...original.keys()].sort())
    for (const [file, content] of original) assert.equal(readFileSync(join(out, file), 'utf8'), content)
  }
  return { out, shots: new Map(pngs), addNote, checkOriginal }
}

test('README 截图发布拒绝缺图，原目录不变', t => {
  const { shots, out, checkOriginal } = fixture(t)
  shots.delete('card-diff')
  assert.throws(() => publishShots(shots, out, png => png), /完整的五张截图/)
  checkOriginal()
})

test('README 第三张压缩失败，清理暂存图并保留原目录', t => {
  const { shots, out, checkOriginal } = fixture(t)
  let count = 0
  assert.throws(() => publishShots(shots, out, png => {
    if (++count === 3) throw new Error('第三张压缩失败')
    return png
  }), /第三张压缩失败/)
  checkOriginal()
})

test('README 发布前已有额外文件，拒绝覆盖', t => {
  const { shots, out, addNote, checkOriginal } = fixture(t)
  addNote()
  assert.throws(() => publishShots(shots, out, png => png), /额外文件 notes.txt/)
  checkOriginal()
})

test('README 压缩期间新增 notes.txt，交换前拒绝发布并原地保留文件', t => {
  const { shots, out, addNote, checkOriginal } = fixture(t)
  let count = 0
  assert.throws(() => publishShots(shots, out, png => {
    if (++count === 3) addNote()
    return png
  }), /额外文件 notes.txt/)
  assert.equal(count, 5)
  checkOriginal()
})

test('README 原图库权限为 0555 时拒绝发布，保留权限和五张原图', { skip: process.platform === 'win32' && 'Windows 不支持 POSIX 目录权限位' }, t => {
  const { shots, out, checkOriginal } = fixture(t)
  chmodSync(out, 0o555)
  assert.throws(() => publishShots(shots, out, png => png), { code: 'EACCES' })
  assert.equal(statSync(out).mode & 0o777, 0o555)
  checkOriginal()
})

test('README 交换前复检发现目标目录新增文件时，交换调用次数必须为零', t => {
  const { shots, out, addNote, checkOriginal } = fixture(t)
  const run = t.mock.fn(execFileSync)
  assert.throws(() => publishShots(shots, out, png => {
    if (png === shots.get('card-detail')) addNote()
    return png
  }, run), /额外文件 notes.txt/)
  assert.equal(run.mock.callCount(), 0, '即使能回滚，也不能先交换再拒绝')
  checkOriginal()
})

test('README 压缩第三张时移走暂存的 board-dark.png，取消发布且不清理原图', t => {
  const { shots, out } = fixture(t)
  const root = dirname(out)
  const inode = statSync(out).ino
  const run = t.mock.fn(execFileSync)
  let staged
  let count = 0
  const result = publishShots(shots, out, png => {
    if (++count === 3) {
      staged = join(root, readdirSync(root).find(name => name.startsWith('.readme-')))
      renameSync(join(staged, 'board-dark.png'), join(root, 'moved.png'))
    }
    return png
  }, run)
  assert.equal(result.published, false)
  assert.equal(run.mock.callCount(), 0)
  assert.equal(statSync(out).ino, inode)
  for (const name of names) assert.equal(readFileSync(join(out, name + '.png'), 'utf8'), 'original ' + name)
  assert.deepEqual(readdirSync(staged).sort(), names.slice(1).map(name => name + '.png'))
  assert.deepEqual(readFileSync(join(root, 'moved.png')), shots.get('board-dark'))
})

test('README 创建 ZIP 后丢失一张旧图，回滚后保留唯一完整备份并报告路径', { skip: process.platform === 'win32' && '截图发布的目录原子交换仅支持 macOS 和 Linux' }, t => {
  const { shots, out } = fixture(t)
  const inode = statSync(out).ino
  let zip
  const run = (command, args) => {
    const result = execFileSync(command, args)
    if (args[3].endsWith('.zip')) {
      zip = args[3]
      renameSync(join(args[2], 'board-dark.png'), join(dirname(out), 'moved.png'))
    }
    return result
  }
  assert.throws(() => publishShots(shots, out, png => png, run), error => {
    assert.ok(zip && error.message.includes(zip), error.message)
    assert.match(error.message, /目录已回滚，无法确认完整恢复/)
    assert.match(error.message, /现有 4 张，原有 5 张/)
    assert.doesNotMatch(error.message, /原图库保留在/)
    return true
  })
  assert.equal(statSync(out).ino, inode)
  assert.deepEqual(readdirSync(out).sort(), names.slice(1).map(name => name + '.png'))
  const files = JSON.parse(execFileSync('python3', ['-c', `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    print(json.dumps({name: archive.read(name).decode() for name in archive.namelist()}))
`, zip], { encoding: 'utf8' }))
  for (const name of names) assert.equal(files[name + '.png'], 'original ' + name)
})

test('README 首次目录交换成功后子进程收到 SIGTERM，按实际目录身份回滚', { skip: process.platform === 'win32' && '截图发布的目录原子交换仅支持 macOS 和 Linux' }, t => {
  const { shots, out, checkOriginal } = fixture(t)
  let calls = 0
  const run = (command, args) => {
    if (++calls !== 1) return execFileSync(command, args)
    const [flag, script, ...paths] = args
    return execFileSync(command, [flag, script + '\nimport signal\nos.kill(os.getpid(), signal.SIGTERM)', ...paths])
  }
  assert.throws(() => publishShots(shots, out, png => png, run), error => {
    assert.equal(error.cause?.signal, 'SIGTERM')
    assert.match(error.message, /已回滚/)
    return true
  })
  assert.equal(calls, 2)
  checkOriginal()
})
