// @tier unit
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  collectCardEvidence,
  hasOfferDrifted,
  summarizeHostFacts,
} from '../frontend/src/lib/card-deck.js'

const projectId = 'proj-00000000'
const image = (path, extra = {}) => ({ kind: 'repo_image', projectId, path, exists: true, ...extra })

test('#267-1 所有卡片类型统一收集 card.evidence 与 facts.evidence.images，并跨来源自动配对', () => {
  for (const kind of ['decision', 'plan', 'note', 'delivery']) {
    const result = collectCardEvidence({
      kind,
      projectId,
      evidence: [
        image('evidence/k267-ui/01-before-routing.png', { label: '旧路由' }),
        image('evidence/k267-ui/03-flow.png', { label: '路由流程图' }),
      ],
      facts: {
        evidence: {
          images: [
            image('evidence/k267-ui/02-after-routing.png', { label: '新路由' }),
            image('evidence/k267-ui/03-flow.png', { label: '重复流程图' }),
          ],
        },
      },
    })
    assert.equal(result.comparisons.length, 1, kind)
    assert.match(result.comparisons[0].before.src, /01-before-routing\.png/, kind)
    assert.match(result.comparisons[0].after.src, /02-after-routing\.png/, kind)
    assert.equal(result.standaloneImages.length, 1, kind)
    assert.equal(result.standaloneImages[0].label, '路由流程图', kind)
  }
})

test('#267-2 显式 before_after 优先，重复图片不进入散图，未配对 before/after 保持独立展示', () => {
  const result = collectCardEvidence({
    kind: 'plan',
    projectId,
    evidence: [{
      kind: 'before_after',
      label: '显式对照',
      before: image('evidence/k267-ui/explicit-before.png'),
      after: image('evidence/k267-ui/explicit-after.png'),
    }],
    facts: {
      evidence: {
        images: [
          image('evidence/k267-ui/explicit-after.png'),
          image('evidence/k267-ui/unpaired-before.png'),
          image('evidence/k267-ui/unpaired-after.png'),
          image('evidence/k267-ui/other-after.png'),
        ],
      },
    },
  })
  assert.equal(result.comparisons.length, 2)
  assert.equal(result.comparisons[0].label, '显式对照')
  assert.deepEqual(result.standaloneImages.map(img => img.path), ['evidence/k267-ui/other-after.png'])
})

test('#267-3 summarizeHostFacts 透传项目 UI 确认策略，缺失时保持 false', () => {
  const card = { facts: { deliveryState: { requireUiConfirm: true } } }
  assert.equal(summarizeHostFacts(card).deliveryState.requireUiConfirm, true)
  assert.equal(summarizeHostFacts({ facts: { deliveryState: {} } }).deliveryState.requireUiConfirm, false)
})

test('#267-4 snapshotOfferId 事实漂移仅对 delivery/note 生效，offer 轮换仍适用所有卡片', () => {
  const live = { snapshotOfferId: 'ofr-live', diff: { headSha: 'bbbb2222' } }
  for (const kind of ['decision', 'plan']) {
    const mounted = {
      id: `card-${kind}`,
      kind,
      offerId: 'ofr-card-1',
      facts: { snapshotOfferId: 'ofr-mounted', diff: { headSha: 'aaaa1111' } },
    }
    assert.equal(hasOfferDrifted(mounted, mounted, live).drifted, false, kind)
    assert.equal(hasOfferDrifted(mounted, { ...mounted, offerId: 'ofr-card-2' }, live).reason, 'offer_rotated', kind)
  }
  for (const kind of ['delivery', 'note']) {
    const mounted = {
      id: `card-${kind}`,
      kind,
      offerId: 'ofr-card-1',
      facts: { snapshotOfferId: 'ofr-mounted', diff: { headSha: 'aaaa1111' } },
    }
    assert.equal(hasOfferDrifted(mounted, mounted, live).reason, 'facts_drifted', kind)
  }
})
