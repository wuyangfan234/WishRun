// @tier unit
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { inflateSync } from 'node:zlib'

const source = new URL('../README.md', import.meta.url)
const readme = readFileSync(source, 'utf8')
const screenshots = ['board-light', 'card-detail', 'card-diff', 'composer-model', 'board-dark']
  .map(name => 'docs/assets/readme/' + name + '.png')

const sections = new Map(readme.split(/^## /m).slice(1).map(section => {
  const [title, ...body] = section.split('\n')
  return [title.trim(), body.join('\n').trim()]
}))

test('README 保留产品定位、功能全景、任务验收、品牌与视觉和文档索引', () => {
  for (const title of ['它是什么 / 不是什么', '功能全景', '任务验收', '品牌与视觉', '文档索引']) {
    assert.ok(sections.get(title), 'README 缺少章节或正文 ' + title)
  }
})

test('README、现役 docs 与 CHANGELOG 对外品牌为 WishRun，Slogan 与界面 i18n 一致', () => {
  const zh = readFileSync(new URL('frontend/src/lib/i18n/zh.js', source), 'utf8')
  const key = name => zh.match(new RegExp("'brand\\." + name + "': \"([^\"]+)\""))?.[1]
  assert.equal(key('name'), 'WishRun')
  assert.equal(readme.split('\n', 1)[0], '# ' + key('name'))
  assert.equal(key('slogan'), '念起，即行。')
  assert.ok(readme.includes(key('slogan')), 'README 缺少中文 Slogan')
  assert.match(readme, /从想法到项目，一个 WishRun 就可以完成。/)
  assert.match(sections.get('品牌与视觉'), /许愿式入口，30 年大厂工程交付/)
  assert.ok(readme.includes('Wish it. Run it.'), 'README 缺少英文 Slogan')
  const legacy = /无限工作台|Infinite Code|Infinite-Code|让想法自己运行/
  const docs = new URL('docs/', source)
  for (const name of readdirSync(docs).filter(file => file.endsWith('.md'))) {
    assert.doesNotMatch(readFileSync(new URL(name, docs), 'utf8'), legacy, 'docs/' + name + ' 仍有旧品牌名')
  }
  assert.doesNotMatch(readme, legacy, 'README 仍有旧品牌名')
  // CHANGELOG 只允许在「原 …」过渡说明里出现旧名。
  const changelog = readFileSync(new URL('CHANGELOG.md', source), 'utf8')
  for (const line of changelog.split('\n').filter(text => legacy.test(text))) {
    assert.match(line, /WishRun（原 Infinite-Code · 无限工作台）/, 'CHANGELOG 旧品牌名只可出现在更名说明 ' + line)
  }
  for (const name of readdirSync(new URL('archive/', docs)).filter(file => file.endsWith('.md'))) {
    assert.ok(readFileSync(new URL('archive/' + name, docs), 'utf8').split('\n').slice(0, 4).join('\n').includes('品牌现名 WishRun'),
      'docs/archive/' + name + ' 归档说明缺少品牌现名')
  }
})

test('README 功能全景表保留必备功能行及用法和链接', () => {
  const rows = new Set()
  for (const line of sections.get('功能全景').split('\n')) {
    if (!line.startsWith('|')) continue
    const [, name, usage, links] = line.split('|').map(cell => cell.trim())
    if (usage && /\[[^\]]+\]\([^)]+\)/.test(links)) rows.add(name)
  }
  for (const feature of [
    '四泳道看板', '任务卡', '依赖与并发', '隔离 Git worktree', '确定性测试门禁', '跨引擎独立审查',
    '自动合入', '多引擎', 'Agent 团队与模型', '话题与总管', '共享知识库', '外部通知',
    '定时调度', '额度监控与诊断', '可选登录与安全边界',
  ]) assert.ok(rows.has(feature), '功能全景表缺少有效行 ' + feature)
})

test('CHANGELOG 保留近期必备任务编号的独立条目', () => {
  const changelog = readFileSync(new URL('CHANGELOG.md', source), 'utf8')
  const entries = new Set([...changelog.matchAll(/^- \*\*#(\d+) +[^\n*]+\*\*/gm)].map(match => Number(match[1])))
  for (const id of [36, 37, 41, 43, 44, 45, 46, 47, 48, 49, 50, 96, 97, 100]) {
    assert.ok(entries.has(id), 'CHANGELOG 缺少任务条目 #' + id)
  }
})

test('README 品牌与视觉列出明暗配色和文字色值', () => {
  const brand = sections.get('品牌与视觉') || ''
  const colors = new Set(brand.toUpperCase().match(/#[0-9A-F]{6}\b/g))
  for (const color of ['#FCFFE7', '#67B970', '#16261A', '#4E6B55', '#10190F', '#17231A', '#F3F8E0']) {
    assert.ok(colors.has(color), '品牌与视觉缺少色值 ' + color)
  }
})

test('README 本地链接和图片路径可达', () => {
  for (const [, target] of readme.matchAll(/\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    if (/^(?:[a-z]+:|\/\/)/i.test(target)) continue
    const url = new URL(target, source)
    assert.ok(existsSync(url), 'README 链接失效 ' + target)
    if (url.hash) {
      const anchor = decodeURIComponent(url.hash.slice(1))
      const headings = readFileSync(url, 'utf8').matchAll(/^#+ (.+)$/gm)
      assert.ok([...headings].some(([, title]) => title === anchor), '未找到标题 ' + target)
    }
  }
})

// #365: line numbers made every card that touched a listed file edit this checklist, and still pointed at the wrong
// code within days. An anchor is a name declared in the file: function, class, constant, method, tool or message key.
const declares = (text, symbol) => {
  const name = symbol.replace(/[.$]/g, '\\$&')
  return new RegExp(`(?:function\\*?|class|const|let|var)\\s+${name}(?![\\w$])|^\\s*(?:async\\s+)?${name}\\s*[(:]|(['"])${name}\\1`, 'm').test(text)
}

test('README 事实核对清单的本地证据文件与引用符号存在，不写行号', () => {
  const checklist = new URL('docs/readme-fact-check.md', source)
  const files = new Map()
  let symbols = 0
  for (const row of readFileSync(checklist, 'utf8').split('\n')) {
    if (!row.startsWith('| ') || row.startsWith('| ---') || row.startsWith('| README ')) continue
    const evidence = [...row.matchAll(/\[[^\]]+\]\((\.\.\/[^)#]+)(?:#([^)]*))?\)/g)]
    assert.ok(evidence.length, '核对项缺少本地依据 ' + row)
    for (const [, path, symbol] of evidence) {
      if (!files.has(path)) files.set(path, readFileSync(new URL(path, checklist), 'utf8'))
      if (symbol === undefined) continue
      assert.doesNotMatch(symbol, /^L\d/, '不要引用行号，改用符号 ' + path + '#' + symbol)
      assert.match(symbol, /^[\w$.]+$/, '符号格式不对 ' + path + '#' + symbol)
      assert.ok(declares(files.get(path), symbol), '引用的符号不存在 ' + path + '#' + symbol)
      symbols++
    }
  }
  assert.ok(symbols > 100, '事实核对清单不得为空')
})

test('README 文档索引包含全部必备文档', () => {
  const required = [
    'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'harnesses/README.md',
    'docs/ARCHITECTURE.md', 'docs/errors.md', 'docs/engine-audit.md', 'docs/local-launchd-ops.md', 'docs/readme-fact-check.md',
  ]
  const index = sections.get('文档索引')
  assert.ok(index, 'README 缺少文档索引')
  const links = new Set([...index.matchAll(/\[[^\]\n]+\]\(([^)]+)\)/g)].map(match => match[1]))
  for (const path of required) assert.ok(links.has(path), '文档索引缺少链接 ' + path)
})

test('README 五张截图均已引用，每张都有中文替代文本和紧邻的虚构数据图注', () => {
  const images = new Set()
  for (const match of readme.matchAll(/!\[([^\]\n]*)\]\((docs\/assets\/readme\/[^)]+)\)/g)) {
    const [markdown, alt, path] = match
    images.add(path)
    assert.match(alt, /\p{Script=Han}/u, path + ' 缺少中文替代文本')
    const caption = readme.slice(match.index + markdown.length).trimStart().split('\n', 1)[0]
    assert.match(caption, /^<sub>[^<]*演示数据为虚构[^<]*<\/sub>/, path + ' 缺少虚构数据图注')
  }
  for (const path of screenshots) assert.ok(images.has(path), 'README 未引用 ' + path)
})

test('README 截图为完整的 2880×1800 PNG，IDAT 可解压且单图不超过 400 KB', () => {
  for (const path of screenshots) {
    const png = readFileSync(new URL(path, source))
    assert.ok(png.length <= 400000, path + ' 超过 400 KB')
    assert.equal(png.subarray(0, 16).toString('hex'), '89504e470d0a1a0a0000000d49484452', path + ' 缺少 PNG 签名或 IHDR')
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2880, 1800], path)
    assert.equal(png.subarray(-12).toString('hex'), '0000000049454e44ae426082', path + ' 缺少 IEND')
    const chunks = []
    let offset = 8
    while (offset < png.length - 12) {
      const size = png.readUInt32BE(offset)
      const next = offset + size + 12
      assert.ok(next <= png.length - 12, path + ' 数据块越界')
      if (png.toString('latin1', offset + 4, offset + 8) === 'IDAT') {
        chunks.push(png.subarray(offset + 8, offset + 8 + size))
      }
      offset = next
    }
    const data = Buffer.concat(chunks)
    assert.ok(data.length > 16 * 1024, path + ' 缺少 IDAT 或图像数据过短')
    // The screenshot script emits non-interlaced, 8-bit indexed PNGs with one filter byte per row.
    assert.deepEqual([...png.subarray(24, 29)], [8, 3, 0, 0, 0], path + ' 不符合脚本的调色板格式')
    const expected = (2880 + 1) * 1800
    assert.equal(inflateSync(data, { maxOutputLength: expected }).length, expected, path + ' 图像数据不完整')
  }
})

test('README 明色和暗色看板的 SHA-256 不同', () => {
  const hash = theme => createHash('sha256')
    .update(readFileSync(new URL('docs/assets/readme/board-' + theme + '.png', source)))
    .digest('hex')
  assert.notEqual(hash('light'), hash('dark'), '明暗看板不能使用同一张截图')
})


// #82: English README. It mirrors README.md section by section and reuses the same screenshots.
const enSource = new URL('../README.en.md', import.meta.url)
const readmeEn = readFileSync(enSource, 'utf8')
const enSections = new Map(readmeEn.split(/^## /m).slice(1).map(section => {
  const [title, ...body] = section.split('\n')
  return [title.trim(), body.join('\n').trim()]
}))
// GitHub heading anchors: lower-case, punctuation dropped, spaces to hyphens.
const slug = title => title.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-')

test('README.en.md 标题、英文 Slogan、i18n 英文文案与旧品牌名', () => {
  const en = readFileSync(new URL('frontend/src/lib/i18n/en.js', source), 'utf8')
  const key = name => en.match(new RegExp("'brand\\." + name + "': \"([^\"]+)\""))?.[1]
  assert.equal(key('name'), 'WishRun')
  assert.equal(readmeEn.split('\n', 1)[0], '# ' + key('name'))
  assert.equal(key('slogan'), 'Wish it. Run it.')
  assert.ok(readmeEn.includes(key('slogan')), 'README.en.md 缺少英文 Slogan')
  assert.match(readmeEn, /From idea to project, one WishRun does it\./)
  assert.match(enSections.get('Brand and visuals'), /Wish-first entry with 30 years of big-tech engineering delivery/)
  for (const role of ['AI founders', 'Solo developers', 'Maintainers']) {
    assert.ok(readmeEn.includes('**' + role + '**: '), 'README.en.md 缺少适用人群 ' + role)
  }
  assert.ok(readmeEn.includes('念起，即行。'), 'README.en.md 缺少中文副标')
  assert.doesNotMatch(readmeEn, /无限工作台|Infinite Code|Infinite-Code|让想法自己运行/, 'README.en.md 仍有旧品牌名')
})

test('README.md 与 README.en.md 顶部互相链接语言切换', () => {
  const head = text => text.split('\n').slice(0, 4).join('\n')
  assert.match(head(readme), /简体中文 \| \[English\]\(README\.en\.md\)/)
  assert.match(head(readmeEn), /English \| \[简体中文\]\(README\.md\)/)
})

test('双语 README、贡献指南和已知限制明确 Windows 仅尽力支持且不再由 CI 验证', () => {
  for (const file of ['README.md', 'README.en.md', 'CONTRIBUTING.md', 'docs/known-limitations.md']) {
    const text = readFileSync(new URL(file, source), 'utf8')
    assert.match(text, /Windows[^\n]*best-effort/i, file)
    assert.match(text, /CI (?:不再验证|no longer tests) Windows/, file)
    assert.doesNotMatch(text, /windows-latest/i, file)
  }
})

for (const [file, text, quickStart] of [
  ['README.md', readme, sections.get('快速开始')],
  ['README.en.md', readmeEn, enSections.get('Quick start')],
]) {
  test(`${file} 快速开始保留本机安装步骤，全文无 Docker 部署入口`, () => {
    assert.match(quickStart, /^npm ci --prefix frontend$/m)
    assert.match(quickStart, /^npm run init$/m)
    assert.match(quickStart, /^npm start$/m)
    assert.doesNotMatch(text, /docker/i)
  })
}

test('不再提供 Docker 部署文件、CI 作业及贡献指南入口', () => {
  for (const path of ['Dockerfile', '.dockerignore', 'docker-compose.yml', 'docs/docker.md']) {
    assert.equal(existsSync(new URL(path, source)), false, path)
  }
  for (const file of ['.github/workflows/ci.yml', 'CONTRIBUTING.md']) {
    assert.doesNotMatch(readFileSync(new URL(file, source), 'utf8'), /docker/i, file)
  }
})

test('README.en.md 章节与中文版一一对应', () => {
  const titles = text => [...text.matchAll(/^(#{2,3}) (.+)$/gm)].map(([, level]) => level)
  assert.deepEqual(titles(readmeEn), titles(readme), '两份 README 的二、三级标题层级序列不一致')
  for (const title of ['What it is / what it isn\'t', 'Feature overview', 'Task acceptance', 'Brand and visuals', 'Documentation index']) {
    assert.ok(enSections.get(title), 'README.en.md 缺少章节或正文 ' + title)
  }
  // Every table keeps the same row count, and code blocks carry the same commands.
  const rows = text => text.split('\n').filter(line => line.startsWith('|')).length
  assert.equal(rows(readmeEn), rows(readme), '表格行数不一致')
  const code = text => [...text.matchAll(/^```\w*\n([\s\S]*?)^```/gm)].map(([, body]) => body)
  const zhCode = code(readme)
  const enCode = code(readmeEn)
  assert.equal(enCode.length, zhCode.length, '代码块数量不一致')
  zhCode.forEach((body, i) => { if (!/[\p{Script=Han}]/u.test(body)) assert.equal(enCode[i], body, '命令块不一致 #' + i) })
  // Flags, env vars and defaults: every inline code span of the Chinese README appears in the English one.
  const spans = text => new Set([...text.matchAll(/`([^`\n]+)`/g)].map(([, s]) => s).filter(s => !/\p{Script=Han}/u.test(s)))
  for (const span of spans(readme)) assert.ok(readmeEn.includes('`' + span + '`'), 'README.en.md 缺少 `' + span + '`')
})

test('README.en.md 本地链接、图片路径和锚点可达', () => {
  for (const [, target] of readmeEn.matchAll(/\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    if (/^(?:[a-z]+:|\/\/)/i.test(target)) continue
    const url = new URL(target, enSource)
    assert.ok(existsSync(url), 'README.en.md 链接失效 ' + target)
    if (url.hash) {
      const anchor = decodeURIComponent(url.hash.slice(1))
      const headings = [...readFileSync(url, 'utf8').matchAll(/^#+ (.+)$/gm)].map(([, title]) => title)
      assert.ok(headings.some(title => title === anchor || slug(title) === anchor), '未找到标题 ' + target)
    }
  }
})

test('README.en.md 文档索引包含全部必备文档，且与中文版链接集合相同', () => {
  const required = [
    'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'harnesses/README.md',
    'docs/ARCHITECTURE.md', 'docs/errors.md', 'docs/engine-audit.md', 'docs/local-launchd-ops.md', 'docs/readme-fact-check.md',
  ]
  const linksOf = body => new Set([...body.matchAll(/\[[^\]\n]+\]\(([^)]+)\)/g)].map(match => match[1]))
  const index = enSections.get('Documentation index')
  assert.ok(index, 'README.en.md 缺少文档索引')
  const links = linksOf(index)
  for (const path of required) assert.ok(links.has(path), '英文文档索引缺少链接 ' + path)
  assert.deepEqual([...links].sort(), [...linksOf(sections.get('文档索引'))].sort(), '中英文档索引链接不一致')
})

test('README.en.md 五张截图均已引用，英文替代文本非空且紧邻虚构数据图注', () => {
  const images = new Set()
  for (const match of readmeEn.matchAll(/!\[([^\]\n]*)\]\((docs\/assets\/readme\/[^)]+)\)/g)) {
    const [markdown, alt, path] = match
    images.add(path)
    assert.match(alt, /[A-Za-z]{3,}/, path + ' 缺少英文替代文本')
    assert.doesNotMatch(alt, /\p{Script=Han}/u, path + ' 英文替代文本含中文')
    const caption = readmeEn.slice(match.index + markdown.length).trimStart().split('\n', 1)[0]
    assert.match(caption, /^<sub>Demo data is fictional\.[^<]*<\/sub>/, path + ' 缺少虚构数据图注')
  }
  for (const path of screenshots) assert.ok(images.has(path), 'README.en.md 未引用 ' + path)
})

test('两份 README 的外部通知行为飞书机器人与 Server酱，不再提通用 Webhook', () => {
  const row = (text, name) => text.split('\n').find(line => line.startsWith('| ' + name + ' |'))
  const zh = row(readme, '外部通知')
  const en = row(readmeEn, 'External notifications')
  assert.ok(zh && en, '缺少外部通知行')
  assert.match(zh, /飞书/); assert.match(zh, /Server酱/); assert.match(zh, /SendKey/)
  assert.match(en, /Feishu/); assert.match(en, /ServerChan/); assert.match(en, /SendKey/)
  for (const line of [zh, en]) {
    assert.doesNotMatch(line, /webhook/i, '外部通知行仍提通用 Webhook')
    assert.ok(line.includes('(docs/notifications-serverchan.md)'), '外部通知行缺少 Server酱 文档链接')
  }
})
