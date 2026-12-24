// @tier integration @area settings
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { LOCALE_KEY, localeTag, readLocale, writeLocale, useI18n, t, tZh } from '../frontend/src/lib/i18n/index.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { cardErrorText, doctorText, gateSummary, scheduleDetail, kernelText, quotaName, reviewQuestion, roleName } from '../frontend/src/lib/i18n/kernel.js'
import { defaultRoleLabel, ROLE_LABELS, ROLE_PRESETS } from '../frontend/src/lib/agent-avatar.js'
import { capabilityLabel } from '../frontend/src/lib/harness-matrix.js'
import { briefRows } from '../frontend/src/lib/topic-brief.js'
import { PHASE_META, KANBAN_COLUMNS } from '../frontend/src/lib/api.js'
import { STAGE_FILTER_OPTIONS, laneEmptyText } from '../frontend/src/lib/board-view.js'
import { SETTINGS_TABS } from '../frontend/src/lib/settings-view.js'
import { buildComposedPrompt } from '../frontend/src/lib/composer-draft.js'
import { isAutomatedWakeMessage } from '../frontend/src/lib/workbench-ui.js'
import { usageBucketLabel, usageWeekday } from '../frontend/src/lib/usage-labels.js'
import { summarizeQuotaProvider } from '../frontend/src/lib/quota-strip.js'
import { describeQuotaProvider } from '../frontend/src/lib/quota-view.js'
import { GH_LOGIN_COMMAND, listGithubRepos } from '../src/core/github-cli.mjs'
import { parseCodexUsagePayload, summarizeLocalTokenUsage } from '../src/core/quota-engine.mjs'

function localStore(value) {
  const data = new Map([['infinite-code:locale', value]])
  return { getItem: key => data.get(key), setItem: (key, v) => data.set(key, v) }
}

test('默认中文，无 Provider 的组件也使用中文', () => {
  const require = createRequire(new URL('../frontend/package.json', import.meta.url))
  const { createElement } = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  function Label() {
    const { locale, t } = useI18n()
    return createElement('span', { lang: locale }, t('nav.settings'))
  }
  assert.equal(renderToStaticMarkup(createElement(Label)), '<span lang="zh">设置</span>')
  assert.equal(readLocale(localStore()), 'zh')
  assert.equal(localeTag(), 'zh-CN')
  assert.equal(t('board.scope.all'), '全部项目')
})

test('非法语言与存储读写异常都回落中文', () => {
  for (const invalid of [null, '', 'EN', 'en-US', 'de', '__proto__', 1]) {
    assert.equal(readLocale(localStore(invalid)), 'zh')
    assert.equal(writeLocale(invalid, localStore()), 'zh')
  }
  const blocked = { getItem() { throw Error('blocked') }, setItem() { throw Error('quota') } }
  assert.equal(readLocale(blocked), 'zh')
  assert.equal(writeLocale('en', blocked), 'zh')
  assert.equal(t('nav.settings'), '设置')
})

test('切换时持久化并更新已导入的导航、筛选、列头和状态，不改任务正文与协议', () => {
  const store = localStore()
  const cards = [{ id: 'c01', number: 12, title: '原文 {name}' }]
  const prompt = buildComposedPrompt('', cards)
  try {
    assert.equal(writeLocale('en', store), 'en')
    assert.equal(store.getItem(LOCALE_KEY), 'en')
    assert.equal(readLocale(store), 'en')
    assert.equal(localeTag(), 'en')
    assert.equal(t('nav.settings'), 'Settings')
    assert.equal(SETTINGS_TABS[0].label, 'General')
    assert.equal(STAGE_FILTER_OPTIONS[0].label, 'All stages')
    assert.equal(PHASE_META.building.label, 'Building')
    assert.equal(KANBAN_COLUMNS[1].title, 'In progress')
    assert.equal(laneEmptyText('todo'), 'No tasks waiting')
    assert.equal(buildComposedPrompt('', cards), prompt)
    assert.equal(isAutomatedWakeMessage({ role: 'user', content: '[infinite-code 自动唤醒 | gate_failed]\n任务 #1 (test)' }), true)
    assert.equal(kernelText('用户名或密码错误'), 'Incorrect username or password')
    assert.equal(kernelText('日志原文 /tmp/项目'), '日志原文 /tmp/项目')
    // #130: both compaction-timeout texts the kernel writes (k56) are recognised; the templates follow the kernel text.
    assert.equal(kernelText('压缩超时：引擎在 compactMs=300000 ms 内没有完成（耗时 300012 ms），未更新上下文用量，请稍后重试'),
      'Compaction exceeded compactMs=300000 ms (300012 ms elapsed). Context usage was not updated; try again later.')
    assert.equal(kernelText('压缩超时：引擎在 compactMs=300 ms 内没有完成（耗时 305 ms），该回合已转为未确认停止；请先在话题中「确认已停止」，确认前不会再压缩或发送'),
      'Compaction exceeded compactMs=300 ms (305 ms elapsed). The turn is now an unconfirmed stop: confirm it stopped in the topic first. Nothing is compacted or sent until then.')
    assert.equal(quotaName({ id: 'qp-kimi', provider: 'kimi', label: '自定义额度' }), '自定义额度')
    assert.equal(roleName({ id: 'agent-builder', roleLabel: '自定义岗位' }), '自定义岗位')
  } finally {
    writeLocale('zh', store)
  }
  assert.equal(store.getItem(LOCALE_KEY), 'zh')
  assert.equal(PHASE_META.building.label, '构建中')
})

test('能力、卡片单位、项目归属与简报目标使用各自的文案', () => {
  const store = localStore()
  const goal = () => briefRows({ goal: '原文' })[0].label
  assert.equal(capabilityLabel(true).text, '支持')
  assert.equal(t('settings.cardUnit'), '张')
  assert.equal(t('board.viewAllCards', { count: 7 }), '看全部 7 张')
  assert.equal(t('board.showAllCards', { count: 7 }), '显示全部 7 张')
  assert.equal(goal(), '目标')
  assert.equal(t('locale.label'), '语言 / Language')
  try {
    writeLocale('en', store)
    assert.equal(capabilityLabel(true).text, 'Supported')
    assert.equal(t('workbench.use'), 'Use')
    assert.equal(t('settings.cardUnit'), 'cards')
    assert.equal(t('board.viewAllCards', { count: 7 }), 'View all 7 cards')
    assert.equal(t('board.showAllCards', { count: 7 }), 'Show all 7 cards')
    assert.equal(t('diagnostics.total'), 'total')
    assert.equal(t('sidebar.assignTo', { label: 'Atlas' }), 'Project Atlas')
    assert.equal(t('sidebar.assignToProject'), 'Assign to project')
    assert.equal(t('topicBrief.goal'), 'Goal')
    assert.equal(goal(), 'Goal')
    assert.equal(t('schedules.target'), 'Target')
    assert.equal(t('locale.label'), 'Language / 语言')
  } finally {
    writeLocale('zh', store)
  }
})

test('英文岗位快选和留空默认值跟随语言，种子岗位按身份翻译，自定义岗位保留原文', () => {
  const store = localStore()
  const stableIds = ROLE_PRESETS.map(preset => preset.value)
  assert.equal(ROLE_PRESETS[1].label, '前端主程')
  assert.equal(defaultRoleLabel('builder'), '开发主程')
  try {
    writeLocale('en', store)
    assert.equal(roleName(null), '')
    assert.equal(roleName(undefined), '')
    assert.equal(roleName({ id: 'agent-chief', roleLabel: '工作台总管' }), 'Workspace lead')
    assert.equal(roleName({ id: 'agent-builder', roleLabel: '全栈开发主程' }), 'Full-stack developer')
    assert.equal(roleName({ id: 'agent-reviewer', roleLabel: '独立代码审查' }), 'Independent code review')
    assert.equal(roleName({ id: 'custom', roleLabel: '全栈开发主程' }), '全栈开发主程')
    assert.equal(roleName({ roleLabel: '设计师' }), '设计师')
    assert.deepEqual(ROLE_PRESETS.map(preset => preset.value), stableIds)
    assert.equal(ROLE_PRESETS[1].label, 'Frontend lead')
    for (const preset of ROLE_PRESETS) assert.match(preset.label, /^[A-Za-z -]+$/)
    for (const [role, label] of Object.entries(ROLE_LABELS)) {
      assert.match(label, /^[A-Za-z -]+$/)
      assert.equal(defaultRoleLabel(role), label)
    }
    assert.equal(defaultRoleLabel('builder'), 'Developer')
  } finally {
    writeLocale('zh', store)
  }
})

test('界面引用正确的卡片文案，岗位快选写入本地化标签并保留稳定的测试标识', () => {
  const source = name => readFileSync(new URL(`../frontend/src/components/${name}.jsx`, import.meta.url), 'utf8')
  const board = source('KanbanBoard')
  assert.match(board, /translate\('board\.viewAllCards', \{ count: olderCount \}\)/)
  assert.match(board, /translate\('board\.showAllCards', \{ count: olderCount \}\)/)
  assert.match(source('SettingsView'), /unit=\{translate\('settings\.cardUnit'\)\}[^>]*testId="input-max-concurrent-builds"/)
  const editor = source('AgentsView')
  assert.match(editor, /roleLabel:\s*preset\.label\b/)
  assert.match(editor, /roleLabel:\s*draft\.roleLabel\.trim\(\) \|\| defaultRoleLabel\(draft\.role\)/)
  assert.ok(editor.includes('data-testid={`role-chip-${preset.value}`}'))
})

test('词典键集合双向等价，所有模板参数一致且文案非空', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  const params = text => (text.match(/\{\w+\}/g) || []).sort()
  for (const [key, value] of Object.entries(zh)) {
    assert.match(key, /^\w+(?:\.\w+)+$/)
    assert.ok(value.trim() && en[key].trim(), key)
    assert.deepEqual(params(value), params(en[key]), key)
    // Only the bilingual selector includes its counterpart. Pin both halves exactly.
    if (key === 'locale.label') {
      assert.equal(en[key], 'Language / 语言')
      continue
    }
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, key)
  }
})

test('只替换自有命名参数，参数保留原文，不执行表达式或递归插值', () => {
  const topic = '原文 {project} $& <b>'
  assert.equal(t('topic.assigned', { topic, project: 'Atlas' }), '已将话题「原文 {project} $& <b>」归属到项目「Atlas」')
  assert.equal(t('stream.status', Object.create({ status: 'inherited' })), '实时流：{status}')
  assert.equal(t('stream.status', { status: 0 }), '实时流：0')
  zh['test.syntax'] = '{name} {name} {a.b} {{name}} {name + 1}'
  try {
    assert.equal(t('test.syntax', { name: 'Li' }), 'Li Li {a.b} {{name}} {name + 1}')
  } finally {
    delete zh['test.syntax']
  }
})

test('缺少英文回退中文，两边都缺少返回键名，每个键仅警告一次', ctx => {
  const store = localStore()
  const warn = ctx.mock.method(console, 'warn', () => {})
  zh['test.onlyChinese'] = '你好，{name}'
  try {
    writeLocale('en', store)
    for (let i = 0; i < 2; ++i) {
      assert.equal(t('test.onlyChinese', { name: 'Li' }), '你好，Li')
      assert.equal(t('test.absent'), 'test.absent')
      assert.equal(t('constructor'), 'constructor')
    }
    assert.equal(warn.mock.callCount(), 3)
  } finally {
    writeLocale('zh', store)
    delete zh['test.onlyChinese']
  }
})

test('前端中文集中在 zh.js，注释之外不保留硬编码中文', async () => {
  const { scanFrontend } = await import('./helpers/i18n-scan.mjs')
  const { violations, results } = await scanFrontend()
  assert.ok(results.some(row => row.file === 'App.jsx'))
  assert.ok(results.some(row => row.file === 'styles/app.css'))
  assert.deepEqual(violations, [])
})

test('跨模块词条只允许已说明用途的模块集合，新增引用必须重新审查', async () => {
  const { auditKeys, sharedKeys, unapprovedSharing } = await import('../scripts/audit-i18n-shared-keys.mjs')
  const { allowedSharedKeys } = await import('./helpers/i18n-shared-allowlist.mjs')
  const rows = await auditKeys()
  assert.deepEqual(unapprovedSharing(rows, allowedSharedKeys), [])
  const shared = sharedKeys(rows)
  assert.deepEqual(shared.map(r => r.key).sort(), Object.keys(allowedSharedKeys).sort())
  for (const { key, modules } of shared) {
    assert.deepEqual(modules, allowedSharedKeys[key].map(path => 'frontend/src/' + path), key)
  }
})

test('共享审计识别 getter、tZh 与跨行调用，拦截新共享和白名单扩张，忽略注释', async () => {
  const { auditKeys, unapprovedSharing } = await import('../scripts/audit-i18n-shared-keys.mjs')
  const { allowedSharedKeys } = await import('./helpers/i18n-shared-allowlist.mjs')
  const rows = await auditKeys([
    { file: 'frontend/src/components/WorkbenchView.jsx', source: "translate('common.close')\ntZh('workbench.autoDisabled')" },
    { file: 'frontend/src/Other.jsx', source: `// translate('common.close')
      const meta = { get label() { return translate(
        "workbench.autoDisabled"
      ) } }
      export const hint = <div>{t('common.close')}</div>` },
  ])
  assert.deepEqual(unapprovedSharing(rows, allowedSharedKeys).map(r => r.key).sort(), ['common.close', 'workbench.autoDisabled'])
  assert.deepEqual(rows.find(r => r.key === 'common.close').sites.map(s => s.line), [1, 5])
  assert.deepEqual(rows.find(r => r.key === 'workbench.autoDisabled').sites.map(s => s.line), [2, 3])
})

test('AUTO 开关使用完整通知，弹窗关闭和任务关闭不作开关状态', () => {
  const source = readFileSync(new URL('../frontend/src/components/WorkbenchView.jsx', import.meta.url), 'utf8')
  assert.match(source, /notify\?\.\(!activeTopic\.autopilot \? translate\('workbench\.autoEnabled'\) : translate\('workbench\.autoDisabled'\)/)
  assert.equal(zh['workbench.autoEnabled'], 'AUTO 模式已开启')
  assert.equal(zh['workbench.autoDisabled'], 'AUTO 模式已关闭')
  assert.equal(en['workbench.autoEnabled'], 'AUTO enabled')
  assert.equal(en['workbench.autoDisabled'], 'AUTO disabled')
  assert.equal(en['common.close'], 'Close')
  assert.equal(en['card.closeCard'], 'Close card')
})

test('分页的条目范围与页码、每页大小分开，含首尾页和带单位的列表', async () => {
  const { paginate } = await import('../frontend/src/lib/kb-governance.js')
  const source = readFileSync(new URL('../frontend/src/components/KbPager.jsx', import.meta.url), 'utf8')
  assert.match(source, /translate\('kbPager\.entriesRange', \{ from, to, total \}\)/)
  assert.doesNotMatch(source, /['"](?:kbPager\.(?:page|total)|diagnostics\.entries)['"]/)
  const list = Array.from({ length: 45 }, (_, n) => n)
  const store = localStore()
  assert.equal(t('kbPager.entriesRange', paginate(list)), '第 1–20 条 / 共 45 条')
  try {
    writeLocale('en', store)
    assert.equal(t('kbPager.entriesRange', paginate(list)), 'Entries 1–20 · 45 total')
    assert.equal(t('kbPager.entriesRange', paginate(list, 3)), 'Entries 41–45 · 45 total')
    assert.equal(t('kbPager.perPage', { count: 20 }), '20 per page')
    for (const [key, label] of [['diagnostics.items', 'Skills'], ['knowledge.docs', 'Documents']]) {
      assert.equal(t('kbPager.labeledRange', { ...paginate(list, 2), label: t(key) }), label + ' 21–40 · 45 total')
    }
  } finally {
    writeLocale('zh', store)
  }
})

test('拆分后的独立词条中英文完整，命名参数与预期一致', () => {
  const expected = {
    'card.closeCard': [], 'card.reviewerRole': [], 'harnessMatrix.login': [],
    'kbPager.entriesRange': ['from', 'to', 'total'], 'kbPager.labeledRange': ['from', 'label', 'to', 'total'],
    'kbPager.perPage': ['count'], 'knowledge.document': [], 'quota.failureCount': ['count'],
    'quota.resumption': [], 'quota.window': [], 'run.callCount': ['count'], 'run.repeat': ['count'],
    'diagnostics.last': ['count'], 'diagnostics.documentReferences': ['count'], 'sidebar.project2': ['count'],
    'settings.allTopics': [], 'storage.cards': [], 'storage.topics': [], 'usage.callCount': ['count'],
    'workbench.autoDisabled': [], 'workbench.autoEnabled': [], 'workbench.queueShortcut': [], 'workbench.sendShortcut': [],
  }
  for (const [key, params] of Object.entries(expected)) {
    for (const messages of [zh, en]) {
      assert.ok(messages[key]?.trim(), key)
      assert.deepEqual([...messages[key].matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort(), params, key)
    }
  }
})

function inEnglish(check) {
  const store = localStore()
  writeLocale('en', store)
  try { check() } finally { writeLocale('zh', store) }
}

test('内核固定词条必须逐字来自 src 中的完整字符串，不能只匹配注释或相似前缀', async () => {
  const { transform } = createRequire(new URL('../frontend/package.json', import.meta.url))('esbuild')
  const root = new URL('../src/', import.meta.url)
  const files = readdirSync(root, { recursive: true }).filter(file => /\.[cm]?js$/.test(file))
  const code = await Promise.all(files.map(async file => {
    const source = readFileSync(new URL(file, root), 'utf8')
    return (await transform(source, { charset: 'utf8', legalComments: 'none', treeShaking: false })).code
  }))
  const backend = code.join('\n').replaceAll('${GH_LOGIN_COMMAND}', GH_LOGIN_COMMAND)
    .replaceAll('\\`', '`').replaceAll('\\n', '\n')
  const registered = Object.entries(zh).filter(([key]) => /^(kernel|remedy|quotaProvider)\./.test(key))
  assert.ok(registered.length)
  inEnglish(() => {
    for (const [key, raw] of registered) {
      assert.ok(["'", '"', '`'].some(q => backend.includes(q + raw + q)), key + ' — ' + raw)
      const provider = key.split('.')[1]
      const translated = key.startsWith('quotaProvider.')
        ? quotaName({ id: 'qp-' + provider, provider, label: raw }) : kernelText(raw)
      assert.equal(translated, en[key], key)
    }
  })
})

test('GitHub 列表的四种降级建议与通用错误表独立，未知异常保持原文', async () => {
  const missing = await listGithubRepos({ env: { INFINITE_CODE_GH_BIN: '/nonexistent/k36-gh' }, refresh: true })
  assert.equal(missing.code, 'GH_NOT_INSTALLED')
  const cases = [
    [missing.remedy, 'kernel.ghNotInstalled', /brew install gh/],
    ['gh 未登录：在终端运行 gh auth login 后点刷新，或改用手动填写仓库名', 'kernel.ghNotLoggedIn', /gh auth login/],
    ['读取 GitHub 仓库列表超时：检查网络或代理后点刷新，或改用手动填写仓库名', 'kernel.ghTimeout', /timed out/],
    ['读取 GitHub 仓库列表失败：按提示处理后点刷新，或改用手动填写仓库名', 'kernel.ghFailed', /Could not load/],
  ]
  for (const [raw] of cases) assert.equal(kernelText(raw), raw)
  inEnglish(() => {
    for (const [raw, key, expected] of cases) {
      assert.equal(kernelText(raw), en[key])
      assert.match(kernelText(raw), expected)
      for (const value of [raw + '！', raw + '\ntrace', ' ' + raw, raw.slice(0, -1)]) assert.equal(kernelText(value), value)
    }
    assert.equal(kernelText('命令 gh 不在 PATH 上'), 'Command gh is not on PATH')
    for (const value of ['命令 gh 不在 PATH 上（其他错误）', '未检测到本机命令 gh 附注', '登录失败次数过多，请 若干 秒后再试']) {
      assert.equal(kernelText(value), value)
    }
  })
})

test('热力图的七天与趋势周桶使用实际内核汇总格式，日、小时和非标准标签不变', () => {
  const nowMs = Date.parse('2026-12-13T08:00:00Z')
  const usage = summarizeLocalTokenUsage([0, 50].map(days => ({
    recordedAt: nowMs - days * 86400000, inputTokens: 2, outputTokens: 3,
  })), { range: 'all', nowMs })
  const days = usage.heatmap.map(day => day.weekday)
  assert.deepEqual(days.map(usageWeekday), ['周一', '周二', '周三', '周四', '周五', '周六', '周日'])
  assert.equal(usageBucketLabel('12-07周'), '12-07周')
  inEnglish(() => {
    assert.deepEqual(days.map(usageWeekday), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'])
    assert.equal(usageBucketLabel(usage.series.at(-1).label), '12-07 wk')
    assert.match(usageBucketLabel(usage.peakBucket.label), /^\d\d-\d\d wk$/)
    for (const label of ['08:00', '12-07', '12-07周末', '99-99周', '自定义周']) assert.equal(usageBucketLabel(label), label)
    assert.equal(usageWeekday('周末'), '周末')
  })
})

test('目录快捷项只翻译已知标签，复制卡片错误只翻译建议，保留错误日志和换行', () => {
  const todo = { lastError: '原始日志\n  at /tmp/文件.js:10', lastErrorRemedy: zh['remedy.GH_NOT_LOGGED_IN'] }
  assert.ok(cardErrorText(todo).endsWith(todo.lastErrorRemedy))
  inEnglish(() => {
    assert.equal(kernelText('主目录'), 'Home')
    assert.equal(kernelText('默认克隆目录'), 'Default clone directory')
    assert.equal(kernelText('主目录备份'), '主目录备份')
    assert.equal(cardErrorText(todo), todo.lastError + '\nSuggested action · ' + en['remedy.GH_NOT_LOGGED_IN'])
    assert.equal(cardErrorText({ lastError: todo.lastError }), todo.lastError)
  })
  const source = file => readFileSync(new URL('../frontend/src/components/' + file + '.jsx', import.meta.url), 'utf8')
  assert.match(source('TodoDetailDrawer'), /copyText\(cardErrorText\(todo\)\)/)
  assert.match(source('TodoDetailDrawer'), /kernelText\(todo\.lastErrorRemedy\)/)
  assert.match(source('ProjectModal'), /kernelText\(gh\.remedy\)\s*\|\|/)
  assert.match(source('DirectoryPickerModal'), /kernelText\(r\.label\)/)
})

test('额度页和紧凑条优先本地来源与窗口，未知来源逐字回退，额度数值来自内核解析', () => {
  const row = { id: 'qp-codex', provider: 'codex', label: 'Codex 订阅', status: {
    status: 'ready', configured: true, source: 'credential_file', sourceLabel: '本机 Codex 凭据直连',
  } }
  assert.equal(describeQuotaProvider(row).source, '本地凭据')
  const parsed = parseCodexUsagePayload({ rate_limit: {
    primary_window: { used_percent: 20.5 }, secondary_window: { used_percent: 35 },
  } })
  inEnglish(() => {
    for (const [source, expected] of Object.entries({
      credential_file: 'Local credentials', env_var: 'Environment', configured_key: 'Saved key', direct: 'Direct API',
      vendor: 'Local Codex credentials',
    })) {
      const provider = { ...row, status: { ...row.status, source } }
      assert.ok(summarizeQuotaProvider(provider).tooltip.includes(' · ' + expected))
      assert.equal(describeQuotaProvider(provider).source, expected)
    }
    assert.equal(describeQuotaProvider(row, { source: 'custom', sourceLabel: '外部标记' }).source, '外部标记')
    const status = { ...row.status, ...parsed, status: 'ok', paceSummary: '进度平稳 · 周期已过 25%' }
    const result = describeQuotaProvider(row, status)
    assert.equal(result.paceSummary, 'On pace · 25% of cycle elapsed')
    assert.deepEqual(result.windows.map(w => [w.name, w.display]), [['5-hour window', '79.5% left'], ['7-day window', '65% left']])
    assert.doesNotMatch(summarizeQuotaProvider({ ...row, status }).tooltip, /\p{Script=Han}/u)
    assert.equal(describeQuotaProvider(row, { windows: [{ id: 'codex-7d', label: '忽略此标签' }] }).windows[0].name, '7-day window')
    assert.equal(describeQuotaProvider(row, { windows: [{ id: 'other', label: '自定义标签' }] }).windows[0].name, '自定义标签')
    assert.equal(kernelText('已用 $3.54 / 总额 $10.00'), '$3.54 used of $10.00')
    assert.equal(kernelText('¥10（充值 ¥8 + 赠金 ¥2）'), '¥10 (¥8 prepaid + ¥2 bonus)')
    assert.equal(kernelText('HTTP 401: 凭据无效或已过期'), 'HTTP 401: Invalid or expired credentials')
  })
})

test('诊断、调度、内置返工问题和交付提示按格式处理，保留用户问题与审查意见', () => {
  inEnglish(() => {
    assert.equal(scheduleDetail('话题未开 AUTO；将于 2026-12-14 18:00 重试'), 'AUTO is off for this topic · Retry at 2026-12-14 18:00')
    assert.equal(gateSummary('Failed (rc=1, 1.0s, Node 22) | 失败用例 4 条：中文测试（另有 3 条） | 原始输出'),
      'Failed (rc=1, 1.0s, Node 22) | Failed tests (4) — 中文测试 (3 more) | 原始输出')
    assert.equal(doctorText('codex→codex(可用)，claude→claude(可用)'), 'codex → codex (available), claude → claude (available)')
    assert.equal(kernelText('目标话题已归档，调度已自动停用'), 'Target topic archived. Schedule disabled automatically.')
    assert.equal(kernelText('有效内容不足 20 字，不能作为完整成果交付'), 'Delivery must include at least 20 substantive characters')
    const custom = { title: '主目录', why: '自定义问题' }
    assert.equal(reviewQuestion(custom), custom)
    const question = reviewQuestion({ title: '已连续返工 3 次（达上限 3），请拍板是否继续返工或人工介入',
      why: '审查官的原文', recommendation: zh['kernel.reviewAdvice'], options: [
        { id: 'continue', label: '补充说明并继续返工' }, { id: 'review', label: '人工接管评审' },
      ] })
    assert.equal(question.why, '审查官的原文')
    assert.match(question.title, /3\/3/)
    assert.equal(question.options[1].label, 'Take over the review')
  })
})

test('所有动态内核格式可按完整模板解析，保留参数，拒绝多行附加日志', () => {
  const values = {
    amount: '¥3', bonus: '¥1', topUp: '¥2', cost: '$1.00', total: '$3.00', size: '12.00',
    sha: 'abcdef12', status: '401', name: '项目 A', command: 'node', id: 'codex', detail: 'detail',
    time: '2026-12-14 08:00', path: '/tmp/测试文件', error: 'ENOENT', value: 'info',
    version: '22.3.0', minimum: '22.13.0', product: 'demo',
  }
  inEnglish(() => {
    for (const key of Object.keys(zh).filter(key => key.startsWith('kernelFormat.'))) {
      const args = Object.fromEntries([...zh[key].matchAll(/\{(\w+)\}/g)].map(([, name]) => [name, values[name] ?? '4']))
      const raw = tZh(key, args)
      assert.equal(kernelText(raw), t(key, args), key)
      assert.equal(kernelText(raw + '\nstack'), raw + '\nstack', key)
    }
  })
})
