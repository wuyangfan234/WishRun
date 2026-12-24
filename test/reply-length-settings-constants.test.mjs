// @tier unit
// The settings page clamps the Chief reply-length limit with the same constants the kernel uses
// (src/shared/reply-length.mjs), instead of repeating literals that can drift.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  DEFAULT_CHIEF_REPLY_MAX_CHARS,
  MAX_CHIEF_REPLY_MAX_CHARS,
  MIN_CHIEF_REPLY_MAX_CHARS,
  normalizeChiefReplyMaxChars,
} from '../src/shared/reply-length.mjs'
import { buildSettingsPatch, draftsFromSettings } from '../frontend/src/lib/settings-view.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8')
const patchOf = value => buildSettingsPatch({ chiefReplyMaxChars: value }, ['chiefReplyMaxChars']).chiefReplyMaxChars

test('reply-length constants keep their documented values (the upper bound is 10000)', () => {
  assert.equal(MIN_CHIEF_REPLY_MAX_CHARS, 400)
  assert.equal(MAX_CHIEF_REPLY_MAX_CHARS, 10000)
  assert.equal(DEFAULT_CHIEF_REPLY_MAX_CHARS, 1200)
})

test('settings drafts: a missing chiefReplyMaxChars falls back to the shared default', () => {
  assert.equal(draftsFromSettings({}).chiefReplyMaxChars, String(DEFAULT_CHIEF_REPLY_MAX_CHARS))
  assert.equal(draftsFromSettings({ chiefReplyMaxChars: 2500 }).chiefReplyMaxChars, '2500')
})

test('settings patch: chiefReplyMaxChars is clamped exactly like the kernel normalizer', () => {
  for (const raw of ['900', '9', '-5', '399', '400', '4000', '4001', '5000', '10000', '10001', '99999', '1e9', '2500.7']) {
    assert.equal(patchOf(raw), normalizeChiefReplyMaxChars(raw), `draft ${raw}`)
  }
  assert.equal(patchOf('9'), MIN_CHIEF_REPLY_MAX_CHARS)
  assert.equal(patchOf('5000'), 5000)
  assert.equal(patchOf('10001'), 10000)
  assert.equal(patchOf('99999'), MAX_CHIEF_REPLY_MAX_CHARS)
  assert.equal(patchOf('not a number'), DEFAULT_CHIEF_REPLY_MAX_CHARS)
})

test('settings sources reference the shared bounds and default without repeating their values', () => {
  const lib = read('frontend/src/lib/settings-view.js')
  assert.match(lib, /from '\.\.\/\.\.\/\.\.\/src\/shared\/reply-length\.mjs'/)
  const libLines = lib.split('\n').filter(line => line.includes('chiefReplyMaxChars'))
  assert.ok(libLines.length >= 2, 'draft + patch lines present')
  for (const line of libLines) assert.doesNotMatch(line, /\b(400|4000|10000|1200)\b/, line.trim())

  const view = read('frontend/src/components/SettingsView.jsx')
  assert.match(view, /import \{[^}]*MAX_CHIEF_REPLY_MAX_CHARS[^}]*\} from '\.\.\/\.\.\/\.\.\/src\/shared\/reply-length\.mjs'/)
  const field = view.split('\n').find(line => line.includes('testId="input-chief-reply-max-chars"'))
  assert.ok(field, 'reply-limit NumberField present')
  assert.match(field, /min=\{MIN_CHIEF_REPLY_MAX_CHARS\}/)
  assert.match(field, /max=\{MAX_CHIEF_REPLY_MAX_CHARS\}/)
  assert.doesNotMatch(field, /\b(400|4000|10000)\b/)
})
