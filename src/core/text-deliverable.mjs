// Non-code card semantics and text deliverable sufficiency judge (zero external dependencies).
// Covers `question` / `content` / `deploy` (plus legacy aliases `research` / `ops`).
//
// Rules evaluated in order by `judgeTextDeliverable`:
//   0a. plan_only        (#348) a short reply that opens (zero tool calls) or closes with what the worker is about to
//                       do and states no conclusion, result or document reference.
//   0b. document_missing (#348) the spec asks for the report to be stored with save_document, but the card has no
//                       document, the reply cites none, and the reply itself is not a full report.
//   1. too_short        fewer than MIN_DELIVERABLE_CHARS (40) non-whitespace characters.
//   2. intent_tail      the reply ends with the worker's own planned next step ("接下来我去… / I'll…")
//                       without stating a completed result or handing advice to the reader.
//   3. no_evidence      for question / research / deploy (not content): zero tool calls in this round
//                       and no concrete reference in the text (code span/block, file path, URL, commit id, exit code).
//                       A `question` answered directly with a reason is exempt from 1 (from 30 characters) and 3.
//   4. no_deploy_proof  for deploy only: reply states nothing was executed, or lacks both command output
//                       (fenced block / `$ cmd`) and a completed measurement clause (HTTP status / exit code / check result).

export const VALID_TODO_KINDS = Object.freeze(['code', 'question', 'content', 'deploy', 'research', 'ops'])
export const CODE_TODO_KINDS = Object.freeze(['code', 'feature', 'bug'])
export const MIN_DELIVERABLE_CHARS = 40
const MIN_DIRECT_ANSWER_CHARS = 30
const PLAN_ONLY_MAX_CHARS = 200
// Above the 1200-character reply summary that usually accompanies a saved document.
const FULL_REPORT_MIN_CHARS = 1500
const FULL_REPORT_MIN_SECTIONS = 3

export function isCodeKind(kind) {
  const k = String(kind || '').trim().toLowerCase()
  return k === 'code' || k === 'feature' || k === 'bug'
}

export function normalizeTodoKind(raw, fallback = 'code') {
  const val = String(raw || '').trim().toLowerCase()
  if (isCodeKind(val)) return 'code'
  if (VALID_TODO_KINDS.includes(val)) return val
  return fallback
}

export function isTextDeliverableKind(kind) {
  const k = String(kind || '').trim().toLowerCase()
  return k === 'question' || k === 'content' || k === 'research'
}

export function isDeployKind(kind) {
  return String(kind || '').trim().toLowerCase() === 'deploy'
}

export function isOpsKind(kind) {
  return String(kind || '').trim().toLowerCase() === 'ops'
}

export function isNoCodeKind(kind) {
  const k = String(kind || '').trim().toLowerCase()
  return isTextDeliverableKind(k) || isDeployKind(k) || isOpsKind(k)
}

const INTENT_TAIL = /(?:接下来|下一步|稍后|随后|马上|即将|现在开始|开始(?:修改|动手|实现|排查|执行|阅读|检查)|我将|我会|我先|我去|我来|让我|准备(?:修改|动手|实现|排查|执行|查看)|打算(?:修改|动手|实现|排查|执行)|然后(?:修改|提交|实现|执行|部署)|\b(?:I(?:'ll| will| am going to)|let me|next,?\s+I(?:'ll| will)|going to)\b)[^。！!？?\n]{0,80}$/i
const ADVICE_LEAD = /^(?:因此|所以|综上|故|最后|然后|下一步|接下来|后续)?[\s：:]*(?:建议|推荐|请(?:你|您|用户|总管|确认|决定|验收|查看)|由(?:你|您|用户|总管)|待(?:你|您|用户|总管)?(?:确认|拍板|决定|验收))/
const RESULT_MARK = /已(?:经)?(?:完成|部署|上线|发布|合并|修复|验证|通过|生效)|HTTP(?:\/[\d.]+)?\s*[:：=]?\s*[1-5]\d\d|返回\s*[1-5]\d\d\b|\b(?:rc|exit(?:\s*code)?|GATE_RC)\s*[=:]\s*-?\d|退出码/i
const OWN_PLAN = /我(?:将|会|先|去|来|再|准备|打算|马上|接着)|让我|将去|\bI(?:'ll| will| am going to)\b|\blet me\b|\bgoing to\b/i
const FUTURE_WORD = /接下来|下一步|稍后|随后|马上|即将|将要|将会|准备|打算|再去|现在开始|开始(?:修改|动手|实现)|\bwill\b/i

const CODE_REFERENCE = /`[^`\n]+`|```/
const FILE_REFERENCE = /(?:[\w.@~-]+\/){2,}[\w.@-]+|(?:[\w.@~-]+\/)+[\w@-]+\.\w{1,6}\b|[\w@-]+\.(?:mjs|cjs|js|jsx|ts|tsx|json|md|py|sh|ya?ml|toml|sql|css|html|go|rs|java|kt|swift|vue|txt|log|conf|env|lock)(?::\d+)?\b/
const URL_REFERENCE = /https?:\/\/[^\s)）]+/i
const COMMIT_OR_EXIT = /\b[0-9a-f]{7,40}\b|\b(?:rc|exit(?:\s*code)?|GATE_RC)\s*[=:]\s*-?\d|退出码/i

const COMMAND_OUTPUT = /```[\s\S]*?\S[\s\S]*?```|^\s*\$\s+\S+/m
const NOT_EXECUTED = /(?:尚未|还没有?|暂未)(?:真正|实际)?(?:执行|部署|上线|动手|发布|运行)|\bnot\s+(?:yet\s+)?(?:been\s+)?(?:deployed|executed|run|applied)\b|\bhaven'?t\s+(?:yet\s+)?(?:deployed|run|executed)\b/i
const NOT_YET = /(?:^|[要需先得须])\s*等(?![于等级])|等[^，,。]*?(?:再|才|后)|等待|有待|待(?:你|您|用户|总管|确认|验证|校验|检查|部署|上线|执行|健康|冒烟)|后(?:再|才|即可|就可以)|如果|假如|倘若|一旦|若(?!干)|(?<!不)需要|需(?=先|等|要|再)|计划|打算|准备|即将|将(?:会|要)?/i

const HTTP_STATUS = /HTTP(?:\/[\d.]+)?\s*[:：=]?\s*[1-5]\d\d\b|状态码\s*[:：=]?\s*[1-5]\d\d\b|status\s*[:：=]?\s*[1-5]\d\d\b/i
const REQUEST_ANSWER = /(?:返回|响应|输出)\s*(?:了\s*)?(?:HTTP\s*)?[1-5]\d\d\b/i
const EXIT_CODE = /\b(?:rc|exit(?:\s*code)?|GATE_RC)\s*[=:]\s*-?\d+|退出码\s*[:：=]?\s*-?\d+/i
const CHECK_RESULT = /(?:健康检查|冒烟|health|smoke|服务|容器|进程|部署|上线|发布|版本)[^，,。；;]{0,20}(?:已通过|通过|正常|成功|生效|运行中|healthy|ok\b|running\b)/i
const MEASURED = [HTTP_STATUS, REQUEST_ANSWER, EXIT_CODE, CHECK_RESULT]

// #348 "先说结论" and "先给答案" introduce an answer, "先前 / 先后 / 先进" are ordinary words.
const PLAN_LEAD = /^(?:(?:好的?|收到|明白|了解)[，,。！!\s]*)?(?:(?:那么?|我们?|这次|这轮|本轮|现在)[，,\s]*)*(?:先(?![前后决进例说讲]|给出?(?:结论|答案)|回答)|接下来|接着|随后|马上|即将|下一步(?:我|先|会|将|准备|打算|继续)|准备(?:先|做|去|开始|修改|排查|核对|执行)|打算|将(?:先|会|继续)|会(?:先|继续)|开始(?:修改|动手|实现|排查|执行|阅读|检查|核对))|^我们?(?:将|会|来|去)/
// Written copy may itself open with "即将上线" or "我们将推出", so on a content card a plan must also name the work.
const WORK_VERB = /^[^，,。：:]{0,12}(?:核对|复测|检查|排查|梳理|整理|收集|加载|分析|[读查跑看写改补做])/
const ANSWER_CLAUSE = /^(?:因此|所以|综上|故|下一步|接下来|后续)?[\s：:]*(?:不?建议|不?推荐|(?:结论|答案)(?:是|为|[：:])|应(?:该|当)?选|选(?:择|用)?\s*(?:方案|选项)?\s*[A-Z甲乙丙])/
const DONE_CLAUSE = /已(?:经)?把|(?:已经?|都|全部?)[^，,]{0,6}[改跑写做修查测]完(?!后|之后|再|时)|[改跑写做修查测]完了(?!后|之后|再|就)|通过(?:了|$)|完毕|无误|属实|(?:没有|未)发现|确认(?:是|为|[：:])/
// "记录退出码" and "汇总已完成的数据" name a result without giving one; an exit code counts only with its value.
const RESULT_NAME = /退出码|已(?:经)?[\u4e00-\u9fff]{2}的/g
const EXIT_VALUE = new RegExp(`${EXIT_CODE.source}|退出码\\s*(?:都|均)?(?:为|是)\\s*-?\\d`, 'i')
// "先核对了 / 先跑过" reports work already done.
const PAST_LEAD = /^先[^，,。]{0,8}(?:了(?!解)|过(?![一滤程]))/
const UNSETTLED = /是否|能否|有没有|是不是|确保|保证|直到|^(?:再|然后)/
const DIRECT_ANSWER = /^(?:结论(?:是|为)?[：:，,\s]*)?(?:不?建议|不?推荐|应(?:该|当)?选|选(?:择|用)?\s*(?:方案|选项)?\s*[A-Z甲乙丙]|先(?:做|上|选|改)\s*(?:方案|选项)?\s*[A-Z]\d{0,2}(?=[，,：:。])|(?:不?可以|不行|不?能|不?需要|不用|不必|是的?|不是|不?会)[，,。：:])/
const REASON = /因为|由于|理由|原因|所以|因此/
// Only "因为 / 由于" opening a clause gives a reason. "定位卡顿的原因" and "确认是不是因为缓存" name what is still to be found.
const ORDER_REASON = '[，,；;：:（(—]\\s*(?:因为|由于)'
// "先合入再部署，因为…" and "先做迁移，再启动服务，因为…" answer a question about order; "先核对 X 再看 Y，因为…" and
// "先做复测，再对比，因为…" are still the worker's own investigation.
const ORDER_ANSWER = new RegExp('^先(?!看|读|查|搜|翻|核|确认|复测|重测|检查|排查|梳理|收集|了解|加载|分析|整理|跑(?![^，,。]{0,6}(?:迁移|初始化|安装))'
  + `|[做跑](?=(?:(?!${ORDER_REASON})[^。\\n])*(?:复测|重测|核对|排查|调研|分析|对比|梳理|采样|计时|测量|实验|报告)))`
  + `[^。\\n]{1,40}(?:再|然后|后)[^。\\n]*${ORDER_REASON}`)

const DOCUMENT_REFERENCE = /\/api\/documents\/([A-Za-z0-9_-]{4,80})/g
const REPORT_NOUN = '(?:报告|方案|文档|材料|结论|总结|清单|report)'
const SAVE_VERB = '(?:保存|另存|落盘|落库|入库|归档|存(?:入|到|进|成|为|档)|写[入进]|放[入进]|save(?!_)|store)'
const SAVE_ACTION = new RegExp(SAVE_VERB, 'i')
const SAVED_THING = /报告|方案|文档|材料|结论|总结|清单|结果|成果|全文|正文|交付物|知识库|reference|report/i
const REPORT_QUALIFIER = '(?:一份|一篇|完整|最终|正式|全部|详细|Markdown|MD)'
const SAVE_DIRECTIVES = [
  // 用 save_document 保存报告
  `save_document\`?[^。；;\\n的]{0,24}${SAVE_VERB}`,
  // 用 save_document 把本轮的调研报告写入知识库: any short object that names a report, "的" and modifiers included
  `save_document\`?\\s*(?:工具\\s*)?(?:把|将)[^，,。！!？?；;\\n]{0,20}(?:${SAVED_THING.source})[^，,。！!？?；;\\n]{0,10}${SAVE_VERB}`,
  // save_document 完整报告, save_document 完整的调研报告, save_document 调研报告
  `save_document\`?\\s*(?:工具\\s*)?(?:将|把|提交|产出|输出|写)?\\s*(?:(?:${REPORT_QUALIFIER}|的|\\s)*${REPORT_NOUN}|${REPORT_QUALIFIER}[^，,。！!？?；;\\n]{0,12}${REPORT_NOUN}|(?:调研|分析)报告)`,
  // 将报告保存到知识库，必须使用 save_document
  `${SAVE_VERB}[^。；;\\n]{0,30}(?:使?用|通过|调用|走|经|with|using|via|[（(])\\s*\`?save_document(?![\`\\s]*(?:工具)?\\s*(?:的|返回))`,
  // 调用 save_document 后贴 reference
  'save_document`?[^。；;\\n]{0,24}[贴附][^。；;\\n]{0,10}reference',
].map(source => new RegExp(source, 'i'))
// Stated in a sentence of its own: "把报告保存到知识库。必须使用 save_document。"
const MUST_USE_TOOL = /(?:必须|务必|一定要|须|要求)\s*(?:使?用|调用|通过)\s*`?save_document/i
// The tool is the subject of a question or of the investigation, not the way to deliver.
const ASKS_ABOUT_TOOL = /(?:怎么|怎样|如何|为什么|为何|是否|能否|可否|能不能|要不要)\s*(?:去|来)?(?:使?用|调用|通过)?\s*`?save_document|(?:解释|介绍|说明|讲讲|讲解|了解|调查|排查|检查|阅读|查看|梳理|测试)(?:一下)?\s*`?save_document|save_document`?[^并且]{0,24}(?:(?<!说明|写明|写清|列出|给出|解释)(?:怎么|怎样|如何|为什么|是否|能否)|用法|是什么|什么意思|什么作用|什么用|含义|的作用)/i
// The tool is optional, conditional, forbidden, or only mentioned as the way to attach images.
const SAVE_OPTIONAL = /(?:无需|无须|毋须|不需要|不必|不用|不要|没必要|不强制|禁止|勿|可选|可用|可以|也可)[^，,]{0,20}save_document|(?:如需|如果|如出图|若(?!干)|超长|(?<!不)超过|过长|必要时)[^。；;\n]{0,30}save_document|(?<![和与及、]\s*)(?:图片|截图|附图)(?:都|均|经|由|通过|使?用|\s)*`?save_document|save_document`?\s*(?:等|引用|转附件|成文档|[/、])/i
// The worker's own words that the report or its data is still to come, wherever they appear in the text.
const NOT_DONE = '(?:还没有?|还未|尚未|仍未)'
const REPORT_WORD = '(?:正式|完整|最终|总|这份|本|调研|交付)*报告'
const UNFINISHED = new RegExp([
  '报告(?:之)?前(?:还|仍|尚)(?:差|缺|需|要|得|有)',
  `(?:${NOT_DONE}|没有?|未)(?:开始|来得及|能|动手)?(?:写|完成|整理|产出|生成|保存|提交)(?:完|好|出)?${REPORT_WORD}`,
  `报告(?:也|都)?(?:${NOT_DONE}|没有?|未)(?:开始|来得及)?(?:写(?=完|好|[。，,；;：:、\\s]|$)|完成|整理|产出|保存|提交)`,
  `待(?:写|补|完成|整理|产出|提交)的?${REPORT_WORD}|报告待(?:写|补|完成|整理)`,
  `(?:数据|结果)(?:也|都)?${NOT_DONE}(?:来得及)?(?:汇总|整理|收集|采集|补|跑|看|齐|出来|拿到|写)|待汇总`,
].join('|'))
const BEFORE_REPORT = /报告(?:之)?前(?:还|再)?(?:要|需|得)?先/
const REPORT_SECTION = /^[^\S\n]*(?:#{1,6}\s+\S.*|\*\*[^*\n]+\*\*[：:]?\s*|[一二三四五六七八九十]+、\S.*)$/gm

const HINTS = {
  plan_only: '回复只写了准备做什么，没有结论、文档引用或产物，请在原会话继续执行并交付结果',
  document_missing: '任务书要求用 save_document 保存报告，但本卡没有关联文档，正文也不是完整报告。请先用 save_document 保存完整报告并在回复中贴出返回的 reference',
  too_short: `有效内容不足 ${MIN_DELIVERABLE_CHARS} 字，不能作为完整成果交付`,
  intent_tail: '回复以「接下来 / 我将 / 我先 / 让我…」等计划句结尾，尚未产出实际成果',
  no_evidence: '本轮没有任何工具调用，回复里也未引用具体文件、命令输出或来源，无法核对',
  no_deploy_proof: '部署报告缺少实际命令输出片段、HTTP 状态码或部署后校验结果，缺少部署已执行的证据',
}

export function lastSentence(text) {
  const t = String(text || '').trim().replace(/(?<![。！!？?…\s])[。！!？?…\s]+$/, '')
  const cut = Math.max(t.lastIndexOf('。'), t.lastIndexOf('！'), t.lastIndexOf('!'), t.lastIndexOf('？'), t.lastIndexOf('?'), t.lastIndexOf('\n'))
  return t.slice(cut + 1)
}

function clauses(text) {
  return String(text || '').split(/[。！!？?\n，,；;]+/).map(part => part.trim()).filter(Boolean)
}

export function endsWithIntent(text) {
  const t = String(text || '').trim()
  if (!t || /[？?]$/.test(t)) return false
  return INTENT_TAIL.test(lastSentence(t))
}

export function statesResultOrAdvice(sentence) {
  if (OWN_PLAN.test(sentence)) return false
  const parts = clauses(sentence)
  const tail = parts[parts.length - 1] || ''
  if (ADVICE_LEAD.test(tail)) return true
  return RESULT_MARK.test(tail) && !FUTURE_WORD.test(sentence)
}

export function hasConcreteReference(text) {
  const t = String(text || '')
  return CODE_REFERENCE.test(t) || FILE_REFERENCE.test(t) || URL_REFERENCE.test(t) || COMMIT_OR_EXIT.test(t)
}

// Several patterns allow optional spaces in adjacent places and would backtrack for seconds or minutes on a long run.
const collapseSpaces = text => String(text || '').replace(/[^\S\n]+/g, ' ')

// Engine notices arrive as blockquotes ahead of the reply and say nothing about the work.
function ownText(text) {
  return collapseSpaces(text).replace(/^ ?>.*$/gm, '').trim()
}

const visibleChars = text => text.replace(/\s+/g, '').length
const startsWithPlan = sentence => PLAN_LEAD.test(sentence.replace(/^[\s#*_`-]+/, ''))

// A conclusion, a finished result or a cited document, outside the clauses that describe the plan itself. Inside a
// planned sentence only a value or a reference counts: "先复测，确认无误，再写报告" has confirmed nothing yet.
function statesOutcome(text) {
  return text.split(/[。！!？?\n]+/).some(sentence => {
    const planned = startsWithPlan(sentence) && !PAST_LEAD.test(sentence.trim())
    return clauses(sentence).some(c => {
      if (ANSWER_CLAUSE.test(c)) return !FUTURE_WORD.test(c.replace(/^(?:下一步|接下来)/, ''))
      if (startsWithPlan(c) || UNSETTLED.test(c) || NOT_YET.test(c) || FUTURE_WORD.test(c)) return false
      return RESULT_MARK.test(c.replace(RESULT_NAME, '')) || EXIT_VALUE.test(c)
        || citedDocumentIds(c).length > 0 || (!planned && DONE_CLAUSE.test(c))
    })
  })
}

/** Document ids cited in a reply, as a Markdown reference or a bare API path. */
export function citedDocumentIds(text) {
  return [...new Set(Array.from(String(text || '').matchAll(DOCUMENT_REFERENCE), m => m[1]))]
}

/** #348 A short reply that announces work instead of reporting it. */
export function isPlanOnly(text, toolCalls = 0, kind = '') {
  const t = ownText(text)
  if (!t || visibleChars(t) > PLAN_ONLY_MAX_CHARS) return false
  if (isDirectAnswer(t) || statesOutcome(t)) return false
  const announces = part => startsWithPlan(part) && (kind !== 'content' || WORK_VERB.test(part))
  return (Number(toolCalls) < 1 && announces(t)) || announces(lastSentence(t).trim())
}

/** #348 The task orders its report stored with save_document (not optionally, not only for images, not as a question). */
export function requiresSavedDocument(spec) {
  const orders = collapseSpaces(spec).split(/(?<=[。！!？?；;\n])/)
    .map(part => (/[？?]$/.test(part) ? '' : part.split(/[，,]/).filter(c => !ASKS_ABOUT_TOOL.test(c)).join('，')))
    .filter(part => part && !SAVE_OPTIONAL.test(part))
  return orders.some(part => (SAVED_THING.test(part) && SAVE_DIRECTIVES.some(re => re.test(part)))
    || (MUST_USE_TOOL.test(part) && orders.some(p => SAVED_THING.test(p) && SAVE_ACTION.test(p))))
}

/** #348 The reply carries the whole report itself: long, in sections, and not cut off at a planned step. */
export function isFullReport(text) {
  const t = ownText(text).replace(/```[\s\S]*?(?:```|$)/g, '')
  if (visibleChars(t) < FULL_REPORT_MIN_CHARS) return false
  const last = lastSentence(t).trim()
  if (UNFINISHED.test(t) || BEFORE_REPORT.test(last)) return false
  if (PLAN_LEAD.test(last) || (endsWithIntent(t) && !statesResultOrAdvice(last))) return false
  return (t.match(REPORT_SECTION) || []).length >= FULL_REPORT_MIN_SECTIONS
}

/** A short question answered outright, with the reason ("建议选 B，因为…", "先合入再部署，因为…"). */
export function isDirectAnswer(text) {
  const t = ownText(text)
  return t.length >= MIN_DIRECT_ANSWER_CHARS && ((DIRECT_ANSWER.test(t) && REASON.test(t)) || ORDER_ANSWER.test(t))
}

export function hasDeployProof(text) {
  const t = String(text || '')
  if (NOT_EXECUTED.test(t)) return false
  if (COMMAND_OUTPUT.test(t)) return true
  return clauses(t).some(c => MEASURED.some(re => re.test(c)) && !NOT_YET.test(c))
}

export function isSubstantiveReport(text, toolCalls = 0) {
  const t = String(text || '').trim()
  if (t.replace(/\s+/g, '').length < MIN_DELIVERABLE_CHARS) return false
  if (endsWithIntent(t) && !statesResultOrAdvice(lastSentence(t))) return false
  return Number(toolCalls) >= 1 || hasConcreteReference(t)
}

/**
 * Evaluate whether a non-code / deploy turn reply is a sufficient deliverable.
 * `hasDocument`: the card owns a document, or the reply cites one that exists.
 * @param {{ text: string, kind?: string, toolCalls?: number, spec?: string, hasDocument?: boolean }} input
 * @returns {{ ok: boolean, reason: ''|'plan_only'|'document_missing'|'too_short'|'intent_tail'|'no_evidence'|'no_deploy_proof', hint: string }}
 */
export function judgeTextDeliverable({ text = '', kind = 'question', toolCalls = 0, spec = '', hasDocument = false } = {}) {
  const t = String(text || '').trim()
  const k = String(kind || 'question').trim().toLowerCase()
  const fail = reason => ({ ok: false, reason, hint: HINTS[reason] })
  if (isPlanOnly(t, toolCalls, k)) return fail('plan_only')
  if (!hasDocument && requiresSavedDocument(spec) && !isFullReport(t)) return fail('document_missing')
  const answered = k === 'question' && isDirectAnswer(t)
  if (!answered && t.replace(/\s+/g, '').length < MIN_DELIVERABLE_CHARS) return fail('too_short')
  const last = lastSentence(t).trim()
  const orderAnswer = answered && ORDER_ANSWER.test(last) && !OWN_PLAN.test(last)
  if (endsWithIntent(t) && !statesResultOrAdvice(last) && !orderAnswer) return fail('intent_tail')
  if (k !== 'content' && !answered && Number(toolCalls) < 1 && !hasConcreteReference(t)) return fail('no_evidence')
  if (k === 'deploy' && !hasDeployProof(t)) return fail('no_deploy_proof')
  return { ok: true, reason: '', hint: '' }
}
