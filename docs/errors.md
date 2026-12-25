# 错误码登记表与失败处置分类

## 一、内核错误码登记表

本表是 `src/shared/errors.mjs` 的可读版本，两边逐条一致，由 `scripts/errors-registry.mjs` 与 `test/errors-registry.test.mjs` 共同校验：

- 本表与 `ERRORS` 的条目集合相同（稳定名、数值、类别、含义、处置建议、首次出现逐字段比对，且不允许重复或失效锚点）；
- `src/` 中每个错误码字面量都已登记，且「首次出现」采用**不依赖行号的稳定符号锚点** `文件#符号路径`（例如 `src/mcp-bridge.mjs#createMcpBridge.handleMessage`，模块顶层无具名声明时回退为 `文件#<module>`），表示按路径排序扫描 `src/**/*.mjs` 后的第一次出现位置；单纯移动源码行无需重算锚点；
- 每条 `remedy`（处置建议）须非空、不含 Markdown 表格分隔符 `|`、字数 `<= 80` 字，给出一句「在哪改什么」的可执行动作；无法自动给出处置的历史兜底错误统一写「无自动处置：需人工判断」。

数值是线协议的一部分，业务层按数值判定（例如 `-32001` 表示令牌被拒），**登记后不得改动**。新增错误码时，先在 `errors.mjs` 和本表各加一行，再运行 `node scripts/errors-registry.mjs --check` 校验；仅符号改名或跨函数/文件移动首现位置时，可用 `node scripts/errors-registry.mjs --sync` 同步锚点。

类别说明：

- `jsonrpc`：JSON-RPC 2.0 的数值 `error.code`，与对端交换（HTTP 上的 MCP 客户端，或 stdio 上的 ACP agent）。
- `internal`：内核里 JS Error 的字符串 `err.code`，不会单独作为 JSON-RPC 码发出。

| 稳定名 | 数值 | 类别 | 含义 | 处置建议 | 首次出现 |
| --- | --- | --- | --- | --- | --- |
| MCP_TOKEN_INVALID | -32001 | jsonrpc | tools/call 携带的 MCP 会话令牌未知、过期或已吊销 | 重新发起该会话 run 签发新 MCP 令牌；勿复用已过期或跨会话令牌 | src/mcp-bridge.mjs#createMcpBridge.handleMessage |
| ACP_SESSION_NOT_FOUND | -32002 | jsonrpc | ACP 引擎报告会话不存在，关闭或删除时视为已清理 | 清理时无需重试，其他操作请核对会话 ID | src/harness/acp/session-cleanup.mjs#releaseSession |
| INVALID_REQUEST | -32600 | jsonrpc | 引擎拒绝了请求；仅当 data.code 为 turn.agent_busy（或原文正好是该拒绝）时表示会话正忙、可以重发 | 按错误原文核对会话状态与引擎版本后重试 | src/harness/acp/agent-turns.mjs#isAgentBusyRejection |
| METHOD_NOT_FOUND | -32601 | jsonrpc | MCP 桥收到未实现的方法；ACP 客户端处理 agent 发来的请求失败时也用此码回复 | 检查调用方 JSON-RPC method 拼写与协议版本；内核仅实现已登记方法 | src/acp/client.mjs#createAcpClient.handleLine |
| INVALID_PARAMS | -32602 | jsonrpc | tools/call 指定的工具名不存在 | 先调用 tools/list 核对当前会话可用工具名，修正 tools/call 参数后重试 | src/mcp-bridge.mjs#createMcpBridge.callTool |
| INTERNAL_ERROR | -32603 | jsonrpc | MCP 桥处理消息抛错且错误自身没有数值 code 时的兜底码 | 引擎或上游模型返回内部错误（-32603）；请核对模型/provider 或查看内核日志后重试 | src/mcp-bridge.mjs#createMcpBridge.createHttpServer |
| PARSE_ERROR | -32700 | jsonrpc | MCP 请求体不是合法 JSON，或超过 4 MiB 上限（此时 HTTP 状态为 413） | 校验 MCP 请求体为合法 UTF-8 JSON 且体积不超过 4 MiB 后重发 | src/mcp-bridge.mjs#createMcpBridge.createHttpServer |
| ACP_TIMEOUT | ACP_TIMEOUT | internal | 发给 agent 的 ACP 请求超过超时时间未得到响应 | 确认引擎 CLI 未卡死且网络正常，可在会话内重试或检查模型响应延迟 | src/acp/client.mjs#createAcpClient.request |
| ACP_EXIT | ACP_EXIT | internal | agent 进程退出，所有待决 ACP 请求以此拒绝 | 检查引擎 CLI 安装、登录态与 stderr 日志，排除崩溃后重试该回合 | src/acp/client.mjs#createAcpClient.start |
| UNSUPPORTED | UNSUPPORTED | internal | agent 请求了内核不提供的客户端能力（如 fs），经 ACP 客户端以 METHOD_NOT_FOUND 回给 agent | 检查引擎侧插件配置，勿调用内核未声明的客户端能力（如 fs） | src/harness/acp/adapter.mjs#createSingleAcpAdapter.makeClient.onRequest |
| HARNESS_MANIFEST_INVALID | HARNESS_MANIFEST_INVALID | internal | manifest（harness.json）字段缺失或取值非法，或权限策略不是 allow/reject；适配器拒绝创建，注册表跳过该条并记入 skipped（docs/archive/04-oss-alignment.md §4.2 全量校验在 src/harness/manifest.mjs） | 按 docs/archive/04-oss-alignment.md 修正 harnesses/*/harness.json 字段与权限策略后重启 | src/harness/acp/adapter.mjs#manifestError |
| HARNESS_REGISTRY_DUPLICATE | HARNESS_REGISTRY_DUPLICATE | internal | harnesses/ 下两份 harness.json 声明了同一个 id 或同一个 engine；注册表无法确定会话该落到哪一个，拒绝建表 | 清理 harnesses/ 下重复声明同一 id 或 engine 的 harness.json 后重启内核 | src/harness/registry.mjs#duplicate |
| HARNESS_MCP_UNSUPPORTED | HARNESS_MCP_UNSUPPORTED | internal | 会话要注入 HTTP MCP，但 manifest 的 mcp.transport 不是 http，或 agent 未宣告 mcpCapabilities.http 且 manifest 未设 ignoreAdvertisedCapability；拒绝而不静默丢弃 | 确认 harness.json 的 mcp.transport 为 http，或补齐引擎 HTTP MCP 能力声明 | src/harness/acp/adapter.mjs#createSingleAcpAdapter.mcpServersForAgent |
| HARNESS_MCP_INVALID | HARNESS_MCP_INVALID | internal | 会话的 mcpServers 条目不符合 ACP McpServer 形状：headers/env 不是 [{name, value}]、stdio 的 command 不是绝对路径且在 PATH 上找不到、缺 name/url 等 | 修正会话 mcpServers 配置：补齐 name/url，stdio command 改为绝对路径或入 PATH | src/harness/acp/adapter.mjs#mcpInvalid |
| HARNESS_MCP_NOT_LISTED | HARNESS_MCP_NOT_LISTED | internal | 开会话后 agent 没有向该会话的 MCP 桥取 tools/list；重启 agent 重开一次后仍没有，拒绝在没有工具的情况下运行 | 检查引擎能否访问 127.0.0.1 MCP 桥并放行代理，运行 npm run doctor 核验 | src/harness/acp/adapter.mjs#createSingleAcpAdapter.createSession.failNotListed |
| HARNESS_READ_ONLY_LOCK_FAILED | HARNESS_READ_ONLY_LOCK_FAILED | internal | ACP 会话无法设置只读模式，或复用的会话权限不符，已拒绝打开 | 核对引擎支持的模式与清单 readOnlyMode，修正后新建会话 | src/harness/acp/adapter.mjs#readOnlyLockFailed |
| HARNESS_STREAM_TIMEOUT | HARNESS_STREAM_TIMEOUT | internal | stream-json 引擎（一回合一个进程）在 initializeMs 内没有给出 --version 应答或首行 JSON（init），或回合中 idleMs 内 stdout 无任何输出；进程组被 SIGTERM→SIGKILL 结束 | 确认引擎 CLI 已登录且网络可达，必要时调大 harness.json 的 initializeMs/idleMs 后重试 | src/harness/stream-json/adapter.mjs#timeoutError |
| HARNESS_STREAM_ERROR | HARNESS_STREAM_ERROR | internal | stream-json 引擎回合以错误结束：结果行报错（is_error / turn.failed / status=ERROR）、进程非零退出，或未给结果行就退出；错误上带 exitCode、signal 与 stderr 尾部，按包裹型码先走文本规则分类 | 按错误原文与 stderr 尾部处置（登录、额度、网络），排除后在会话内重试该回合 | src/harness/stream-json/adapter.mjs#turnError |
| HARNESS_VERSION_UNSUPPORTED | HARNESS_VERSION_UNSUPPORTED | internal | 本机引擎 CLI 的版本低于适配器要求的最低版本（目前只有 pi-rpc 使用，要求 Pi 1.4.0）；拒绝启动，不带着缺失的能力运行 | 升级引擎 CLI 后重试；Pi 可执行 npm install -g @earendil-works/pi-coding-agent@latest | src/harness/pi-rpc/adapter.mjs#createPiRpcAdapter.readVersion |
| HARNESS_RPC_TIMEOUT | HARNESS_RPC_TIMEOUT | internal | pi-rpc 引擎没有在 initializeMs、commandMs 或 compactMs 内应答版本查询、握手或命令；对应进程被 SIGTERM→SIGKILL 结束 | 在终端运行 pi 确认能启动并已登录，必要时调大 harness.json 的 initializeMs/commandMs | src/harness/pi-rpc/process.mjs#timeoutError |
| HARNESS_RPC_EXIT | HARNESS_RPC_EXIT | internal | pi-rpc 引擎进程在握手、命令或回合进行中退出；错误上带 exitCode、signal 与 stderr 尾部，按包裹型码先走文本规则分类 | 按 stderr 尾部处置（登录、扩展加载、内存），排除后在会话内重试该回合 | src/harness/pi-rpc/process.mjs#exitError |
| HARNESS_RPC_ERROR | HARNESS_RPC_ERROR | internal | pi-rpc 引擎拒绝了命令（success=false）、回合以模型错误结束（stopReason=error），或启动后没有加载权限扩展、打开了别的会话；按包裹型码先走文本规则分类 | 按错误原文处置（登录、额度、模型、网络），排除后在会话内重试该回合 | src/harness/pi-rpc/process.mjs#rpcError |
| HARNESS_NOT_INSTALLED | HARNESS_NOT_INSTALLED | internal | 会话指定的引擎名（sessions.agent）在当前内核未注册或没有对应适配器，该 run 以失败结束并恰好发一次 run.failed | 在工作台 Agent 设置改选已注册引擎，或安装对应 CLI 后跑 npm run doctor | src/session-runtime.mjs#createSessionRuntime.execute |
| TOOL_TIMEOUT | TOOL_TIMEOUT | internal | MCP 工具调用超过调用预算（上限 120 秒），或其运行句柄的 signal 已中止 | 缩减单次工具耗时至 120 秒内或拆分长操作，避免运行句柄超时中止 | src/mcp-bridge.mjs#createMcpBridge.callTool.timeout |
| HTTP_ORIGIN_FORBIDDEN | HTTP_ORIGIN_FORBIDDEN | internal | HTTP 或 MCP 请求携带不被允许的 Origin 或 Host，或被浏览器标记为跨站（Sec-Fetch-Site: cross-site），已拒绝（默认仅允许本机回环；局域网模式允许私网/.local 同 Host Origin，仍拦截公网域名与跨站 Origin）（HTTP 403） | 改从本机回环访问，或启动时用 --host 0.0.0.0 / --allowed-hosts 放行来源 | src/mcp-bridge.mjs#createMcpBridge.createHttpServer |
| RPC_NOT_FOUND | RPC_NOT_FOUND | internal | 请求的 /api/rpc/:name 未在工作台 RPC 分发器中登记（HTTP 404） | 核对 /api/rpc/:name 路径与前端产物版本，确认 web/dist 与当前内核一致 | src/server.mjs#createStandaloneServer |
| RPC_BAD_INPUT | RPC_BAD_INPUT | internal | HTTP/RPC 请求体不是合法 JSON、URL 路径非法或参数无效（HTTP 400） | 校验请求 URL 编码、JSON 请求体及 input 参数类型后重新提交 | src/server.mjs#readJsonBody |
| RPC_INTERNAL_ERROR | RPC_INTERNAL_ERROR | internal | 工作台 HTTP/RPC 或会话接口抛错且异常自身未携带字符串 code 时的兜底码 | 无自动处置：需人工判断 | src/server.mjs#sendSessionError |
| RUNTIME_SESSION_NOT_FOUND | RUNTIME_SESSION_NOT_FOUND | internal | 请求的会话 ID 在会话运行时中不存在（HTTP 404） | 刷新页面重新拉取会话列表，或为该话题/任务卡新建会话后重试 | src/server.mjs#sendSessionError |
| MCP_PROTOCOL_VERSION_UNSUPPORTED | MCP_PROTOCOL_VERSION_UNSUPPORTED | internal | MCP 请求携带的 MCP-Protocol-Version 请求头不在支持版本列表中（HTTP 400） | 升级 MCP 客户端或将请求头 MCP-Protocol-Version 调整为内核支持版本 | src/mcp-bridge.mjs#createMcpBridge.createHttpServer |
| KERNEL_DATADIR_LOCKED | KERNEL_DATADIR_LOCKED | internal | 目标 dataDir 已被另一个存活的内核进程通过 kernel.lock（O_EXCL）独占持有，当前进程以退出码 2 拒绝启动 | 停止占用同一 dataDir 的已有内核进程，或改用 --data-dir 指定独立目录 | src/lock.mjs#makeLockedError |
| KERNEL_RESTORE_INCOMPLETE | KERNEL_RESTORE_INCOMPLETE | internal | 上次原地恢复在替换两个数据库的途中中断（数据目录里留有 restore-in-progress.json），内核以退出码 2 拒绝启动，备份与离线写库命令同样拒绝 | 停服后执行 node scripts/restore-backup.mjs --resume 继续，或 --rollback 回到恢复前 | src/core/restore-marker.mjs#assertNoPendingRestore |
| DB_NOT_A_DATABASE | DB_NOT_A_DATABASE | internal | 数据库文件头不是 SQLite 格式 | 检查数据目录和文件来源，保留原件。用 node scripts/restore-backup.mjs --group <备份组目录> 校验备份 | src/core/database-failure.mjs#DATABASE_FAILURES |
| DB_CORRUPT | DB_CORRUPT | internal | 数据库已损坏或未通过完整性检查 | 停止服务并保留原件。用 node scripts/restore-backup.mjs --group <备份组目录> 校验备份 | src/core/database-failure.mjs#DATABASE_FAILURES |
| DB_MIGRATION_FAILED | DB_MIGRATION_FAILED | internal | 数据库结构初始化或迁移失败 | 核对升级版本和迁移兼容性。用 node scripts/restore-backup.mjs --group <备份组目录> 校验备份 | src/core/database-failure.mjs#DATABASE_FAILURES |
| DB_DISK | DB_DISK | internal | 数据目录或数据库无法读写 | 检查磁盘空间、文件系统和数据目录及两个数据库的读写权限，修复后重试 | src/core/database-failure.mjs#DATABASE_FAILURES |
| DB_SCHEMA_NEWER | DB_SCHEMA_NEWER | internal | 数据库版本超出当前程序支持范围 | 使用支持该数据库的程序版本启动，切勿调低 user_version。需要回退时先核对升级前备份 | src/core/database-failure.mjs#DATABASE_FAILURES |
| DB_LOCKED | DB_LOCKED | internal | 数据库正被其他连接占用 | 待占用数据库的写入或维护任务结束后重试，保留数据库及其日志文件 | src/core/database-failure.mjs#DATABASE_FAILURES |
| ATTACHMENT_INVALID | ATTACHMENT_INVALID | internal | 上传或读取附件时文件为空、内容损坏、multipart 非法或路径/ID 越界（HTTP 400/403） | 重新选择未损坏的合法图片文件，确认文件名与附件 ID 无越界字符 | src/attachments.mjs#inspectDocumentBuffer |
| ATTACHMENT_TOO_LARGE | ATTACHMENT_TOO_LARGE | internal | 上传或读取的附件超过单文件大小上限（MAX_ATTACHMENT_BYTES，见 src/shared/attachment-types.mjs；HTTP 413） | 压缩或拆分文件，使单个文件不超过上传上限后重新上传 | src/attachments.mjs#inspectAttachmentBuffer |
| ATTACHMENT_UNSUPPORTED_TYPE | ATTACHMENT_UNSUPPORTED_TYPE | internal | 仓库图片的扩展名不在图片白名单内，或上传声明的 MIME 是非图片的不支持类型（HTTP 415） | 将图片转换为 PNG / JPEG / WebP / GIF / SVG 格式后重新上传 | src/attachments.mjs#inspectImageBuffer |
| ATTACHMENT_BLOCKED_TYPE | ATTACHMENT_BLOCKED_TYPE | internal | 上传的文件是可执行或安装程序（.exe / .msi / .bat / .sh / .app / .dmg / .jar / .dll 等扩展名或对应 MIME），拒绝保存（HTTP 415） | 可执行文件不能作为附件；请改传源码、文档或压缩包（.zip） | src/attachments.mjs#inspectAttachmentBuffer |
| ATTACHMENT_NOT_FOUND | ATTACHMENT_NOT_FOUND | internal | 请求的附件 ID 或项目仓库图片不存在或文件已丢失（HTTP 404） | 核对附件 ID 或仓库相对路径，若已被清理请重新上传图片 | src/attachments.mjs#loadAttachment |
| ATTACHMENT_IN_USE | ATTACHMENT_IN_USE | internal | 附件仍被全库文本字段引用、已发生去重复用或超过 1 小时直接删除窗口，拒绝直接删除（HTTP 409） | 先移除引用该附件的文本或等待保留期清理回收，勿直接硬删 | src/server.mjs#createStandaloneServer |
| COMPLETE_REFUSED | COMPLETE_REFUSED | internal | complete_todo / 标记完成拒绝把未合入主分支的代码卡（代码类 kind，或登记了 worktree/分支，且无 mergeCommitSha）标为 done；仅用户显式 force 可越过（HTTP 409） | 走 merge_build 合入（过门禁与审查），不要的改动用 cancel_build 或关闭卡片 | src/core/orchestrator.mjs#createOrchestrator.mergeBuildLocked |
| QUEUE_ROW_CONFLICT | QUEUE_ROW_CONFLICT | internal | 构建队列行已作为新建启动（startBuild，含 fresh / withPlan）排队，拒绝把它改写为续跑行；一行只有一种语义，防止全新重跑被静默执行成续聊旧会话 | 内核内部护栏：续跑指令会作为启动附言随该次启动发送；如需改为续跑，先取消该卡的排队再重新发起 | src/core/db.mjs#openCoreDb.upsertTodoQueueResume |
| QUOTA_BLOCKED | QUOTA_BLOCKED | internal | 任务卡因额度类失败（provider_quota_exceeded / provider_rate_limited）达到单卡上限（默认 3 次，settings.quotaFailLimit）被标记 quota_blocked；队列出队、失败自动换模重跑、定时触发与总管 MCP 等自动路径拒绝再派发（HTTP 409） | 确认账号额度已恢复后由用户在卡片上手动重跑（会解除标记并清零计数），或在设置里调大上限 | src/core/orchestrator.mjs#createOrchestrator.enforceQuotaBlock |
| KERNEL_RESTART_INTERRUPTED | KERNEL_RESTART_INTERRUPTED | internal | 内核启动对账：上一进程退出时卡片仍处于 building/reviewing/merging，运行已随进程中断；卡片退回 failed 并写时间线，工作树与分支保留 | 在卡片点「继续重跑」或「全新重跑」；合入中断的先核对 base 分支再 retry_merge | src/core/orchestrator.mjs#createOrchestrator.RESTART_INTERRUPTION |
| RUN_ORPHANED | RUN_ORPHANED | internal | 停滞看门狗发现库中卡片处于 building/reviewing/merging，但本进程没有对应运行且超过硬阈值无写入（孤儿）；卡片退回 failed，工作树与分支保留 | 在卡片点「继续重跑」或「全新重跑」；合入中断的先核对 base 分支再 retry_merge | src/core/orchestrator.mjs#createOrchestrator.ORPHANED_RUN |
| DOCUMENT_NOT_FOUND | DOCUMENT_NOT_FOUND | internal | 按 /api/documents/<id> 读取的文档不存在、已被删除或 ID 含非法字符（HTTP 404） | 在知识库文档页核对文档是否仍在；总管可用 save_document 重新保存后引用新的 reference | src/server.mjs#createStandaloneServer |
| ARTIFACT_INVALID | ARTIFACT_INVALID | internal | 发布产物的目录不合规：缺少 index.html、含符号链接或疑似凭据文件、超出文件数或总大小上限、引用外站资源，或不在会话工作目录内 | 按错误原文修正目录后重新调用 publish_artifact；脚本、样式和图片需放在目录内并用相对路径引用 | src/core/artifacts.mjs#invalid |
| ARTIFACT_NOT_FOUND | ARTIFACT_NOT_FOUND | internal | 请求的产物版本不存在，或数据目录里的产物文件已被移除（HTTP 404） | 在知识库「产物中心」刷新列表后换一个版本；文件丢失时请重新发布 | src/artifact-routes.mjs#createArtifactRoutes.serveApi |
| AUTH_REQUIRED | AUTH_REQUIRED | internal | 已开启登录（设置 auth_enabled=1），请求 /api/* 时没有有效的会话 cookie（缺失、签名不符、已过期或签名密钥已旋转）；仅 /api/login、/api/logout、/api/auth/state 公开（HTTP 401） | 在登录页用用户名和密码重新登录；忘记密码时运行 node main.mjs --set-password 重设 | src/server.mjs#createStandaloneServer |
| AUTH_INVALID_CREDENTIALS | AUTH_INVALID_CREDENTIALS | internal | 登录或修改登录设置时用户名或密码不对；统一提示「用户名或密码错误」，不区分账号是否存在（HTTP 401） | 核对用户名与密码后重试；忘记密码时运行 node main.mjs --set-password 重设 | src/auth.mjs#createAuthGate.checkCredentials |
| AUTH_RATE_LIMITED | AUTH_RATE_LIMITED | internal | 同一 IP+用户名连续 5 次登录失败后锁定 60 秒，或同时进行的登录校验超过 8 个；锁定期内直接拒绝、不执行 scrypt（HTTP 429，带 Retry-After） | 等待 Retry-After 秒数后再试；确认密码无误，忘记时用 --set-password 重设 | src/auth.mjs#createAuthGate.checkCredentials |
| GH_NOT_INSTALLED | GH_NOT_INSTALLED | internal | 新建项目读取 GitHub 仓库列表时找不到 gh 可执行文件（PATH、Homebrew 常见位置与 INFINITE_CODE_GH_BIN 均无）；list-github-repos 以 ok:false 返回该码，弹窗降级为手动填写仓库名 | 安装 GitHub CLI（brew install gh）并运行 gh auth login，或改用手动填写仓库名 | src/core/github-cli.mjs#classifyGhFailure |
| GH_NOT_LOGGED_IN | GH_NOT_LOGGED_IN | internal | gh repo list 报未登录或凭据无效（提示 gh auth login / 401）；以 ok:false 返回，不含任何 token 字段 | 在终端运行 gh auth login 后在弹窗点刷新，或改用手动填写仓库名 | src/core/github-cli.mjs#classifyGhFailure |
| GH_TIMEOUT | GH_TIMEOUT | internal | gh repo list 超过 15 秒未返回被结束；以 ok:false 返回 | 检查网络或代理后在弹窗点刷新，或改用手动填写仓库名 | src/core/github-cli.mjs#classifyGhFailure |
| GH_FAILED | GH_FAILED | internal | gh repo list 以其他原因失败（非 JSON 输出、账号名非法、命令报错）；错误文本先脱敏 token 再返回 | 按返回的错误文本处理后在弹窗点刷新，或改用手动填写仓库名 | src/core/github-cli.mjs#classifyGhFailure |
| COMPACT_UNSUPPORTED | COMPACT_UNSUPPORTED | internal | 总管话题「立即压缩」（compact-topic-session）：该话题所用引擎不支持主动压缩——内核 --no-engine、引擎未安装、stream-json 引擎没有常驻会话、清单声明 capabilities.compaction=false，或引擎回报 unsupported（HTTP 409） | 换用支持压缩的引擎（如 hermes-acp / claude-acp / codex-acp），或在面板点「新开话题」开一个全新会话 | src/core/orchestrator.mjs#createOrchestrator.runTopicCompaction |
| COMPACT_NO_SESSION | COMPACT_NO_SESSION | internal | 手动压缩时该话题还没有引擎会话（从未对话过），已换用其他引擎而旧会话不再使用，或引擎会话不在本进程中（内核重启后尚未恢复）（HTTP 409） | 先给总管发一条消息建立或唤醒会话，再点「立即压缩」 | src/core/orchestrator.mjs#createOrchestrator.runTopicCompaction |
| COMPACT_IN_PROGRESS | COMPACT_IN_PROGRESS | internal | 同一引擎会话已有一次手动压缩在进行，重入被拒（同一会话同时只允许一个压缩）（HTTP 409） | 等当前压缩结束（最长受 compactMs 限制）后再试 | src/core/orchestrator.mjs#createOrchestrator.runTopicCompaction |
| COMPACT_TOPIC_BUSY | COMPACT_TOPIC_BUSY | internal | 总管话题正在运行本轮对话时请求手动压缩被拒，避免压缩指令与进行中的回合在同一会话里交错（HTTP 409） | 等本轮回复结束或先点「停止」，再点「立即压缩」 | src/core/orchestrator.mjs#createOrchestrator.runTopicCompaction |
| COMPACT_TIMEOUT | COMPACT_TIMEOUT | internal | 手动或自动压缩超过清单 timeouts.compactMs（默认 300 s）仍未完成，未更新上下文用量（HTTP 504）。Hermes 网关回合在本地放弃后可能仍在运行，已转为未确认停止（错误带 stopUnconfirmed: true），此时话题不再压缩或发送；其他引擎没有这类停止，可直接重试 | 提示未确认停止时，先在引擎侧核实，再在话题中点「确认已停止」；否则稍后重试，或调大 compactMs、改用「新开话题」 | src/core/orchestrator.mjs#createOrchestrator.runTopicCompaction |
| COMPACT_FAILED | COMPACT_FAILED | internal | 手动或自动压缩时引擎报错或未正常完成（HTTP 502，取消时为 409） | 按错误信息排查引擎侧（登录、模型、网络）后重试，或改用「新开话题」 | src/core/orchestrator.mjs#createOrchestrator.runTopicCompaction |
| MEMORY_UNDO_CONFLICT | MEMORY_UNDO_CONFLICT | internal | 撤销记忆历史记录时目标记忆已在之后被修改或版本不匹配，拒绝静默覆盖较新内容（HTTP 409） | 刷新记忆列表核对最新内容，或基于当前版本手动编辑覆盖后重试 | src/core/db.mjs#openCoreDb.undoMemoryHistory |
| DEPENDENCY_CYCLE | DEPENDENCY_CYCLE | internal | 任务卡的 depends_on 声明包含自身引用或与现有依赖构成有向环路，拒绝保存（HTTP 400） | 检查并移除导致环路的前置 depends_on 任务卡 ID 后重新保存 | src/core/db.mjs#openCoreDb.normalizeDependsOn |
| DEPENDENCY_NOT_FOUND | DEPENDENCY_NOT_FOUND | internal | 任务卡的 depends_on 指向不存在的任务卡 ID，拒绝保存（HTTP 400） | 先调用 list_todos 确认前置任务卡仍存在，修正 depends_on 后重试 | src/core/db.mjs#openCoreDb.normalizeDependsOn |
| ITEM_HAS_OPEN_WORK | ITEM_HAS_OPEN_WORK | internal | 任务卡仍有进行中的构建、审查、合入或待派发队列项，拒绝直接完成或关闭（HTTP 409） | 等待或先取消该卡正在进行的构建、审查、合入或队列任务后再完成/关闭 | src/core/orchestrator.mjs#createOrchestrator.assertCanCloseTodo |
| AGENT_DISPATCH_FORBIDDEN | AGENT_DISPATCH_FORBIDDEN | internal | 临时任务缺少 agent_id，或指定的 Agent 不存在、属于不可派工角色（chief/reviewer）、审查官角色不合法或自审，或属于其他项目的专属主程（跨项目派单被硬拦截）；或把总管本体（role=chief 或话题 / 全局 chiefAgentId）设为话题执行 Agent（HTTP 400/403） | 临时任务用 list_agents 选择非专属执行者并传 agent_id。普通项目可省略 agent_id 使用专属主程 | src/core/orchestrator.mjs#createOrchestrator.requireAdhocAgent |
| AGENT_OWNERSHIP_REQUIRED | AGENT_OWNERSHIP_REQUIRED | internal | 项目已配置专属主程，总管在未显式声明 allow_agent_override 与 override_reason 时试图外派非专属 Agent，或试图通过 configure_project 改换/清空现有专属主程（HTTP 403） | 省略 agent_id 派给项目专属主程（支持多卡并发），确需借调则补齐 override 参数 | src/core/orchestrator.mjs#createOrchestrator.validateChiefAgentDispatch |
| NOTIFY_CHANNEL_RETIRED | NOTIFY_CHANNEL_RETIRED | internal | 保存或测试通知时指定了已下线的通用 Webhook 通道（channel 或字段 webhook）；旧配置原样保留在库里但不再发送（HTTP 400） | 改用 Server酱 通道：在设置 → 通知填写 SendKey（SCT 开头）后保存并测试 | src/core/webhook-notify.mjs#retired |
| NOTIFY_SENDKEY_INVALID | NOTIFY_SENDKEY_INVALID | internal | 保存 Server酱 通道时 SendKey 既不是 SCT 开头的密钥，也不是 https://sctapi.ftqq.com/<KEY>.send 链接（如误填 sct.ftqq.com 网页或推荐页），或启用时未填写（HTTP 400） | 只填 SendKey（SCT 开头）或整条 .send 链接，不要填 sct.ftqq.com 网页地址 | src/core/webhook-notify.mjs#badSendKey |
| HERMES_PROFILE_INVALID | HERMES_PROFILE_INVALID | internal | Agent 为 hermes-acp 指定了非法或不存在的 Hermes profile，或试图把已绑定会话切到另一个 profile；适配器 fail-closed 拒绝启动，不回退到默认 profile | 在 Agent 设置核对 Hermes profile 名称，或用 hermes profile create 创建后重试 | src/harness/acp/adapter.mjs#hermesProfileError |
| HARNESS_UPDATE_UNAVAILABLE | HARNESS_UPDATE_UNAVAILABLE | internal | 请求一键更新引擎时，内核以 --no-engine 启动或未启用该引擎，无法执行更新后跟随切换与预检（HTTP 409） | 关闭 --no-engine 或启用该引擎后再更新，或在终端手动更新 | src/harness/update-service.mjs#createHarnessUpdateService.updateHarness |
| HARNESS_UPDATE_MANUAL_ONLY | HARNESS_UPDATE_MANUAL_ONLY | internal | 该引擎为原生安装器、桌面应用（.app）、Homebrew、环境变量指定路径、只读目录、未安装或已关闭本机版本跟随，内核不代为执行更新（HTTP 409） | 按界面给出的官方自带更新命令在终端手动更新，切勿由内核提权覆盖 | src/harness/update-service.mjs#createHarnessUpdateService.updateHarness |
| HARNESS_UPDATE_IN_PROGRESS | HARNESS_UPDATE_IN_PROGRESS | internal | 该引擎正在执行一键更新（持有单引擎更新锁），并发更新请求、连接检测及该引擎上的新回合与构建暂拒（HTTP 409） | 等待当前引擎更新与预检完成并释放更新锁后再重试 | src/core/orchestrator.mjs#createOrchestrator.launchExecutorTurn |
| HARNESS_UPDATE_BUSY | HARNESS_UPDATE_BUSY | internal | 请求一键更新时该引擎仍有活跃话题回合、构建/审查任务、检测或未确认停止，为避免打断在飞回合拒绝更新（HTTP 409） | 等待该引擎在飞回合或待确认停止全部结束后再点击更新 | src/harness/update-service.mjs#createHarnessUpdateService.updateHarness |
| SELF_UPDATE_REFUSED | SELF_UPDATE_REFUSED | internal | 应用内更新的操作被拒绝：运行方式不支持、没有可装的正式版、已有更新在进行、当前阶段不能取消，或没有可用的总管话题（HTTP 409） | 按错误原文处理。不支持应用内更新时，用「版本更新」里的命令手动更新 | src/core/index.mjs#createCoreEngine.sendToChief |
| SELF_UPDATE_BUSY | SELF_UPDATE_BUSY | internal | 请求应用内更新时仍有任务卡或对话在运行，且没有说明要等待还是中断（HTTP 409） | 选择等任务结束后重启，或确认可以中断后直接重启 | src/core/self-update.mjs#createSelfUpdater.start |
| CARD_SCHEMA_INVALID | CARD_SCHEMA_INVALID | internal | 声明式卡片参数不合法：包含禁止的 HTML/JS/CSS/iframe 字段、预选选项、伪造 facts、非法风险/证据结构、缺少 offerId 或未答复必答题（HTTP 400） | 按声明式卡片 Schema 修正字段，勿传 HTML/JS/iframe、预选或伪造 facts | src/core/cards.mjs#cardSchemaError |
| CARD_FORBIDDEN | CARD_FORBIDDEN | internal | 当前角色无权创建、跨范围修订、拍板、暂搁或拒绝该声明式卡片（拍板/暂搁/拒绝仅人类用户可执行，越权 fail-closed；HTTP 403） | 请由人类用户在工作台执行拍板/暂搁/拒绝，或核对当前会话所属任务卡范围 | src/core/cards.mjs#cardForbiddenError |
| CARD_NOT_FOUND | CARD_NOT_FOUND | internal | 请求的声明式卡片 ID 或 lifecycle_id 不存在、已随任务卡/话题删除或超出调用方读取范围（HTTP 404） | 重新调用 list-cards 核对卡片是否仍在，切勿复用已删除卡片 ID | src/core/cards.mjs#cardNotFoundError |
| CARD_STALE_OFFER | CARD_STALE_OFFER | internal | 高危卡片操作携带的 offer_id 与当前版本或最新宿主交付快照不一致（卡片已修订或底层代码/门禁/审查状态已变化），拒绝陈旧误点（HTTP 409） | 刷新获取最新卡片与 offerId，核对变更后的内容与事实快照后再重新操作 | src/core/cards.mjs#cardStaleOfferError |
| CARD_ALREADY_CLOSED | CARD_ALREADY_CLOSED | internal | 声明式卡片已处于终态（resolved 或 declined），拒绝重复拍板、暂搁、重新打开或修订（HTTP 409） | 刷新卡片列表查看最终结论，如需新决策请创建新卡片 | src/core/cards.mjs#cardAlreadyClosedError |
| CARD_DECISION_PENDING | CARD_DECISION_PENDING | internal | 任务卡仍有未答的决策卡，用户直接发送指令或退回修改会把它关闭，因此先拒绝并返回该卡 cardId（HTTP 409）；总管经 MCP 续跑不受此限 | 先到许愿台答复该卡；确要放弃时在 closeCardIds 中写明该 cardId 后重发 | src/core/cards.mjs#cardDecisionPendingError |
| CARD_GATE_PENDING | CARD_GATE_PENDING | internal | 用户从界面直接放行部署、合入、确认方案或验收，但这个关口在许愿台已有未处理的卡，因此拒绝并返回该卡 cardId（HTTP 409）；总管 MCP 与内核自身流程不受此限 | 打开返回的 cardId，在许愿台核对内容后拍板 | src/core/cards.mjs#cardGatePendingError |

## 二、引擎失败有序特判分类器（`classifyHarnessFailure`）

实现位置：`src/shared/failure-classifier.mjs`（零第三方依赖纯函数）。

- **输入**：引擎失败文本（`string`）、`Error` 实例或含 `{ code, message, error, stderr, detail, data }` 的对象。
- **输出**：`{ code, remedy, matchedRuleId }`，其中 `remedy` 恒为非空字符串且长度 `<= 80` 字。
- **判定优先级（与代码及 JSDoc 严格一致）**：
  1. **`input.code` 精确命中非包裹型 `internal` 内核登记码**（如 `HARNESS_NOT_INSTALLED`、`ACP_TIMEOUT`）→ 直接返回 `K_<NAME>`；
     - 所有 `kind === 'jsonrpc'` 数值码（`-32001 / -32600 / -32601 / -32602 / -32603 / -32700`）与包裹型 `internal` 码（`ACP_EXIT`、`RPC_INTERNAL_ERROR`）**一律跳过本步**，因为 agent 回传的 JSON-RPC 数值码代表对端语义而非内核发出的语义；
  2. **有序规则表 `HARNESS_FAILURE_RULES`（`R01_<slug>` 至 `R27_<slug>`）**：自上而下首命中生效，靠前特判覆盖靠后通例；
  3. **`input.code` 命中的包裹型或 `jsonrpc` 登记码回落**：仅当第 2 步未命中任何规则时，回落到对应 `K_<NAME>`。`INVALID_REQUEST`（`-32600`）除外：它只说明请求被拒绝，不作回落，继续走第 4、5 步；
  4. **文本中的 `internal` 内核登记码扫描**：先查非包裹型 `internal` 码字面量/签名（如 `HARNESS_NOT_INSTALLED`、`ACP_TIMEOUT`），再查包裹型 `internal` 码（如 `ACP_EXIT`）；
  5. **未知错误兜底**：返回 `code: 'unknown'`、`remedy: '无自动处置：需人工判断'`、`matchedRuleId: 'R99_unknown'`。
- **核心特判与收窄口径**（均位于通用 `R18_provider_auth_invalid`（401）、`R19_provider_account_refused`（403）与 `R20_provider_upstream_error`（5xx）之前）：
  1. `R01_codex_signed_out`（`codex_signed_out`）：匹配 `workspace routing discovery unauthorized` / `refresh token was revoked`，引导执行 `codex login`，避免被 401 通例或 agent 回传的 `-32001` 误判；
  2. `R03_codex_provider_mismatch`（`codex_provider_mismatch`）：匹配 `This chat uses .+, but your current provider is `，提示切回原 provider 或新建会话；
  3. `R04_claude_code_signed_out`（`claude_code_signed_out`）：匹配 `OAuth (access )?token (has|is )?(expired|invalid|been revoked)` / `Please run /login`，即使夹带 `API Error: 401` 或 agent 回传的 `-32602` 仍稳定命中 `/login` 引导；
  4. `R05_provider_region_unsupported`（`provider_region_unsupported`）：匹配 `User location is not supported` / `unsupported_country_region_territory` 等，即使伴随 400/403/5xx 或 agent 回传的 `-32601` 也不落入通用认证、5xx 或方法未找到；
  5. `R09_git_auth_failed` 仅匹配 `Permission denied (publickey)` / `fatal: Authentication failed` / `could not read Username`，避免把非 Git 的 `Authentication failed` 误判为 Git 鉴权失败；`R12_model_not_found` 涵盖 `ModelRejected`；`R16_provider_context_overflow` 要求 `context length/window` 同时伴随 `exceeded / too long / overflow` 类溢出词。
- **`R27_agent_busy`（`agent_busy`，#339）**：匹配 `turn.agent_busy` / `another turn is already in progress`（不区分大小写），即 Kimi ACP 在会话仍有回合运行时对 `session/prompt` 的拒绝（`-32600`，`data.code = "turn.agent_busy"`）。
  - 排在规则表末尾：前面的规则都不匹配这段文本；同一段文本里若还带着服务商原因（限流、额度等），以服务商原因为准。
  - `data.code` 只识别 `turn.agent_busy` 这一个值。其他字符串 `data.code` 仍不参与分类，既有错误的结果不变。
  - 本规则只负责给失败归类，不决定是否重发。自动重发的判定更严，只认启动前的拒绝；`-32603` 等错误即使带有相同文字、归为本码，也不会重发。
  - 适配器会先自动等待并重发，超过上限仍忙才以本码失败，见[已知限制](known-limitations.md#kimi-会在-end_turn-之后自行续跑339)。

## 三、失败事件、时间线与前端展示约定

- **后台自动压缩失败**时，内核为 `core.topic.auto_compact.failed` 补充 `topicNumber`、`topicCode`，并在警告日志中记录话题、会话、触发压缩的回合及错误码（取事件的 `code`）。已完成回合的结果保持不变，不写入 `lastError`，也不触发红点或话题运行失败通知。侧栏「待看」按话题合并未读、待决和显示故障红点的条目。
- **运行时终态事件**：`run.failed`（connect 流）与 `chat.run.failed`（业务事件总线）在不改变原有 `error` 字段与任何既有错误码数值/线协议的前提下，附加 `{ error_code, remedy, matched_rule_id }`。
- **时间线、话题消息与总管唤醒**：
  - 任务卡构建失败与独立审查失败写入 `todo.timeline` 时，条目同时携带含 `建议处置：…` 的事件文本与结构化字段 `{ kind: 'run.failed', error, errorCode, remedy, matchedRuleId }`；同时 `wakeManagingTopic` 的 `build_failed` 唤醒原因附带 `建议处置：…` 便于总管直读；
  - 话题运行失败写入系统消息时，`content` 附带 `建议处置：…`，`meta` 携带 `{ kind: 'run_failed', errorCode, remedy, matchedRuleId }`；
  - `get-todo-detail` 与 `get-state` 反查 `todo.timeline` 中最后一条 `kind === 'run.failed'` 记录，**仅当 `entry.error === todo.lastError` 时**透传其 `remedy / errorCode / matchedRuleId`，保证时间线与错误块分类码严格一致，并防止测试门禁（`gate.summary`）、合入失败或工作树失稳等非引擎错误被误判为引擎/模型故障；文本分类兜底仅限「没有任何 `run.failed` 条目」且时间线含历史 `构建失败：…` / `独立审查失败：…` 记录的旧卡片；
  - `get-state` 仅对 `phase === 'failed'` 的任务卡附带 `lastErrorRemedy`（与前端展示条件一致），避免无用快照体积膨胀。
- **前端展示位置**：
  - **任务卡详情抽屉 →「最近错误」错误块**：在原始错误信息下方直接常显一行「处置建议」高对比提示条（不折叠），并在标题旁以徽章展示分类码；
  - **任务卡详情抽屉 →「时间线」页签**：带 `remedy` 的失败时间线条目在事件主文下方附一行「处置建议」提示条；
  - **工作台看板异常卡片与话题消息流**：`phase === 'failed'` 的异常卡片底部显示两行裁切的处置建议提示条；失败系统消息卡片按错误态渲染并在正文下方附一行「处置建议」提示条。
