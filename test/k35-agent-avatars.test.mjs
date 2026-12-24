// @tier unit
// #35 Agent Avatar Regression + Visual Picker + Commercial Master-Detail AgentsView:
// - Deterministic Notion-style SVG portrait derivation (empty avatar -> agent.id)
// - Consistent avatar across AgentsView list/detail, ChatStream, WorkbenchView header/@mention/cards, TodoDetailDrawer
// - Visual AvatarPicker + randomizer + SQLite save/restart persistence (zero backend changes)
// - Master-Detail AgentsView: 2-line summary clamp, no raw debug labels, no duplicate primary/fallback, 2-step delete confirm
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { openCoreDb } from '../src/core/db.mjs'
import { parseTokens } from './helpers/k49-palette-contrast.mjs'
import {
  CURATED_AVATAR_PRESETS,
  deriveAvatarSpec,
  formatAgentSummary,
  formatAuthModeLabel,
  formatCooldownDuration,
  formatEffortLabel,
  formatHarnessLabel,
  formatSandboxLabel,
  generateAvatarBatch,
  generateRandomAvatarSeed,
  isSafeRasterAvatarDataUrl,
  resolveAvatarSeed,
} from '../frontend/src/lib/agent-avatar.js'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(path.join(root, rel), 'utf8')

test('resolveAvatarSeed and deriveAvatarSpec deterministically generate Notion-style traits from agent.id when avatar is empty', () => {
  const agentEmpty = { id: 'agent-custom-42', name: '前端专家', role: 'builder', avatar: '' }
  const seedFromAgent = resolveAvatarSeed({ agent: agentEmpty })
  const seedWithEmptyPropDefaults = resolveAvatarSeed({ avatar: '', agent: agentEmpty, id: '', role: '', name: '' })
  const seedFromIdOnly = resolveAvatarSeed({ avatar: '', id: 'agent-custom-42', role: 'builder' })
  assert.equal(seedFromAgent, 'agent-custom-42')
  assert.equal(seedWithEmptyPropDefaults, 'agent-custom-42', 'empty string prop defaults must not shadow agent.id')
  assert.equal(seedFromAgent, seedFromIdOnly)

  const specA = deriveAvatarSpec(seedFromAgent)
  const specB = deriveAvatarSpec('agent-custom-42')
  assert.deepEqual(specA, specB, 'identical agent.id must yield identical deterministic SVG traits')

  const otherSpec = deriveAvatarSpec(resolveAvatarSeed({ id: 'agent-custom-99', avatar: '' }))
  assert.notDeepEqual(
    { bg: specA.bgIndex, hair: specA.hair, eyes: specA.eyes, mouth: specA.mouth, outfit: specA.outfit },
    { bg: otherSpec.bgIndex, hair: otherSpec.hair, eyes: otherSpec.eyes, mouth: otherSpec.mouth, outfit: otherSpec.outfit },
    'distinct agent IDs should produce distinct portraits',
  )

  // Explicit notion: / preset: prefixes strip cleanly
  assert.equal(resolveAvatarSeed({ avatar: 'notion:fern-studio', id: 'agent-x' }), 'fern-studio')
  assert.equal(resolveAvatarSeed({ avatar: 'preset:dev-terminal', id: 'agent-x' }), 'dev-terminal')

  // Built-in role seeds ('chief', 'builder', 'reviewer') produce 3 distinct curated silhouettes
  const chiefSpec = deriveAvatarSpec(resolveAvatarSeed({ agent: { id: 'agent-chief', avatar: 'chief', role: 'chief' } }))
  const builderSpec = deriveAvatarSpec(resolveAvatarSeed({ agent: { id: 'agent-builder', avatar: 'builder', role: 'builder' } }))
  const reviewerSpec = deriveAvatarSpec(resolveAvatarSeed({ agent: { id: 'agent-reviewer', avatar: 'reviewer', role: 'reviewer' } }))
  assert.equal(new Set([chiefSpec.bgIndex, builderSpec.bgIndex, reviewerSpec.bgIndex]).size, 3)
  assert.equal(new Set([chiefSpec.hair, builderSpec.hair, reviewerSpec.hair]).size, 3)
})

test('generateRandomAvatarSeed and generateAvatarBatch produce unique notion:* seeds safely without randomUUID', () => {
  const s1 = generateRandomAvatarSeed('builder')
  const s2 = generateRandomAvatarSeed('builder')
  assert.match(s1, /^notion:builder-[0-9a-z]+$/)
  assert.match(s2, /^notion:builder-[0-9a-z]+$/)
  assert.notEqual(s1, s2)

  const exclude = [...CURATED_AVATAR_PRESETS]
  const batch = generateAvatarBatch(12, exclude, 'u')
  assert.equal(batch.length, 12)
  assert.equal(new Set(batch).size, 12)
  for (const item of batch) {
    assert.ok(!exclude.includes(item), 'shuffled batch must not repeat excluded seeds')
    assert.match(item, /^notion:u-[0-9a-z]+$/)
  }

  // Safe raster data URL validation blocks SVG XSS payloads
  assert.equal(isSafeRasterAvatarDataUrl('data:image/png;base64,iVBORw0KGgo='), true)
  assert.equal(isSafeRasterAvatarDataUrl('data:image/webp;base64,UklGRh4='), true)
  assert.equal(isSafeRasterAvatarDataUrl('data:image/svg+xml;utf8,<svg onload=alert(1)>'), false)
  assert.equal(isSafeRasterAvatarDataUrl('javascript:alert(1)'), false)
  assert.equal(isSafeRasterAvatarDataUrl('notion:chief-orbit'), false)
})

test('human-readable agent label helpers eliminate raw debug prefixes and unknown noise', () => {
  assert.equal(formatHarnessLabel('hermes-acp'), 'Hermes')
  assert.equal(formatHarnessLabel('codex-acp'), 'Codex')
  assert.equal(formatHarnessLabel('claude-acp'), 'Claude Code')
  assert.equal(formatAuthModeLabel('native'), '本机登录态')
  assert.equal(formatAuthModeLabel('custom'), '自定义端点')
  assert.equal(formatSandboxLabel('workspace-write'), '工作区可写')
  assert.equal(formatSandboxLabel('read-only'), '只读审查')
  assert.equal(formatEffortLabel('high'), 'high')
  assert.equal(formatCooldownDuration(10080), '7 天')
  assert.equal(formatCooldownDuration(60), '1 小时')
  assert.equal(formatAgentSummary({ description: '负责前端交互与样式', roleLabel: '前端主程' }), '负责前端交互与样式')
  assert.match(formatAgentSummary({ description: '', roleLabel: '独立代码审查' }), /独立代码审查/)
})

test('avatar persists through existing SQLite saveAgent across DB reopen without backend changes', () => {
  const dir = makeTempRoot('ic-k35-avatar-')
  try {
    const db1 = openCoreDb({ dataDir: dir })
    const created = db1.saveAgent({
      name: '视觉测试主程',
      role: 'builder',
      roleLabel: '前端主程',
      avatar: 'notion:fern-studio',
      description: '负责设计系统与头像回归',
      harness: 'hermes-acp',
      authMode: 'native',
      sandbox: 'workspace-write',
    })
    assert.equal(created.avatar, 'notion:fern-studio')

    const updated = db1.saveAgent({
      ...created,
      avatar: 'notion:builder-deadbeef01',
    })
    assert.equal(updated.avatar, 'notion:builder-deadbeef01')
    db1.close()

    // Simulate process restart by reopening SQLite
    const db2 = openCoreDb({ dataDir: dir })
    const reloaded = db2.listAgents().find(a => a.id === created.id)
    assert.ok(reloaded, 'saved agent must survive DB reopen')
    assert.equal(reloaded.avatar, 'notion:builder-deadbeef01')
    db2.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('all 5 frontend surfaces wire AgentAvatar consistently and AgentsView enforces Master-Detail + commercial polish', () => {
  const avatarComp = read('frontend/src/components/AgentAvatar.jsx')
  const agentsView = read('frontend/src/components/AgentsView.jsx')
  const workbench = read('frontend/src/components/WorkbenchView.jsx')
  const chatStream = read('frontend/src/components/ChatStream.jsx')
  const drawer = read('frontend/src/components/TodoDetailDrawer.jsx')
  const tokensCss = read('frontend/src/styles/tokens.css')
  const appCss = read('frontend/src/styles/app.css')
  const rootPkg = JSON.parse(read('package.json'))
  const webPkg = JSON.parse(read('frontend/package.json'))

  // Zero new npm dependencies
  assert.equal(rootPkg.dependencies, undefined)
  assert.deepEqual(Object.keys(webPkg.dependencies).sort(), ['lucide-react', 'react', 'react-dom'])

  // Zero pure #FFFFFF / #000000 in tokens.css declarations (with exact exception for user-specified Tide dark text/ink #FFFFFF),
  // zero hardcoded color literals in app.css & AgentAvatar.jsx
  const tokensNoComments = tokensCss.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(tokensNoComments, /#(?:000000|000)\b/i)
  const TIDE_DARK_WHITE_ALLOW = new Set(['text-primary', 'text-heading', 'illust-ink'])
  for (const block of parseTokens(tokensCss).blocks) {
    const isTideDark = /data-palette="tide"/.test(block.selector) && /data-theme="dark"|\.dark/.test(block.selector)
    for (const [k, v] of Object.entries(block.decls)) {
      if (/#(?:ffffff|fff)\b/i.test(v)) {
        assert.ok(isTideDark && TIDE_DARK_WHITE_ALLOW.has(k), `unexpected pure white on ${block.selector} --${k}: ${v}`)
      }
    }
  }
  assert.doesNotMatch(appCss, /#[0-9a-fA-F]{3,8}\b/)
  assert.doesNotMatch(appCss, /\brgba?\s*\(/)
  assert.doesNotMatch(avatarComp, /#[0-9a-fA-F]{3,8}\b/)
  assert.doesNotMatch(avatarComp, /\brgba?\s*\(/)

  // Light and dark avatar tokens both defined in tokens.css
  for (let i = 0; i < 8; i += 1) {
    assert.equal(
      (tokensCss.match(new RegExp(`--avatar-bg-${i}:`, 'g')) || []).length,
      2,
      `--avatar-bg-${i} must be defined in both light and dark themes`,
    )
  }
  assert.equal((tokensCss.match(/--avatar-ring:/g) || []).length, 2)

  // Dark theme discs must separate from the ink/hair outline (>= 3:1), otherwise dark hair melts into the disc
  const lum = hex => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
  const darkBlock = tokensCss.slice(tokensCss.indexOf('Notion-Style Deterministic Agent Avatar Palette (Dark'))
  const darkInk = darkBlock.match(/--avatar-ink:\s*(#[0-9A-Fa-f]{6})/)[1]
  for (let i = 0; i < 8; i += 1) {
    const disc = darkBlock.match(new RegExp(`--avatar-bg-${i}:\\s*(#[0-9A-Fa-f]{6})`))[1]
    assert.ok(ratio(disc, darkInk) >= 3, `dark --avatar-bg-${i} ${disc} vs ink ${darkInk} = ${ratio(disc, darkInk).toFixed(2)}`)
  }

  // Picker pins the current (random / id-derived) avatar as a selected tile when it is not in the gallery
  assert.match(avatarComp, /data-testid="avatar-option-current"/)
  assert.match(avatarComp, /!currentInGallery &&/)

  // AgentsView: Master-Detail structure, AvatarPicker, role chips, copy ID, 2-step delete, persists avatar, zero raw debug noise
  assert.match(agentsView, /data-testid="agents-master-detail"/)
  assert.match(agentsView, /data-testid="agents-list-pane"/)
  assert.match(agentsView, /data-testid="agents-detail-pane"/)
  assert.match(agentsView, /<AvatarPicker\b/)
  assert.match(agentsView, /data-testid="role-preset-chips"/)
  assert.match(agentsView, /data-testid="btn-copy-agent-id"/)
  assert.match(agentsView, /data-testid="agent-delete-confirm-box"/)
  assert.match(agentsView, /data-testid="btn-confirm-delete-agent"/)
  assert.match(agentsView, /avatar:\s*String\(draft\.avatar \|\| ''\)\.trim\(\)/)
  assert.doesNotMatch(agentsView, /<Bot\b/, 'AgentsView must not fall back to generic Bot icon')
  assert.doesNotMatch(agentsView, /(?:harness|authMode|sandbox|effort):\s*\{|未知/, 'AgentsView must not expose raw debug keys or 未知 noise in UI')

  // Summary clamped to 2 lines in CSS
  assert.match(appCss, /\.ic-agent-list-summary\s*\{[^}]*-webkit-line-clamp:\s*2/)

  // Consistent avatar wiring across WorkbenchView, ChatStream, TodoDetailDrawer
  assert.match(workbench, /testId="chat-header-chief-avatar"/)
  assert.match(workbench, /testId=\{`mention-avatar-\$\{a\.id\}`\}/)
  // #41 moved the board cards into KanbanBoard.jsx; the avatar wiring is unchanged.
  assert.match(read('frontend/src/components/KanbanBoard.jsx'), /testId=\{`card-avatar-\$\{card\.id\}`\}/)
  // #66 History and the active stream each resolve their own sender, independently of the next selection.
  assert.match(workbench, /senderOf = meta => meta\?\.role === 'executor'[\s\S]*?meta\.agentId[\s\S]*?: chiefAgent/)
  assert.match(workbench, /sender=\{senderOf\(msg\.meta\)\}/)
  assert.match(workbench, /sender=\{activeSender\}/)
  assert.match(chatStream, /<AgentAvatar agent=\{sender\}[^>]+testId="live-run-avatar"/)
  assert.match(chatStream, /<AgentAvatar agent=\{sender\}[^>]+testId="assistant-msg-avatar"/)
  assert.doesNotMatch(workbench, /<Bot\b/)
  assert.match(chatStream, /testId="live-run-avatar"/)
  assert.match(chatStream, /testId="assistant-msg-avatar"/)
  assert.match(drawer, /testId="drawer-builder-avatar"/)
  assert.match(drawer, /testId="drawer-reviewer-avatar"/)
})

test('effort labels are native identifiers in both locales and preserve unknown names', () => {
  try {
    for (const locale of ['zh', 'en']) {
      writeLocale(locale)
      assert.equal(formatEffortLabel(''), 'default')
      for (const level of ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
        assert.equal(formatEffortLabel(level.toUpperCase()), level)
      }
      assert.equal(formatEffortLabel('customMode'), 'customMode')
    }
  } finally { writeLocale('zh') }
})
