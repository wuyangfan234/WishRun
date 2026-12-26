// @tier unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  VISUAL_DECISION_RULES_HEADING,
  buildAutomatedWakePrompt,
  buildChiefInstructions,
  buildChiefRulesUpdateNotice,
  buildFollowUpPrompt,
  buildReviewPrompt,
  buildWorkerPrompt,
} from '../src/core/prompts.mjs'

const todo = { id: 'td-example', number: 1, title: '调整路径', kind: 'code' }

for (const [role, build] of [
  ['主程', buildWorkerPrompt],
  ['方案', input => buildWorkerPrompt({ ...input, withPlan: true })],
  ['返工', buildFollowUpPrompt],
  ['审查', buildReviewPrompt],
]) {
  test(`${role}提示词要求用本卡 ask_user 拍板并结束本轮等待答复`, () => {
    const prompt = build({ todo })
    assert.match(prompt, /总管或用户拍板.*业务取舍.*规格歧义.*跨车道.*额外文件授权.*人工确认/)
    assert.match(prompt, /必须调用 infinite-code MCP 工具 `ask_user`.*本卡 `todo_id`.*td-example.*`title`.*`why`.*`recommendation`.*`options`/)
    assert.match(prompt, /提问后结束本轮.*等待答复/)
    assert.match(prompt, /不得只在对话里用文字提问等待.*不得一边提问一边自行假设继续/)
    assert.doesNotMatch(prompt, /若遇到必须由总管或用户拍板的业务分叉|待决问题|工具不可用时/)
  })
}

test('审查提示词仍要求在末尾独占一行给出裁决', () => {
  const prompt = buildReviewPrompt({ todo })
  assert.match(prompt, /2\. 在回复末尾必须独占一行给出结构化裁决：\n   - 审查通过：`VERDICT: APPROVED`\n   - 需要返工：`VERDICT: CHANGES_REQUESTED`/)
})

test('#300 开启 UI 确认时主程门禁前请用户看图，门禁后总管和审查官不重复提问', () => {
  const project = { id: 'proj-demo', name: 'demo', mode: 'repo', requireUiConfirm: true }
  for (const build of [buildWorkerPrompt, buildFollowUpPrompt]) {
    assert.match(build({ todo, project }), /先提交代码和截图.*门禁前.*ask_user.*before_after.*confirm_ui: true.*自动送独立审查/)
    assert.doesNotMatch(build({ todo, project: { ...project, requireUiConfirm: false } }), /confirm_ui: true/)
    assert.doesNotMatch(build({ todo, project: { ...project, mode: 'workspace' } }), /confirm_ui: true/)
  }
  for (const build of [buildChiefInstructions, buildChiefRulesUpdateNotice]) {
    assert.match(build({ project }), /confirm_ui: true.*自动送独立审查.*uiConfirmPending.*勿重复提问/)
  }
  assert.match(buildAutomatedWakePrompt({ trigger: 'build_completed', todo, project }), /uiConfirmPending.*等用户.*尚未送审.*run_review/)
  assert.match(buildReviewPrompt({ todo, project }), /before\/after 真渲染截图.*复用.*仍须独立只读审查/)
})

// #341 平台两段式门禁（#331）自动跑测试，主程只跑定向测试，不再默认重复全量。
const gated = { id: 'proj-demo', name: 'demo', mode: 'repo', testCommand: 'npm test' }
const testRules = prompt => prompt.split('\n').filter(line => /定向测试|全量/.test(line)).join('\n')

for (const [role, build] of [
  ['主程', buildWorkerPrompt],
  ['方案', input => buildWorkerPrompt({ ...input, withPlan: true })],
  ['返工', buildFollowUpPrompt],
]) {
  test(`#341 ${role}提示词要求跑相关定向测试并如实汇报，不得跳过或伪造`, () => {
    for (const project of [gated, { ...gated, testCommand: '' }]) {
      const prompt = build({ todo, project })
      assert.match(prompt, /^- 完工前必须运行与本次改动相关的定向测试（.*`node --test <相关测试文件>`.*分层测试命令.*），确认真实通过，并如实汇报改动文件、执行命令与退出码；不得跳过测试或伪造结果。$/m)
      assert.doesNotMatch(prompt, /完工前运行项目测试命令|修复问题、运行测试验证/)
    }
  })

  test(`#341 ${role}提示词说明默认无需自跑全量，平台门禁分两段自动执行`, () => {
    const rules = testRules(build({ todo, project: gated }))
    assert.match(rules, /^- 默认无需自行运行全量测试（`npm test`），平台门禁会自动执行/m)
    assert.match(rules, /`test:affected`.*审查前先跑受影响的测试（选不出时跑全量），否则审查前直接跑全量/)
    assert.match(rules, /合入前内核确保待合入提交有全量通过记录，没有就补跑/)
    assert.match(rules, /仅当任务书明确要求，或改动属于跨模块 \/ 基础设施、无法定位受影响的测试时才运行/)
    assert.match(rules, /平台门禁是兜底，不能代替定向测试自验/)
    assert.doesNotMatch(rules, /平台不会代跑全量/)
    assert.match(testRules(build({ todo, project: { ...gated, testCommand: ' pytest -q ' } })), /全量测试（`pytest -q`）/)
  })

  test(`#341 ${role}提示词：项目没有可用的全量门禁时不得声称平台会代跑`, () => {
    for (const testCommand of ['', undefined, '  ', 'npm run test:affected', 'npm test -- --list']) {
      const rules = testRules(build({ todo, project: { ...gated, testCommand } }))
      assert.match(rules, /平台不会代跑全量：定向测试通过后，请再运行项目的完整测试/, String(testCommand))
      assert.doesNotMatch(rules, /默认无需自行运行全量|平台门禁会自动执行/, String(testCommand))
    }
  })
}

test('#341 非代码卡与文件夹项目的提示词不带代码测试分工', () => {
  for (const build of [buildWorkerPrompt, buildFollowUpPrompt]) {
    for (const kind of ['question', 'content', 'research', 'ops', 'deploy']) {
      assert.doesNotMatch(build({ todo: { ...todo, kind }, project: gated }), /完工前必须运行|默认无需自行运行全量/, kind)
    }
    assert.doesNotMatch(build({ todo, project: { ...gated, mode: 'workspace' } }), /定向测试|全量测试/)
  }
})

test('#233 主程提示词明确禁止裸跑 TMPDIR=$(mktemp -d) 并指引使用受管入口与带卡号前缀自删', () => {
  const prompt = buildWorkerPrompt({ todo: { ...todo, number: 233 } })
  assert.match(prompt, /禁止裸跑 `TMPDIR=\$\(mktemp -d\) \.\.\.`/)
  assert.match(prompt, /\.agents\/tools\/run-with-temp/)
  assert.match(prompt, /必须带本卡前缀 `ic-k233-\*` 并在退出时自删/)
  assert.match(prompt, /平台测试门禁的目录绝不删改/)
})

test('#261/#262 主程/方案/返工提示词：通用图形化解释纪律（不限于 UI、不把改 UI 等同必须拍板、不绑定特定用户/仓库、不泄露 create_card）', () => {
  const project = { id: 'proj-demo', name: 'demo', mode: 'repo' }
  const cardTodo = { id: 'td-261demo', number: 261, title: '许愿台视觉化', kind: 'code' }
  for (const [role, prompt] of [
    ['主程', buildWorkerPrompt({ todo: cardTodo, project })],
    ['方案', buildWorkerPrompt({ todo: cardTodo, project, withPlan: true })],
    ['返工', buildFollowUpPrompt({ todo: cardTodo, project })],
  ]) {
    assert.match(prompt, /待拍板事项图形化解释纪律/, `${role}: universal heading`)
    assert.match(prompt, /通用规则不限于 UI，图是主体、文字只做结论与图注/, `${role}: universal figure-first rule`)
    assert.match(prompt, /方案确认、业务逻辑\/流程\/状态对比、架构\/数据流取舍、交付验收、部署放行/, `${role}: universal domains`)
    assert.match(prompt, /流程图、状态图、对照图或架构示意图 PNG 图片[\s\S]*不得用纯文字复述代替图示/, `${role}: non-UI visual diagram`)
    assert.match(prompt, /旧\/新配对真渲染截图[\s\S]*before-\*\.png[\s\S]*after-\*\.png[\s\S]*标注关键差异区域/, `${role}: UI paired before/after`)
    assert.match(prompt, /仅改 UI 文件本身并不构成必须停卡等待人类拍板的理由/, `${role}: UI edits alone do not force blocking approval`)
    assert.match(prompt, /evidence\/k261-visual\//, `${role}: neutral card-scoped evidence dir`)
    assert.match(prompt, /save_document[\s\S]*\/api\/repo-asset\?projectId=proj-demo&path=evidence\/k261-visual\/after-main\.png&todoId=td-261demo/, `${role}: verifiable repo-asset registration`)
    assert.match(prompt, /ask_user[\s\S]*evidence\[\]/, `${role}: ask_user evidence`)
    assert.match(prompt, /严禁 HTML\/JS\/iframe.*严禁预选选项.*严禁伪造宿主事实/, `${role}: role & schema redlines`)
    assert.equal(/\bcreate_card\b/.test(prompt), false, `${role}: must not leak Chief-only create_card`)
    assert.doesNotMatch(prompt, /UI 必须我看|特定用户|当前仓库专属/, `${role}: must not bind to specific user or repo`)
  }
  const wsPrompt = buildWorkerPrompt({ todo: cardTodo, project: { id: 'proj-ws', name: 'ws', mode: 'workspace' } })
  assert.match(wsPrompt, /evidence\/k261-visual\//)
  assert.doesNotMatch(wsPrompt, /本卡工作树|独立工作树/)
  const wsFollow = buildFollowUpPrompt({ todo: cardTodo, project: { id: 'proj-ws', name: 'ws', mode: 'workspace' } })
  assert.match(wsFollow, /evidence\/k261-visual\//)
  assert.doesNotMatch(wsFollow, /工作树/)
})

test('#437 没有工作树的卡把图片放系统临时目录并用 save_document 转附件，代码卡仍落盘到 evidence/', () => {
  const project = { id: 'proj-demo', name: 'demo', mode: 'repo', repoPath: '/srv/repo' }
  for (const build of [buildWorkerPrompt, buildFollowUpPrompt]) {
    for (const kind of ['question', 'research', 'ops', 'content', 'deploy']) {
      const prompt = build({ todo: { ...todo, number: 437, kind }, project })
      const saving = prompt.split('\n').filter(line => line.startsWith('  3. 落盘与登记：'))
      assert.equal(saving.length, 1, kind)
      assert.match(saving[0], /没有 git 工作树，图片不要写进项目仓库，存到系统临时目录中本卡的 `ic-k437-\*` 目录/, kind)
      assert.match(saving[0], /`save_document` 正文中用 `!\[说明\]\(本地绝对路径\)` 引用，内核会自动转为附件/, kind)
      assert.match(saving[0], /只引用 `save_document` 返回的文档或附件，不写裸临时路径/, kind)
      assert.doesNotMatch(prompt, /本卡工作树|evidence\/k|\/api\/repo-asset/, kind)
      // When a picture is required does not depend on the kind of card.
      assert.match(prompt, /凡需人类拍板的事项.*必须附.*PNG 图片，不得用纯文字复述代替图示/, kind)
    }
    for (const kind of ['code', 'feature', 'bug']) {
      const prompt = build({ todo: { ...todo, number: 437, kind }, project })
      assert.match(prompt, /图形证据落盘至本卡工作树 `evidence\/k437-visual\/`/, kind)
      assert.doesNotMatch(prompt, /本地绝对路径|裸临时路径/, kind)
    }
  }
  // A planning turn of such a card does not get a worktree either.
  const plan = buildWorkerPrompt({ todo: { ...todo, number: 437, kind: 'research' }, project, withPlan: true })
  assert.match(plan, /图片不要写进项目仓库/)
  assert.doesNotMatch(plan, /evidence\/k437/)
})

test('#437 提问红线在每份执行与审查提示词里各写一次：不代拍板、不预选、禁 iframe、不伪造', () => {
  const project = { id: 'proj-demo', name: 'demo', mode: 'repo', requireUiConfirm: true }
  for (const build of [buildWorkerPrompt, input => buildWorkerPrompt({ ...input, withPlan: true }), buildFollowUpPrompt, buildReviewPrompt]) {
    for (const kind of ['code', 'research', 'ops']) {
      const prompt = build({ todo: { ...todo, kind }, project })
      for (const words of ['不得代替用户拍板', '严禁 HTML/JS/iframe', '严禁预选选项', '严禁伪造宿主事实']) {
        assert.equal(prompt.split(words).length - 1, 1, `${kind}: ${words}`)
      }
    }
  }
})

test('#437 交付措辞只有一种说法：回复写要点，长内容只写进文档', () => {
  for (const kind of ['code', 'research']) {
    const prompt = buildWorkerPrompt({ todo: { ...todo, kind } })
    assert.match(prompt, /本轮最终回复写结论要点、关键证据位置与文档链接，长报告、逐行日志和大表用 `save_document` 写入文档，不在回复里再抄一遍/)
    assert.doesNotMatch(prompt, /完整进展与结论写在本轮最终回复中/)
  }
})

test('#261/#262 总管首轮指令、规则热更新与自动唤醒：通用待拍板图形化纪律 + 仅对真正需拍板项阻断 + 守住人类拍板与不可伪造边界', () => {
  const chiefFirst = buildChiefInstructions({ settings: { chiefReplyMaxChars: 1200, charter: '章程正文' } })
  const chiefNotice = buildChiefRulesUpdateNotice({ settings: { chiefReplyMaxChars: 1200, charter: '章程正文' } })
  for (const [label, text] of [['首轮指令', chiefFirst], ['热更新', chiefNotice]]) {
    assert.ok(text.includes(VISUAL_DECISION_RULES_HEADING), `${label}: visual rules section`)
    assert.match(text, /覆盖全部待拍板卡片类型 `decision` \/ `plan` \/ `delivery`，不限于 UI/, `${label}: covers decision/plan/delivery universally`)
    assert.match(text, /以图形化表达为主体、文字只做简洁结论与图注，禁止仅用纯文字复述代替图形化解释/, `${label}: figure-first & forbid text-only repetition`)
    assert.match(text, /流程图、状态图、对照图或架构\/数据流示意图 PNG 图片/, `${label}: flowchart/state/comparison PNG`)
    assert.match(text, /旧\/新配对真渲染截图[\s\S]*before\/after/, `${label}: UI before/after`)
    assert.match(text, /仅修改 UI 文件或附带视觉证据本身不是必须人类拍板与阻塞自动合入的理由/, `${label}: UI scope & visual evidence alone do not force blocking`)
    assert.match(text, /requireUiConfirm/, `${label}: mentions opt-in project policy`)
    assert.match(text, /get_delivery_snapshot[\s\S]*evidence\.images[\s\S]*save_document[\s\S]*\/api\/repo-asset[\s\S]*create_card/, `${label}: chief verification & backfill`)
    assert.match(text, /先展示对比图\/图示证据，再给简洁结论、图注与待拍板项/, `${label}: visual before conclusion`)
    assert.match(text, /严禁伪造 `facts`.*严禁预选选项.*拍板\/暂搁\/拒绝仅由人类用户执行/, `${label}: human-only & no-forge redlines`)
    assert.doesNotMatch(text, /UI 必须我看|特定用户|当前仓库专属/, `${label}: must not bind to specific user or repo`)
  }
  const wakeBuild = buildAutomatedWakePrompt({
    trigger: 'build_completed',
    todo: { id: 'td-261w', number: 261, title: '视觉交付', phase: 'review', kind: 'code' },
    project: { id: 'proj-demo', name: 'demo', mode: 'repo' },
  })
  assert.match(wakeBuild, /仅改 UI 或带图本身不阻塞审查与自动合入/)
  assert.match(wakeBuild, /get_delivery_snapshot[\s\S]*evidence\.images/)
  const wakePlan = buildAutomatedWakePrompt({
    trigger: 'plan_ready',
    todo: { id: 'td-261w', number: 261, title: '方案确认', phase: 'confirm', kind: 'code' },
    project: { id: 'proj-demo', name: 'demo', mode: 'repo' },
  })
  assert.match(wakePlan, /流程图\/状态图\/对照图[\s\S]*图是主体/)
  const wakeAsk = buildAutomatedWakePrompt({
    trigger: 'ask_user',
    todo: { id: 'td-261w', number: 261, title: '视觉决策', phase: 'confirm', kind: 'code' },
    project: { id: 'proj-demo', name: 'demo', mode: 'repo' },
  })
  assert.match(wakeAsk, /流程图、对照图或对比截图[\s\S]*先给图示再给简洁结论与单一决策问句/)
})
