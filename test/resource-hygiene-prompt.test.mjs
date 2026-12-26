// @tier unit
// #405 每张卡的提示词都带资源卫生纪律：高资源任务前先做健康检查，每轮结束前带走本卡垃圾，清理以归属为界。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildChiefInstructions,
  buildFollowUpPrompt,
  buildResourceHygieneRules,
  buildReviewPrompt,
  buildWorkerPrompt,
} from '../src/core/prompts.mjs'
import { TEMP_REGISTRY_DIRNAME } from '../src/shared/temp-registry.mjs'

const todo = { id: 'td-hygiene', number: 405, title: '资源卫生', kind: 'code', worktreePath: '/srv/wt', branchName: 'b' }
const repo = { id: 'proj-demo', name: 'demo', mode: 'repo', repoPath: '/srv/repo', testCommand: 'npm test' }
const folder = { id: 'proj-ws', name: 'ws', mode: 'workspace', repoPath: '/srv/plain' }
const HEADING = '- 资源卫生纪律（'

const planPrompt = input => buildWorkerPrompt({ ...input, withPlan: true })
const WORKER_ROLES = [['主程', buildWorkerPrompt], ['方案', planPrompt], ['返工', buildFollowUpPrompt]]
const ALL_ROLES = [...WORKER_ROLES, ['审查', buildReviewPrompt]]
const FULL_KINDS = ['code', 'feature', 'bug', 'ops', 'deploy', 'research']
const BRIEF_KINDS = ['question', 'content']

/** The hygiene block of a prompt: its heading line plus the indented items below it. It must appear exactly once. */
function hygieneOf(prompt) {
  const lines = prompt.split('\n')
  const starts = lines.flatMap((line, i) => (line.startsWith(HEADING) ? [i] : []))
  assert.equal(starts.length, 1, '资源卫生纪律应恰好出现一次')
  let end = starts[0] + 1
  while (/^ {2}\d+\. /.test(lines[end] || '')) end += 1
  return lines.slice(starts[0], end).join('\n')
}
const itemOf = (block, title) => {
  const found = block.split('\n').filter(line => line.replace(/^ {2}\d+\. /, '').startsWith(`${title}：`))
  assert.equal(found.length, 1, `应有且只有一条「${title}」`)
  return found[0]
}

for (const [role, build] of WORKER_ROLES) {
  test(`#405 ${role}提示词：高资源任务前检查负载、内存、残留进程和目录`, () => {
    const block = hygieneOf(build({ todo, project: repo }))
    assert.match(block, /^- 资源卫生纪律（硬性，每轮都适用）/)
    const check = itemOf(block, '跑前健康检查')
    assert.match(check, /真渲染、多轮、压测、变异测试或启动服务、内核、多个浏览器前（小测试不必反复查），先看负载和内存/)
    assert.match(check, /用 `ps` 按本卡工作树路径和 `ic-k405-` 查残留进程/)
    assert.match(check, /系统临时区（`\$TMPDIR`、macOS `getconf DARWIN_USER_TEMP_DIR`）现有目录/)
    assert.match(check, /无主残留先清掉/)
    assert.match(check, /系统吃紧时先等待或降低并发，仍不行就如实汇报，不得跳过必需的测试/)
  })

  test(`#405 ${role}提示词：收尾清单覆盖进程、浏览器、系统临时区、工作树和外溢文件`, () => {
    const block = hygieneOf(build({ todo, project: repo }))
    assert.match(block, /每轮结束前把本卡产生的垃圾全部带走，不留给平台定期清扫/)
    const processes = itemOf(block, '收尾清进程')
    assert.match(processes, /停掉本卡启动的进程及其后代（先 SIGTERM，不退再 SIGKILL），关闭自己打开的浏览器/)
    assert.match(processes, /共享 Chromium 只关自己的 page \/ context，不杀主进程，不绕过 `IC_RENDER_SLOTS`/)
    assert.match(processes, /要求常驻的服务保留/)
    const temp = itemOf(block, '临时目录')
    assert.match(temp, /必须带本卡前缀 `ic-k405-\*` 并在退出时自删，禁止裸跑 `TMPDIR=\$\(mktemp -d\) \.\.\.`，优先用受管入口（如 `\.agents\/tools\/run-with-temp`）/)
    assert.match(temp, /不写到项目主仓、其他卡的目录、桌面、家目录或用户缓存/)
    const files = itemOf(block, '收尾清文件')
    for (const name of ['对比跑前记录', '`com.google.chrome.for.testing.*`', '`*url_fetcher_*`', '测试残留', '误写到别处的文件', '工作树里的', '临时脚本', '日志', '草稿截图', '克隆仓库', '缓存', '`git status -uall --ignored`']) {
      assert.ok(files.includes(name), `收尾清单缺少 ${name}`)
    }
    assert.match(files, /原有和交付文件、`evidence\/` 证据和预置依赖软链不动/)
  })
}

test('#405 审查提示词：自行跑测试时先检查、后清理，不放宽只读', () => {
  const prompt = buildReviewPrompt({ todo, project: repo, headSha: 'abc' })
  const block = hygieneOf(prompt)
  assert.match(block, /^- 资源卫生纪律（审查中自行跑测试、变异验证、浏览器或本地服务时适用，不改变只读要求）/)
  assert.match(itemOf(block, '跑前健康检查'), /先看负载和内存.*`ps`.*残留进程.*系统吃紧时先等待或降低并发，仍不行就在审查意见里说明/)
  const after = itemOf(block, '跑后清理')
  assert.match(after, /变异验证只在临时副本里做/)
  assert.match(after, /停掉自己启动的进程，关闭自己打开的浏览器窗口，删除自己产生的临时目录.*`com\.google\.chrome\.for\.testing\.\*`.*测试副本和输出文件/)
  assert.match(after, /工作树里原有的文件不改不删，执行者遗留的垃圾只在审查意见里指出/)
  assert.doesNotMatch(block, /收尾清文件|git status/, '审查官不清理执行者的工作树')
  assert.match(prompt, /严禁修改工作树文件/)
  assert.ok(prompt.indexOf(HEADING) < prompt.indexOf('## 审查输出规范'))
})

for (const [role, build] of ALL_ROLES) {
  test(`#405 ${role}提示词：清理以归属为界，登记表按多持有者处理`, () => {
    const block = hygieneOf(build({ todo, project: repo }))
    const ownership = itemOf(block, '归属核对')
    assert.ok(ownership.includes(`\`${TEMP_REGISTRY_DIRNAME.replace(/-[^-]+$/, '-<uid>')}/*.json\``), '登记表目录名与源码一致')
    assert.match(ownership, /名字相符或刚出现都不能证明属于本卡/)
    assert.match(ownership, /停进程前核对 PID、PPID、启动时间和命令行，PPID 为 1 不代表无主，本卡会话不能停/)
    assert.match(ownership, /`holders`（`group: true` 指整个进程组）任一存活就不能删；全部退出后，`worktree` 或 `todoId` 指向本卡、或 `worktree` 已不存在的才可删/)
    assert.match(ownership, /未登记的或登记为测试夹具的，须确认由本轮创建且没有进程在用/)
    assert.match(ownership, /不改登记文件/)
    assert.match(ownership, /其他卡或平台测试门禁的目录绝不删改/)
    const redline = itemOf(block, '红线')
    assert.match(redline, /只清理已核实 PID 或进程组的进程，以及确认归属且没有存活进程使用的路径/)
    assert.match(redline, /误伤常驻 WishRun 内核、本卡会话、平台测试门禁和其他并行卡/)
    assert.match(redline, /归属拿不准就不删，在汇报里说明/)
  })
}

test('#405 危险命令只出现在禁止句里，不把释放内存写成系统级清理', () => {
  const dangerous = /pkill|killall|rm -rf|purge|drop_caches|kill -9 -1/
  for (const [role, build] of ALL_ROLES) {
    for (const kind of [...FULL_KINDS, ...BRIEF_KINDS]) {
      for (const project of [repo, folder]) {
        const block = hygieneOf(build({ todo: { ...todo, kind }, project }))
        const sentences = block.split(/[。\n]/).filter(sentence => dangerous.test(sentence))
        assert.equal(sentences.length, 2, `${role}/${kind}: ${sentences.join(' | ')}`)
        assert.match(sentences[0], /^严禁 `pkill -f node`、`killall node`、`killall Chromium`、`rm -rf \/tmp\/\*` 等不分归属的命令/)
        assert.match(sentences[1], /^不执行 `purge` 等系统级清理，不动其他来源的缓存$/)
      }
    }
  }
})

test('#405 各类卡片：代码、运维、部署、调研带完整清单，问答和内容只带收尾', () => {
  for (const build of [buildWorkerPrompt, buildFollowUpPrompt]) {
    for (const kind of FULL_KINDS) {
      const block = hygieneOf(build({ todo: { ...todo, kind }, project: repo }))
      for (const title of ['跑前健康检查', '临时目录', '收尾清进程', '收尾清文件', '归属核对', '红线']) itemOf(block, title)
      const code = ['code', 'feature', 'bug'].includes(kind)
      assert.equal(block.includes('git status'), code, `${kind}: 只有带工作树的卡用 git 自查`)
      assert.equal(block.includes('run-with-temp'), code, `${kind}: 只有带工作树的卡有仓库受管入口`)
      assert.match(block, /必须带本卡前缀 `ic-k405-\*` 并在退出时自删，禁止裸跑 `TMPDIR=\$\(mktemp -d\) \.\.\.`/)
      if (!code) assert.match(itemOf(block, '收尾清文件'), /工作目录里的临时脚本.*原有的文件和交付文件不动，分不清是不是本卡产生的就保留/)
    }
    for (const kind of BRIEF_KINDS) {
      const block = hygieneOf(build({ todo: { ...todo, kind }, project: repo }))
      assert.equal(block.split('\n').length, 1, `${kind}: 只有一条`)
      assert.match(block, /每轮结束前.*停掉本卡启动的进程，关闭自己打开的浏览器窗口，删除本卡产生的临时目录、克隆仓库、下载、日志和草稿/)
      assert.match(block, /误写到项目目录、桌面或家目录的也要删，只保留交付物/)
      assert.match(block, /归属拿不准就不删/)
      assert.doesNotMatch(block, /跑前健康检查|负载和内存/, kind)
    }
  }
  // 方案轮会先探查代码，内容卡也按完整清单处理。
  itemOf(hygieneOf(planPrompt({ todo: { ...todo, kind: 'content' }, project: repo })), '跑前健康检查')
})

test('#405 文件夹项目不提工作树和 git，没有卡号时用占位前缀', () => {
  for (const [role, build] of ALL_ROLES) {
    const block = hygieneOf(build({ todo: { ...todo, worktreePath: '', branchName: '' }, project: folder }))
    assert.doesNotMatch(block, /工作树|git status/, role)
    assert.match(block, /本卡工作目录路径/, role)
  }
  assert.match(buildResourceHygieneRules({ todo: { kind: 'code' } }), /`ic-k<N>-\*`/)
  assert.match(buildResourceHygieneRules(), /`ic-k<N>-\*`/)
})

test('#405 不改动测试分工与受管临时目录约定，总管提示词不带这份清单', () => {
  for (const [, build] of WORKER_ROLES) {
    const prompt = build({ todo, project: repo })
    assert.match(prompt, /^- 默认无需自行运行全量测试（`npm test`），平台门禁会自动执行/m)
    assert.doesNotMatch(hygieneOf(prompt), /定向测试|全量/, '测试分工只由 workerTestRule 说明')
  }
  const worker = buildWorkerPrompt({ todo, project: repo })
  assert.equal(worker.split('mktemp -d').length - 1, 1, '临时目录规则只在资源卫生纪律里讲一次')
  assert.equal(worker.split('run-with-temp').length - 1, 1)
  assert.equal(buildChiefInstructions({ project: repo }).includes('资源卫生纪律'), false)
})

test('#437 完整纪律合并重复后约 1000～1200 字，每条红线仍在，且各只讲一次', () => {
  const REDLINES = [
    '必须带本卡前缀 `ic-k405-*` 并在退出时自删', '禁止裸跑 `TMPDIR=$(mktemp -d) ...`', '停掉本卡启动的进程及其后代',
    '核对 PID、PPID、启动时间和命令行', '任一存活就不能删', '须确认由本轮创建且没有进程在用', '其他卡或平台测试门禁的目录绝不删改',
    '只清理已核实 PID 或进程组的进程', '`pkill -f node`', '`killall node`', '`killall Chromium`', '`rm -rf /tmp/*`', '不执行 `purge` 等系统级清理',
    '归属拿不准就不删，在汇报里说明',
  ]
  for (const kind of FULL_KINDS) {
    for (const workspace of [false, true]) {
      const rules = buildResourceHygieneRules({ todo: { ...todo, kind }, workspace })
      assert.ok(rules.length >= 1000 && rules.length <= 1200, `${kind}: ${rules.length} 字`)
      for (const words of REDLINES) assert.equal(rules.split(words).length - 1, 1, `${kind}: ${words}`)
    }
  }
})
