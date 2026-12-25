# Harnesses 注册表与每引擎阶段超时表

本目录存放所有已注册 harness（ACP 族、#65 起的 stream-json 族和 #358 的 pi-rpc）的清单文件 `harnesses/<id>/harness.json`。启动时由 `src/harness/registry.mjs` 扫描并经 `src/harness/manifest.mjs` 零依赖校验（未知字段、非正整数均抛 `HARNESS_MANIFEST_INVALID` 并指名字段路径）。

## 当前接入方式

注册表保留 17 个引擎，其中 12 个使用 ACP，4 个使用 stream-json，Pi 使用它自己的 RPC 协议。下文 K6、#58、#65 的实测表保留原版本记录。当前清单与[多引擎验收](../docs/engine-audit.md)优先。

| 引擎 | 运行命令 | 登录与模型 |
| --- | --- | --- |
| Codex | `npx -y @agentclientprotocol/codex-acp@2.14.1` | `codex login`，从本机 `codex app-server` 读取模型和推理档位 |
| DeepSeek Harness | `dsh --profile acp` | `dsh` 登录。未指定模型且没设置 `DEEPSEEK_API_KEY` 时，若 ACP 提供账号线路并返回出厂 API 默认值，就仅为本会话选择账号 Flash |
| Antigravity | `agy acp` | `agy login`。保留 `antigravity-cli` 标识，独立 Gemini CLI 已移除。可继续使用反重力提供的模型 |
| Kimi Code | `kimi acp` | `kimi login`。支持 `~/.kimi-code/bin/kimi` 和 `INFINITE_CODE_KIMI_BIN` |
| Grok Build | `grok --permission-mode default agent --no-leader stdio` | `grok login`，或设置 `XAI_API_KEY`。支持 `~/.grok/bin/grok` 和 `INFINITE_CODE_GROK_BIN` |
| Pi | `pi --mode rpc`，其余参数由适配器固定 | 运行 `pi` 后输入 `/login`，或设置供应商的 API Key。支持 `INFINITE_CODE_PI_BIN` |

六个引擎都接入每会话 HTTP MCP，沿用内核的角色权限和独立审查流程。前五个切换模型走 `session/set_config_option`，Pi 走 `set_model` 和 `set_thinking_level`，都不在聊天里发送斜杠命令。安装缺失时，DSH 可通过清单锁定的 npx 包启动。Codex 的适配器按清单版本启动，实际执行的是本机的 `codex`，见[本机版本跟随](#本机版本跟随)。登录配置由各 CLI 维护。

### Grok Build 的版本与权限

HTTP MCP 的最低版本声明为 **1.0.46**，依据 OAR 的 `grok/options.js`。本机实测 **1.0.62**，未单独验证 1.0.46。清单的 `version` 记录实测版本。运行时会检查 `initialize` 的 `mcpCapabilities.http` 和每个新会话的 `tools/list`。握手缺少 HTTP 支持时，请运行 `grok update`。

清单固定使用 `--permission-mode default`，覆盖用户配置的自动批准模式。需要确认的操作通过 `session/request_permission` 交给内核，默认按角色判断并优先单次应答。`GROK_SUBAGENTS=0` 关闭 Grok 自带的子代理，守卫还会拒绝构建和审查会话的 `Task` 请求。

用 Grok 1.0.62 在 macOS 沙箱中做了[两种启动参数](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md)的对照。模拟模型请求同一个只读 MCP 工具，工具仅返回空列表，客户端策略固定为拒绝。两次都成功拉取工具列表。

| 权限参数 | 客户端收到的权限请求 | 工具实际调用次数 |
| --- | --- | --- |
| `--permission-mode default` | 1 次，回复 `reject-once` | 0 |
| `--always-approve`（仅对照） | 0 次 | 1 |

审查角色只允许与内核只读白名单匹配的 MCP 请求，要求 `UseTool` 的标题与工具名一致。[实测帧](../test/fixtures/recorded/harness-frames/grok-acp.jsonl)在审查角色下回放时，`list_todos` 获准，`cp` 被拒。Grok 收到拒绝后可能以 `cancelled` 结束本轮。

**Grok 没有工作目录只读硬锁。** 内核只能拦截收到的权限请求。[Grok 自行放行](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/22-permissions-and-safety.md)的操作、已记住的授权、用户或项目中 `.claude/settings*.json` 和 `.grok/config.toml` 的匹配放行规则，都可能跳过回调。使用前请检查这些规则。要求文件系统强制只读时，请选用支持只读硬锁的引擎。

### Pi 的版本、权限与限制

**真实 Pi 会话未实测，需安装 Pi 1.4.0 或更高版本后验证。** 协议按 npm 包 `@earendil-works/pi-coding-agent` 1.4.0 的文档和代码实现，并核对了 1.11.0 的 RPC 类型定义，两版相同。清单的 `version` 记录核对过的最新版本。自动测试使用按同一协议编写的[脚本化假 Pi](../test/fixtures/fake-pi.mjs)。

最低版本是 **1.4.0**，低于它时拒绝启动并提示升级。每个会话一个进程，空闲 15 分钟后关闭，下一条消息用同一个 Pi 会话 id 重新打开。

Pi 执行工具前不询问任何人，RPC 协议也没有审批消息。适配器因此固定用 `--extension` 加载 [`extension.mjs`](../src/harness/pi-rpc/extension.mjs)：每次工具调用先向内核请示，按角色判定，只有明确同意才执行。扩展出错、对话框被取消或会话已停止都按拒绝处理。扩展没有就绪时不开会话。

| 工具 | 可写会话 | 只读会话（含审查） |
| --- | --- | --- |
| `read`、`grep`、`find`、`ls` | 允许 | 允许 |
| `bash` | 允许 | 命中写操作规则的命令被拒绝 |
| `edit`、`write` | 允许 | 拒绝 |
| 内核 MCP 工具 | 允许 | 只允许只读工具，以及 `save_document`、`ask_user`、`propose_memory` |
| 其他工具 | 允许 | 拒绝 |

`INFINITE_CODE_PERMISSION=reject` 时全部拒绝。

使用前请了解这些限制：

- **没有工作目录只读硬锁。** 只读靠逐次判定，不是文件系统沙箱。
- **不加载用户自己的 Pi 扩展、`mcp.json` 和项目里的 `.pi` 资源。** 启动参数固定带 `--no-extensions` 和 `--no-approve`，避免扩展在判定之后改写工具参数。由扩展提供的自定义供应商因此不可用。
- **MCP 只支持 HTTP。** SSE 和 stdio 条目以 `HARNESS_MCP_UNSUPPORTED` 拒绝。
- **模型列表在首次会话后才有。** 适配器带 `--offline` 启动，不联网刷新目录，需要时在终端运行 `pi update --models`。
- **回合进行中不能插话。** 新消息排在当前回合之后。

### 后台模型发现

内核每 20 秒检查命令和认证文件。每个引擎首次探测无需等待，之后从上次实际探测开始计时，默认至少间隔 300 秒。启动队列、轮询、排队重探和各页面的推理档位补查共用这个间隔。探测期间或间隔内的变化合并到期再查一次，恢复原状则取消。并发请求共享正在执行的探测。

`INFINITE_CODE_MIN_REPROBE_INTERVAL_MS` 可调整间隔，单位为毫秒。`createHarnessDiscoveryService` 的 `minReprobeIntervalMs` 参数优先，两者只接受正整数，无效值回退到 `300000`。自动补查通过 `get-model-catalog` 请求更新，`refresh: true` 仅跳过目录缓存。用户点击刷新走 `refresh-harnesses`，可立即执行，同一指纹下 1 秒内的重复点击合并。

Hermes 和 Codex 的认证文件与本地模型目录采用 SHA-256 内容摘要。JSON 指纹忽略运行计数、使用时间和缓存刷新时间。普通文件最大读取 8 MiB，超限时仅记录超限标记与大小，可识别新建、大小变化和删除，同大小改写需缩小文件后才能识别。凭据内容不写入日志或缓存。

Hermes 优先使用 `-p` 或 `--profile` 指定的 profile，其次使用直接指向 `profiles/<name>` 的 `HERMES_HOME`。若指定根目录或使用默认目录，则跟随其中的 `active_profile`，未选择或选择 `default` 时使用根目录。默认目录支持 `HERMES_DATA_DIR_SUFFIX`。无效、已删除或越界的命名 profile 不提供目录。如果进程无法检查 `profiles/.deleted` 中的删除标记（例如目录权限为 `000`），该根目录下所有命名 profile 都会暂停提供模型目录，包括仍有效的 profile。

刷新 Hermes 模型目录时，从 `provider_models_cache.json` 读取常规供应商，通过所选 profile 的 `hermes config get` 读取 `custom_providers` 和 `providers`。对开启发现的命名端点只请求 `GET /models`，按需尝试添加或去掉 `/v1`。结果使用 `custom:<name>:<model>`。地址唯一对应一个供应商和一条缓存记录时，合并该记录中的已知模型。请求失败时保留已知模型。目录默认 10 分钟过期，之后的轮询即使未发现文件变化，也会按上述间隔重探命名端点。

目录刷新不启动 `hermes acp` 或发送 `session/new`，登录状态为 `unknown`。实际会话可补充模型和推理档位。单独点击「检测」仍会发起真实会话验证连通性。

常规供应商缓存没有可用模型时，使用所选 profile 的 `config.yaml` 快照补充默认模型。通过 `hermes --print-runtime-command` 调用安装自带的 `hermes_yaml.safe_load` 和模型归一化函数。发现过程不展开锚点、引用、合并键、显式标签、显式键或文档标记，模型与供应商字段含集合时也不提取。运行时不支持、解析失败或超过 5 秒时，仍使用已有的缓存与供应商发现结果。

## 本机版本跟随

引擎用本机当前安装的版本。在本机更新某个 CLI 之后（`claude update`、`npm install -g`、安装脚本、Homebrew 等），不重启内核，之后的 ACP 调用都由新安装承接，被替换的安装不再接任何新调用。`INFINITE_CODE_FOLLOW_LOCAL=0` 关闭整个机制，见本节末尾。

### 每个引擎跟随什么

| 引擎 | 启动的是什么 | 界面上的版本 | 本机没有时 |
| --- | --- | --- | --- |
| `hermes-acp` | 本机 `hermes acp --accept-hooks` | Hermes 安装戳（不执行 `hermes --version`） | 未安装 |
| `kimi-acp`、`devin-acp`、`antigravity-cli`、`grok-acp` | 本机 `kimi acp`、`devin acp`、`agy acp`、`grok … agent … stdio` | 该命令的 `--version`；经 npm 安装的命令直接读其 `package.json` | 未安装 |
| `dsh-acp`、`opencode-acp`、`qwen-acp`、`cline-acp`、`auggie-acp` | 本机 `dsh`、`opencode`、`qwen`、`cline`、`auggie`，参数取清单里 npx 条目的参数 | 同上 | 用清单锁定的 npx 包，界面标「固定版本」 |
| `claude-acp` | 清单锁定的适配器 `claude-agent-acp`，并通过 `CLAUDE_CODE_EXECUTABLE` 把本机 `claude` 交给它 | 本机 `claude` 的版本，旁边另列「适配器 vX」 | 适配器用它自带的 Claude Code，界面显示清单版本 |
| `codex-acp` | 清单锁定的适配器 `codex-acp`，并通过 `CODEX_PATH` 把本机 `codex` 交给它 | 本机 `codex` 的版本，旁边另列「适配器 vX」 | 适配器用它自带的 Codex，界面显示清单版本 |

4 个 stream-json 引擎每个回合都新起本机命令，回合天然用当时的安装。它们缓存的版本号随安装变化重读。`pi-rpc` 在每次发消息前比对安装，变了就换新进程，接着同一个 Pi 会话。

本机命令的查找顺序与安装检测一致：`INFINITE_CODE_<引擎>_BIN`，然后 `PATH`，然后各引擎自己的目录（如 `~/.kimi-code/bin`、`~/.claude/local`、`~/.hermes/bin`）和常见全局目录（`~/.local/bin`、`~/.npm-global/bin`、`~/.bun/bin`、`/opt/homebrew/bin`、`/usr/local/bin`），macOS 上最后是桌面应用自带的副本（Codex）。三条补充：

- npx 缓存目录（`…/_npx/…`）里的命令不算本机安装。那里是 npx 自己下载的固定版本，跟随它等于跟随固定版本。
- `claude-acp` 和 `codex-acp` 的适配器本身也可以装在本机（`claude-agent-acp`、`codex-acp`）。只有它确实属于清单锁定的那个 npm 包时才替代 npx，避免同名的其他命令被误用。
- `CLAUDE_CODE_EXECUTABLE` 或 `CODEX_PATH` 已经在内核环境里时，视为用户的明确选择，原样保留，界面标「指定路径」。

清单里的声明在 `_meta["infinite-code"].follow`：`commands` 是可替代 npx/uvx 固定包的本机命令名，`companion` 是 `{ env, commands }`，即把哪个本机命令通过哪个环境变量交给适配器。只有 `launch` 的清单不需要声明，写了 `commands` 会被拒绝。未知键、空数组、带路径的命令名、非法变量名在注册时同样被拒绝，stream-json 清单不接受这个字段。清单的 `version` 仍然等于固定包的版本，它现在的含义是「本机没有安装时的回退版本」。

### 怎样算换了版本

每次解析启动命令时，给解析到的文件算一个安装身份：真实路径（跟随符号链接），文件的设备号、inode、大小和修改时间，转发脚本指向的目标，所属 npm 包的 `package.json`（含版本），小文件再加内容摘要。Hermes 沿用它的安装戳。身份变了就是换了安装，不比较版本号大小，所以降级、重装同版本、切换 Homebrew 链接都会被跟随。`chmod`、把文件挪走再原样挪回不算变化。

检查发生在这些时刻：

- 每一次要开始工作的 ACP 调用之前（探活、开会话、恢复会话、发 prompt、压缩、切模型等）。调用因此总是落在当时的安装上，没有等待窗口。
- 后台每 20 秒的轮询（与模型发现共用，需内核以常驻方式运行）。空闲时最迟 20 秒发现更新。
- 设置页「重新扫描」和单行「检测」。
- 内核重启后，持久化的模型目录记着上次的安装身份，不一致就重读。

### 切换时发生什么

1. 新调用全部走新安装的进程。旧进程立刻标记为被替换。
2. 旧进程上空闲的会话交给新进程：下一次用到时通过 `session/resume` 或 `session/load` 按原 ACP 会话号恢复，消息里注明「本机引擎已更新（旧 → 新）」。引擎无法恢复时按既有的重开流程处理。
3. 旧进程上正在进行的回合在旧进程上跑完，它的迟到回包也只在旧进程上确认。同一会话的下一个调用等这个回合结束后在新进程上执行。
4. 用户点了停止但引擎尚未确认的回合（Hermes 网关，#130）继续占着旧进程，直到原回合应答或人工确认停止。这期间该会话的新调用被拒绝（「上一回合尚未确认停止」），其他会话不受影响。
5. 旧进程手上既没有回合也没有待确认的停止时退出。旧安装的模型目录和能力声明不再对外提供，模型目录立即重探，不受 300 秒间隔限制。
6. 旧安装在用时，新安装会立刻被拉起并做一次 `initialize`。启动失败、要求登录、协议版本不符都会原样显示在引擎行上（「新版本启动失败 · 未回退旧版本」），之后的调用以同一原因失败。不会悄悄退回旧版本。修好安装或原安装恢复登录/启动成功后，失败提示自动清除并恢复正常。

更新过程中命令短暂消失（安装器先删后写）时，内核等 60 秒：这段时间里还没有新版本可用，运行中的进程继续服务。60 秒后仍然没有，才按卸载处理（有固定包的引擎回到固定包，其余显示未安装）。

### 在哪里看

设置 → 智能体与引擎，以及高级与诊断里的完整引擎能力矩阵，每行显示当前生效的版本。发生过切换的行多出「已切换 旧 → 新（北京时间）」，旧进程还在收尾时显示「旧版本收尾」及它还占着的回合、会话和待确认停止的数量。版本号的悬停提示是当前进程号和它在 `initialize` 里自报的版本。同样的数据在 `get-state` 的 `harnesses[].status.follow` 里，`--doctor` 的引擎行也按同一套解析显示命令。内核日志在切换、预检结果、旧进程退出时各记一行。

`get-state` 里的安装状态是最近一次检测的结果（#347）。装上或卸掉引擎后，内核在后台发现变化并刷新页面，通常几秒内，最长约 20 秒；点「刷新检测」立即重新检测。尚未检测过的引擎显示为未知，不会显示为可用。

验收用的取证脚本与结果在 `evidence/k229/`（端到端截图与时间线、本机解析结果、变异结果）。

### 关闭

设置 `INFINITE_CODE_FOLLOW_LOCAL=0`（也接受 `false`、`off`、`no`）并重启内核：npx 清单引擎一律按固定版本启动，不再给适配器传本机 CLI，运行中的引擎进程不随本机更新切换（包括 Hermes），更新要等内核重启才生效。这是出问题时的回退开关，不建议长期使用。

## 引擎 Logo 与手动一键更新（#242）

### 引擎 Logo 本地静态资产

设置 → 智能体与引擎，以及高级与诊断 → 引擎能力矩阵，为 15 个内置引擎提供专属的本地矢量图标，`grok-acp`、`pi-rpc` 与未知引擎显示通用终端图标（`frontend/src/lib/engine-logos.js` + `frontend/src/components/EngineLogo.jsx` + `frontend/src/styles/tokens.css`）：

- **零外网依赖**：全部为仓内原创 24×24 几何抽象 SVG 徽章，不请求外链图标或 CDN；
- **许可与商标声明**：图标源码随本仓协议（Apache-2.0）分发，均为原创几何抽象标识，非各厂商官方注册商标原图；各引擎名称与商标权利归属各自权利方；
- **主题与无障碍**：配色仅使用 `tokens.css` 的明暗双主题 `--engine-*` 令牌（适配全部配色与明暗模式），SVG 统一标注 `role="img"`、`aria-label` 与 `<title>`；未安装或未知引擎自动回退到通用终端图标（`data-fallback="true"`）。

### 一键更新源、命令与安全边界

工作台**不做后台自动更新**，仅在用户手动点击「检查更新」或「更新」时触发。更新检查与执行由 `src/harness/update-specs.mjs` 与 `src/harness/update-service.mjs` 负责：

| 引擎 | 最新版检查源 | 可安全内核更新的安装方式 | 内核命令 | 不适合内核执行时的提示与命令 |
| --- | --- | --- | --- | --- |
| `claude-acp` | npm `@anthropic-ai/claude-code` | 可写 npm 全局包 或 用户可写原生安装 | `npm install -g --prefix <prefix> @anthropic-ai/claude-code@latest` / `claude update` | `.app` / Homebrew / `CLAUDE_CODE_EXECUTABLE` / 只读目录 → 提示手动更新（`claude update` / `brew upgrade --cask claude-code`） |
| `codex-acp` | npm `@openai/codex` | 可写 npm 全局包 | `npm install -g --prefix <prefix> @openai/codex@latest` | 独立二进制 / `Codex.app` / Homebrew / `CODEX_PATH` → 提示手动更新（`codex update` / `brew upgrade --cask codex`） |
| `kimi-acp` | GitHub `MoonshotAI/kimi-code` | 用户可写原生安装 | `kimi upgrade --yes` | 只读目录 / `INFINITE_CODE_FOLLOW_LOCAL=0` → `kimi upgrade --yes` |
| `dsh-acp`、`opencode-acp`、`qwen-acp`、`cline-acp`、`auggie-acp`、`grok-acp`、`pi-rpc`、`amp-cli`、`qoder-cli` | 各自官方 npm 包 | 可写官方 npm 全局包 | `npm install -g --prefix <prefix> <pkg>@latest`（`cline` 附 `--registry https://registry.npmjs.org`） | `.app`（如 `DeepSeek Harness.app`）/ Homebrew / 非官方 npm 来源 / 只读目录 / 仅 pin 运行 → 提示手动更新并给出可复制命令 |
| `hermes-acp` | GitHub `NousResearch/hermes-agent` | 仅手动 | — | Git + Python 虚拟环境 + 网关服务，提示 `hermes update` |
| `zcode-cli` | GitHub `zai-org/ZCode` | 仅手动 | — | 源码构建，提示 `git pull && pnpm bootstrap && pnpm build:zcode` |
| `antigravity-cli`、`devin-acp`、`cursor-cli` | 无公开稳定 API（优雅降级为「未知」） | 仅手动 | — | 原生安装器 / 后台守护进程，提示 `agy update` / `devin update` / `cursor-agent update` |

核心护栏：

1. **绝不提权**：更新前检查安装目录写权限，无写权限直接判为 `manual`（`readonly`），从不调用 `sudo` 或修改系统权限；离线、超时（5 秒）或限流（429/403）优雅降级为「未知」，不阻塞页面。
2. **更新锁与在飞保护**：同引擎并发更新互斥（`409 HARNESS_UPDATE_IN_PROGRESS`）；目标引擎存在活跃话题回合、构建/审查任务、检测、旧版本收尾调用或 #130 未确认停止时直接拒绝（`409 HARNESS_UPDATE_BUSY`），绝不打断在飞回合（空闲会话不阻塞）。更新持锁期间暂停派发该引擎排队任务卡并拒绝该引擎新回合/探活，锁释放后自动恢复队列派发。
3. **状态机与预检裁决**：状态经 `get-state`（`harnesses[].status.update`）与 `core.harnesses.updated` SSE 实时同步（`checking` / `up-to-date` / `available` / `updating` / `succeeded` / `failed` / `manual` / `unknown`）。更新命令退出码为 0 后自动执行 #229 跟随切换与 `verifyCurrentInstall()` 预检，**以预检结果作为成功唯一判据**；预检失败不回退旧版本，原样展示失败原因与脱敏后的命令输出尾部。
4. **重启卫生**：终端结果原子写入 `harness-update-state.json`（`0600`），从不落盘 `updating` / `checking`；内核启动读取时亦会清洗任何残留的进行中状态，防止重启后卡死在假「更新中」。

## 一、已知 ACP 协议事实（K6-0 / 实测）

阶段超时不能用同一个拍脑袋数值，因为不同 ACP 阶段在引擎内部执行的开销完全不同：

1. **`session/new` 会先拉起 MCP server 再应答**：引擎在返回 `session/new` 响应前，会先构建会话上下文（含 Python/SDK 初始化、模型目录同步、必要时检查认证）并连接全部 `mcpServers`；其中 `claude-agent-acp` 在 `session/new` 返回后约 `28 ms` 才向 MCP 桥发 `tools/list`（`evidence/k6/20261209-probe/claude-acp`，`frames 12.163Z` vs `mcp-requests 12.191Z`），因此另有 `mcpListedMs` 宽限。
2. **`session/load`（及 Hermes / Codex / Claude 的 `session/resume`）会把整段会话当 `session/update` 通知回放完才应答**：恢复长会话时，引擎先读取全部历史转录并逐条发出历史通知（期间适配器 `muted` 屏蔽这些历史帧，避免污染当前回合），回放全部结束后才发 JSON-RPC 响应。因此 `loadMs` 必须远大于 `sessionNewMs`。
3. **`compact` 是一次全上下文模型调用**：ACP v1 目前无独立 `session/compact` JSON-RPC 方法，压缩经 `session/prompt` 触发（Codex / Claude 为 `/compact`，Hermes 实测 `available_commands_update` 宣告 `/compress`）。引擎要把整段上下文送模型生成摘要后才返回，耗时长且与普通元信息 RPC 不同，必须单独使用 `compactMs`。
4. **关闭 `stdin` 后进程需要自退出宽限（`exitGraceMs`）**：`src/acp/client.mjs` 的 `dispose({ timeoutMs })` 先 `stdin.end()`，给引擎 `exitGraceMs` 的自退出时间完成会话 SQLite / rollout / 转录写盘并自行退出；超时未退再依次升级 `SIGTERM` → `SIGKILL` 兜底，防止丢尾盘写入或泄漏子进程。
5. **非目标边界**：普通对话回合 `session/prompt` 不设超时（靠结果或 `session/cancel` 结束）；MCP 工具调用 120 秒预算（`TOOL_TIMEOUT`，`src/shared/limits.mjs`）属于业务层护栏，不受本表影响。

## 二、每引擎阶段超时表与取数依据

默认值定义于 `src/harness/acp/adapter.mjs` `DEFAULT_TIMEOUTS`（校验白名单见 `src/harness/manifest.mjs` `TIMEOUT_KEYS`）。各 `harness.json` 缺省某键时自动回退到默认值；`reattachRetries`（默认 `5`）与 `reattachRetryMs`（默认 `1000`）用于恢复命中 `session_busy` 时的有界重试。

| 键 | 默认值 | `hermes-acp` | `codex-acp` | `claude-acp` | 实测耗时与取数依据 |
| --- | ---: | ---: | ---: | ---: | --- |
| `initializeMs` | `60000` | `60000` | `60000` | `60000` | 保留 K4 默认值。本机实测：`hermes-acp` 暖态 `860–1004 ms`（`k6-1-g13` / `k6-6`）、冷态独立 `HERMES_HOME` `33.1 s`；`codex-acp` 暖态 `29–998 ms`；`claude-acp` 暖态 `13–759 ms`、冷 `npx` 拉包约 `9.4 s`（`docs/archive/04-oss-alignment.md` §4.2）。`60 s` 覆盖冷启动与 `npx` 拉包。 |
| `sessionNewMs` | `120000` | `120000` | `60000` | `60000` | `session/new` 先拉起 MCP server 再应答。`hermes-acp` 需构建 Python agent 并连接 MCP，实测 `k6-6` 达 `20.8–22.9 s`（空 MCP 亦需 `11.8 s`），维持 K4 现值 `120 s`（对标 `@todos-dev/cli` `hermesRpc: 120s`）；`codex-acp` 实测 `49–53 ms`、`claude-acp` 实测 `167–615 ms`，取 `60 s`（对标 `@todos-dev/cli` `codexRpc: 60s`），保留约 100× 余量且 MCP 挂死时能更快暴露。 |
| `loadMs` | `300000` | `300000` | `300000` | `300000` | `session/load` / `session/resume` 需回放整段历史通知后才应答。短会话实测 `208–506 ms`（`k6-1-g13`），长会话回放可达数分钟；三引擎统一取 `300 s`（对标 `@todos-dev/cli` `hermesLoad` / `codexResume: 300s`）。 |
| `compactMs` | `300000` | `300000` | `300000` | `300000` | 压缩是一次全上下文 LLM 摘要调用；三引擎统一取 `300 s`（对标 `@todos-dev/cli` `codexCompact` / `devinCompact: 300s`）。 |
| `cancelMs` | `3000` | `20000` | 缺省(`3000`) | 缺省(`3000`) | 发出 `session/cancel` 后等待原 prompt 返回，期间继续接收更新。Hermes 还需等待网关异步取消。超时先结束本轮等待，再观察一个宽限期。仅当进程持续无响应且无其他会话正在运行或打开时，补发取消并重启。关停时并行取消所有活动回合，最多等一个宽限期。 |
| `exitGraceMs` | `10000` | `15000` | `10000` | `10000` | 关闭 `stdin` 后等进程写盘自退出。本机实测空会话 stdin EOF 自退出：`hermes-acp` `197 ms`（且关闭会话与 SQLite `state.db` WAL/缓存刷盘需更大余量，对标 `@todos-dev/cli` `hermesExit: 15s` 取 `15 s`）；`codex-acp` 实测 **`2021 ms`**（2 秒级收尾，对标 `codexExit: 10s` 取 `10 s`）；`claude-acp` 实测 `19 ms`（活跃回合转录刷盘留足余量取 `10 s`）。 |
| `mcpListedMs` | `10000` | `10000` | `10000` | `10000` | 保留 K6-1 默认值。开会话后等待引擎向每会话 MCP 桥拉取 `tools/list` 的宽限（实测 `claude-agent-acp` 约 `28 ms`）。 |
| `reattachRetries` | `5` | 缺省(`5`) | 缺省(`5`) | 缺省(`5`) | 进程重启后恢复命中 `session_busy` 的重试上限（`k6-1-g13` 实测 Hermes 网关会在刚被杀的回合收尾期间返回 `session_busy`）。 |
| `reattachRetryMs` | `1000` | 缺省(`1000`) | 缺省(`1000`) | 缺省(`1000`) | 每次 `session_busy` 重试间隔。 |

## 三、各引擎 `load` / `compact` 调用面现状（显式声明）

| 引擎 | `session/load` / `session/resume` 调用面 | `compact` 调用面 |
| --- | --- | --- |
| `hermes-acp`（`hermes`） | `initialize` 宣告 `loadSession: true` 与 `sessionCapabilities.resume: {}`；`adapter.mjs` `reattach()` 优先 `session/resume`、失败降级 `session/load`，均使用 `loadMs`。 | 无独立 `session/compact` RPC；实测 `available_commands_update` 宣告 **`compress`**（无 `compact`）。`adapter.compact()` 自动发送 `/compress`，`adapter.prompt('/compress ...')` 亦套用 `compactMs`。 |
| `codex-acp`（`codex`） | `initialize` 宣告 `loadSession: true` 与 `sessionCapabilities.resume: {}`；经 `reattach()` 使用 `loadMs`。 | 无独立 `session/compact` RPC；认证后会话 `available_commands_update` 宣告 **`compact`**（见 `evidence/k6/20261209-probe/codex-acp/frames.jsonl`）。`adapter.compact()` 发送 `/compact`，`adapter.prompt('/compact ...')` 亦套用 `compactMs`。 |
| `claude-acp`（`claude-code`） | `initialize` 宣告 `loadSession: true` 与 `sessionCapabilities.resume: {}`；经 `reattach()` 使用 `loadMs`。 | 无独立 `session/compact` RPC；实测 `available_commands_update` 宣告 **`compact`** 与 `autocompact`。`adapter.compact()` 发送 `/compact`，`adapter.prompt('/compact ...')` 亦套用 `compactMs`。 |

> 上层 `src/session-runtime.mjs` 与 `src/core/orchestrator.mjs` 目前不自动调度 `adapter.compact()`（自动压缩阈值留待上下文窗口感知卡接线）；适配器层已完整提供 `adapter.compact(sessionId, { instruction })` 与 `prompt('/compact' | '/compress')` 超时护栏，超限时抛 `ACP_TIMEOUT` 并按 `exitGraceMs` 清理挂死子进程。

### 关闭与恢复会话（#417）

任务结束或闲置 15 分钟后，WishRun 会关闭 `claude-acp` 的会话，下一条消息再恢复。开关和点名其他引擎的环境变量见 [README](../README.md)，机制见[架构说明](../docs/ARCHITECTURE.md)。点名后仍以引擎本次握手的宣告为准，缺少 `session/close` 或恢复能力就不关闭。

下表是仓内握手记录里各引擎宣告的能力，只说明引擎声称支持。只有 `claude-acp` 用真实引擎和测试引擎验证过关闭与恢复，其余都没有验证。

| 引擎 | 握手上报版本 | `session/close` | 恢复方式 | 闲置时关闭 |
| --- | --- | --- | --- | --- |
| `claude-acp` | 0.115.1 | 有 | `resume`、`load` | 默认开启 |
| `codex-acp` | 2.13.0 | 有 | `resume`、`load` | 默认不关，可点名 |
| `opencode-acp` | 1.19.6 | 有 | `resume`、`load` | 默认不关，可点名 |
| `auggie-acp` | 1.2.3 | 有 | `resume`、`load` | 默认不关，可点名 |
| `devin-acp` | 3000.17.16 | 有 | `load` | 默认不关，可点名 |
| `dsh-acp` | 0.0.1 | 有 | `resume` | 默认不关，可点名 |
| `hermes-acp` | 1.0.0 | 无 | `resume`、`load` | 不关，点名也无效 |
| `qwen-acp` | 0.29.8 | 无 | `resume`、`load` | 不关，点名也无效 |
| `cline-acp` | 3.0.76 | 无 | `load` | 不关，点名也无效 |
| `kimi-acp`、`grok-acp`、`antigravity-cli` | 无记录 | 未知 | 未知 | 默认不关，点名后看握手 |
| stream-json 族、`pi-rpc` | 不适用 | 不适用 | 不适用 | 不关，点名也无效 |

记录来自 `evidence/k6/20261209-probe/`、`evidence/k58/raw-probe/`、`evidence/k58/kernel-probe/` 与 `evidence/k91/wire/`。

## 四、#58 ACP 族扩展：7 个新 harness（实测 2026-12-11，`evidence/k58/`）

所有数字来自真实进程：`scripts/harness-acp-probe.mjs`（手写 JSON-RPC，HTTP + stdio 两个 whoami MCP）写 `evidence/k58/raw-probe/<id>/`，`evidence/k58/kernel-probe.mjs`（本目录的 harness.json → `createAcpAdapter` → 真 `createMcpBridge`）写 `evidence/k58/kernel-probe/<id>.json`，汇总由 `evidence/k58/build-probe-matrix.mjs` 生成 `probe-matrix.json`。临时安装一律 `npm --prefix ~/.hermes/cache/scratch/k58/...`，npx 缓存 `npm_config_cache` 指向同一 scratch，未动全局包。

| harness（engine） | 入口（pin） | 内核路径实测状态 | initialize / session/new / prompt / 内核 MCP | 压缩 | 权限 | 非默认超时与依据 |
| --- | --- | --- | --- | --- | --- | --- |
| `dsh-acp`（`dsh`） | `npx -y @deepseek-ai/dsh@0.2.2-rc.5 --profile acp` | 带 `DEEPSEEK_API_KEY`：**available**；不带：**needs-auth**（`session/new` 成功、首个 prompt 报 `no API key for provider route "deepseek-official"`） | 冷 npx 首跑 `32604 ms` / `420 ms` / `1128 ms`（`kernel-probe/dsh-acp.compact-unguarded.json`）；暖缓存 `5119 ms` / `260 ms` / `1341 ms`（`kernel-probe/dsh-acp.json`）；`k58_whoami` 1 次且回显本会话身份 | `false`：未宣告命令，`/compact` 被当普通聊天（回「Context compacted」，`usage_update.used` 13937→14100 不降反升） | `allow`（端到端已验） | `initializeMs: 120000`：冷 npx 拉包实测 32.6 s，占默认 60 s 的 54% |
| `opencode-acp`（`opencode`） | `npx -y opencode-ai@1.19.6 acp` | **available**（默认免费模型 `opencode/big-pickle`） | 冷 npx `12424 ms` / `418 ms` / `7121 ms` / 1 次 | `false`：未宣告 `compact`/`compress` | `allow` | 默认 |
| `devin-acp`（`devin`） | `devin acp`（launch，devin 自更新，无法 pin；记 `3000.17.16`） | **available** | `1036 ms` / `99 ms` / `3659 ms` / 1 次 | `true`：宣告 `compact`，`/compact` 由 CLI 本地处理（无聊天回复） | `allow`（实测收到 2 次 `session/request_permission`） | `mcp.verifyListed: false`：devin 只在首个 prompt 开始后才 `tools/list`，10 s 与 30 s 两档自证窗口均失败（`kernel-probe/devin-acp.mcpListed{10s,30s}.json`），关闭后 tools/call 正常 |
| `gemini-acp`（`gemini`） | `npx -y @google/gemini-cli@0.73.0 --acp` | **needs-auth**：`Gemini API key is missing or not configured.` | `9406 ms` / 失败 / — / — | `false`（未到会话，未实测） | `reject`（未端到端验证） | 默认 |
| `qwen-acp`（`qwen`） | `npx -y @qwen-code/qwen-code@0.29.8 --acp` | **needs-auth**：`Authentication required: Use /auth to sign in or configure a model first.` | `10214 ms` / 失败 / — / — | `false`（未实测） | `reject` | 默认 |
| `cline-acp`（`cline`） | `npx -y cline@3.0.76 --acp` | 经 npmmirror：**not-installed**（npx 包装器 exit 127，镜像缺 `@cline/cli-darwin-arm64@3.0.76`）；官方源装好后 raw 探针：**needs-auth**（`Call authenticate before starting a session`） | — | `false`（未实测） | `reject` | 默认；未宣告 `mcpCapabilities.http`，`http_mcp: false` |
| `auggie-acp`（`auggie`） | `npx -y @augmentcode/auggie@1.2.3 --acp` | **error**：未宣告 `mcpCapabilities.http`，内核每会话 HTTP MCP 被 `HARNESS_MCP_UNSUPPORTED` 拒绝（stdio 代理未实现）；raw 探针另报 needs-auth（`No API key found`） | `981 ms`（首跑冷 npx `8955 ms`）/ 内核拒绝 / — / — | `false`（未实测） | `reject` | 默认 |

`interject` / `checkpoint` 对全部 10 个 harness 均为 `false`：内核按队列串行投递回合，ACP v1 没有回合中插话或回退检查点的 RPC，本卡不放宽这一结构前提。

**DeepSeek Harness 三个入口的取舍**（均真跑通 initialize + session/new + 带 MCP 的 prompt，见 `raw-probe/dsh-acp*`、`raw-probe/dsh-openma*`）：官方 `@deepseek-ai/dsh --profile acp` 与 `dsh-acp-server@0.14.4` 是同一个 ACP profile（initialize 都回 `deepseek-harness-acp 0.0.1`）；第三方 `@openma/deepseek-harness-acp@0.4.43` 能力更多（`loadSession`、宣告 `compact`）但自带一份运行时（冷启动 33.2 s 下载到 `~/.cache/dsh-acp`）。选官方入口；干净 `DSH_HOME` 下 `dsh --profile acp --help` 也能从内置模板生成 acp profile，不依赖桌面版。**dsh 是 developer preview，上游 README 明写会有破坏性变更**，所以版本 pin 到 `0.2.2-rc.5`，失败按 `needs-auth` / `error` 归类显示原因，不会拖垮内核。

## 五、#65 stream-json 族：5 个官方清单（实测 2026-12-11，`evidence/k65/`）

`_meta["infinite-code"].protocol = "stream-json"` 的清单走 `src/harness/stream-json/adapter.mjs`（不写 `protocol` 的旧清单仍是 `acp`）。这一族一回合一个进程、stdout 逐行 JSON：没有 `session/load`/`resume`，续跑=新进程+上文摘要，所以清单校验强制 `loadSession=false`、`resumeSession=false`、`interject=false`、`checkpoint="restart"`，`http_mcp` 必须与是否写了 `streamJson.mcpArgs` 一致。超时键只收 `initializeMs`（`--version` 握手与首行 JSON 的上限）、`idleMs`（回合内 stdout 静默上限）、`exitGraceMs`、`mcpListedMs`。

| 清单 | 命令 | 方言 | 每会话 MCP | 本机实测 |
| --- | --- | --- | --- | --- |
| `cursor-cli`（`cursor`） | `cursor-agent -p --output-format stream-json --force --trust <prompt>` | `cursor` | 无注入参数 → `HARNESS_MCP_UNSUPPORTED` | 隔离 HOME 实装 2026.12.10：`--version` 握手通过；回合以 `Authentication required` 退出码 1 结束 → `needs-auth` |
| `antigravity-cli`（`antigravity`） | `agy -p <prompt> --output-format stream-json --dangerously-skip-permissions` | `antigravity` | 无注入参数 → `HARNESS_MCP_UNSUPPORTED` | 本机已装 1.5.28：init → step_update → result(status=ERROR) 真进程跑通；账号被服务端停用（403 ToS），回合内文本/工具事件未实测 |
| `qoder-cli`（`qoder`） | `qodercli -p --output-format stream-json --include-partial-messages --dangerously-skip-permissions <prompt>` | `claude` | `--mcp-config {{mcpConfigJson}} --strict-mcp-config` | npm 隔离装 1.1.110：握手通过；`Not logged in` → `needs-auth`；MCP 注入未实测（`tools/list` 自检兜底） |
| `amp-cli`（`amp`） | `amp --dangerously-allow-all --no-notifications -x <prompt> --stream-json` | `claude` | `--mcp-config {{mcpServersJson}}` | npm 隔离装：握手通过；未登录时停在设备码登录等待，90 s `initializeMs` 后被杀 → `HARNESS_STREAM_TIMEOUT` + `needs-auth`；MCP 注入未实测 |
| `zcode-cli`（`zcode`） | `zcode --prompt=<prompt> --cwd=<cwd> --mode=yolo --output-format=stream-json --no-color` | `zcode` | 无注入参数 | **本机未安装，未验证** |

本族端到端（握手 → 带每会话 MCP 的工具回合 → 重开续跑）由两个取证用替身在本机真进程跑通：`claude -p --output-format stream-json`（2.1.304）与 `codex exec --json`（0.138.0），清单在 `evidence/k65/manifests/`，不放进本目录（`claude-code`/`codex` 引擎已由 ACP 清单占用）。
