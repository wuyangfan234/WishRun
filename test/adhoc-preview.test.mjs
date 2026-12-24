// @tier render @area files projects todos
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { promisify } from 'node:util'
import { existsSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const binary = findChromium()
const rootPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIEAAAMAAV3LfAxAAAAAElFTkSuQmCC', 'base64')
const cardPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGICAAANAAY5vyihAAAAAElFTkSuQmCC', 'base64')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const markdown = label => `[查看${label}](./报告.md)\n\n![${label}](./图片.png)\n\n请核验目录内的报告和配图。`

// Read actual files in each session's cwd. Only session-runtime produces the run events and transcript.
async function prepareDelivery(root, beforeBuildFinish) {
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'ws')
  const listeners = new Set()
  const sessions = new Map()
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession(input) { sessions.set(input.sessionId, input) },
    async prompt(sessionId) {
      const { cwd, sessionRole } = sessions.get(sessionId)
      const { stdout } = await promisify(execFile)(process.execPath, ['-e', "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))", sessionRole + '.md'], { cwd })
      for (const receive of listeners) receive({ sessionId, type: 'text.delta', text: stdout })
      if (sessionRole === 'builder') beforeBuildFinish?.(cwd)
    },
  }
  const adapters = new Map([['codex', adapter], ['claude', adapter]])
  const log = { info() {}, warn() {}, error() {} }
  const runtime = createSessionRuntime({
    dataDir, adapters, log,
    emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
  })
  const core = createCoreEngine({ dataDir, workspaceDir, adapters, runtime, log })
  try {
    await core.startupRecovery
    const { db, orchestrator } = core
    db.updateSettings({ onboardingCompleted: true })
    const project = db.createProject({ name: '工作台', autoDispatch: false })
    db.createTopic({ title: '验收', projectId: project.id, autopilot: false })
    const card = db.createTodo({
      projectId: db.getAdhocProject().id, title: '交付', agentId: 'agent-builder', kind: 'content',
    })
    const dir = card.deliverable.workspaceDir
    writeFileSync(join(workspaceDir, '报告.md'), '根目录版本')
    writeFileSync(join(workspaceDir, '图片.png'), rootPng)
    writeFileSync(join(dir, '报告.md'), '本卡版本')
    writeFileSync(join(dir, '图片.png'), cardPng)
    const saved = await core.tools.get('save_document').execute({
      todo_id: card.id, title: '关联文档', content: markdown('文档'),
    })
    assert.ok(saved.ok, saved.error)
    writeFileSync(join(dir, 'builder.md'), markdown('交付') + '\n\n' + saved.data.reference)
    writeFileSync(join(dir, 'reviewer.md'), markdown('审查') + '\n\nVERDICT: CHANGES_REQUESTED')
    const input = { todoId: card.id }
    await orchestrator.startBuild(input)
    await waitFor(() => db.getTodo(card.id).phase !== 'building', '文本交付')
    const built = db.getTodo(card.id)
    if (beforeBuildFinish) return { todo: built }
    assert.equal(built.phase, 'review', built.lastError)
    await orchestrator.runIndependentReview({ ...input, reviewerAgentId: 'agent-reviewer' })
    await waitFor(() => db.getTodo(card.id).phase !== 'reviewing', '审查摘要')
    const todo = db.getTodo(card.id)
    assert.equal(runtime.getSession(todo.reviewSessionId).cwd, dir)
    assert.equal(todo.deliverable.workspaceDir, dir)
    const docId = saved.data.id
    const { document } = await core.dispatchRpc('get-document', { id: docId })
    const { documents } = await core.dispatchRpc('list-documents', { includeContent: true })
    return { todo, document, listed: documents.find(d => d.id === docId) }
  } finally {
    await core.dispose()
    runtime.close()
  }
}

test('临时卡构建收尾时卡号目录已移走，标为失败且不补建', async t => {
  const root = realpathSync(makeTempRoot('ic-adhoc-moved-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { todo } = await prepareDelivery(root, cwd => renameSync(cwd, join(root, 'moved')))
  assert.equal(todo.phase, 'failed')
  assert.match(todo.lastError, /临时任务目录不可用/)
  assert.equal(existsSync(todo.deliverable.workspaceDir), false)
  assert.ok(existsSync(join(root, 'moved', '报告.md')))
})

test('临时卡真实交付、审查摘要、运行文本与关联文档物化同一张本卡图片', async t => {
  const root = realpathSync(makeTempRoot('ic-adhoc-delivery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { todo, document, listed } = await prepareDelivery(root)
  const db = openCoreDb({ dataDir: join(root, 'data') })
  try {
    const check = (name, content) => {
      const id = content?.match(/\/api\/attachments\/([\w-]+)/)?.[1]
      assert.ok(id, name + ' 缺少图片附件')
      assert.equal(db.getAttachment(id).sha256, sha(cardPng), name)
      assert.match(content, /\.\/报告\.md/)
    }
    check('交付', todo.deliverable.text)
    check('审查', todo.review.summary)
    for (const src of ['build', 'review']) {
      const rows = todo.buildChat.filter(r => (r.src || 'build') === src)
      check(src + ' 文本流', rows.find(r => r.type === 'text')?.text)
      check(src + ' 最终回复', rows.find(r => r.role === 'assistant')?.text)
    }
    check('关联文档', document.content)
    assert.equal(document.baseDir, todo.deliverable.workspaceDir)
    assert.equal(listed.baseDir, document.baseDir)
  } finally { db.close() }
})

test('编辑已有文档沿用关联卡目录，普通项目忽略交付对象中的目录字段', async t => {
  const root = realpathSync(makeTempRoot('ic-adhoc-doc-'))
  const workspaceDir = join(root, 'ws')
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir })
  t.after(async () => {
    await core.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  await core.startupRecovery
  const { db } = core
  const adhoc = db.createTodo({ projectId: db.getAdhocProject().id, title: '临时', agentId: 'agent-builder' })
  const ordinary = db.createTodo({ projectId: db.createProject({ name: '普通', repoPath: workspaceDir }).id, title: '普通' })
  db.updateTodo(ordinary.id, { deliverable: { workspaceDir: adhoc.deliverable.workspaceDir } })
  writeFileSync(join(workspaceDir, '图片.png'), rootPng)
  writeFileSync(join(adhoc.deliverable.workspaceDir, '图片.png'), cardPng)
  for (const [todo, expected] of [[adhoc, cardPng], [ordinary, rootPng]]) {
    const doc = db.saveDocument({ title: todo.title, projectId: todo.projectId, todoId: todo.id })
    const saved = await core.tools.get('save_document').execute({
      document_id: doc.id, title: doc.title, content: markdown('更新'),
    })
    assert.ok(saved.ok, saved.error)
    const fromMcp = db.getDocument(doc.id)
    const { document } = await core.dispatchRpc('save-document', { id: doc.id, content: markdown('编辑') })
    for (const { content } of [fromMcp, document]) {
      const id = content.match(/\/api\/attachments\/([\w-]+)/)?.[1]
      assert.equal(db.getAttachment(id)?.sha256, sha(expected))
    }
    assert.equal(document.baseDir || '', todo === adhoc ? adhoc.deliverable.workspaceDir : '')
  }
})

renderTest('临时卡详情点击交付相对链接，预览卡号目录中的同名文件', {
  skip: !binary && '未找到 Chromium 或 Chrome',
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = realpathSync(makeTempRoot('ic-adhoc-preview-'))
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const { todo } = await prepareDelivery(root)
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    await page.send('Page.navigate', { url: kernel.base + '/?todo=' + todo.id })
    const click = async selector => {
      const el = `document.querySelector('${selector}')`
      await waitFor(() => page.evaluate('!!' + el), selector)
      await page.evaluate(el + '.click()')
    }
    const check = async (label, area = '') => {
      const link = `[...document.querySelectorAll('${area} [data-testid=md-file-link]')].find(el => el.innerText.includes('查看${label}'))`
      await waitFor(() => page.evaluate('!!' + link), label)
      const src = await page.evaluate(`document.querySelector('${area} img[alt="${label}"]').src`)
      const image = await fetchBounded(src)
      assert.equal(sha(Buffer.from(await image.arrayBuffer())), sha(cardPng), label)
      await page.evaluate(link + '.click()')
      const preview = 'document.querySelector("[data-testid=file-preview-markdown]")'
      await waitFor(() => page.evaluate('!!' + preview), 'Markdown 预览')
      assert.equal(await page.evaluate(preview + '.innerText.trim()'), '本卡版本', label)
      await click('[data-testid=btn-file-preview-close]')
      await waitFor(() => page.evaluate('!' + preview), '关闭预览')
    }
    await check('交付')
    await check('审查')
    await click('[data-testid=doc-ref-card]')
    await check('文档', '[data-testid=doc-ref-drawer]')
    await click('[data-testid=doc-ref-drawer] button[aria-label]')
    await click('[data-testid=drawer-tab-run]')
    await waitFor(() => page.evaluate('document.querySelectorAll(".ic-runlog-more").length >= 2'), '运行记录')
    await page.evaluate('document.querySelectorAll(".ic-runlog-more").forEach(el => el.click())')
    for (const label of ['交付', '审查']) await check(label, '[data-testid=runlog-panel]')
    await click('[data-testid=btn-runlog-transcript]')
    await check('审查', '.ic-runlog-msg-card.is-assistant')
    await click('[data-testid=runlog-transcript] .ic-tab-btn:first-child')
    await check('交付', '.ic-runlog-msg-card.is-assistant')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
