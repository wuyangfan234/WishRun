# harness 适配器

内核只认一份适配器接口，业务层只认 `host.sessions`——换 harness 不改一行业务代码。接口在 K6-1 按**代码现状**冻结（G9），
类型定义是 [`../harness/types.d.ts`](../harness/types.d.ts)，本文是它的说明。

## 目录

| 路径 | 作用 |
| --- | --- |
| `src/acp/client.mjs` | ACP 传输：JSON-RPC 2.0 over stdio，一行一帧；帧日志与 stderr 先脱敏再落盘（G17/G27），高频无害 `permission_check_status` stderr 按窗限流降噪；进程退出时 reject 全部待决请求并回调 `onExit` |
| `src/harness/acp/adapter.mjs` | 通用 ACP 适配器 `createAcpAdapter({ manifest, … })`。所有 harness 差异都从 manifest 读 |
| `src/harness/acp/follow.mjs` | #229 跟随层 `createFollowingAcpAdapter`：每个本机安装一个通用适配器实例，安装变了就换实例，旧实例只收尾。对外仍是同一份适配器接口 |
| `src/harness/launch-resolver.mjs` / `install-identity.mjs` | #229 统一启动解析 `resolveHarnessLaunch`（适配器、状态行、模型发现、doctor 共用）与安装身份 |
| `src/harness/acp/map-update.mjs` | `session/update` → HarnessEvent，ACP schema-v1.36.1 的 19 种 kind 逐一决定映射或忽略 |
| `src/harness/types.d.ts` | 冻结的接口类型 |
| `src/adapters/hermes-acp.mjs` | Hermes 薄封装：`HERMES_ACP_MANIFEST`（profile 为空时继承当前默认 Hermes profile；Agent 配置非空 `profile` 时按 profile 独立进程与 `HERMES_HOME` 隔离） |

## 接口（冻结）

```ts
type HarnessEvent = (
  | { type: 'text.delta'; text: string }
  | { type: 'reasoning.delta'; text: string }
  | { type: 'status'; phase: 'planning' | 'working' | 'compressing'; message?: string }
  | { type: 'tool.started'; callId: string; name: string; input: unknown }
  | { type: 'tool.completed'; callId: string; result: { text: string } | null }
  | { type: 'tool.failed'; callId: string; error: string }
  | { type: 'usage'; usage: { contextUsed: number; contextSize: number; cost?: { amount: number; currency: string } } }
) & { sessionId: string; acpSessionId?: string }

interface HarnessAdapter {
  id: string
  readonly agentInfo, agentCapabilities, models, pid
  detect(): Promise<{ installed: boolean; version: string }>
  start(): Promise<{ name: string; version: string }>
  createSession(o: { sessionId: string; cwd: string; mcpServers: McpServerRef[] }): Promise<{ sessionId: string; models: unknown[] }>
  prompt(sessionId: string, text: string): Promise<{ stopReason: string; usage: object | null }>
  compact?(sessionId: string, opts?: { instruction?: string }): Promise<{ command: string; stopReason: string; usage: object | null }>
  cancel(sessionId: string): Promise<void>
  onUpdate(fn: (e: HarnessEvent) => void): () => void
  dispose(): Promise<void>
}
```

与早期草案的差别（以代码为准）：订阅叫 `onUpdate(fn)`，不是 `on('update', fn)`；`createSession` 要传内核的 `sessionId`，
新建/恢复时返回 ACP 原生 id，复用已有会话时返回内核 id（K4 原样保留，运行时不读返回值）。`sessionId` 一律是内核 id。
`usage` 事件来自 ACP `usage_update`，是上下文窗口占用，不是本轮 token 数；本轮用量仍取 `session/prompt` 结果里的 `usage`。

## manifest 字段（适配器实际读取的部分）

形状同 `harnesses/<id>/harness.json`（`docs/archive/04-oss-alignment.md` §4.2），校验失败抛 `HARNESS_MANIFEST_INVALID`。

| 字段 | 用途 | Hermes 取值 |
| --- | --- | --- |
| `launch.command` / `args` / `env` | 子进程命令行与额外环境变量 | `hermes` / `acp --accept-hooks` / — |
| `_meta["infinite-code"].envAllowlist` | 有值时只把这些变量传给子进程；缺省继承 `process.env` | 缺省（继承） |
| `….mcp.transport` | 每会话 MCP 注入方式。`stdio` 时遇到 HTTP 条目直接拒绝（stdio 代理未实现），不静默丢弃 | `http` |
| `….mcp.ignoreAdvertisedCapability` | `true` = agent 不宣告 `mcpCapabilities.http` 也发 HTTP 条目；`false` 时未宣告就抛 `HARNESS_MCP_UNSUPPORTED` | `true` |
| `….mcp.verifyListed` | 工具清单自证开关（默认 `true`），需适配器参数 `mcpListed` 才生效，见下文 | `true` |
| `….permission` | `session/request_permission` 的默认策略，可被适配器参数 `permission`（`INFINITE_CODE_PERMISSION`）覆盖 | `allow` |
| `….mode` | 权限的另一条控制面：每次开非只读会话后发 `session/set_mode{modeId}`；`null` = 不设，用 agent 默认模式。可被参数 `mode` 或环境变量 `INFINITE_CODE_<ID>_MODE`（如 `INFINITE_CODE_CLAUDE_ACP_MODE=off\|auto`）及全局 `INFINITE_CODE_ACP_MODE` 覆盖（`0/false/off/none/null` 表示禁用 `set_mode`）；只读会话仍强制使用 `readOnlyMode` | `null`（Hermes 提供 `default/accept_edits/dont_ask`；`claude-acp` 默认 `bypassPermissions`，只读保持 `default`） |
| `….timeouts` | `initializeMs` / `sessionNewMs`（也用于 `set_mode` 与 `/model`）/ `loadMs`（`session/load` 与 `session/resume` 含历史回放等待）/ `compactMs`（`compact()` 与 `/compact`·`/compress` 全上下文摘要）/ `exitGraceMs`（关 `stdin` 后自退出宽限，超时升级 `SIGTERM`→`SIGKILL`）/ `mcpListedMs`（开会话后等 `tools/list` 宽限）/ `reattachRetries` / `reattachRetryMs`，默认 `60000 / 120000 / 300000 / 300000 / 10000 / 10000 / 5 / 1000`；普通 `session/prompt` 不设超时；各引擎取值与依据见 `harnesses/README.md` | `60000 / 120000 / 300000 / 300000 / 15000 / 10000`（`reattach*` 走默认） |
| `….follow` | #229 `commands`：本机装了这些命令之一就用它替代 npx/uvx 固定包；`companion`：把本机命令经环境变量交给适配器。由启动解析读取，适配器拿到的是解析后的命令行 | 不声明（只有 `launch`，本来就启动本机 `hermes`） |
| `….capabilities` | 声明值。`resumeSession` / `loadSession` 与 agent 的 `initialize` 宣告**同时为真**才使用；`usage:false` 时丢弃 usage；`http_mcp` 与宣告不符时记警告 | `loadSession/resumeSession/usage: true`，`http_mcp: false` |

## 运行期行为

- **事件映射（G8）**：以 ACP schema-v1.36.1 的 19 种 `sessionUpdate` 为全集。映射 10 种：`agent_message_chunk`、
  `agent_thought_chunk`、`tool_call`、`tool_call_update`（仅 `completed`/`failed`）、`plan`、`plan_update`、
  `current_mode_update`、`notice`、`compaction_update`、`usage_update`；忽略 9 种，原因写在 `IGNORED_SESSION_UPDATES`，
  清单由 `test/harness-acp.test.mjs` 锁定。v1 以外的 kind（如 `agent_message_delta`）不映射，首次出现记一条警告。
- **跟随本机安装（#229）**：`createAcpAdapter` 返回的是跟随层。每次要开始工作的调用之前（以及后台 20 秒轮询、手动刷新时）重新解析启动命令并比较安装身份，变了就新建一个实例作为当前实例，新调用只进当前实例。旧实例把空闲会话以 detached 记录交给当前实例（之后按 ACP 会话号 `session/resume` → `session/load` 恢复），自己只留在飞回合和尚未确认的停止（#130 的释放条件不变：原回合应答或 `acknowledgeStop`），两者都清空后进程退出。旧实例在用时，新实例立刻 `initialize` 一次作预检，失败原因记在 `followStatus().preflight`，后续调用以同一原因失败，不回退旧实例；当前安装后续成功启动或完成调用时自动清除失败状态（转为 `ok`）并实时推送刷新，旧安装的迟到失败不会覆盖新安装状态。命令短暂缺失时等 60 秒（`INSTALL_MISSING_GRACE_MS`）。`INFINITE_CODE_FOLLOW_LOCAL=0` 时不比较、不换实例。口径与逐引擎来源见 `harnesses/README.md`「本机版本跟随」。
- **进程退出（G13）**：`client.mjs` 回调 `onExit` → 适配器清空会话表、`client = null`，正在跑的 `session/prompt` 以
  `ACP_EXIT` 失败（该 run 恰好一次 `run.failed`）。下一次调用重新 spawn；之前的会话按 `session/resume` → `session/load`
  的顺序恢复，并重带 `mcpServers`；恢复期间的历史回放（`load` 按规范回放，Hermes 的 `resume` 实测也回放）不进当前 run。
  进程死时该会话若有回合在跑，恢复前先发 `session/cancel`，遇到 `busy` 按 1 秒间隔最多重试 5 次（Hermes 网关会让旧回合活过
  `hermes acp` 进程，实测见 `evidence/k6/20261209-k6-1-g13/`）。都不支持或都失败才 `session/new`。恢复结果发一条 `status`。
  启动或 `initialize` 失败时同样丢弃该进程，下一次重试。
- 处理**权限请求（G14）** 时，适配器按 ACP 会话和 `toolCallId` 保存 `tool_call` 的权限判定字段，依次合并
  `tool_call_update` 和 `session/request_permission.toolCall`，省略的字段沿用前值。调用完成、失败或回合结束后清理，
  丢弃会话或重启进程时也不保留。无法关联到当前会话的请求答 `cancelled`。
  `builder` 和 `reviewer` 禁止派生子 Agent。`reviewer` 还拒绝文件修改、命中写命令规则的操作、缺失或无法识别的
  `kind`（含 `other`）以及没有明确命令的 `execute`。工具标题和选项名称不能作为自动放行的依据。
  写命令规则（`REVIEWER_WRITE_RE`）是黑名单，已知边界：`git merge` 前缀只排除精确的只读子命令 `git merge-base`（#145 起放行，
  含复合命令）；`git merge`、`git merge-tree`（含 `--write-tree`）、`git merge-file` 以及 `git merge-base-x` 这类同前缀名
  仍按写命令拒绝。黑名单没列出的写法（如 `>` 重定向、`cp`/`mv`）不在这一层拦截。
  例外是内核自己的只读 MCP 工具（`REVIEWER_KERNEL_MCP_READ_TOOLS`，如 `get_todo_detail`、`get_todo_diff`）：`kind` 缺失或为
  `other`，且调用实际携带的所有身份字段（`name`、`toolName`、`tool`、`rawInput.tool`、`title`，`undefined`/`null` 视为未携带）
  都是同一个字符串、精确等于 `mcp__infinite-code__<工具>` 时放行。不只看优先选出的工具名和标题：任一字段不一致、不是字符串、
  为空或带空白就拒绝。`ask_user` 等写工具照旧拒绝。
  kimi-acp 的权限请求只带 `{toolCallId, title, content}`，`rawInput` 要到应答之后才发（#145 录帧见
  `test/fixtures/recorded/kimi-acp-review-permission.jsonl`）。因此仅对 kimi 引擎的审查会话，适配器从同一 `toolCallId`
  的 `tool_call_update` 里读取最新一段完整参数 JSON（`content` 的唯一文本块），取其中的字符串 `command`。调用自己声明了
  `rawInput`/`input`/`command` 时以声明为准；参数不完整、不是 JSON 或 `toolCallId` 对不上时，照旧按无法确认命令拒绝。
  按选项的 `kind` 匹配策略，`allow` 优先选 `allow_once`（其次 `allow_always`），`reject` 优先选 `reject_once`（其次 `reject_always`）。
  对应一侧没有选项就答 `cancelled`，不跨到另一侧。会话内的决定记一条 `info` 日志，并对该会话发
  `status{phase:'working', message:'permission allowed|rejected|cancelled …: <工具标题>'}`（connect 流上是 `status.update`）。
  **只有 agent 主动发起 `session/request_permission` 时，这层护栏才生效。** agent 在自身模式下直接执行的写操作不会经过这里。
- **问题与模型警告不代答（#132）**：仅对 Hermes，权限请求先按 Hermes 自己的结构分类（`classifyPermissionRequest`）。澄清卡
  （`toolCallId` 为 `clarify-*`，或 `kind` 为 `other` 且 `rawInput` 带 `question` 与 `choices`）和受保护模型的确认卡
  （`model-confirm-*`，或 `kind` 为 `other` 且 `rawInput` 带 `model` 与 `guards`）不走角色策略；不按选项形状猜测。内核没有在请求挂起期间把问题交给
  用户的通道，一律选卡片自带的显式否定项（Skip / Cancel，即 `reject_once`），没有就答 `cancelled`；Hermes 记为跳过或未确认。
  状态行为 `permission skipped|rejected|cancelled … [clarify|model-confirm] — <原因>: <标题>`。Hermes 的普通执行和编辑审批、
  以及其他引擎的全部权限卡（无论有几个 `allow_once`、工具参数长什么样）照旧按策略作答。
  Hermes 进程在 `initialize` 声明 `clientCapabilities.elicitation.form`，澄清因此改走 `elicitation/create`，一律答
  `{action:'decline'}`（会话不属于本进程或正在停止时答 `cancel`），从不 `accept`。需要用户决定的事由 agent 在收到跳过后改走
  WishRun 的显式交互（话题回复或 `ask_user`）。
- **选模标识（#132）**：`resolveModelTarget` 只在前缀可确认时拆 `provider:model`，不确认就不编造：值（或拆字段拼回后）精确等于
  会话宣告的选项；`custom:` 族取最长的已宣告 `custom:<name>`、或 provider 字段点名的同一端点，旧 `custom:<name>/<model>` 需
  `custom:<name>` 或其冒号写法已宣告，否则整串保留（Hermes 未配置该名时把余下部分当裸 `custom` 端点的模型）；会话宣告过的
  provider 前缀取最长者；显式 provider 字段。模型以字段本身为前缀时（如 #132 前目录直选按首个冒号猜出的 `demo` + `demo:7b`）
  视为自编码值，未确认就整串交给引擎。其余冒号属于模型，`ollama` + `demo:7b` 保持原样。Hermes 的非显式目标走 Hermes
  自己的选择器 `session/set_config_option{configId:'model'}`，由 Hermes 的 `parse_model_input` 拆分；显式字段或没有选择器时走
  `/model <model> --provider <provider>`（不带 `--provider` 的 `/model p:m` 在 Hermes 里不切 provider）。回读比对时只有 `ollama`
  与 `custom:ollama` 同一，其他命名 `custom:<x>` 与同名标准 provider `<x>` 不等同。回读不一致、延后到下一轮（`deferred`）、被拒和
  模型警告取消都不算生效。
- **推理档位回读（#132）**：只认本次 `set_config_option` 的回读（回包里的选项列表，或请求期间到达的 `config_option_update`）。
  缺回包、缺档位选项或当前值为空记 `effortReadback: 'missing'`、状态 `failed`，不用请求值或旧值补；回读与请求不同记 `mismatch`。
  Hermes 的 `default` 把档位交回 profile，回读到任一值即确认。供应商实际收到的档位 ACP 看不到（Hermes 按路由映射，如 Kimi K3 的
  medium 发 high），`wireEffortStatus` 恒为 `unknown`，内核不另存档位白名单。模型切换先失败时，档位记 `failed`（未设置）。
- **交回默认档位**：`getSessionModel()` 可同时返回 `speed`（当前速度档及可用选项）和 `effortPin`。
  `set` 表示本会话下发过档位且能重置，配置留空时会补发 `default`。`default` 表示已回读确认，不再补发。
  未设置过或无法重置时省略标记。Hermes 可随时交回，其他引擎必须在档位选项中列出 `default`。
  若其他引擎回读具体档位，保留不匹配结果，同一模型和读数下不重复发送。缺少回读或请求失败时下轮可重试。
  标记随同一 ACP 会话在闲置关闭、引擎进程退出和 CLI 升级时移交。内核重启后新开的会话不继承旧标记。

- **权限的第二条控制面（mode）**：manifest 的 `mode` 非空时，每次 new/resume/load 之后发 `session/set_mode`。agent 在
  `modes.availableModes` 里没给这个 id 就不发，记警告并发 `status`；`set_mode` 报错同样只记警告，不影响开会话。
  `mode` 放宽的是 agent 自己是否发权限请求；仍发出的请求照旧按 `permission` 策略作答。
- **mcpServers 形状**：发给 agent 前按 ACP schema-v1.36.1 的 `McpServer` 规整。HTTP/SSE 为 `{type, name, url, headers}`，stdio 为
  `{name, command, args, env}`；`headers`/`env` 是 `[{name, value}]` 对象数组（`HttpHeader` / `EnvVariable`），传入对象映射时转换，
  传入 `[[k, v]]` 元组等其他形状一律拒绝。stdio 的 `command` 必须是绝对路径：裸命令名按 `PATH` 解析成绝对路径，解析不到或给的是
  相对路径就抛 `HARNESS_MCP_INVALID`，消息含 `mcpServers[i].command must be an absolute path`。
- **工具清单自证与边界保护**：适配器拿到 `mcpListed({sessionId, since, waitMs, signal})`（`main.mjs` 接的是 `bridge.whenToolsListed`）且 manifest
  `mcp.verifyListed` 为真、会话有 mcpServers 时，开会话后等它一次，最长 `timeouts.mcpListedMs`（#347 起由事件唤醒，不轮询；返回 `false`
  即为最终结论，会话被移除时以 `revoked` 拒绝）：`session/new` 之后要看到新的
  `tools/list`，resume/load 之后该会话此前取过即可（Hermes 网关跨进程保留 MCP 客户端，resume 不再取，实测见
  `evidence/k6/20261209-k6-1-g13/mcp-listed.json`）。没看到就记警告：
  - 当时没有别的会话在执行 prompt 或正在开会话（`opening > 1`）时重启 agent：若本次原本来自 `reattach`（存在 `prev`），重启后
    **先再次尝试 `reattach`** 保留上下文，仅在再次 `reattach` 失败或仍未取到工具清单时才取消旧 ACP 会话并退回 `session/new`（发
    `status` 说明）；
  - 当时有其他会话在跑或正在开会话则不重启，先对弃用的旧 ACP 会话发 `session/cancel` 防孤立，再在同进程 `session/new`；
  - 仍没有取到工具清单则取消该次 ACP 会话并抛 `HARNESS_MCP_NOT_LISTED`，该 run 以 `run.failed` 结束，不在没有工具的情况下运行。
- **阶段超时与进程不泄漏（#32）**：
  - `session/new` 会先拉起 MCP server 再应答，使用 `timeouts.sessionNewMs`；`session/load` / `session/resume` 会把整段历史当 `session/update` 通知回放完才应答（期间 `muted` 屏蔽历史帧），使用 `timeouts.loadMs`；`compact()` 与显式 `/compact`（Codex/Claude）或 `/compress`（Hermes）是一次全上下文模型摘要调用，使用 `timeouts.compactMs`；普通 `session/prompt` 仍不设超时。
  - 上述任一阶段触达超时均抛 `ACP_TIMEOUT`；若同一子进程上没有其他会话正在执行 prompt，适配器会立即通过 `exitGraceMs` 清理挂死进程（先关 `stdin` 等自退出，超时依次升级 `SIGTERM` → `SIGKILL`），不泄漏子进程。各引擎实测与取值依据见 `harnesses/README.md` 与 `docs/archive/04-oss-alignment.md` §4.2。
- **进程退出与窄竞态保护**：`onClientExit` 会清空 `agentInfo` / `agentCapabilities`（保证进程死后 `detect()` 真重探）并保留各会话
  的 `mcpServers` 移入 `detached`；若某会话在 `createSession` 与 `prompt` 之间因 `restartClient` 或进程退出进入 `detached`，`prompt()`
  会透明地以保存的 `cwd` 与 `mcpServers` 重建/恢复会话，不再误抛 `ACP session not created`。

## Hermes 已实测的硬事实

细节见 `../docs/archive/02-kernel-minimal.md`、`evidence/k4-final/acp-frames.jsonl`：

1. `session/new` 支持每会话 `mcpServers`（stdio 与 HTTP 都通，HTTP 可带自定义 header）。
2. **`initialize` 不宣告 `mcpCapabilities.http`，但实际接受 HTTP 条目** → 手写 JSON-RPC 帧，manifest 设 `ignoreAdvertisedCapability: true`。
3. `initialize` 宣告 `loadSession` 与 `sessionCapabilities.resume`；恢复/加载会话必须**重新带** `mcpServers`。
4. 权限请求给的是 `allow_once` / `reject_once`，所以 `allow` 策略下的选择与 K4 相同；`session/set_mode dont_ask` 返回 `{}`。
5. `session/new` 返回前就取了 `tools/list`；kill 后 `session/resume` 不再取，但工具照常可用。
6. `hermes acp` 在 Agent/模型配置 `profile` 为空时直接使用当前默认 Hermes profile（继承进程 `HERMES_HOME`，未设置时为 `~/.hermes`），会继承该默认 profile 配置的全局 `mcp_servers`；当配置了非空 `profile` 时，按 Hermes 自身规则（`resolveHermesProfile`）解析到对应 profile 并以独立子进程与固定 `HERMES_HOME` 隔离运行（无效或不存在时 fail-closed 拒绝，不回退默认）；同时由内核按会话注入 `infinite-code` HTTP MCP 端点。（早期硬编码专用 profile 隔离方案已于 Todo #25 移除，历史调研见已归档文档 `docs/archive/04-mcp-isolation.md`。）

## 注册表（K6-2）

- 文件：`harnesses/<id>/harness.json`。Hermes 的 manifest 已从代码常量搬到 `harnesses/hermes-acp/harness.json`；
  `HERMES_ACP_MANIFEST` 仍从本目录导出，但它读的就是这个文件（单一来源），K6-1 的字段与取值一项未改（含 `mode: null`、
  `verifyListed: true`、不写 `envAllowlist`），只补了注册表要求的 `version` / `description` / `repository` / `license` /
  `license_url`，适配器不读这些字段（`resolveAcpManifest` 前后结果相同，见 `test/harness-registry.test.mjs`）。
  `hermesManifest({command, args})` 覆盖照旧。
- 校验：`src/harness/manifest.mjs`（§4.2 全量，`HARNESS_MANIFEST_INVALID`，错误带 id 与字段路径）；适配器自己的
  `resolveAcpManifest` 只查它消费的字段，两层分开。与 §4.2 表的差异写在 `docs/archive/04-oss-alignment.md` §4.2 表后。
- 注册表：`src/harness/registry.mjs`，`list()` / `get(id)` / `byEngine(engine)` / `skipped()` / `reload()` 与 `createHarnessAdapters()`；
  扫描时校验目录名等于 `manifest.id`（不符进 `skipped()`）；多适配器懒启动与按会话路由口径见 `docs/ARCHITECTURE.md`「按会话路由（K6-3）」。
- `usage` 事件目前没有下游消费：`session-runtime` 的 `onUpdate`（`src/session-runtime.mjs` 运行回合内的分支）只处理
  `text.delta` / `reasoning.delta` / `tool.*` / `status`，插件看到的用量仍只来自 `session/prompt` 结果里的 `usage`。

## 加一个新 harness

- **支持 ACP** → 写一份 `harnesses/<id>/harness.json`（§4.2 全量校验见下节），`createAcpAdapter({ manifest })`，0 代码。
  只有需要自定义命令覆盖或启动前准备钩子（`prepareEnv`）时才写一个薄封装。
- **只有 CLI JSONL** → 写适配器（约 500–800 行），实现上面的接口。
- **只有 HTTP/SSE** → 通用适配器 + 字段映射配置（50–200 行配置）。

新增适配器后跑同一套合约测试；用例结果自动生成能力实测值并与 manifest 比对，不一致就拒绝注册（K6-4）。
