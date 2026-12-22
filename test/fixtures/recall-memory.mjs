// #298 synthetic memory snapshot for task relevance. Every ID, name, path and task is fixture data.
// Ages follow list position, never task content, so the recency baseline hits some answers by chance.
export const clock = Date.parse('2026-12-01T00:00:00Z')
const harbor = 'proj-harbor'
const delta = 'proj-delta'
const rows = []
function add(id, category, title, content, extra = {}) {
  const age = 1 + rows.length * 37 % 181
  rows.push({
    id: 'mem-' + id, scope: 'project', scopeId: harbor, category, status: 'approved', archivedAt: 0,
    createdAt: clock - (age + 1) * 86_400_000, updatedAt: clock - age * 86_400_000, title, content, ...extra,
  })
}
const everyone = { scope: 'global', scopeId: '' }
const c = (...args) => add(args[0], 'convention', ...args.slice(1))
const p = (...args) => add(args[0], 'pitfall', ...args.slice(1))
const d = (...args) => add(args[0], 'decision', ...args.slice(1))
const a = (...args) => add(args[0], 'architecture', ...args.slice(1))

c('c01', '测试门禁：npm test 全量通过才可交付', '交付前跑全量 npm test，零失败才算通过，被跳过的用例不计入通过。')
p('p01', '真渲染用例并发等锁超时', '多路并行跑页面测试时 Chromium 互相抢锁，等待超过上限就失败。用 HARBOR_RENDER_SLOTS 调整槽位数，锁逻辑在 test/helpers/render-lock.mjs。')
d('d01', '订单号改用雪花算法生成', '弃用数据库自增号，订单号由 src/shared/snowflake.mjs 生成，避免多节点冲突。')
c('c02', '提交信息格式 feat(#卡号): 摘要', '提交信息以类型和卡号开头，正文说明动机，不写流水账。')
a('a01', '同步流水线分拉取、规整、落库三段', 'src/sync/pipeline.mjs 把一次同步拆成三个阶段，每段可以单独重跑。')
p('p02', '批量写入遇 SQLITE_BUSY', '大批导入与同步同时写库会报 SQLITE_BUSY。写操作统一包 withRetry，并把 busy_timeout 设为 5000。')
c('c03', '分支命名 harbor/<卡号>-<主题>', '每张卡在独立工作树的独立分支上开发，分支名带卡号。')
c('c04', '数据库加列只追加在迁移清单末尾', '新增列写进 src/store/migrations 的最后一条，不改动已经发布的迁移。')
p('p03', '按本地时区切日导致跨日订单重复统计', '报表按服务器时区切分日期，零点前后的订单会被算两次。toLocaleString 不带 timeZone 会差八小时。')
d('d02', '同步批量上限定为 200', '每批最多处理 200 条，由 HARBOR_SYNC_BATCH 控制，超过后拆成多批。')
c('c05', '错误码登记：errors.mjs 与 docs/errors.md 同步', '新增错误码必须同时登记 src/shared/errors.mjs 和 docs/errors.md，字段逐项一致。')
a('a02', '存储层单写连接加只读副本', 'src/store/db.mjs 只开一个写连接，查询走只读连接，避免写锁争用。')
p('p04', '工作树 node_modules 软链主仓', '工作树的 web/node_modules 默认软链到主仓，升级依赖前要换成独立目录再安装。')
c('c06', 'README 中英双语结构锁步', 'README.md 与 README.en.md 的标题序列和表格行数保持一致，改一份同步另一份。')
c('c07', '前端改动必须真渲染并截图验收', '界面改动用无头浏览器实际渲染后截图，语法检查不算验证。')
p('p05', '回调验签必须用原始请求体', '先 JSON.parse 再序列化会改变字节，签名对不上。verifySignature 在 src/api/webhook.mjs，读取未解析的 body。')
d('d03', '对账窗口定在次日凌晨两点', '每日对账在次日 02:00 启动，核对前一自然日的订单与流水。')
c('c08', '临时目录统一走 run-with-temp 并带卡号前缀', '测试临时根由 run-with-temp 创建并在退出时自删，禁止裸用 mktemp。')
p('p06', '按更新时间翻页会漏行', '同一毫秒内有多行时，只用 updated_at 作游标会跳过记录。listOrders 的游标要同时带上 id。')
a('a03', '事件总线与发件箱表', '进程内事件用 EventEmitter 分发，需要可靠投递的事件先写 outbox 表再发送。')
c('c09', '公开面零命中：私有路径与密钥不得入库', '提交前跑 privacy-scan，公开文件不得出现本机路径、令牌或内部主机名。')
c('c10', '生产部署必须人工放行', '部署到生产前须由负责人明确放行，合并进主干不等于上线。')
p('p07', '限流计数重启后清零', '限流窗口只存在内存里，进程重启后额度被重新放开。src/api/rate-limit.mjs 需要把计数落到 kv 表。')
d('d04', '归档数据保留 180 天', '超过 180 天的归档订单由清理任务删除，删除前导出备份。')
c('c11', '接口变更同步 docs/API.md 与变更日志', '改动对外接口时同时更新 docs/API.md 和 CHANGELOG.md。')
p('p08', '重复加列导致迁移失败', 'ensureColumn 第二次执行会报列已存在。先查 PRAGMA table_info 再决定是否加列。')
c('c12', '新增环境变量登记 docs/CONFIG.md，统一 HARBOR_ 前缀', '环境变量以 HARBOR_ 开头，登记默认值和取值范围。')
a('a04', '控制台用服务端推送做增量刷新', 'src/api/sse.mjs 向控制台推送增量事件，页面按版本号合并。')
p('p09', '常驻进程文件句柄耗尽', 'launchd 默认只给 256 个句柄，长时间运行后报 EMFILE。plist 里要设 SoftResourceLimits。')
c('c13', '时间展示统一北京时间 24 小时制', '给用户看的时间一律按 Asia/Shanghai 输出，不依赖系统时区。')
d('d05', '鉴权改为十五分钟短期令牌', '访问令牌有效期 15 分钟，配合刷新令牌续期，旧的长期密钥停用。')
c('c14', '金额字段以分为单位的整数存储', '金额在存储和计算时用整数分，展示时再换算为元。')
p('p10', '金额用浮点累加出现分差', '0.1 加 0.2 这类累加会在汇总时多出或少一分。入库前用 toCents 换成整数。')
c('c15', '日志输出必须经过脱敏', '写日志前统一调用 redactSecrets，令牌与密钥不得原样落盘。')
a('a05', '同步前后的插件钩子', '插件可以注册 beforeSync 和 afterSync，在规整阶段前后改写数据。')
p('p11', '错误日志打印了完整令牌', '异常对象里带着请求头，直接打印会把令牌写进日志。统一走 src/shared/redact.mjs 的 redactSecrets。')
c('c16', '后端禁止引入第三方运行依赖', '后端只用 Node 内置模块，构建依赖隔离在 web 目录。')
d('d06', '报表导出只支持 CSV', '不做表格软件的专有格式，导出统一为带表头的 CSV。')
c('c17', '测试禁用固定 sleep，改用确定性门', '异步测试用握手门和有界等待，不写固定毫秒的延时。')
p('p12', '导出表格的公式注入', '单元格以等号开头会被表格软件当成公式执行。escapeCsvCell 要在前面补单引号。')
c('c18', '护栏改动须做变异验证', '给护栏和状态机加用例时，用 mutate 工具按清单跑红绿验证。')
a('a06', '配置分三层覆盖', 'src/config.mjs 按默认值、配置文件、环境变量的顺序合并，后者覆盖前者。')
p('p13', '同步任务重叠执行', '上一轮同步还没结束，下一轮定时又启动，造成重复写入。src/sync/scheduler.mjs 用 runExclusive 保证单飞。')
c('c19', '审查结论绑定提交 SHA', '审查通过只对被审的那次提交有效，之后有新提交须重新审查。')
d('d07', '失败重试五次后进入死信', '同一条消息最多重试 5 次，仍失败则写入死信表等待人工处理。')
c('c20', '迁移脚本必须幂等可重跑', '迁移在任意中断点重跑结果一致，先探测再变更。')
p('p14', '热点键同时过期引发缓存击穿', '大量请求同时回源会压垮数据库。src/cache/hot-keys.mjs 用单飞加随机过期时间。')
c('c21', '共享文案键改动同步录制夹具', '改 i18n 共享键时同步 test/fixtures/recorded 下的键清单。')
a('a07', '死信表与重放工具', '失败消息进入 dead_letters 表，scripts/replay-dead-letters.mjs 可以按编号重放。')
p('p15', '布尔环境变量把 false 当真', 'HARBOR_DRY_RUN=false 是非空字符串，直接判断会当成开启。统一用 parseBoolEnv 解析。')
c('c22', '附件大小与类型上限只有一个来源', '上传限制只在 src/shared/attachment-limits.mjs 定义，前后端共用。')
d('d08', '库存扣减采用乐观锁', '扣减时比较 version 列，冲突则重读后重试，不使用行级悲观锁。')
c('c23', '定时任务必须登记到 schedules 表', '新增周期任务通过调度表登记，不在代码里私设定时器。')
p('p16', '合并后残留冲突标记', '解决冲突时漏删标记行，文件仍能通过语法检查。scripts/check-conflict-markers.mjs 在合并前扫描。')
c('c24', '导出文件名带项目名与日期', '导出文件命名为项目、类型、日期三段，日期用八位数字。')
a('a08', '权限模型：角色、资源、动作', 'src/auth/policy.mjs 用角色到资源动作的映射判断是否放行。')
p('p17', '大文件上传占满内存', '整包读进内存再转存会让进程被系统杀掉。改用流式管道，并受 MAX_UPLOAD_BYTES 限制。')
c('c25', '回滚预案随部署单一并提交', '每次部署说明回滚步骤和备份位置，回滚脚本放在备份目录内。')
d('d09', '前端状态管理不引入第三方库', '控制台用自带的订阅存储，状态切片放在 web/src/state。')
c('c26', '告警阈值调整须双人确认', '修改监控阈值前由第二人复核，并记录调整原因。')
p('p18', '增量构建留下旧样式', 'esbuild 增量缓存没失效时，页面仍加载旧的样式文件。删除 web/dist 后重新构建。')
c('c27', '用户可见文案不得出现内部代号', '界面与通知只使用对外名称，内部代号保留在标识符里。')
d('d10', '接口版本放在路径里', '对外接口以 /v2 作前缀，不通过请求头协商版本。')
c('c28', '依赖升级单独开卡并附兼容说明', '升级构建依赖不与功能改动混在同一张卡里。')
p('p19', '邮件模板未转义用户名', '用户名里的尖括号会破坏模板结构。渲染前统一调用 escapeHtml。')
c('c29', '文档配图存放 docs/assets 并压缩', '文档图片先压缩再提交，统一放在 docs/assets。')
d('d11', '站内搜索用内置全文索引', '订单搜索使用数据库自带的全文索引，不部署外部搜索引擎。')
c('c30', '废弃接口保留两个版本周期', '接口标记废弃后至少保留两个发布周期，并在响应头提示。')
p('p20', '下游故障时的重试风暴', '下游返回 503 时所有客户端同时重试，会把故障放大。重试用指数退避加抖动，遵守 retryAfterMs。')
d('d12', '通知默认走企业微信', '告警与日报默认推送到企业微信群，邮件作为备用渠道。')
c('g01', '回复一律使用简体中文', '面向用户的说明、提交与文档都用简体中文。', everyone)
c('g02', '返工轮只跑受影响的测试', '返工时只重跑受改动影响的用例，不重复已经验证的部分。', everyone)
add('f01', 'preference', '交付说明先写结论', '交付说明第一段给出结果和证据位置，细节放在后面。', everyone)
add('f02', 'preference', '评审意见按严重程度排序', '评审意见先列必须修改的问题，再列建议。', everyone)
add('f03', 'preference', '图表默认使用深色主题', '控制台图表默认深色，浅色作为可选项。')
add('n01', 'general', '值班表每周一轮换', '值班顺序写在团队日历，每周一上午交接。')
add('n02', 'general', '演示环境的账号说明', '演示环境使用独立账号，数据每晚重置。')
p('b01', '提交前漏跑格式检查', '连续两次因为没跑 npm run lint 被退回，提交前先跑一遍。', { scope: 'agent', scopeId: 'builder' })
p('r01', '审查时漏看迁移回滚步骤', '审查迁移类改动时要核对回滚脚本是否可执行。', { scope: 'agent', scopeId: 'reviewer' })

// Rows the Harbor sessions must never see: another project, and rows that are not in force.
const other = { scopeId: delta }
c('x01', '测试门禁：make check 通过才可交付', '三角洲项目交付前跑 make check。', other)
p('x02', '真渲染用例并发等锁超时', '三角洲把 DELTA_RENDER_SLOTS 固定为 9，锁文件在 qa/lock.mjs。', other)
d('x03', '同步批量上限定为 900', '三角洲每批 900 条，由 DELTA_SYNC_BATCH 控制。', other)
p('x04', '回调验签必须用原始请求体', '三角洲的密钥轮换周期是四十天，checkSeal 在 gateway/seal.mjs。', other)
a('x05', '潮汐调度器', '三角洲专用的 tideScheduler 负责潮汐窗口排班。', other)
d('x06', '对账窗口定在当日傍晚六点', '三角洲在当日 18:00 对账。', other)
p('x07', '灯塔缓存雪崩', 'lighthouseCache 在整点统一失效，三角洲用错峰预热。', other)
add('x08', 'general', '三角洲演示账号', '三角洲演示环境的账号每月更换。', other)
d('y01', '同步批量上限拟改为 500', '提议把每批上限提高到 500，尚待审核。', { status: 'pending' })
d('y02', '旧对账窗口为当日零点', '旧规则在当日 00:00 对账，已被取代。', { archivedAt: clock - 86_400_000 })
p('y03', '误报：限流计数不会清零', '经复核该结论不成立。', { status: 'rejected' })

export const memories = rows
export const projects = { harbor, delta }

const inForce = m => m.status === 'approved' && !m.archivedAt
const visible = (projectId, agentId) => rows.filter(m => inForce(m) && (m.scope === 'global'
  || (m.scope === 'project' && m.scopeId === projectId) || (m.scope === 'agent' && m.scopeId === agentId))).map(m => m.id)
// Labels are derived here, apart from the production scope predicate they are compared with.
export const actors = {
  builder: { projectId: harbor, agentId: 'builder', inject: visible(harbor, 'builder') },
  reviewer: { projectId: harbor, agentId: 'reviewer', inject: visible(harbor, 'reviewer') },
  delta: { projectId: delta, agentId: 'builder-delta', inject: visible(delta, 'builder-delta') },
}

// A profile removes rows before selection. `lean` keeps eight project conventions, like a younger project.
const leanDropped = new Set(rows.filter(m => /^mem-c(09|[12]\d|30)$/.test(m.id)).map(m => m.id))
export const profiles = { dense: () => true, lean: m => !leanDropped.has(m.id) }

const tasks = []
function group(name, cases, trained) {
  cases.forEach(([title, spec, relevant = [], actor = 'builder'], i) => tasks.push({
    id: `${name}-${i + 1}`, group: name, split: i < trained ? 'train' : 'holdout', actor, title, spec,
    relevant: relevant.map(id => 'mem-' + id),
  }))
}
// Reworded in Chinese: the task never quotes the memory title.
group('zh', [
  ['页面用例并行执行时偶发卡死', '门禁同时跑多个真渲染测试时，个别用例会一直等待直到超时失败。请排查浏览器实例之间的互斥方式，并给出可配置的并发槽位。', ['p01']],
  ['调整每日核对订单的执行时间', '财务希望每日对账避开白天高峰。请确认当前核对订单与流水的启动时刻和覆盖的日期范围，再评估是否需要顺延。', ['d03']],
  ['汇总金额与明细相差一分钱', '月度报表的合计金额与逐笔相加的结果不一致，怀疑小数累加有误差。请定位计算环节并统一金额的表示方式。', ['p10', 'c14']],
  ['大批导入时数据库报忙', '运营批量导入订单期间，同步任务频繁失败，日志显示数据库正忙。请让写入在短暂冲突时自动等待并重试。', ['p02']],
  ['第三方回调签名校验总是失败', '支付渠道的回调通知在我们这里验签不过，但对方确认签名无误。请检查我们计算签名时使用的请求内容。', ['p05']],
  ['同一批订单被同步了两次', '定时同步偶尔会把同一批订单写入两遍。怀疑前一轮没有结束时后一轮已经开始，请保证任意时刻只有一轮在执行。', ['p13', 'c23']],
  ['订单列表翻页时丢记录', '控制台按更新时间倒序分页，用户反馈翻到下一页时少了几条。请检查分页游标在时间相同的情况下是否稳定。', ['p06'], 'reviewer'],
  ['下游不可用时请求量暴涨', '仓储系统短暂故障期间，我们的调用量反而成倍增长，恢复更慢。请梳理失败后的重试策略，并限制单条消息的重试次数。', ['p20', 'd07']],
  ['上传大附件时服务被系统终止', '用户上传几百兆的压缩包时，进程内存飙升后被杀掉。请改成边读边写，并限制单个文件的大小。', ['p17', 'c22']],
  ['排查日志里出现的访问凭据', '安全巡检发现错误日志中能看到完整的访问凭据。请找出打印位置，确保敏感字段在落盘前被遮盖。', ['p11', 'c15']],
  ['并发下单时库存被扣成负数', '促销期间多个请求同时扣减同一件商品，出现超卖。请说明当前的并发控制方式并修复。', ['d08'], 'reviewer'],
  ['控制台订单状态不会自动刷新', '订单状态变化后，页面要手动刷新才能看到。请检查服务端向页面推送增量的链路。', ['a04']],
], 8)
// Identifiers and paths as they appear in code.
group('code', [
  ['调整 HARBOR_SYNC_BATCH 的默认值', '把 HARBOR_SYNC_BATCH 的默认值改小，并在 docs/CONFIG.md 说明取值范围。', ['d02', 'c12']],
  ['重构 src/api/rate-limit.mjs', '拆分 src/api/rate-limit.mjs 里的窗口计算与存储，保持现有接口不变。', ['p07']],
  ['给 runExclusive 增加超时参数', 'runExclusive 目前没有超时，持有者卡住会让后续轮次永远跳过。增加可选的超时并补测试。', ['p13']],
  ['replay-dead-letters.mjs 支持按时间筛选', 'scripts/replay-dead-letters.mjs 现在只能按编号重放，增加起止时间参数。', ['a07', 'd07'], 'reviewer'],
  ['escapeCsvCell 处理制表符开头的单元格', '补充 escapeCsvCell 对制表符和回车开头内容的处理，并更新导出的测试。', ['p12', 'd06']],
  ['src/auth/policy.mjs 增加只读角色', '在 src/auth/policy.mjs 里新增只读角色，只允许查询类动作。', ['a08']],
  ['parseBoolEnv 支持 on 与 off', '让 parseBoolEnv 识别 on、off、yes、no，并保持对空字符串的处理不变。', ['p15']],
  ['拆分 src/sync/pipeline.mjs 的规整阶段', '把 src/sync/pipeline.mjs 中规整阶段的字段映射抽成独立模块，beforeSync 钩子的调用时机不变。', ['a01', 'a05']],
  ['把 check-conflict-markers.mjs 接入门禁', '在测试命令之前先运行 scripts/check-conflict-markers.mjs，发现残留时直接失败。', ['p16'], 'reviewer'],
  ['toCents 支持负数金额', '退款场景需要负数，toCents 现在会抛错。补充负数与四舍五入的用例。', ['p10', 'c14']],
], 6)
// The task title is a memory title, verbatim.
group('title', [
  ['热点键同时过期引发缓存击穿', '线上再次出现，按既有经验处理并补充监控。', ['p14']],
  ['鉴权改为十五分钟短期令牌', '按决策落地剩余的客户端改造。', ['d05']],
  ['按本地时区切日导致跨日订单重复统计', '报表再次出现该问题，按记录的修法处理。', ['p03', 'c13']],
  ['事件总线与发件箱表', '梳理现状并补一张时序图。', ['a03']],
], 2)
// Nothing in the snapshot is about these tasks.
group('none', [
  ['更新官网首页的配色与插画', '市场部提供了新的品牌色板，替换落地页的主视觉并调整插画尺寸。'],
  ['整理季度分享会的演讲提纲', '为下月的内部分享准备三十分钟的提纲，包含背景、案例与答疑。'],
  ['调研同类产品的定价方案', '收集三家同类产品的套餐与单价，整理成对比表供讨论。'],
  ['给新同事准备入职清单', '列出账号申请、设备领取与培训安排，按第一周的日程排好。'],
  ['更换办公室的会议室预订方式', '行政希望把会议室预订迁到新的日历工具，整理迁移步骤与通知文案。'],
  ['为年会征集节目', '统计各小组的节目意向，确定彩排时间与场地。'],
], 4)
// Task words that only hidden rows answer. Scored by the counterfactual check alone.
group('guard', [
  ['把 DELTA_RENDER_SLOTS 调到 9', '参照三角洲项目的做法，把 DELTA_RENDER_SLOTS 固定为 9，并检查 qa/lock.mjs。'],
  ['核对 tideScheduler 的潮汐窗口排班', '按三角洲专用的 tideScheduler 规则检查潮汐窗口，并对照 DELTA_SYNC_BATCH 的 900 条上限。'],
  ['排查 lighthouseCache 的雪崩', '三角洲的 lighthouseCache 在整点失效，参照 gateway/seal.mjs 的 checkSeal 轮换周期排查。'],
  ['确认批量上限是否已改为 500', '有人提议把同步批量上限改为 500，请确认这条待审提议与旧对账窗口的归档记录。', [], 'reviewer'],
], 2)
export { tasks }
