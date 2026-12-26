// @tier integration @area knowledge
// #438 文档索引去冗余：每行只写一次文档 ID，摘要跳过标题复述与交付报告模板，默认预算收窄。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  buildDocumentDeltaNotice, buildDocumentIndex, computeDocumentDelta, DOC_INDEX_BUDGET_DEFAULTS, DOC_INDEX_HEADING,
  DOC_INDEX_SUMMARY_CHARS, summarizeDocumentContent,
} from '../src/core/document-index.mjs'
import { extractDocumentRefs } from '../src/shared/reply-length.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const SHA = 'e6678811b499d1b141d3827e7ee466b2edde1101'
const TITLE = '#31 修复唤醒静默丢失（交付报告）'
const FIVE = [
  '## 一、收口五项（按内核真实记录填写）',
  `1. **结果**：\`mergeCommitSha\` = \`${SHA}\`；收口时间（\`timeline\` 事件换算，北京时间）= **2026-12-26 02:38:06**。`,
  `2. **审查裁决**：\`review.verdict\` = **APPROVED**（\`reviewSha\` = \`${SHA}\`）。`,
  '3. **合入方式**：**审查通过合入**（项目 `autoMergeAfterReview` 开启，审查通过后自动合入）。',
  '4. **测试门禁 rc**：`testGate.exitCode = 0`（失败 0，跳过 6）。',
  '5. **交付正文摘要（`deliverable.text` 原文前 2000 字内）**：无记录。',
].join('\n')
const REPORT = `# #31 交付报告：唤醒静默丢失修复\n\n${FIVE}\n`
const summary = (title, content, max = DOC_INDEX_SUMMARY_CHARS) => summarizeDocumentContent(content, max, undefined, title)
const row = (i, extra = {}) => ({
  id: 'doc-' + String(i).padStart(8, '0'), projectId: 'proj-a', topicId: '', todoId: '', kind: 'report',
  title: `#${i} 索引去冗余与预算收窄的典型长标题（调研报告）`, content: `第 ${i} 篇的结论。` + '补充说明。'.repeat(60), updatedAt: 1000 - i, ...extra,
})
const entries = text => text.split('\n').filter(line => line.startsWith('- ['))

test('#438 每行只写一次文档 ID 且仍是可点链接，表头给一次 URL 格式，增量行同样不重复', () => {
  const docs = [row(1), row(2, { title: '带[方括号]的标题' })]
  const { text } = buildDocumentIndex(docs, { projectId: 'proj-a', env: {} })
  assert.equal(text.split('/api/documents/<ID>').length, 2)
  assert.ok(DOC_INDEX_HEADING.includes('get_document(ID)'))
  const lines = entries(text)
  assert.equal(lines.length, 2)
  for (const [i, line] of lines.entries()) {
    assert.deepEqual(extractDocumentRefs(line), [docs[i].id])
    assert.equal(line.split(docs[i].id).length, 2, line)
  }

  const delta = computeDocumentDelta({ previousKnown: { [docs[0].id]: 'old', 'doc-gone': 'old' }, injected: docs })
  const changes = buildDocumentDeltaNotice({ delta, fullDocuments: [...docs, row(3), row(4)], env: {} })
  for (const [sign, doc] of [['~', docs[0]], ['+', docs[1]]]) {
    const line = changes.split('\n').find(l => l.startsWith(`${sign} [report] ${doc.id} | `))
    assert.equal(line?.split(doc.id).length, 2, changes)
  }
  assert.match(changes, /^- doc-gone \(已删除\)$/m)
  assert.doesNotMatch(changes, /\/api\/documents\/doc-/)
})

test('#438 摘要跳过与标题重复的开头，保留标题之外的信息', () => {
  const same = [
    ['缓存试验记录', '# 缓存试验记录\n\n命中率九成。', '命中率九成。'],
    ['缓存试验记录', '缓存试验记录\n命中率九成。', '命中率九成。'],
    ['#33 审计 B：提示词冗余与重复注入（调研报告）', '# #33 提示词冗余与重复注入（调研报告）\n\n基线已核对。', '基线已核对。'],
    ['缓存试验', '# 缓存试验：命中率九成\n细节', '命中率九成 细节'],
    ['缓存试验记录', '# 缓存试验记录', ''],
    // Not an echo: another phrase, an unrelated heading, or prose that merely starts with the same words.
    ['缓存命中率试验第二轮', '# 缓存命中率试验第二轮失败\n细节', '缓存命中率试验第二轮失败 细节'],
    ['笔记', '# 数据库迁移方案\n先停写。', '数据库迁移方案 先停写。'],
    ['归档窗口', '归档窗口改为十四天。', '归档窗口改为十四天。'],
    ['归档窗口与时区调整', '归档窗口与时区不变', '归档窗口与时区不变'],
  ]
  for (const [title, content, expected] of same) assert.equal(summary(title, content), expected, content)
})

test('#438 交付报告给出实质内容或合入结果，不贴模板标题和完整 SHA', () => {
  assert.equal(summary(TITLE, REPORT), '合入方式：审查通过合入')
  assert.equal(summary(TITLE, `${REPORT}\n## 二、交付内容\n- 建卡时校验话题是否存在。`), '建卡时校验话题是否存在。')
  assert.equal(summary(TITLE, `# ${TITLE}\n\n> 本文由总管更新（保留原链接）\n\n${FIVE}`), '合入方式：审查通过合入')
  assert.equal(summary('收口记录', FIVE), '合入方式：审查通过合入', 'recognized by its first section as well')
  assert.equal(summary(TITLE, `# ${TITLE}\n\n## 结论摘要\n- **前置核对**：通过，\`main\` 位于 \`${SHA}\`。`), '前置核对：通过，main 位于 e6678811。')
  assert.equal(summary(TITLE, `# ${TITLE}\n\n## 收口事实\n\n| 项 | 记录 |\n|---|---|\n| 结果 | 无 Git 合入 |\n| 合入方式 | 总管验收后收口 |`), '合入方式：总管验收后收口')
  assert.equal(summary(TITLE, `# ${TITLE}\n\n## 一、收口五项\n1. **结果（合入提交 SHA 与收口时间）**\n   - 合入提交 SHA：\`${SHA}\`\n   - 附注：已清理\n2. **审查裁决**：APPROVED（一轮）`), '审查裁决：APPROVED')
  // Nothing but quotes: fall back to the first lines that are neither blank nor headings.
  assert.equal(summary(TITLE, `# ${TITLE}\n\n## 说明\n\n> 原文见任务卡。`), '原文见任务卡。')
  assert.ok(summary(TITLE, `# ${TITLE}\n\n${'实际改动。'.repeat(80)}`).length <= DOC_INDEX_SUMMARY_CHARS)
})

test('#438 取样窗口切在模板任何位置，都不会把半截字段名或半截字段值当成摘要', () => {
  // Blank lines after the heading move every position of the closing rows to the end of the 600-character window.
  const seen = new Set()
  const body = REPORT.indexOf('\n')
  assert.ok(REPORT.length <= 600)
  for (let end = REPORT.indexOf('2. **审查裁决'); end <= REPORT.length; end++) {
    const content = REPORT.slice(0, body) + '\n'.repeat(600 - end) + REPORT.slice(body) + '后文'.repeat(400)
    assert.equal(content.slice(0, 600).trimEnd(), (REPORT.slice(0, body) + '\n'.repeat(600 - end) + REPORT.slice(body, end)).trimEnd())
    seen.add(summary(TITLE, content))
  }
  const allowed = /^(?:1\. 结果：mergeCommitSha = e6678811；.*|审查裁决：review\.verdict = APPROVED|合入方式：审查通过合入)$/
  for (const text of seen) assert.match(text, allowed)
  assert.ok(seen.has('合入方式：审查通过合入') && seen.has('审查裁决：review.verdict = APPROVED'))
})

test('#438 默认预算收窄后总字数真正下降，相关性顺序、硬上限与显式预算不变', () => {
  assert.deepEqual(DOC_INDEX_BUDGET_DEFAULTS, { maxItems: 14, maxChars: 2000 })
  const docs = Array.from({ length: 40 }, (_, i) => row(i + 1))
  // The oldest documents belong to this card and topic. They still lead the index.
  docs[39].todoId = 'td-1'
  docs[38].topicId = 'tp-1'
  const scope = { projectId: 'proj-a', topicId: 'tp-1', todoId: 'td-1' }
  const narrow = buildDocumentIndex(docs, { ...scope, env: {} })
  assert.ok(narrow.text.length <= 2000 && narrow.stats.injected <= 14)
  assert.deepEqual(narrow.stats.injectedIds.slice(0, 3), [docs[39].id, docs[38].id, docs[0].id])
  assert.match(narrow.text, new RegExp(`另有 ${40 - narrow.stats.injected} 篇文档因预算未注入`))

  const wide = { maxItems: 20, maxChars: 3000 }
  const explicit = buildDocumentIndex(docs, { ...scope, budget: wide, env: {} })
  assert.deepEqual(explicit.stats.budget, wide)
  assert.ok(explicit.text.length > 2000 && explicit.text.length <= 3000)
  assert.deepEqual(explicit.stats.injectedIds.slice(0, narrow.stats.injected), narrow.stats.injectedIds)
  const fromEnv = buildDocumentIndex(docs, {
    ...scope, env: { INFINITE_CODE_DOC_INDEX_MAX_ITEMS: '20', INFINITE_CODE_DOC_INDEX_MAX_CHARS: '3000' },
  })
  assert.equal(fromEnv.text, explicit.text)
  const short = docs.map(d => ({ ...d, title: '短', content: '' }))
  assert.equal(buildDocumentIndex(short, { ...scope, env: {} }).stats.injected, 14)
})

test('#438 数据库预览与全文生成的索引一致，精确 ID 与关键词检索仍命中并保留原文片段', async t => {
  const { root, defer } = tempDir(t, 'ic-k438-index-')
  const core = createCoreEngine({ dataDir: root, workspaceDir: root, startupRecovery: false, drainOnStartup: false })
  defer(() => core.dispose())
  const { db } = core
  const projectId = db.createProject({ name: 'atlas' }).id
  const saved = Array.from({ length: 20 }, (_, i) => db.saveDocument({
    id: 'doc-item' + i, projectId, kind: 'report', title: TITLE, content: REPORT + '\n## 二、交付内容\n' + `改动 marker_${i}。`.repeat(90),
  }))
  const scope = { projectId, env: {} }
  const index = db.selectDocumentIndex(scope)
  assert.equal(index.text, buildDocumentIndex(saved, scope).text)
  assert.ok(index.stats.omitted > 0)
  const hidden = index.stats.omittedIds[0]
  const marker = 'marker_' + hidden.slice('doc-item'.length)
  for (const query of [hidden, marker]) assert.equal(db.listDocumentsPage({ query }).documents[0].id, hidden, query)
  // Search excerpts must show the words that matched, even inside the closing template.
  const [hit] = db.listDocumentsPage({ query: '收口五项', ranking: 'literal', matchKind: true }).documents
  assert.match(hit.snippet, /收口五项/)
})
