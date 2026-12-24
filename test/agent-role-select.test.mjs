// @tier unit
// The agent editor's "system role" select must show every role the kernel stores. The built-in assistant is seeded
// with role `custom`, which had no <option>: React then rendered the first option, so the form claimed the agent was
// the workspace lead. Known roles now map to their own option (including `custom`), unknown values to an explicit
// disabled placeholder; the stored role is left untouched until the user picks one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { AGENT_ROLE_VALUES, roleSelectValue } from '../frontend/src/lib/agent-avatar.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { openCoreDb } from '../src/core/db.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const agentsView = () => readFileSync(join(ROOT, 'frontend/src/components/AgentsView.jsx'), 'utf8')

test('roleSelectValue keeps known roles (custom included) and maps anything else to the placeholder value', () => {
  assert.deepEqual([...AGENT_ROLE_VALUES], ['chief', 'builder', 'reviewer', 'specialist', 'custom'])
  for (const role of AGENT_ROLE_VALUES) assert.equal(roleSelectValue(role), role)
  assert.equal(roleSelectValue(' custom '), 'custom')
  for (const role of ['', null, undefined, 'lead', 'CHIEF', 'mystery', 42, {}]) {
    assert.equal(roleSelectValue(role), '', `unknown role ${JSON.stringify(role)} must not fall back to chief`)
  }
})

test('every built-in agent role has its own option in the role select', () => {
  const root = makeTempRoot('ic-role-select-')
  const db = openCoreDb({ dataDir: join(root, 'data') })
  try {
    const agents = db.listAgents()
    assert.ok(agents.length > 0, 'built-in agents are seeded')
    assert.ok(agents.some(agent => agent.role === 'custom'), 'a built-in agent uses the custom role')
    for (const agent of agents) assert.equal(roleSelectValue(agent.role), agent.role, `${agent.id} role ${agent.role}`)
  } finally {
    db.close()
    removeTempRoot(root)
  }
})

test('AgentsView role select: normalized value, a custom option and a disabled unknown-role placeholder', () => {
  const src = agentsView()
  const start = src.indexOf('id="ic-agent-role"')
  const end = src.indexOf('</select>', start)
  assert.ok(start > 0 && end > start, 'role select present')
  const select = src.slice(start, end)
  assert.match(select, /value=\{roleSelectValue\(draft\.role\)\}/)
  assert.doesNotMatch(select, /value=\{draft\.role\}/)
  const values = [...select.matchAll(/<option value="([^"]*)"/g)].map(m => m[1])
  assert.deepEqual(values, ['chief', 'builder', 'reviewer', 'specialist', 'custom', ''])
  for (const role of AGENT_ROLE_VALUES) assert.ok(values.includes(role), `option for ${role}`)
  assert.match(select, /<option value="custom">\{translate\('agents\.roleCustomOption'\)\}<\/option>/)
  assert.match(select, /\{!roleSelectValue\(draft\.role\) && \(\s*<option value="" disabled>\{translate\('agents\.roleUnknownOption', \{ role: /)
})

test('role option copy exists in both languages with the same parameters', () => {
  assert.equal(zh['agents.roleCustomOption'], '自定义 / 专项')
  assert.equal(en['agents.roleCustomOption'], 'Custom / specialized')
  for (const dict of [zh, en]) assert.match(dict['agents.roleUnknownOption'], /\{role\}/)
  assert.doesNotMatch(en['agents.roleUnknownOption'] + en['agents.roleCustomOption'], /\p{Script=Han}/u)
  assert.notEqual(zh['agents.roleUnknownOption'], zh['agents.workspaceLead'])
})
