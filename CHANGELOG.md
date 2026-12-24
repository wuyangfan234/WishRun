# Changelog

本文件记录 WishRun（原 Infinite-Code · 无限工作台）的所有显著变更。

格式遵循 [Keep a Changelog 1.1.0](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循
[语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Fixed

- **#381 Linux 上英文界面在手机宽度下放不下**　Linux 的默认字体比 macOS 宽。任务详情的「去许愿台处理」按钮不再伸出屏幕，放不下时换行。底部按钮的 Workbench 不再被截断。设置里单独的开关一律靠右，说明再长也不会掉到下一行。诊断页的空状态圆点回到文字旁边。同时修复三处只在 Linux CI 失败的测试，以及测试结果缓存在 Linux 门禁里把 `/tmp` 下别人的文件当成自己的。
- **#384 Node 22.13–22.15 上读取数据偶发报错或崩溃**　这几个版本的 Node 会在逐行读取数据库的中途回收查询语句，建卡、会话结算、读取会话历史和清理旧文档时可能报 `statement has been finalized`，严重时内核直接退出。现在读完之前语句不会被回收。Node 22.16 及以上版本不受影响。
- **#387 答案已经送到，许愿台还说没送到**　重发答案成功后，或在别的窗口重发后，许愿台的「没送到」提示会随即消失。以前它可能一直留着，让人以为还要再发一次。迟到的旧数据也不会再抹掉「版本记录」里的送达记录。

## [0.2.12] - 2026-12-24

### Added

- **#333 会话可视块**　总管回复里语言名为 `wishrun-visual` 的代码块会显示成条形图、折线图或步骤流，可展开查看数据。内容不合格时显示原因、摘要和原文，未写完的块仍按普通代码块显示。
- **#334 总管会用图表回复**　遇到趋势、同一指标的对比或多步进度时，总管可在回复里画条形图、折线图或步骤流，多方案对比仍用 Markdown 表格。「设置 → 常规 → 对话默认」新增「大总管会话可视块」开关，默认开启。关闭后总管从下一轮回复起不再画图，已有的图照常显示。
- **#351 说明卡一键已读**　许愿台说明区右上角新增「全部已读」，一次读完当时列出的说明。点击后刚到的和刚更新的说明仍是未读，完成提示会分别写明条数。读过的说明在「已处理」里单列为「已读」，排在决策后面，不再写成「已拍板」。
- **#355 数据库自动备份与恢复**　内核每天自动备份会话库和编排库，两库成组保存，通过校验才生效，保留最近 3 组。部署前可用 `node scripts/backup-now.mjs --kind deploy` 手动备份。`scripts/restore-backup.mjs` 默认只校验，也可以解到空目录，或在停服后原地恢复，替换前会先备份现库。原地恢复中途被打断时，内核拒绝启动，用 `--resume` 继续或 `--rollback` 回到恢复前。备份只留在本机，步骤见[运维文档](docs/local-launchd-ops.md)第 6 节。
- **#356 接入 Grok Build**　智能体可选择 Grok Build 引擎（`grok-acp`），通过本机 `grok` 的 ACP 模式运行。需先安装并执行 `grok login`，实测版本为 1.0.62。启动时固定为逐项询问模式，不使用 `--always-approve`。`~/.claude` 与 `.grok` 配置里已有的 allow 规则仍会让命中的调用跳过询问。
- **#357 启动时识别数据库故障**　数据库文件不对、已损坏、迁移失败、磁盘无法读写、版本过新或正被占用时，内核停止启动，用 20–25 的退出码区分原因，并给出处理建议和可用的备份。上次没有正常关闭，或距上次检查满 7 天时，启动会先检查数据库是否完整。处理办法见[运维文档](docs/local-launchd-ops.md)第 7 节。
- **#358 接入 Pi**　智能体可选择 Pi 引擎（`pi-rpc`），通过本机 `pi` 的 RPC 模式运行。需先安装 Pi 1.4.0 或更高版本并登录，版本过低时拒绝启动并提示升级。Pi 自己不审批工具，WishRun 会逐次按角色权限判定，未获同意的调用不执行。不加载用户自己的 Pi 扩展和 `mcp.json`。目前只用脚本化假 Pi 测试过，真实会话尚未实测，限制见[引擎说明](harnesses/README.md#pi-的版本权限与限制)。
- **#359 可交互产物**　Agent 可以用 `publish_artifact` 把做好的静态网页发布到知识库「产物中心」，按话题与文件、文档列在一起。你可以在工作台里预览、切换版本、下载 ZIP，或复制 1 小时内有效的预览链接。网页须自包含，不支持 CDN 外链，单次最多 5,000 个文件、共 100 MiB。预览在隔离沙箱里运行，读不到工作台数据。在 Chromium 上实测，`fetch`、图片、beacon、新窗口和页面跳转都到不了外部网站，WebRTC 目前拦不住，见[已知限制](docs/known-limitations.md)。暂无删除入口，也不提供公开分享。
- **#360 诊断页显示上次退出与近期卡顿**　「系统诊断」新增一块，写明内核上次是正常停机、程序出错、停机没走完还是被强制结束，非正常退出时附上去掉敏感内容的错误摘要。同时列出本次运行中超过 2 秒的卡顿，电脑休眠单独标为「疑似系统休眠」。数据由只读 RPC `get-runtime-pulse` 提供，说明见[运维文档](docs/local-launchd-ops.md)第 7.4 节。
- **#361 独立发布目录与自动回滚**　`node scripts/deploy-release.mjs <提交>` 把指定提交构建成独立目录，备份双库后切换并重启，常驻内核不再直接运行仓库里的代码。独立进程检查新的 `/up` 接口，新版超时未应答、崩溃、提交号不符或数据库故障时自动退回上一版本。回滚不动数据库，只在报告里说明是否需要恢复并给出命令。现有机器要先改一次 LaunchAgent，步骤见[运维文档](docs/local-launchd-ops.md)第 8 节。
- **#364 任务待办清单**　执行 Agent 可以用 `write_todos` 把多步骤任务列成待办清单，并随进度更新。任务详情的「执行进展」逐项显示待执行、进行中和已完成，并标出完成数，任务结束后仍可回看。看板上的一句话进展会自动跟随当前步骤。每一轮构建都会把最新清单带给 Agent。原生 MCP 工具增至 52 个。
- **#367 测试三轨、冒烟与结果缓存**　每个测试文件第一行声明属于单元、集成还是渲染，`npm test` 三轨同时跑。新增 `npm run test:integration`，以及约 20 秒跑完核心路径的 `npm run test:smoke`。`npm run test:cached` 会沿用输入没变的单元和集成测试的上次通过结果，默认关闭，渲染测试始终实跑。冒烟和受影响的测试通过都不算全量通过。
- **#370 许愿台归档与翻页**　许愿台列表底部显示总数和页码，每页 50 或 100 条，已处理的卡和说明都能翻到最后一条，不再停在第 60 条或「200+」。处理完并超过保留期（默认 30 天）的卡每天自动归档，也可以手动归档。归档的卡在「已处理 → 已归档」里查看，内容不变，随时可以恢复。没处理的卡不会被归档。说明有多页时，「全部已读」改为「本页已读」，并提示其他页还剩几条。

### Changed

- **#330 会话记录瘦身**　工具调用入库时只保存参数前 200 字和结果字节数，不再保存结果全文，运行中的实时显示不受影响。读取会话历史时单次最多返回 500,000 字节，超出时标明省略了多少条消息和多少字节。已有记录不改写。
- **#331 两段式测试门禁**　仓库代码卡构建完成后先跑受影响的测试，通过即可送审。合入前内核再对与基准分支合并后的代码跑全量测试，全部通过才合入。自动合入与手动合入规则相同，提交、项目测试命令或合并后的文件有变化时会重新跑全量，清空测试命令不能跳过。测试命令是 `test:affected` 或带 `--json`、`--list` 等预览参数时不算全量，内核拒绝合入，交付卡会写明原因。项目没有 `test:affected` 脚本或无法确定影响范围时，审查前直接跑全量。
- **#331 总管与自动合入不再合入未审代码**　当前提交没有通过独立审查时，只有你本人能合入。关闭「未审查合入需你确认」后，你合入时不再二次确认，总管和自动合入仍会被拒绝。项目要求确认 UI 或部署须人工放行时，总管和自动合入会停在待处理，等你确认。
- **#333 回复字数只计正文**　总管回复是否超过字数上限只看正文，可视块不计入。旧消息仍按原来的总字数显示。
- **#334 诊断页回复字数按正文统计**　「诊断与额度」页的总管回复统计改用正文字数，最长、平均字数和每条字数都不含可视块。总管用 `get_topic_messages` 读消息时也能看到正文字数和可视块数。
- **#340 改动带证据或文档时不再一律跑全量**　`npm run test:affected` 遇到 `evidence/` 里新增的截图，报告、数据和脚本，或 `docs/` 与 CHANGELOG 的文字改动时，只加跑会扫描它们的测试。修改已有截图、删除或重命名文件，以及其他无法确定影响的文件仍回退全量，合入前的全量门禁不变。
- **#341 主程不再重复跑全量测试**　平台门禁会自动跑全量，主程完工前只跑与改动相关的测试，并如实汇报命令和退出码。项目没有可用的全量测试命令时，仍由主程跑完整测试。
- **#346 拍板统一到许愿台**　任务详情和聊天区不再直接答题，改为显示问题摘要和「去许愿台处理」，点开就是对应的卡。暂搁的卡不再在聊天区催你。顶栏「待拍板」与许愿台「待处理」显示同一个数，说明卡单独列出，不计入。「解除等待」已移除，不想答的问题请在许愿台暂搁或拒绝。
- **#346 发指令前先确认关卡**　任务还有没答的决策时，从任务详情发指令或退回修改会先询问。确认「发送并关闭这张卡」才发送，取消则保留输入的文字。只关联任务、没有话题的卡不再显示「卡内提问」，因为发送会直接关掉它。
- **#347 内核提速**　打开诊断页时不再读取整张卡片表，占用空间最多沿用 5 分钟内的统计，「容量与负载」里的统计仍每次重新计算。刷新工作台状态时不再现场查找本机引擎，改为后台检测，装上或卸掉引擎后页面自动更新，尚未检测的引擎不会显示为可用。新话题在引擎取到工具表后立即开跑，不再轮询。始终没取到工具表时仍拒绝运行。
- **#349 消息发出立即显示**　按下发送后，消息马上出现在聊天区或排队条里，输入框随即清空。发送被拒时消息撤回，原文放回输入框。1.5 秒内没收到确认时自动核对一次，不会重复显示。
- **#350 许愿台左侧选卡、右侧回答**　点顶栏「待拍板」或按 `⌘⇧D` 直接打开许愿台，不再先弹出审批箱，叠放和列表两种视图合并成一种。任务详情里的方案确认、部署放行、合入和验收按钮都改为带你去许愿台处理。合入没有完成的卡也会出现在许愿台。
- **#352 长对话和看板更流畅**　打字和接收回复时不再重画历史消息，看板每秒计时只刷新「执行中」一列。
- **#365 合入统一排队**　自动合入、你的确认和总管发起的合入进同一条队列，先到先合，卡片显示位次，内核重启后按原顺序继续。全量测试跑的就是即将合进去的代码，别的卡先合入时不用更新分支，审查结论也不失效。一张卡的全量首次没通过时原地重跑一次。两边都只在 `CHANGELOG.md` 同一处新增条目时自动保留双方内容。**合入代码卡现在需要 Git 2.38 或更高版本。** 开发 WishRun 时，同一仓库的所有工作树同时只跑一场 `npm test`，后来的自动排队。
- **#367 排队的卡一起合入**　同一仓库有几张卡等着合入时，最多 4 张合成一趟，共用一次全量测试后一起合入，每张卡的审查和确认条件不变。没通过时自动拆开重测，好卡照常合入，只有查出问题的那张标记失败。设置 `INFINITE_CODE_MERGE_TRAIN_MAX=1` 可退回逐张合入。
- **#367 审查前选测更准**　改一个普通模块不再牵连几乎全部测试，牵连面大的改动只跑关系最近的渲染测试，改动测试运行器、依赖清单等全局文件时跑全部非渲染测试和关系最近的渲染测试。改动代码时总是带上冒烟。卡片和交付快照写明选了多少、渲染占多少。合入前的全量测试不变。
- **#369 额度条显示最短周期**　工作台的额度条改为显示每个来源周期最短的额度，有 5 小时额度时显示它，没有就显示周额度，并标出周期，例如 `5h 95%`。悬停可看全部周期。「额度与用量」页不变。
- **#371 字数行不再标「超限」**　总管回复超过字数上限时，字数行不再变黄或加「超限」后缀，悬停仍可看到上限。
- **#372 手机界面重做**　屏幕宽度不超过 860px 时，底部固定工作台、Agent、调度、知识库和额度五个按钮，并显示待拍板数和正在构建、审查的数量。工作台首屏改为概览和话题列表，点开话题进入对话页，可用返回按钮、浏览器或安卓的返回键退出。设置、搜索、项目和话题抽屉等入口都保留，桌面端布局不变。

### Fixed

- **#326 Linux CI 与没有 FTS5 的 Node**　修复 v0.2.11 在 Linux CI 上的三类测试失败。用没有 FTS5 的 Node（如 22.13）打开建过记忆索引的数据库时，附件引用扫描不再报错。
- **#328 任务详情按 Esc 偶尔关不掉**　页面恰好在按键时刷新，这次按键不再丢失。同时修复 macOS 上测试浏览器退出时偶发的 `EINVAL`。
- **#329 附件预览和上手引导按 Esc 偶尔关不掉**　原因与 #328 相同。附件预览也不再反复把焦点抢回关闭按钮。预览上方又打开新建项目表单时，按一次 Esc 只关表单。
- **#339 Kimi 回复被截断**　Kimi 在后台任务结束后会自行续跑，原来的回复因此中断，下一条消息还会报 `another turn is already in progress`。现在续跑的内容接进同一条回复，遇到这个报错时等 Kimi 空闲后自动重发。停止后不再采纳旧回合的输出和权限请求。剩余限制见[已知限制](docs/known-limitations.md)。
- **#346 答题报错与漏答**　多题或带取舍说明的决策在任务详情里提交会报错，在聊天区点选项会丢掉其他题。现在都在许愿台答完整张卡。
- **#346 有些问题在许愿台找不到**　返工到上限的提问现在会出现在许愿台。升级后首次启动会给旧的待答问题、待批方案和待放行部署补上卡片。说明卡超过 200 张时也不会再挤掉更早的决策。
- **#346 卡片修订后选中了别的选项**　修订后选项编号相同但文字变了，原来的选择会清空，手写内容和附言保留。
- **#346 答案没送到总管时没有提示**　话题决策拍板后，如果答案没送到话题，许愿台会提示并提供「重发到话题」，不会重复拍板。只有一道题时，发给总管的答案现在带选项文字，不再只有编号。
- **#348 只写计划或没存报告的回复不再算交付**　调研、问答等非代码卡的回复若只说准备做什么，或任务书要求用 `save_document` 保存报告而本卡没有文档、正文也不是完整报告，会标为交付未通过，并提醒总管让原会话补交。首轮和补充指令后的回复按同一规则判定。带理由的简短答复可以直接通过。
- **#362 上下文弹窗显示错引擎**　话题换到别的引擎后，弹窗仍按总管自己的引擎显示名称和能否压缩，现在改为显示话题实际使用的引擎。Kimi 会话现在会显示已用上下文和窗口，从第一轮对话结束后开始有数。对 Kimi 点「立即压缩」会等它报告结果，失败或被取消时报错，不再误报已压缩。
- **#363 清扫不再删软链指向的外部备份**　`backups` 目录是软链时，卫生清扫会进到它指向的目录，删掉那里过期的 SQLite 快照和 `-wal`、`-shm` 文件。现在整个跳过，软链和目标都不动，清扫报告里记为 `symlink`。如果你有意用软链把备份放到别处，那里的旧快照要自己清理。

## [0.2.11] - 2026-12-22

### Added

- **#290 注入预算诊断**　本机宿主可通过只读 RPC `get-injection-diagnostics` 检查当前会话可见的记忆、文档和技能，查看候选数、入选数与字符用量，查明指定条目为何被截断或未入选。
- **#291 离线召回基线**　用 60 道固定问题比较首轮能否找到原文、读到答案。新增[同卡双报告压缩实验](docs/recall-baseline.md)，将两份报告的入口合并展示并保留各自链接。实验仅离线运行，工作台仍分别保存和展示两份报告。
- **#292 文档保留原因**　在「设置 → 安全与数据」查看上次每日维护的文档清理范围、删除数、释放空间和跳过原因。统计覆盖整个工作区，不含手动清理。旧记录缺失的数字显示为未记录。
- **#293 中文与代码混合检索**　用 `list_documents` 或 `list_memories` 查询时，可把中文与标识符、路径、ID 或卡号一起输入。默认按词法相关性排序，返回命中片段和匹配字段。也可选用 BM25 或原有的字面匹配。
- **#297 查看更早的总管消息**　长对话顶部显示剩余消息数。点击「查看更早消息」每次向前加载最多 40 条，保留当前阅读位置，加载失败可重试。
- **#310 跨家族审查说明**　任务详情和时间线显示实际审查模型及选择原因，包括首选额度耗尽、线路冷却或没有其他家族的可用备选模型。审查官配置新增「跨家族审查」开关，默认开启，显式指定的模型不受影响。
- **#317 测试分层与耗时报告**　用 `npm run test:unit` 和 `npm run test:render` 分别运行两组测试文件。`npm run test:profile` 默认列出最慢的 20 个文件，并将各文件耗时与测试结果写入 JSON。
- **#319 按 Git 差异选测**　`npm run test:affected` 根据改动和依赖关系选择测试文件，无法确定影响范围时回退全量。可加 `-- --list` 预览清单。执行时若清单为空，退出码为 2。`npm test` 仍运行全量门禁。

### Changed

- **#294 知识库文档按需读取**　文档列表由服务端分页返回摘要，选中文档后才获取正文。搜索、排序和翻页时，迟到的旧请求不会覆盖当前结果。
- **#298 记忆按任务相关性排序**　新会话优先保留约定和已有的关键约束，再按任务标题与规格或话题标题选取相关记忆。SQLite FTS5 不可用时在进程内按相同规则评分。设置 `INFINITE_CODE_MEMORY_RELEVANCE=off` 可恢复原顺序。
- **#300 一次确认 UI 后送审**　开启人工确认的 Git 项目可在构建时对照改动前后的截图确认 UI。只要工作树保持干净，提交、UI 差异和截图均未变，门禁实际执行并通过后即可直接送审。跳过门禁不能复用这次确认。
- **#307 精简登录页**　移除长篇介绍，保留品牌标志、口号、登录表单和重置密码提示，方便在小屏幕上登录。
- **#299 编排器模块化**　分六阶段将卡片读写、状态与诊断、话题队列与调度、合入、构建与审查结算、启动恢复与维护拆成独立模块（#301、#302、#303、#304、#305）。任务流程、对外接口和审查绑定规则保持不变。
- **#289 公开导出回归测试**　补齐对官网专用工具和取证文件的排除检查，验证导出清单只统计官网源码和取证文件数量，不列出它们的路径。
- **#318 跨工作树共享渲染配额**　同一台机器上同一用户的多个工作树共享 Chromium 并发上限，可用 `IC_RENDER_GLOBAL_SLOTS` 调整。渲染锁默认等待上限从 240 秒缩短到 90 秒，超时报告列出持锁用例、最近步骤和排队情况。
- **#320 精简真渲染测试**　合并重复的浏览器场景，把纯状态检查移到普通单测。渲染测试清单从 84 项减至 77 项，总管会话的 32 个场景分 4 组执行，仍可按子测试名定位失败。

### Fixed

- **#285 Linux CI 误报与英文侧栏溢出**　修复 #249、#253 将 Chromium 网络请求的临时文件误判为残留的问题。四项界面测试分别改用足够长的标题验证截断，或显式设置鼠标与触屏条件。窄侧栏的英文筛选文字不再挤出图标按钮。
- **#309 窄侧栏话题筛选**　桌面侧栏缩至 196px 时，「话题」标题和筛选按钮仍在同一行，空间不足时整组隐藏计数。移除选中项目旁重复的竖条。
- **#321 并行测试偶发超时**　首批 12 个测试文件改为等待进程退出、消息回执或界面稳定等明确信号，涉及时间推进的场景使用可控时钟，减少机器负载引起的误报。

## [0.2.10] - 2026-12-20

### Added

- **#248 决策与交付卡片**　落实 #247 的卡片方案。`ask_user` 支持一次提多道题，为选项列出收益和代价，并附上证据与风险。推荐项不会预选，仍可手写答案。总管可用 `create_card` 发起或修订卡片，通过 `list_cards`、`get_card` 和 `get_delivery_snapshot` 核对卡片与交付事实。
- **#252、#260 许愿台（Wish Desk）**　按 `⌘⇧D` 打开许愿台，在叠放与列表间切换，逐张答复、加附言或暂搁。卡内保留讨论和修订记录，收到新卡时可继续阅读当前卡。提交时若卡片已更新，界面提示加载新版并保留附言。
- **#255 方案与交付验收**　方案就绪后可在卡内发起独立只读评审（Critique），再决定是否执行。手动合入、未审合入确认和需人工放行的部署可在交付卡处理。自动合入后生成只读摘要，列出合入提交、门禁和审查结果。
- **#261 图形证据与改前改后对比**　自动从本卡工作树收集截图并配对。许愿台支持并排、滑动卷帘、切换对比和放大查看。决策、方案、交付与摘要卡均可展示配对图片或单图（#262、#267）。
- **#235 实时任务进展**　执行 Agent 可用 `update_todo_progress` 更新正在构建的本卡进展。看板显示 10 字以内的摘要，任务详情显示全文和更新时间，总管也能读取。原生 MCP 工具随本次更新从 43 个增至 48 个。
- **#280 任务卡详情依赖链路条**　任务详情抽屉的「概览与门禁」按「前置 → 本卡 → 后续」列出直接相邻的卡片，显示当前步骤和总步数。待开始或排队时，还会列出需要等待的前置卡。点击前置或后续卡号可切换到对应卡片的详情。
- **#275 看板按编号搜索定时话题（公开仓 PR #39）**　「待开始」列的「定时调度」分区按 `T-xx 标题` 显示有编号的话题。搜索 `T-05`、`t5`、`T05` 或 `t-005` 均可精确找到 5 号话题。裸数字和 `#N` 仍用于查找任务卡，不匹配定时话题。输入多个词时须全部匹配。
- **#269 ACP 只读会话硬锁（公开仓 PR #34）**　本版仅 `claude-acp` 在清单中启用引擎侧硬锁。审查会话以及配置了 `sandbox=read-only` 的构建、话题执行会话不能写入工作目录。总管（`chief`）和整理（`tidy`）会话不受影响。修复了 `claude-acp` 误拒白名单内只读 MCP 调用的问题。无法设置只读模式或复用时权限不符，适配器会拒绝打开会话并报 [`HARNESS_READ_ONLY_LOCK_FAILED`](docs/errors.md)。
- **#242 本机引擎更新**　设置页和能力矩阵展示引擎图标、CLI 版本与更新结果。支持的安装方式可手动点击更新，完成后自动预检。引擎忙时避免打断运行，其余安装方式提示如何手动更新。
- **#241 隔离变异验证工具**　`.agents/tools/mutate` 支持按清单并行验证测试能否发现指定改动，运行前后分别核对基线并报告超时用例。

### Changed

- **#262 项目级 UI 确认与待拍板通知**　新建或编辑项目时可开启「前端 UI 改动需人工确认」（#267），默认关闭。开启后，检测到 UI 源码变更会暂停自动合入。单独附图不触发确认，Git 任务确认后只修改非 UI 文件也无需再次确认。需要操作的决策、方案和交付卡沿用飞书与 Server酱的「需你拍板」或「部署待放行」开关，只读摘要不触发这两类提醒。
- **#264 许愿台对比工具条**　当前模式用底部指示条标出，鼠标悬停或键盘聚焦可查看三种对比方式的用法。
- **#244 话题导航与聊天头**　聊天头显示话题名称，侧栏默认隐藏 `T-xx`，悬停、聚焦和菜单中仍可查看编号。桌面端可折叠项目分区，手机端操作集中到「⋯」菜单。
- **#272 话题故障与「待看」（公开仓 PR #33）**　侧栏「待看」筛选和计数纳入带故障红点的话题，与未读、待决按话题去重。总管的「当前话题」提示补上 `T-xx` 编号。后台自动压缩失败（`core.topic.auto_compact.failed`）纳入话题故障事件和统一 `warn` 日志，记录话题编号、会话、触发回合及错误码。压缩失败不计为失败回合，不写入 `lastError`，也不触发故障红点。
- **#272 总管回复上限（公开仓 PR #32）**　单次回复上限的可设范围从 400–4000 字扩大到 400–10000 字，默认仍为 1200 字。超限只提醒，不截断回复。
- **#275 窄桌面看板单列切换（公开仓 PR #40）**　桌面端看板实际宽度小于 420px 时（分栏布局下窗口宽约 861–1024px），一次显示一列。顶部 2×2 切换器显示各列的色点、列名和卡片数，并用 `tablist` 和 `aria-selected` 向辅助技术标明可选列和当前列。切换列不会改写手动折叠设置或自动导轨状态。宽看板、手机看板和侧栏行为不变。
- **#257 引擎版本显示**　引擎列表与能力矩阵主行只显示 CLI 版本，伴随适配器版本可在高级诊断中查看。相关报错和处理建议改用引擎名称。
- **#251 模型选择与返工复审**　启动前若近期额度快照明确显示首选已耗尽，优先改用可用备选，保留显式指定的配置。审查优先选择与构建模型不同的家族。复审会收到上次结论与增量差异，仍须核对完整改动并绑定当前提交。
- **#233 门禁临时目录**　门禁按卡号登记临时目录并在退出时回收。手动跑隔离测试也可用 `.agents/tools/run-with-temp -- npm test`。
- **#240 错误码定位**　`firstSeen` 改为指向源文件中的符号，移动源码行无需重写登记表。可运行 `node scripts/errors-registry.mjs --check` 检查一致性。
- **#249、#253 真渲染测试**　同一工作树按并发槽复用无头 Chromium，每条用例使用独立浏览器上下文。可用 `IC_RENDER_SLOTS` 设置 1–16 个槽，设为 1 时串行运行。
- **#271 构建与 CI**　同步 Dependabot PR #1、#2、#4，将 `actions/checkout` 与 `actions/setup-node` 更新至 v7，前端构建工具 esbuild 更新至 0.28.2。

### Fixed

- **#254 话题停止与重启恢复**　运行库将回复、终态与停止意图一同写入事务，并通过 `settlement_outbox` 向编排库同步。修复停止回执迟到时人工队列未暂停、重启时回合归属误判，以及写锁导致已提交回复丢失或被误判为失败的问题。
- **#256 任务卡结算与重启对账**　把同一机制扩展到构建、审查和合入结果。重启时先核对归属并补写已记录的结果，避免重复派发审查追问、重复累计返工或重复合入。若 Git 已合入但进程在记录结果前退出，仍需[人工核对](docs/known-limitations.md)。
- **#239 基准分支前进时的差异**　并行卡合入后，差异页不再把基准分支新增的文件误报为本卡删除。派工、门禁和交付时提示基准分支前进的提交数，出现分叉时预检合入冲突。
- **#236 引擎恢复后清除预检红标**　同一安装恢复可用后刷新预检状态，过期的失败回报不会覆盖新结果。
- **#238 自动模式分类器短暂不可用**　对上游「无法评估」的瞬时错误最多自动重试一次。明确拒绝、认证失败、额度不足或可能重复执行已有操作时不重试。
- **#259 窄侧栏和聊天头布局**　修复最窄侧栏的筛选控件换行。「隐藏右侧」改用图标，话题归属统一从侧栏话题菜单修改。
- **#273 调度表与长提示条（公开仓 PR #36）**　调度页的规则表和最近触发记录表可在各自卡片内横向滚动。桌面端规则表采用固定布局，滚动时操作列固定在右侧。目标名和备注各最多显示两行，超出部分省略。长提示条最多显示四行，`title` 保留全文。看板沿用原有阶段徽章（含与列名同义的徽章），运行中进度点仍在卡片右上角。
- **#273 聊天折行、调度时间与仓库差异（公开仓 PR #37，仅修复项）**　聊天气泡仅对段落中的长行内代码使用 `break-spaces`，修复换行时边框溢出的问题。调度页按北京时间判断跨年并补上年份，单次规则用 24 小时制显示，去掉日期与时间之间的 ISO 分隔符 `T`。仓库浏览器的提交差异增加新旧行号，与任务卡差异共用自动换行设置。本次未包含待决策卡折叠，待拍板卡保持原样。
- **#237、#243 测试稳定性**　异步、子进程与浏览器测试改为等待明确状态。修复不同 Chromium 版本的气泡对齐值差异和切回视图时面板尺寸尚未稳定导致的 CI 误报。

> #276 已撤销未发布的看板依赖链可视化改动。#280 仅在任务详情抽屉中展示依赖链。

## [0.2.9] - 2026-12-18

### Added

- **#210 话题永久编号 `T-xx` 前端展示、故障定位与排障复制（公开仓 PR #27）**　在侧栏、收起轨道浮层、手机抽屉、聊天头、`⌘K` 命令面板、审批与定时目标展示 `#201` 落库的话题永久编号 `T-xx`（兼容旧内核无该字段时优雅降级）；新增话题故障红点与新故障弹窗「查看」直达、故障气泡「复制排障信息」、右键「复制编号与链接」、`?topic=` 地址同步及按编号或 ID 精准搜索（含已归档话题直达）。
- **#211 新建话题默认独立、聊天头归属胶囊、看板跟随与总管三态分诊（公开仓 PR #28）**　所有新建话题入口改为默认创建独立话题（`projectId: ''`），聊天头新增归属胶囊（支持已归属、未归属自动判断、原项目缺失与隐藏四态展示及就地改绑），当前活跃话题在会话内绑定或切换归属项目时看板自动跟随切换；`src/core/prompts.mjs` 为未归属且存在项目的话题注入总管三态分诊指引（明确指向单一项目时自动归属、跨项目或日常沟通保持独立、拿不准时先确认）。
- **#212 桌面端侧栏、输入框与任务卡抽屉可调尺寸（公开仓 PR #29）**　新增通用分隔条 `PaneResizeHandle` 与 `pane-resize.js`，桌面端支持指针拖拽与键盘调节（方向键 16px、`Shift` 64px、`Home`/双击复位、`Esc` 复位或关闭抽屉）侧栏宽度（196–420px，保障主区最小 640px）、总管输入框高度（44px–`min(460px, 55vh)`，保障消息区最小 160px）与任务卡详情抽屉宽度（420px–`min(1280px, 100vw - 64px)`），自动按视口重夹并持久化至本浏览器，移动端自动禁用。
- **#213 侧栏未读回复圆点与「待看」筛选（公开仓 PR #30）**　新增本浏览器话题已读游标模块 `topic-unread.js`（首次快照自动定基线、单调递增、跨标签页合并与 500 条裁剪收敛）；侧栏与收起轨道浮层为未读新回复展示静态圆点与标题加粗（严格遵循运行中 > `#210` 故障红点 > 未读圆点槽位优先级，避免双点挤压），在非工作台视图或后台标签页收到回复时保留未读直至回到可见工作台；侧栏筛选栏新增「待看」分段与未归档全局计数角标。
- **#229 ACP 引擎实时跟随本机最新版（含界面更新机制调研与复刻评估）**　新增安装身份（`install-identity.mjs`）、统一启动解析（`launch-resolver.mjs`）与 ACP 跟随层（`acp/follow.mjs`），全部 11 个 ACP 引擎实时跟随本机当前 CLI 安装（`dsh`/`opencode`/`qwen`/`cline`/`auggie` 优先启用本机命令，`claude-acp`/`codex-acp` 通过伴随环境变量交接本机 `claude`/`codex`，本机未装时回退清单固定包；4 个 `stream-json` 引擎随安装变化重读缓存版本）；每次 ACP 调用前检查叠加 20 秒后台轮询，本机更新 CLI 后无需重启内核即可切至新安装，旧进程不再承接新调用并在在飞回合与 `#130` 未确认停止收尾后自动回收；新版预检、登录或协议不符时原样报错且绝不静默回退旧版，命令短暂缺失提供 60 秒宽限；设置页引擎列表、能力矩阵、`get-state`、`--doctor` 与内核日志同步呈现生效版本与切换事件，提供回退开关 `INFINITE_CODE_FOLLOW_LOCAL=0`；同期完成 `hermes-web-ui` 自动更新机制只读调研与三档界面更新复刻评估，并沉淀仓库技能 `verify-engine-follow`。
- **#219 延迟重启辅助脚本与 LaunchAgent 防截断运维口径**　新增 `scripts/kernel-restart-delayed.mjs`（默认延迟 45 秒、硬下限 30 秒、`detached` + `stdio: ignore` + `unref` 非阻塞返回，仅透传最小系统环境变量，支持跨平台 `--dry-run` 校验）并在 `docs/local-launchd-ops.md` 补充防截断在飞流式回复的常驻内核重启操作口径。

### Changed

- **#209 无头 Chromium 真渲染测试启用 `--mute-audio`（公开仓 PR #31）**　为 `test/helpers/real-render.mjs` 启动的无头 Chromium 统一追加 `--mute-audio` 并补充探针与回归断言，避免测试期间播放提示音干扰宿主机。
- **#221 统一全部自研浏览器启动路径 `--mute-audio` 并新增静态守卫**　盘点并统一为仓内其余 60 个自研浏览器启动脚本（含 `scripts/a3-screenshot.py` 及历史探针脚本）追加 `--mute-audio`，新增词法级静态回归测试 `test/browser-launch-mute-audio.test.mjs` 防止后续遗漏。
- **#217 统一 SQLite `dbstat` 探测 helper 与常驻无 `dbstat` 模拟测试**　抽取公共辅助模块 `test/helpers/dbstat.mjs` 统一探测当前 Node SQLite 是否内置 `dbstat` 虚表，并新增常驻无 `dbstat` 降级模拟测试与静态守卫 `test/dbstat-fallback.test.mjs`，防止跨版本 CI 回归。

### Fixed

- **#215 修复 `k187` 容量统计测试在无 `dbstat` SQLite 上崩溃**　使 `test/k187-run-log-table.test.mjs` 独立探测 `dbstat` 可用性，修复公开仓 Node 22.13 CI 因 SQLite 未编入 `dbstat` 导致的测试失败。
- **#218 修复真渲染测试 detached 浏览器进程与临时根目录回收缺口**　修复 `test/helpers/real-render.mjs` 在 `SIGTERM`/`SIGINT`/`SIGHUP` 与意外退出时未回收 detached Chromium / 子内核进程组的问题（800ms 优雅退场后 1100ms 升级 `SIGKILL`，零监听器泄漏），并对 `tempRoots` 统一做 `canonicalPath` 规范化消除软链别名漏登记。
- **#220 加固 `k181` 与首发送真渲染测试 500ms 墙钟断言**　将 `test/k181-theme-transition.test.mjs` 与 `test/chief-session-ui.test.mjs` 的紧墙钟断言改为页面内观测，消除 Node 22.13 CI 负载抖动下的偶发超时失败。
- **#232 修复大总管聊天用户短消息气泡右侧空白**　为 `.ic-msg.user > .ic-msg-bubble` 补齐 `align-self: flex-end; max-width: 100%; min-width: 0;`，消除被元信息行撑宽导致的短消息气泡右侧多余空白，并补充真渲染几何量化回归测试。

### 致谢

感谢 @shanjixixi 在公开仓库贡献的以下 PR（#27–#31）。上述 PR 均已按 WishRun 维护主线完成适配、测试与吸收，并随 v0.2.9 发布：

- [PR #27](https://github.com/wuyangfan234/WishRun/pull/27) `feat(topics): show topic numbers and locate failed topics in the UI` → 本地卡 **#210**（已合入主线）
- [PR #28](https://github.com/wuyangfan234/WishRun/pull/28) `feat(topics): independent new topics, ownership pill and lead triage` → 本地卡 **#211**（已合入主线）
- [PR #29](https://github.com/wuyangfan234/WishRun/pull/29) `feat(ui): resizable sidebar, composer and card drawer on desktop` → 本地卡 **#212**（已合入主线）
- [PR #30](https://github.com/wuyangfan234/WishRun/pull/30) `feat(ui): unread-reply dot and a "needs a look" filter in the sidebar` → 本地卡 **#213**（已合入主线）
- [PR #31](https://github.com/wuyangfan234/WishRun/pull/31) `test(real-render): launch headless Chromium with --mute-audio` → 本地卡 **#209**（已合入主线）

## [0.2.8] - 2026-12-18

### Added

- **#196 差异页行号 / 符号列 / 换行开关与额度消耗超前警示（公开仓 PR #19 + #20）**　任务卡差异页新增行号、独立 `+/-` 符号列、折叠 Git 头与自动换行记忆开关；额度页在周期内消耗速度超前且原状态正常时显示警示徽章与超前节奏行。
- **#197 四个核心弹窗接入共享焦点管理（公开仓 PR #21）**　为新建任务卡、项目编辑、目录选择器与待拍板收件箱弹窗统一接入 `useDialogFocus` / `dialog-focus.js` 焦点管理，补齐焦点限定、键盘关闭与关闭后焦点恢复。
- **#198 绑定 GitHub 仓库的项目显示标识与安全外链入口（公开仓 PR #22）**　在侧栏、项目列表、看板卡片与菜单中为绑定合法 `owner/repo` 的项目展示 GitHub 标识，并在非按钮容器提供规范化的安全外链入口，拒绝非法 URL 与本地占位符。
- **#203 看板「待开始」列置顶可折叠「定时调度」分区（公开仓 PR #26）**　在看板「待开始」列顶部新增可折叠「定时调度」分区，按北京时间下次触发时间混排启用中的定时卡片与话题定时规则，保留抽屉打开、拖拽与跨列飞行动效契约，支持搜索命中自动展开与折叠态持久化。
- **#192 新增总管专用删卡 MCP 工具 `delete_todo`**　新增仅总管会话可调用的 `delete_todo` 工具（双层 fail-closed 鉴权，不开放给任务卡执行者与独立只读审查），复用 `deleteTodoSafely` 安全删除链路（支持可选 `reason`、安全停止运行/排队卡、合入中或存在未确认停止时拒绝、清理内核工作树与级联记录、保留并解绑文档与生效记忆、解锁后续依赖队列，返回值脱敏不含本机路径）；继 #191 后原生 MCP 工具增至 43 个。
- **#193 MCP 定时工具支持话题目标与 `set_topic_project` 校验加固（公开仓 PR #14 + #18）**　`create_schedule` / `update_schedule` 新增 `target`（`card` / `topic`）、`topic_id` 与 `retry_after` 重试策略支持并校验目标与 ID 互斥，兼容仅传 `todo_id` 的旧调用（不新增 MCP 工具，保持 43 个）；`set_topic_project` 补齐写前校验、归属未变幂等判定、变更时推送 `core.topic.updated` 并返回 `changed`、`previousProjectId` 与脱敏项目摘要。
- **#200 话题上下文达警告阈值时可选自动压缩（公开仓 PR #24）**　新增可选自动压缩能力：默认关闭，仅在显式开启 `INFINITE_CODE_AUTO_COMPACT=1` 后，于总管回合结束、队列为空且上下文占用达警告阈值时后台触发，含每引擎会话 10 分钟冷却窗口、跳过与生命周期事件（`core.topic.auto_compact.*`）、失败隔离及压缩期间新消息/唤醒串行排队与结束后排空。
- **#201 话题永久顺序编号 `T-xx` 与最近故障快照（公开仓 PR #25）**　在内核层新增话题永久顺序编号（`T-01`、`T-02`…，启动时幂等回填且不改 `updated_at`、删除不复用、支持按编号精确搜索置顶）与最近未解决运行故障快照 `lastError`（运行失败、队列启动失败或停滞中止时脱敏落库，下次正常回复后清除）；话题故障事件、内核日志与外部通知同步附带话题编号与脱敏标题（本次仅落内核，不改前端）。

### Changed

- **#181 亮暗主题切换动效优化**　放慢亮暗主题切换过渡时长，并用多段余弦羽化遮罩柔化明暗交界线，保留降级路径与 `prefers-reduced-motion` 兼容。
- **#185 框架级底层性能与提示词完整性调优**　为任务看板新增专用索引 `idx_todos_board`、内核 SQLite 页缓存扩至 32 MB、合并话题尾部批量查询 `listTopicTails` 与运行日志批量写入 `appendTodoChatEntries`；独立审查官改为获取与执行者一致的完整任务规格，执行者与审查官角色指令送达上限对齐存储上限（20000 字）；新增基准工具 `.agents/tools/core-bench`（临时目录接入 `makeRegisteredTemp` 登记）。
- **#186 提示词静默截断改显式说明与总管 SOUL / 章程送达上限对齐**　项目映射、活跃任务卡、携带包关联卡与对话、审查变更摘要触发上限时显式说明省略或截断情况及查全量工具/只读 Git 命令；总管 SOUL 与章程送达上限由 4000 字对齐至存储上限（20000 字）并与规则签名同源，避免长规则在送达时被静默截断。
- **#187 运行日志拆独立追加表 `todo_run_log` 与核心库启用 `synchronous=NORMAL`**　将卡片 `buildChat` 中的运行日志行拆入按 `(todo_id, pos)` 索引的独立追加表 `todo_run_log`（删卡级联删除，冲刷运行日志不再重写卡片主行，读出顺序与改前一致）；旧库启动时自动幂等迁移，提供回滚工具 `scripts/run-log-restore.mjs`；核心库持久性档位设为 `synchronous=NORMAL`（保持 WAL 模式）。
- **#188 看板状态刷新改按摘要比对的 `get-state` 增量更新**　内核与前端共用 `src/shared/state-delta.mjs` 摘要协议，SSE 事件触发每 180 ms 窗口的 `get-state` 增量拉取并由 `frontend/src/lib/state-sync.js` 合并进所持快照，保持与全量快照等价及通知/成就语义不变；首次加载、重连、视图切换、异常、旧内核及 60 秒对账保留全量兜底。

### Fixed

- **#174 零首字看门狗改由 `session/prompt` 起算（公开仓 PR #10）**　将零输出看门狗计时起点调整至实际发起 `session/prompt` 时，避免将会话初始化或选模耗时误判为模型无首字输出。
- **#175 审查容错传递已选备选配置与零冷却防抖（公开仓 PR #9）**　独立审查触发容错切换时正确传递已选备选配置，并在冷却时间为 0 时防止主备模型之间来回 ping-pong 切换。
- **#178 `hermes-acp` 丢弃重复的推理块加整段回复尾帧（公开仓 PR #13）**　在 `hermes-acp` 适配器中识别并过滤重复发出的「推理块 + 整段回复」尾帧，避免聊天记录出现重复正文。
- **#179 话题执行 Agent 下拉去重总管与后端护栏（公开仓 PR #11）**　修复话题执行 Agent 下拉列表重复列出总管的问题，并在后端显式拒绝将总管设为话题执行者。
- **#180 定时调度编辑对已归档/已删目标不再假选中（公开仓 PR #12）**　修复定时调度编辑表单在目标已归档或已删除时假选中首项的问题，并补齐后端保存护栏与目标改绑校验。
- **#190 `antigravity-cli` 独立审查只读护栏权限解析修复**　`evaluatePermissionPolicy` 按 manifest 引擎门控：仅在 `antigravity` 引擎下解析 `run_command` 的 `CommandLine` 与 `call_mcp_tool` 的内核只读 MCP 工具白名单（其他引擎行为不变），并补齐脱敏录制夹具与 `acp-permission-replay` 适配。
- **#194 仓库浏览器目录树只列 `HEAD` 已跟踪文件（公开仓 PR #16）**　仓库浏览器在 Git 仓库中改为只展示 `HEAD` 已跟踪文件，减少未跟踪产物干扰；非 Git 目录、嵌套仓库或空仓自动兜底文件系统遍历。
- **#195 设置回复上限引用共享常量与 Agent 角色下拉显示修复（公开仓 PR #15 + #17）**　设置页总管回复上限统一引用 `src/shared/reply-length.mjs` 共享常量（400–4000，默认 1200）；Agent 配置页角色下拉补齐自定义角色（`custom`）与未知角色禁用占位，不再误显为工作台总管且未主动切换时保留原值。
- **#202 Markdown 嵌套行内代码、缩进/多反引号围栏与有序列表续号修复（公开仓 PR #23）**　修复 Markdown 解析与渲染对强调语法内行内代码、缩进及多反引号代码块围栏和有序列表续号的处理。
- **#207 知识库顶部主选项卡防漂移与新建文档入口位置统一**　固定知识库顶部「记忆 / 文档 / 产物中心」主选项卡与动作区槽位，消除跨页签切换时的横向位移并统一新建文档按钮位置。
- **#191 修复 #186 后续四项发现**　审查意见摘要超 2000 字截断时在 `review_json` 记录 `summaryFullChars` / `summaryTruncated`，并在返工提示与唤醒消息中显式指向 `get_todo_conversation`；新增只读原生 MCP 工具 `get_topic_messages`（原生 MCP 工具由 41 个增至 42 个，后经 #192 增至 43 个，并加入独立审查只读白名单）支持按会话作用域与 500 KB 预算翻页读取完整话题原文，同步更新携带包原文指引；补齐总管携带包生产链路的话题关联任务卡传入；存储层 20000 字上限字段（`systemPrompt` / `charter` / `spec`）超限保存改为显式报错拒绝而非静默截断。
- **#199 `dsh-acp` 模型目录刷新后同步刷新常驻连接并自愈 `unknown model option`**　建立 `dsh-acp` 模型目录与常驻 ACP 连接 `configOptions` 及认证指纹的一致性检测：发现不一致时标记过期，空闲时安全重启常驻连接并按既有恢复机制刷新选项，有在途回合时延后至空闲且不打断；切换模型遇 `-32602 unknown model option` 或可恢复 `ModelRejected` 时自动重探目录、重连并重试一次，仍失败则回滚状态并报明确原因，同时防止旧连接上报复活已移除的本地模型。

### Docs

- **#206 README 中英双语核心架构说明升级**　重构 `README.md` 与 `README.en.md` 的「核心架构 / Core architecture」章节，补充总体分层、数据与状态、任务卡流水线、全局调度、会话与工具、安全与部署与工作台前端小节，并同步本版落地能力与 43 个原生 MCP 工具口径，保持中英结构锁步。

### 致谢

感谢 @shanjixixi 在公开仓库贡献的以下 PR（#9–#26）。上述 PR 均已按 WishRun 维护主线完成适配、测试与吸收，并随 v0.2.8 发布：

- [PR #9](https://github.com/wuyangfan234/WishRun/pull/9) `fix(failover): start the selected fallback on review failover; no primary/fallback ping-pong at cooldown 0` → 本地卡 **#175**（已合入主线）
- [PR #10](https://github.com/wuyangfan234/WishRun/pull/10) `fix(watchdog): count the zero-output timeout from session/prompt, not from launch` → 本地卡 **#174**（已合入主线）
- [PR #11](https://github.com/wuyangfan234/WishRun/pull/11) `fix(workbench): stop listing the chief twice in the topic executor picker` → 本地卡 **#179**（已合入主线）
- [PR #12](https://github.com/wuyangfan234/WishRun/pull/12) `fix(schedules): stop fake-selecting an archived / missing schedule target` → 本地卡 **#180**（已合入主线）
- [PR #13](https://github.com/wuyangfan234/WishRun/pull/13) `fix(hermes-acp): drop the duplicated reasoning tail frame` → 本地卡 **#178**（已合入主线）
- [PR #14](https://github.com/wuyangfan234/WishRun/pull/14) `feat(mcp): let create_schedule / update_schedule target topics` → 本地卡 **#193**（已合入主线）
- [PR #15](https://github.com/wuyangfan234/WishRun/pull/15) `refactor(settings): use the shared reply-length constants for the reply limit` → 本地卡 **#195**（已合入主线）
- [PR #16](https://github.com/wuyangfan234/WishRun/pull/16) `fix(repo-browser): list only HEAD-tracked files in the repository tree` → 本地卡 **#194**（已合入主线）
- [PR #17](https://github.com/wuyangfan234/WishRun/pull/17) `fix(agents): show the custom role and an explicit unknown-role placeholder` → 本地卡 **#195**（已合入主线）
- [PR #18](https://github.com/wuyangfan234/WishRun/pull/18) `fix(mcp): validate set_topic_project, make it idempotent and push the change` → 本地卡 **#193**（已合入主线）
- [PR #19](https://github.com/wuyangfan234/WishRun/pull/19) `feat(drawer): line numbers, a separate +/- column and wrap toggle in the diff tab` → 本地卡 **#196**（已合入主线）
- [PR #20](https://github.com/wuyangfan234/WishRun/pull/20) `feat(quota): warn badge and pace line when consumption runs ahead of the cycle` → 本地卡 **#196**（已合入主线）
- [PR #21](https://github.com/wuyangfan234/WishRun/pull/21) `feat(a11y): shared dialog focus for the new-card, project, directory and inbox dialogs` → 本地卡 **#197**（已合入主线）
- [PR #22](https://github.com/wuyangfan234/WishRun/pull/22) `feat(ui): show a GitHub mark next to projects bound to a GitHub repo` → 本地卡 **#198**（已合入主线）
- [PR #23](https://github.com/wuyangfan234/WishRun/pull/23) `fix(markdown): parse inline code inside emphasis; support indented and long fences` → 本地卡 **#202**（已合入主线）
- [PR #24](https://github.com/wuyangfan234/WishRun/pull/24) `feat(topics): opt-in automatic compaction at the context warning threshold` → 本地卡 **#200**（已合入主线）
- [PR #25](https://github.com/wuyangfan234/WishRun/pull/25) `feat(topics): permanent topic numbers and a last-fault snapshot (kernel)` → 本地卡 **#201**（已合入主线）
- [PR #26](https://github.com/wuyangfan234/WishRun/pull/26) `feat(board): pin a "Scheduled" section to the top of the To do lane` → 本地卡 **#203**（已合入主线）

## [0.2.7] - 2026-12-17

### Added

- **#141 `hermes-acp` Agent 级 profile 透传与隔离**　按 `agents.profile` 透传并隔离 Hermes profile：空值沿用默认配置，有效命名 profile 懒建独立子进程并隔离 `HERMES_HOME`，显式 `default` 抵消粘性 `active_profile`，无效或缺失 profile 采用 fail-closed 报错 `HERMES_PROFILE_INVALID` 不静默回退；切换 profile 时自动开启新会话，保持推理档位隔离与安全回收，并在 Agent 设置页补充生效提示。
- **#142 每日记忆治理轻量统计与只读展示**　每日维护 `tickMaintenance` 新增轻量只读记忆治理统计（汇总总数、已生效/待审/归档、重复组与条目、陈旧候选及非法作用域数量，异常隔离且不修改记忆、不唤醒总管、不记录正文或 ID），并在诊断页与设置 → 高级 → 容量与负载只读展示。
- **#154 知识库文档索引自动注入、只读文档工具与过期文档清理**　为总管、主程与独立审查官接入预算受控且按作用域隔离的知识库文档索引自动注入（仅注标题与摘要，清洗指令注入并支持总管热会话增量同步与冷恢复补投）；新增只读原生 MCP 工具 `list_documents` / `get_document`（原生 MCP 工具增至 41 个，按会话作用域严格过滤并放行独立审查）；每日维护自动清理过期 `report` / `artifact` / `plan` 文档，保留人工 `note`、置顶及活跃关联对象，不删记忆。
- **#168 Agent 设置页大总管头像星环王冠徽饰**　为大总管在 Agent 总览卡与详情页头部新增星环王冠挂件、主环框与「全平台调度」徽标（全量语义变量驱动并支持 `prefers-reduced-motion` 静态降级），与普通协作 Agent 形成清晰主从区分。
- **#170 项目库自定义头像**　项目库与项目编辑弹窗支持上传、暂存预览、更换与重置项目自定义头像（后端执行魔数与 MIME 校验，替换或删项目自动清理旧文件，缺失文件自动回退默认色块），并在侧栏、顶栏、看板卡片徽标、命令面板与项目列表全处统一展示。

### Changed

- **#160 抽屉子页签与顶层视图切换统一过渡动画**　为任务卡详情抽屉子页签与顶层视图切换补齐统一的平滑入场动效，采用 `backwards` 填充避免截断 `fixed` 弹层，保持首载静态呈现、固定卡片与抽屉外框不重播，并支持 `prefers-reduced-motion` 降级。
- **#166 设置 → 高级与诊断页 UI 梳理**　重构设置 → 高级与诊断页信息架构，新增吸顶分区锚点导航（概览/运行配置/容量与负载/系统诊断）、次级诊断明细折叠分组与统一卡片样式，显著减少桌面与移动端长页滚动。
- **#167 全站空态图形、背景视觉与冷启动过场品牌统一**　按 WishRun 星环母星设计语言重绘全站 18 套语义空态/加载/异常内联 SVG 插画，去除旧虚线框并统一精工实线、微光轨道底纹、无衬线空态标题、唤醒过渡卡与欢迎过场视觉，保留 `?welcome=0/1`、单次播放与 `prefers-reduced-motion` 降级。
- **#171 任务看板进度圆环改为不含已完成卡**　看板进度圆环分母与分段改按未完成三泳道（执行中/待处理/待开始）计算占比，避免大量历史已完成卡挤压活跃任务比例，点开看板概要浮层的原有交互与统计不变。
- **#172 手机竖屏看板页额度凭据条单行横向滑动**　将手机竖屏（360/390px）多凭据额度条改为单行横向滑动与动态边缘渐隐提示（不再折行堆叠挤压看板视区），为超长凭据名补齐单行省略并支持触控与键盘横滑。

### Fixed

- **#134 Hermes 会话累计用量差分与单轮记账重复计数修复**　区分单轮与会话累计用量计数口径，在同一计数周期内按基线求增量并处理重连恢复与计数归零回退，无法确认基线或作用域未知时不编造差值，避免重复记账。
- **#161 `dsh-acp` 模型目录自动同步与陈旧缓存清理**　新增零依赖 DeepSeek Harness 本地配置解析，自动刷新 `dsh-acp` 模型目录并清理陈旧缓存行，无需拉起 ACP `session/new` 探测且不暴露凭据值。
- **#162 320px 极窄屏顶栏重叠修复与发现测试超时稳健性**　收紧极窄屏顶栏间距与审批胶囊内边距，修复 Linux 宽字宽字体下 320px 中文顶栏品牌区与操作区重叠（公开仓 Ubuntu CI `k146` 回归）；同步放宽 `harness-discovery` 并发冷启动测试超时至 4000ms，提升门禁负载下的稳健性。
- **#165 任务卡「运行」页长命令溢出遮挡耗时与同类长文本溢出修复**　修复运行页长工具名/命令文本溢出遮挡耗时及英文 `Waiting for` 尾空格丢失问题，并同步收口差异文件卡、仓库浏览、时间线失败项、总管工具胶囊、审批角标、知识库时间戳与设置行描述在桌面与手机端的截断与断行。
- **#169 Token 用量统计口径修正与额度重置相对倒计时**　读侧排除历史全 0 未上报用量记录并单独提示排除计数，移除跨引擎口径不一的伪缓存命中率改为展示客观观测缓存量，趋势图改为单指标精确绘制、解除默认 5000 条静默截断并优化空时段展示；额度重置改用跨时区一致的相对倒计时（如 `4h 18min 后重置`），绝对北京时间降为次要提示。
- **#173 设置 → 高级页锚点导航手机窄屏裁切修复**　修复设置 → 高级页吸顶锚点导航在手机窄屏（尤其英文）下的横向裁切问题，支持高亮项自动滚入可见区域并避让边缘渐隐提示。

## [0.2.6] - 2026-12-17

### Added

- **#126 额度自动刷新**　支持关闭或按 5–30 分钟周期自动刷新额度，仅在网页活跃时触发，不影响手动立即刷新。
- **#147 已完成卡片显示完成距今时长**　在已完成泳道卡片右下角展示完成距今时长（1 小时内按分钟，其次按小时、天）。
- **#149 全局 UI 质感与动效打磨**　新增晴蓝（Tide）配色与主题渐变、侧栏话题树状索引、按压反馈、看板分色进度圆环、品牌图标、成就烟花、欢迎动效与全浮层进退场过渡。
- **#150 软件工程卫生闭环**　建立多持有者临时目录登记与任务卡终态自动清理机制，启动与每日维护统一清扫日志、备份、孤儿工作树及有效登记临时目录；默认 fail-closed，未登记路径只报告不误删。

### Changed

- **#133 统一 Hermes profile 与额度来源归属**　模型目录、额度探测、错误提示与本机来源检测共用同一 profile 解析，兼容 Kimi 地区别名与地区路由。
- **#137 Hermes 升级后模型目录与版本自动同步（阶段二）**　将二进制身份纳入发现缓存失效判断并在空闲时安全回收旧常驻适配器，拒收旧安装迟到上报。
- **#144 静态官网视觉与性能重构**　优化桌面与移动端展示、产品全景动效及 AVIF 多尺寸图片，并补齐真渲染守卫。
- **#146 手机顶栏收口与新手引导隐藏**　将语言、主题与登出收进「更多」托盘实现手机顶栏单行对齐；配置完成后全局隐藏新手引导，并在设置 → 通用提供重新打开入口。
- **#152 公开树排除官网源码与配套工具**　公开树导出规则排除静态官网源码及其专用测试、素材脚本、技能与性能探针，保留在开发仓本地并保持公开树验证全绿。

### Fixed

- **#127 Hermes 模型推理档位持久化**　按 profile 持久化共享推理档位并覆盖全部模型，修复仅部分模型上报档位的问题。
- **#129 Hermes 设置页真实安装版本显示（阶段一）**　从启动目标检测并展示真实安装版本，不再以清单版本冒充安装版本。
- **#130 Hermes/ACP 停止确认语义**　重连成功不再视为已停止，保留终态证据且不提前续跑，覆盖任务卡、话题/执行者以及连接检测、记忆整理等维护回合。
- **#131 Hermes 模型目录同步与删除语义**　将声明、可信空、分页、部分失败与过期缓存对齐 Hermes 运行时规则，完善命名端点处理并将缓存升级至 v3。
- **#132 Hermes ACP 交互语义**　澄清与模型警告不再自动代答，选模标识按可确认前缀精确匹配，推理档位以回读结果为准。
- **#135 真渲染测试 Chromium 清理防泄漏**　清理浏览器改为先发 SIGTERM 优雅退出、超时再 SIGKILL 兜底，修复强杀导致的临时目录泄漏。
- **#138 旧库迁移 `chief` 作用域记忆修复**　将旧库 `chief` 作用域记忆映射为总管 Agent 记忆并在内核打开时幂等修复已迁移数据库，解决旧记忆永不注入的问题。
- **#139 执行者提示词与 `update_topic_brief` 权限对齐**　执行者提示词不再要求调用总管专用写工具。
- **#143 并发全量测试渲染锁超时**　按 worktree 隔离渲染锁命名空间，引入 FIFO 公平排队与等待预算。
- **#145 独立审查只读护栏误拒 `kimi-acp` 只读工具**　按流式参数解析命令并精确放行内核只读 MCP 工具与只读 `git merge-base`。
- **#148 手机端任务卡详情抽屉标题栏排版**　标题占满整行、操作按钮独立成行右对齐，长分支名支持换行完整显示。
- **#153 知识库提示文案修正**　明确仅已生效记忆会自动注入总管与主程上下文，文档不会自动注入，可在知识库中按需查看。
- **#158 Agent Harness 矩阵真实 CLI 版本显示**　launch-only harness 按二进制身份后台读取本机真实 `--version`，保持 `npx`/`uvx` 固定版本与 Hermes 安装戳口径不变。
- **#159 手机端待拍板选项文字溢出**　任务卡详情待确认选项在窄屏纵向整行换行，长路径与无断点文本可断行，方案确认卡按钮同步适配换行。

### Security

- **#140 收紧记忆读取工具可见范围**　`list_memories` 与 `get_memory` 按调用会话所属项目与 Agent 过滤，防止跨项目读取。

## [0.2.5] - 2026-12-16

### Added

- **#104 WishRun 静态官网**　新增 WishRun 静态官网及内容、资源与隐私回归测试。
- **#108 GitHub 版本更新检查**　在工作台提示可用的新版本，不自动安装。

### Changed

- **#109 手机版侧边栏精简展示**　收起项目区并优化底部导航，为话题列表留出空间，避免遮挡。
- **#118 Hermes 默认模型提取**　无缓存时使用 Hermes 原生 YAML 解析读取 `config.yaml` 中的默认模型，同时保留自动路由并校验运行时对照。
- **#121 hermes-acp 模型自动探测扩展**　纳入命名自定义供应商及新模型，支持刷新后保留模型目录。

### Fixed

- **#111 稳定模型发现与探测节流**　修复模型发现指纹不稳定、hermes-acp 探测创建空会话及自动探测节流不统一的问题。
- **#115 ACP 权限判定与审查护栏**　合并 `ToolCallUpdate` 进行权限判定；审查信息不足时采用 fail-closed 的只读护栏。
- **#114 ACP 会话生命周期**　其余 harness 不再通过 `session/new` 自动探测，临时会话补齐 `session/close` 清理。
- **#116 ACP 停止与关停保护**　修复停止原因语义、取消宽限和关停前取消，并增加停止确认与工作树保护。
- **#119 hermes-acp 推理档位上报**　修复模型目录未上报推理档位的问题。
- **#120 待答复状态同步**　修复已答复或已完工任务仍显示待答复，贯通问题关闭与顶部待拍板、看板及详情状态同步。

## [0.2.4] - 2026-12-15

### Removed

- **#100 移除 Docker 部署方式**　容器隔离使 WishRun 无法直接使用宿主机已安装的引擎 CLI，难以做到开箱即用。
  删除 `Dockerfile`、`.dockerignore`、`docker-compose.yml`、`docs/docker.md` 和 CI 的 `docker` 作业。本机安装仍需 Node.js ≥ 22.13、npm 和 Git。

## [0.2.3] - 2026-12-15

### Added

- **#96 新增 `.coderabbit.yaml`**　CodeRabbit 忽略 Dependabot 和仓库所有者的 PR，仅自动审查外部贡献者的非草稿 PR。
  关闭审查摘要（summary）和文件变更摘要，默认折叠 walkthrough。

### Changed

- **#97 移除 Windows CI**　Windows runner 与其他平台的差异导致 CI 长期不稳定。开发和验证聚焦 macOS 与 Linux，CI 仅在 `ubuntu-latest` 上运行。
  文档明确说明 Windows 支持不完善（best-effort），现有兼容代码保留。

## [0.2.2] - 2026-12-15

### Fixed

- **#92 修复 Windows CI 中 8 条跨平台测试失败**　按平台处理路径和环境变量分隔符，等待 Git 退出后再替换临时目录。
  看板触屏测试在布局稳定且目标无遮挡后再点按，避免误触侧栏。
- **#93 修复 Windows CI 中剩余 6 条测试失败**　修正 Git 工作树和构建日志的路径断言，看门狗测试从会话最后活动时间起算。
  测试先关闭 HTTP 服务并释放 SQLite 连接，再删除临时目录，避免 `EBUSY` 和进程挂起。仅将 Windows 作业的超时上限从 15 分钟调至 20 分钟。

## [0.2.1] - 2026-12-15

### Fixed

- **#89 修复内核重启后总管 MCP 桥断连**　总管核对项目任务时，`list_todos` 一次返回所有任务卡的对话和差异，响应可能超过 Hermes 的 10 MiB 上限，触发 `Connection closed`。
  现在列表分页返回任务卡摘要，单卡详情按需读取。

## [0.2.0] - 2026-12-15

### Changed

- **#87 首次开源发布**　WishRun 采用 [Apache-2.0](LICENSE) 协议，公开仓库更名为 [WishRun](https://github.com/wuyangfan234/WishRun)。
- **#81 主 Slogan 改为「念起，即行。」（Wish it. Run it.）**　界面 i18n `brand.slogan`、页面标题、README 与文档同步更新；
  外部通知（Server酱 测试推送等）、诊断页品牌、`doctor`/`init`/迁移报告标题等面向用户的自称统一为 WishRun，标识符仍为 `infinite-code`。

### Added

- **#80 品牌更名为 WishRun（原 Infinite-Code · 无限工作台）**　README、docs 现役文档与本文件的对外品牌统一为 WishRun，
  主 Slogan 与 #79 的界面文案一致（#81 起改为「念起，即行。」）。
  包名、开发仓 slug、环境变量 `INFINITE_CODE_*` 与数据目录 `~/.infinite-code` 不变；`docs/archive/` 保留原文，仅在归档说明后注明品牌现名。

- **#72 公开导出树**　`scripts/export-public-tree.mjs` 从一个提交导出公开树并写 `PUBLIC-TREE-MANIFEST.json`（逐文件 blob、排除规则计数、内容指纹），
  `scripts/verify-public-tree.sh` 在临时单基线仓里按 CI 顺序跑构建、全量测试、gitleaks（含白名单金丝雀）、整树空白与隐私扫描。
  新增 `.gitleaks.toml`（文件+取值双条件白名单）、Issue 模板（关空白 issue，安全问题指向私密报告）与 Dependabot。

- **#50 仓库文档与界面演示**　[README](README.md) 补充产品定位、功能、品牌与文档索引。
  [截图脚本](scripts/readme-shots.mjs)用临时内核和虚构项目复现明暗看板、卡片验收、Git 差异和模型选择器。
- **#44 额度源自动检测**　添加监控源时可先检查本机 CLI 与凭据文件是否存在。检测不启动 CLI、不联网查询额度，
  仍可手动配置来源。见检测与刷新验证。
- **#43 看板概要浮层**　悬停、键盘聚焦或触屏操作可查看进度、泳道分布、近期完成和待决策等统计，
  筛选后按当前范围计算。见交互记录。
- **#37 外部通知**　飞书机器人与通用 Webhook 默认关闭，可选待决策、合入、失败和部署待放行事件。
  两个通道独立排队，支持去重、静默、重试和看板深链。见[通知规则](docs/ARCHITECTURE.md#外部通知)。
- **#36 共享知识库**　冷启动按全局、项目、角色加载已生效的记忆。Agent 可提交本项目经验，
  总管可合并和归档，全局提议需审核。设置页支持精确去重、近似项提示和整理报告。见[记忆治理](src/core/memory-governance.mjs)。

- **#59 规模与生命周期：** `get-state` 默认改为分页视图：话题按 `(pinned, updated_at, id)` Keyset 分页（默认 100），只有当前话题带
  40 条消息窗口、其余话题只带最新 1 条；任务卡 = 全部未完成卡 + done/closed 卡按 `(updated_at, id)` Keyset 分页（默认 200，可按项目 /
  状态筛选），卡片走窄列投影（不读 diff / 构建对话 / spec）；`{ full: true }` 保留旧的一次性全量快照。客户端视图经 HTTP 信封
  `{ input, view }` 传入，所有带 `state` 的 RPC 都按它构建。看门狗孤儿扫描与启动对账改用 `listTodoRunStates` 投影 + 新索引
  `idx_todos_phase_updated`。话题自动归档（默认开，闲置 30 天且无未完成卡/待决/排队/置顶/启用的定时，可关可调）挂在已有 15 秒轮询上
  每 24 小时一次，审计表 `topic_archive_log`；新 RPC `archive-topic` / `run-topic-auto-archive` / `list-topic-archive-log` /
  `list-topics-page` / `list-todos-page` / `get-storage-stats` / `trim-storage`；归档话题不再被唤醒（wake_log 记 `skipped_archived`）。
  侧栏「显示已归档」开关与恢复按钮、「加载更多话题」，看板已完成列「加载更早完成的卡」，设置 → 运行环境「容量与负载」。
  设置页原本写着的「每日自动清理」（保留期清理）现在真的每日运行；同一每日维护把内核 `logs/*.jsonl` 超过 50 MB 的文件轮转为 `.1`
  （只留一份，过保留期删除），日志容量进「容量与负载」。在已归档话题里发消息会先自动恢复它（审计）。证据：`evidence/k59/`。

- **#75 额度耗尽暂停闸门：** 某 Agent 的全部 `modelConfigs` 都处于额度冷却（`quota_spent`）时，`startBuild`、队列出队与
  五条续跑路径不再起跑，卡保持 `queued`（原优先级与位置不变）并写时间线「额度耗尽，暂停派发（等待恢复）」；暂停按 Agent
  记入新表 `quota_pauses`，`get-state.quotaPauses` 与 `get-diagnostics.quotaGate` 透出原因、预计恢复时间、排队数与历史。
  单卡额度类失败（R13 / R14）计数，达 `settings.quotaFailLimit`（默认 3）标 `quota_blocked`，自动路径拒派（新错误码
  `QUOTA_BLOCKED`），用户手动重跑解除。解除三条路且都留痕：用户「继续」（新 RPC `resume-quota-pause`，清该 Agent 额度冷却并立即出队）、
  `settings.quotaAutoResume`（默认关）定时探测、冷却到期。工作台顶部警告横幅 + 诊断页「额度暂停闸门」卡。证据：`evidence/k75/`。

- **#73 总管回复长度纪律：** 总管提示词新增硬性「回复长度纪律」一节（默认单条 ≤ 1200 字，设置项
  `chiefReplyMaxChars` 400–4000 可配，后续每轮附一行提醒）；新增第 37 个 MCP 工具 `save_document`
  （长内容落 `documents` 表，返回 `[标题](/api/documents/<id> "N 字")` 引用）；会话里的文档引用渲染为卡片，
  点开抽屉预览、复制、下载 `.md`；每条总管回复记录 `meta.charCount / overLength`，诊断页统计近 50 条超限次数。
  新路由 `GET /api/documents/:id`，新错误码 `DOCUMENT_NOT_FOUND`。证据：`evidence/k73/`。

- **K4 真引擎（`e96f5b7`）：** Hermes ACP 适配器 + 每会话 MCP 桥 + 会话运行时；一张真卡走完
  `building → review → reviewing → review(approved) → done` 并合并。证据：`evidence/k4-final/`（解读见其 README）。
- **K6-1 通用 ACP 适配器（Todo #10）：** `src/harness/acp/adapter.mjs`（参数全部来自 manifest）+ `map-update.mjs`；
  `src/adapters/hermes-acp.mjs` 改为薄封装（`HERMES_ACP_MANIFEST` + profile 隔离）。修 G8（19 种 `sessionUpdate` 逐一映射或显式忽略）、
  G13（进程退出后重新 spawn，`session/resume`/`session/load` 恢复并重带 `mcpServers`，先取消被孤立的旧回合）、
  G14（权限策略 `allow`/`reject`，默认取 manifest，可用 `INFINITE_CODE_PERMISSION` 覆盖，每次决定记日志并发 `status`）；
  接口冻结为 `src/harness/types.d.ts`（G9）。新错误码 `HARNESS_MANIFEST_INVALID`、`HARNESS_MCP_UNSUPPORTED`。
  证据：`evidence/k6/20261209-k6-1-g13/`；回放比对 `node scripts/replay-map-update.mjs`。
- **K6-1 补充（对照 tds 0.1.75）：** mcpServers 发出前按 ACP `McpServer` 规整（`headers`/`env` 为 `[{name,value}]`，stdio `command`
  须为绝对路径，否则 `HARNESS_MCP_INVALID`）；manifest 新增 `mode`（`session/set_mode`，`INFINITE_CODE_ACP_MODE` 覆盖，Hermes 默认
  不设）；工具清单自证：MCP 桥记录每会话 `tools/list`（`toolsListedSince`），开会话后没取到就重启 agent 重开一次，仍没有则
  `HARNESS_MCP_NOT_LISTED`。记录 `HERMES_ACP_SKIP_CONFIGURED_MCP` 在 Hermes 中无读取点（`docs/archive/04-mcp-isolation.md` §5.3）。
- **K6-2 harness 注册表（Todo #11）：** `src/harness/manifest.mjs`（§4.2 全量手写校验，零依赖）+ `src/harness/registry.mjs`
  （扫 `harnesses/*/harness.json`，`list`/`get`/`byEngine`，不合法的跳过并记入 `skipped`，重复 id/engine 报
  `HARNESS_REGISTRY_DUPLICATE`）+ `harnesses/hermes-acp/harness.json`（`HERMES_ACP_MANIFEST` 改为读它，字段值不变）。
  `agents.list` 改由注册表驱动，`status` 走 `detect()` 懒探测（失败降级、缓存 30 秒），跳过原因随 `agents.list` 返回；
  修 G11：`modes` 只有 `['global']`（`ctx.mjs` 与 `host.mjs` 缺省值）。新错误码 `HARNESS_REGISTRY_DUPLICATE`。
  K6-1 行为变化补记：适配器从 K6-1 起把 ACP `usage_update` 映射为 `usage` 事件（K4 丢弃），但 `session-runtime` 目前不消费该事件，
  插件侧用量仍只来自 `session/prompt` 结果。
- **K6-3 按会话路由与 K6-1/K6-2 遗留收口（Todo #12）：**
  - 多 adapter 懒启动路由：`createSessionRuntime` 支持 `adapters`（按 `sessions.agent` 路由，保留单 `adapter` 兼容）与 `defaultAgent`；
    未注册引擎名在 `run()` 时抛 `HARNESS_NOT_INSTALLED`（登记入 `src/shared/errors.mjs` 与 `docs/errors.md`）并恰好发一次 `run.failed`；
    `onUpdate` 按命中适配器订阅并退订，`stop()` 向该会话对应适配器发 `cancel`；`execute()` 在 `ensureAdapterSession` 之后、`prompt`
    之前若 `state.cancelled` 已置位，直接判 `stopped` 不再发 `prompt`。
    `main.mjs` / `src/plugin-loader.mjs` / `src/ctx.mjs` 贯通 `createHarnessAdapters` 为全部已注册 harness 构造懒启动适配器（启动阶段
    不再预启动；单份 manifest 构造抛错时由 `createHarnessAdapters` 捕获并 warn 跳过，记入 `adapters.failed` 与 `agents.list().skipped`，
    不拖垮内核启动），全部传入 `createAgentProvider`（`models()` 合并全部适配器的 models）；
    `INFINITE_CODE_HARNESS` 改为缺省引擎默认（`src/host.mjs` 不再硬写 `'hermes'`），若未匹配任何已注册 id/engine 则采用 fail-closed：
    直接以该字符串作为 `defaultAgent`，未传 `agent` 的会话在 `run()` 时报 `HARNESS_NOT_INSTALLED`（不再静默回退到 `hermes`）；
    `resolveAcpManifest` 补充 `distribution.npx`/`uvx` 回退。
  - 收口 K6-1 边界与常量：工具清单自证失败且重启后若原本来自 `reattach` 先再次尝试 `reattach` 保留上下文，失败才退回 `newSession`
    并提示，弃用旧 ACP 会话时发 `session/cancel` 防孤立；增加 `opening` 并发保护与 `prompt()` 对 `detached` 会话自动恢复，消除
    `createSession → prompt` 窄竞态；`reattachRetries`（默认 5）与 `reattachRetryMs`（默认 1000）并入 manifest `timeouts` 及 `manifest.mjs` 校验。
  - 收口 K6-2 遗留：`registry.mjs` 校验目录名 `ent.name === manifest.id`（不符跳过进 `skipped()`）；`adapter.mjs` `onClientExit` / `dispose`
    清空 `agentInfo` 与 `agentCapabilities` 使进程死后 `detect()` 真重探；`docs/archive/04-oss-alignment.md` §4.2 补记 `timeouts.mcpListedMs` 及新增项。
- **K6-4 Codex 接入与合约测试网（Todo #13）：**
  - 新增 `harnesses/codex-acp/harness.json`（`@agentclientprotocol/codex-acp@2.13.0`，`engine: "codex"`，`modes: ["global"]`，
    `mcp: { transport: "http", ignoreAdvertisedCapability: false, verifyListed: true }`，`envAllowlist: ["HOME", "PATH", "CODEX_HOME", "OPENAI_API_KEY"]`，
    `mode: null`，`capabilities` 按 K6-0 实测填为 `{ loadSession: true, resumeSession: true, usage: true, http_mcp: true }`，附 OpenAI key `redact` 正则）；
    `src/shared/redact.mjs`、`src/acp/client.mjs`、`src/harness/acp/adapter.mjs` 贯通 manifest `redact` 规则到帧日志与 stderr 脱敏。
  - 新增 `test/harness-contract.test.mjs`：对 `harnesses/*/harness.json` 参数化执行离线层 C1–C6（含 C4 冻结口径 `{planning, working, compressing}`，
    纳入默认 `npm test`）与在线层 L1–L6（仅在 `INFINITE_CODE_LIVE_HARNESS=<id>` 时激活，未传 env 自动 skip）。
  - 同步 `docs/archive/04-oss-alignment.md`（修正 §4.4 C4 `status.phase` 口径并补记 `codex-acp` 落盘与 `npx` 暖缓存实测）、`docs/ARCHITECTURE.md` 与 `docs/errors.md`。
- **K6-5 Claude Code 接入与 #13 审查收口（Todo #14）：**
  - 新增 `harnesses/claude-acp/harness.json`（`@agentclientprotocol/claude-agent-acp@0.115.1`，`engine: "claude-code"`，`vendor: "anthropic"`，
    `license: "proprietary"`，`modes: ["global"]`，`mcp: { transport: "http", ignoreAdvertisedCapability: false, verifyListed: true }`，
    `envAllowlist: ["HOME", "PATH", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL"]`，
    `permission: "allow"`，`mode: null`，`capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: true }`，
    附 Anthropic key 脱敏正则）；确认遵循 §1.2 不含任何二进制或 vendor 包体，仅运行时由 `npx` 拉起。
  - 收口 #13 审查建议：`src/shared/redact.mjs` 新增共享 `compileRedactPatterns`（对非数组输入抛错校验而非静默忽略，
    `createAcpClient` 的 `redactPatterns` 亦适用；`stringsOnly` 模式下同时拒绝 `redact: null`）并在 `redactText` 直接复用预编译全局
    `RegExp`（前后防御性重置 `lastIndex = 0`）；`src/harness/manifest.mjs`、`src/harness/acp/adapter.mjs`、`src/acp/client.mjs`
    统一复用该校验与编译入口；`test/harness-contract.test.mjs` C6 合成样本改为字符串拼接（覆盖 OpenAI 与 Anthropic key）并补齐
    `redact helpers` 单测；同步 `test/harness-registry.test.mjs`、`src/shared/errors.mjs`、`docs/errors.md`、`docs/archive/04-oss-alignment.md`
    （含 §4.6 隔离环境跑在线合约 L1–L6 复现步骤，不含秘钥与本机地址）与 `docs/ARCHITECTURE.md`。
- **K6-6 双引擎真卡跑通（Todo #15）：**
  - 升级 `scripts/smoke-card.mjs` 支持 `--harness <id|engine>`（默认 `hermes-acp`）与 `--reviewer-harness <id|engine>`（默认 `hermes-acp`），
    接入 `createHarnessRegistry` / `createHarnessAdapters`（未注册即报可用清单并退出 2，仅构建并预启动所用适配器）、通过 `save-agent`
    锁定 builder/reviewer 引擎（关闭 `autoFallback`），增加 `buildSessionAgent` / `reviewSessionAgent` / `buildMcpTools` / `reviewMcpTools`
    与 6 项硬断言（`done`+`mergedSha`、`sessions.agent` 匹配、`buildSessionId` 调用 `manage_memory`、`reviewSessionId` 调用 `list_memories`、
    `greet` 合并落地），并改用 `src/shared/redact.mjs` 的 `redactText` + manifest `redact` 规则 + 运行时敏感环境变量/网关 host 脱敏写盘；
    新增 `test/smoke-card.test.mjs` 7 条单测与 CLI 校验。
  - 完成 `hermes-acp` 回归与 `codex-acp` / `claude-acp` 原生认证探活（均仍于 `session/prompt` 返回 `-32000 Authentication required`）
    及隔离环境双引擎真卡端到端跑通（不改 `harnesses/*.json`），脱敏证据入 `evidence/k6/20261209-k6-6/{codex-acp,claude-acp}/`
    （经 `scripts/redact-evidence.mjs` 扫描 `unredacted: 0`）；同步更新 `docs/archive/04-oss-alignment.md` §4.3 与 §4.6（对齐 `redact-evidence.mjs` 脚本名）。
- `scripts/redact-evidence.mjs`：扫描 / 脱敏 `evidence/` 里的凭据（默认只扫，命中未脱敏令牌时退出码 1；`--write` 原地替换）。

### Security

- `evidence/k4-final/` 里 MCP 桥会话令牌的 10 字符前缀（8 处，2 枚令牌）统一脱敏为 `mcp_<redacted:S1|S2>`，只替换子串、
  行数不变；扫描命令与前后对比见 `docs/evidence-redaction-report.md`。
- 修正 `SECURITY.md`「关于 `evidence/` 里的令牌」与 `README.md` License 段：原文称全是测试用假值，与
  `evidence/k4-final/README.md` 写明的「真实运行令牌前 10 个字符」矛盾；现按 K1–K3 夹具 / K4 真实令牌（已脱敏）/
  运行时日志（K5 处理）分别如实描述。
- **引擎 MCP 隔离（Todo #6，修复 G29）：** `hermes acp` 改在专用 Hermes profile `infinite-code`（无 `mcp_servers`、无插件）下运行，
  引擎会话不再看到全局 MCP（含指向旧平台生产插件的全局 MCP 条目）。启动前 fail-closed 检查 profile，失败即拒绝启动；
  开关 `INFINITE_CODE_HERMES_MCP_ISOLATION=off`。见 `docs/archive/04-mcp-isolation.md`，证据 `evidence/k6-mcp-isolation/`。

- **K5 合约测试网（Todo #4）：** `test/contracts/` 七面（create / run / messages / stop / connect / events / scheduler）
  共 30 条用例，经 `createPluginContext` 走插件实际调用的 `host.sessions.*`、`ctx.events.on`、`ctx.scheduler.every`；
  另有 `test/k5-fixes.test.mjs` 5 条锁 G15 / G17。`npm test` 由 22 条增到 57 条。

### Changed

- **#48 当前模型置顶**　总管话题的模型选择器优先显示当前引擎组和当前模型，保留首选、备选次序及下一轮生效标记。
  见[选择器示例](docs/assets/readme/composer-model.png)。
- **#47 推理档位**　话题、Agent 配置和卡片统一显示上游英文值。按模型上报能力列出可选档位，
  `default` 表示交给引擎决定。见不同模型的验证记录。
- **#45 浏览器测试互斥**　真渲染用例通过 `renderTest` 跨进程串行，等锁与实际用例分别计时，
  取消时中断等待并回收子进程。见[锁回归测试](test/render-lock.test.mjs)。
- **#41 看板计数与手机输入**　桌面看板进度在悬停或聚焦时显示，触屏保留计数。手机输入区默认收为一行，
  模型、推理和额度等选项按需展开。见手机渲染记录。
- **#40 手机顶栏**　构建和审查状态收为图标加计数，给品牌标志和操作按钮留出空间。
- **#38 已完成泳道**　首屏最多展示 50 张完成卡，点击「查看更多」每次再展开 50 张。

### Fixed

- **#49 跨列飞行动效**　从卡片移动前的可见位置连续飞到目标列，修复跨列时先消失再出现的问题。
  见逐帧验证。
- **#46 CI 与本机的视口时序差异**　手机输入区测试等待聊天外壳与可视视口同步后再取点击坐标，
  失败时记录焦点和命中元素。额度检测用例也在释放互斥锁前清理浏览器和临时服务。见[视口回归测试](test/mobile-topic-composer.test.mjs)。
- **#42 桌面计数回归测试**　明确模拟精细指针，切回桌面时先移开指针再检查未悬停状态。
- **#39 手机布局**　修复侧栏话题行过高和短屏输入区溢出，保留触控操作空间。

- **G1：** 停止的 run 在 connect 流上发 `abort.completed`（插件页面 `App.jsx:912` 认的终态），不再发页面不认的 `run.stopped`。
- **G3：** 用量事件改名为插件实际读取的 `usage.updated`（connect 流）/ `chat.usage.updated`（业务事件），usage 补
  `isEstimated:false`；harness 没给用量就不发，不编造。
- **G5：** `stop()` 丢弃的每个排队 run 各发一次 `chat.run.stopped` + `abort.completed`；排队中 `wait:true` 的调用方随之返回
  `status: stopped`，不再永远等。
- **G15：** MCP 工具调用超时从 180 秒收回到 120 秒（与 `RUN_TIMEOUT_MS` 同源，`src/shared/limits.mjs`），并随 RunContext
  的 signal 一起结束；超时文本回给 agent，不再是空串。

### Security

- **G17 / G27：** ACP 帧日志与 harness stderr 写盘前经 `src/shared/redact.mjs` 脱敏（MCP 令牌 → `mcp_<redacted>`、
  记忆令牌、Bearer 值）；新建帧日志文件权限 600。`scripts/redact-evidence.mjs` 改为复用同一组正则。

### Known limitations

- G17 修复前写下的 `~/.infinite-code/logs/*.jsonl` 仍含明文令牌 URL（只在本机，令牌随进程失效），本卡不改写历史日志。
- K5 仍未做：G2（`message.created`）、G4（`run.completed.output`）、G6（`wait:true` 的 `timeout_ms`）、G23、G24、G25。
- 脱敏前的令牌前缀仍在 git 历史里（`f369597`），本仓不改写历史；令牌是进程内会话级令牌，运行结束即失效。

## 0.1.0 - 2026-12-08

首个基线：内核骨架 + K1–K3 已验证。证据在 `evidence/`，解读见 `docs/archive/02-kernel-minimal.md`。

### Added

- **K1 插件加载：** 用同形 `ctx` 原样加载 Studio 格式插件包的 `dist/server.mjs`，启动自检通过
  （71 RPC / 36 工具 / 4 action / 1 hook）。证据：`evidence/a2-host-capabilities.json`、`evidence/a1-server.log`。
- **K2 真浏览器渲染：** 看板在 Chromium 153（1440×900）下真实渲染，`get-state` 走内核 RPC。
  证据：`evidence/a3-board.png`、`evidence/a3-board-first-screen.png`、`evidence/a3-render.json`。
- **K3 每会话 MCP 注入：** 同名 MCP 服务在不同会话间不串，工具名按会话哈希隔离；基于真实 ACP 帧验证。
  证据：`evidence/acp-frames.jsonl`、`evidence/acp-mcp-requests.jsonl`、`evidence/acp-summary.json`。
- 入口 `main.mjs`：常驻服务（默认 `127.0.0.1:47100`）与 `--rpc <name>` 单次调用两种模式。
- 生产目录护栏：`--data-dir` 落在 `~/.hermes-web-ui/plugins` 下时以退出码 2 拒绝启动
  （realpath 解析 + 大小写不敏感比较）。
- 测试 `npm test`（`node --test`）；无插件包时，依赖插件的两条用例自动 skip。
- 一键取证脚本 `scripts/evidence.sh`：护栏 → 能力自检 → 服务生命周期 → 真浏览器截图。
- 文档：`docs/ARCHITECTURE.md`、`docs/archive/01-feasibility.md`、`docs/archive/02-kernel-minimal.md`、`docs/archive/03-a4-spec.md`。

### Known limitations

- 内核还没有引擎：`host.sessions.run` 只记录输入并返回 `accepted`，建卡后不会真的执行（K4 补）。
- MCP 工具只注册进内核内存表，尚未对外暴露（桥在 K4 实现）。
- 单用户、无鉴权、无多插件注册表；`state.*` 只在内存里，重启即丢。

[Unreleased]: https://github.com/wuyangfan234/WishRun/compare/v0.2.12...HEAD
[0.2.12]: https://github.com/wuyangfan234/WishRun/compare/v0.2.11...v0.2.12
[0.2.11]: https://github.com/wuyangfan234/WishRun/compare/v0.2.10...v0.2.11
[0.2.10]: https://github.com/wuyangfan234/WishRun/compare/v0.2.9...v0.2.10
[0.2.9]: https://github.com/wuyangfan234/WishRun/compare/v0.2.8...v0.2.9
[0.2.8]: https://github.com/wuyangfan234/WishRun/compare/v0.2.7...v0.2.8
[0.2.7]: https://github.com/wuyangfan234/WishRun/releases/tag/v0.2.7
[0.2.6]: https://github.com/wuyangfan234/WishRun/releases/tag/v0.2.6
[0.2.5]: https://github.com/wuyangfan234/WishRun/releases/tag/v0.2.5
[0.2.4]: https://github.com/wuyangfan234/WishRun/releases/tag/v0.2.4
[0.2.3]: https://github.com/wuyangfan234/WishRun/releases/tag/v0.2.3
[0.2.2]: https://github.com/wuyangfan234/WishRun/releases/tag/v0.2.2
[0.2.1]: https://github.com/wuyangfan234/WishRun/releases/tag/v0.2.1
[0.2.0]: https://github.com/wuyangfan234/WishRun/releases/tag/v0.2.0
