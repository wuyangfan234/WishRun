# WishRun

简体中文 | [English](README.en.md)

**念起，即行。**<br>
<sub>Wish it. Run it.</sub>

WishRun 在本机组建**一个人的 AI 工程团队**，让多个 Agent 拆解需求、分工编码、运行测试并独立审查，由你验收交付。从想法到项目，一个 WishRun 就可以完成。

`零第三方后端依赖`　`Harness 无关`　`repo 模式隔离 worktree`　`跨引擎独立审查`

![明色工作台，左侧是星图收藏话题，右侧六张任务卡分布在四条泳道](docs/assets/readme/board-light.png)

<sub>演示数据为虚构。左侧与总管讨论需求，右侧跟踪从待开始到已完成的任务。</sub>

[快速开始](#快速开始) · [功能全景](#功能全景) · [任务验收](#任务验收) · [品牌与视觉](#品牌与视觉) · [文档索引](#文档索引)

## 它是什么 / 不是什么

WishRun 是**本机单用户、多 Agent 自主编码工作台**。你在话题里提出目标、补充约束、查看进度，总管负责拆卡和派工。遇到需要判断的取舍，任务可以停下来等你答复。添加项目时，先选定工作方式。

- **Git 仓库（`repo`）模式**下，主程在每张代码卡的独立工作树里实现功能，审查官可对指定提交给出结论。
- **文件夹（`workspace`）模式**下，Agent 直接在指定目录工作，即使目录含有 `.git` 也不建工作树。代码卡以文件变更清单验收，不提供工作树隔离与 Git 合入回滚保障。

适合这样的人：

- **AI 创业者**：想做什么直接许愿，不用懂技术黑话，总管先追问补齐边界，再自动跑出完整项目。
- **个人开发者**：许下需求卡片，DeepSeek、Qoder、Claude、Codex 后台并行干活，醒来直接验收。
- **专业维护者**：许愿不等于盲跑——隔离分支、确定性测试门禁、绑定提交 SHA 独立审查，跑得快也守得住主干。

以图中的星空图鉴为例，「记住上次浏览的星区」可以和手势调研同时推进。「为收藏列表添加空状态」依赖收藏筛选，先等上游卡完成。打开筛选卡就能核对哪些文件变了、测试是否通过、审查针对哪次提交。

工作台不是 SaaS，不提供云端多人协作，也不内置模型订阅。编排、会话记录和任务库在本机，实际推理由你配置并登录的外部引擎提供。使用远程模型时，请按引擎和供应商的数据策略选择可以交给它的代码。

## 功能全景

| 功能 | 用法 | 界面或实现 |
| --- | --- | --- |
| 四泳道看板 | 在「待开始、执行中、待处理、已完成」之间跟踪卡片。桌面端看板宽度小于 420px 时，每次显示一列，点顶部按钮可切换。跨列有飞行动效，减少动态效果时淡入。鼠标悬停「看板」标签或在手机上点按可查看概要。 | [明色看板](docs/assets/readme/board-light.png) |
| 任务卡 | 新建卡片可选代码 `code`、调研问答 `question`、内容 `content`、部署 `deploy`。内核还兼容调研 `research` 和运维 `ops`。 | [新建卡片](frontend/src/components/CreateTodoModal.jsx) · [类型定义](src/core/text-deliverable.mjs) |
| 许愿台 | 点顶栏「待拍板」或按 `⌘⇧D` 直接进入。在左侧列表选卡，在右侧回答问题、评议方案、验收交付，也可以加附言或暂搁。 | [许愿台](frontend/src/components/CardDeckStage.jsx) · [图片对比](frontend/src/components/CardDeckMedia.jsx) |
| 依赖与并发 | 用 RPC 的 `dependsOn` 或 MCP 的 `depends_on` 指定前置卡，前置卡完成且有空闲名额时才派发构建。 | [编排器](src/core/orchestrator.mjs) |
| 隔离 Git worktree | `repo` 模式的代码卡各有分支和工作目录，可逐文件检查变更。 | [差异页](docs/assets/readme/card-diff.png) |
| 确定性测试门禁 | 代码卡在独立工作树或指定文件夹执行项目配置的测试命令，记录退出码、耗时和输出摘要。 | [门禁执行器](src/core/gate-runner.mjs) |
| 跨引擎独立审查 | 可为审查官选择与主程不同的引擎。`repo` 代码卡的审查结论绑定提交，常规合入时会核对 HEAD 和未提交改动。 | [卡片概览](docs/assets/readme/card-detail.png) |
| 自动合入 | `repo` 项目可开启审查通过后自动合入。同一仓库的合入按先后排队，排在一起的卡共用一次全量测试。受人工放行约束的部署仍需确认。 | [合入逻辑](src/core/orchestrator.mjs) |
| 多引擎 | 通过 Harness 清单接入 ACP、stream-json 和 Pi RPC 三族命令行引擎。在「设置 → 智能体与引擎」检查 CLI 更新。支持的安装方式可一键更新并自动预检，其他方式会提示手动更新。 | [引擎清单](harnesses/README.md) · [更新方式](src/harness/update-specs.mjs) |
| Agent 团队与模型 | 为总管、主程和审查官配置首选及备用模型，推理档位随各模型上报的能力调整。 | [模型选择器](docs/assets/readme/composer-model.png) |
| 话题与总管 | 每个话题保留对话、简报和关联任务。开启 AUTO 后，卡片阶段变化、提问与失败可唤醒总管继续处理。总管可在回复里画条形图、折线图和步骤流。 | [总管工作区](frontend/src/components/WorkbenchView.jsx) · [可视块](frontend/src/components/VisualBlock.jsx) |
| 共享知识库 | 启用记忆后，新会话按预算载入全局、当前项目和当前 Agent 的生效记忆，可查阅原文并合并重复条目。 | [知识库](frontend/src/components/DocsMemoriesView.jsx) · [记忆首页](src/core/memory-home.mjs) |
| 外部通知 | 在「设置 → 通知」启用飞书自定义机器人或 Server酱（填 SendKey，推送到微信）。两个通道共用事件开关。需要操作的卡片沿用「需你拍板」或「部署待放行」，还可订阅构建失败、门禁失败、合入失败和任务合入。 | [通知与去重](docs/ARCHITECTURE.md#外部通知) · [Server酱 通道](docs/notifications-serverchan.md) |
| 定时调度 | 在「定时调度」按北京时间设置一次性、每小时、每天或每周触发。可启动任务卡或向话题发送唤醒消息，话题关闭 AUTO 时只记录消息。 | [调度表单](frontend/src/components/SchedulesView.jsx) · [调度引擎](src/core/schedule-engine.mjs) |
| 额度监控与诊断 | 自动检测本机可添加的额度源，支持单独刷新用量。在「额度与用量 → 额度暂停闸门 → 暂停历史」查看暂停派发原因，在「设置 → 高级与诊断」检查运行环境。 | [额度与用量](frontend/src/components/QuotaView.jsx) · [高级与诊断](frontend/src/components/SettingsView.jsx) |
| 可选登录与安全边界 | 默认仅监听本机，可启用单用户登录，MCP 桥始终留在回环地址。 | [安全策略](SECURITY.md) |

## 任务验收

构建期间，看板卡片显示执行者填写的进展摘要，打开详情可查看完整进展和更新时间。需要你拍板时，打开**许愿台**核对选项、取舍和证据。方案卡可发起独立只读评审。遇到成对截图，可以并排查看、拖动分割线比较同一位置，或切换改前与改后。

新建或编辑项目时可开启「前端 UI 改动需人工确认」（`requireUiConfirm`，默认关闭）。开启后，检测到 UI 源码改动会暂停自动合入，等待你确认。仅附图不会触发这项要求。Git 项目可在构建时对照改动前后的截图确认 UI。只要工作树保持干净，提交、UI 差异和截图均未变，门禁实际执行并通过后即可进入独立审查，无需再次确认 UI。自动合入成功后，许愿台会保留一张只读摘要卡。

在 **Git 仓库（`repo`）模式**下，打开代码卡的「概览与门禁」。独立审查结论旁的 SHA 标识审查针对的提交。若工作树有未提交的改动，或 HEAD 已变化，常规合入时不能沿用原来的通过结论。

核对门禁时，请同时看摘要、输出和退出码。两种模式都能运行项目测试。未配置测试命令时，摘要显示 `Skipped`，即使显示 `exit=0` 也表示跳过。文件夹模式请按文件变更清单验收。

![星图收藏任务详情，展示执行主程、审查官、绑定提交的审查结论和测试门禁](docs/assets/readme/card-detail.png)

<sub>演示数据为虚构。审查结论为示例，门禁输出来自临时仓库里实际执行的测试。</sub>

切到「差异」，可对照同一张卡的实现与测试。并行任务推进基准分支时，任务时间线会提示基准变化，其他任务新增的文件不会算作本卡删除。图中新增了收藏筛选，并检查空列表、只看收藏和恢复全部三种情况。

![同一张任务卡的差异页，展开筛选函数与对应的测试文件](docs/assets/readme/card-diff.png)

<sub>演示数据为虚构。两份文件的差异由临时 Git 工作树生成。</sub>

## 在话题中切换模型

点击总管输入框里的模型名，可搜索模型或按供应商筛选。若结果包含当前模型，它和所属引擎组会置顶，Agent 的备用配置顺序不变。切换对下一轮生效，不打断正在运行的会话。推理档位沿用上游的英文值，未上报档位时可选 `default`。

![总管会话中的模型选择器，当前备用模型 sky-pro 置顶，推理档位显示 high、medium、low 和 xhigh](docs/assets/readme/composer-model.png)

<sub>演示数据为虚构。搜索 sky 后，标为「备选 #2」的当前模型仍排在首位。</sub>

## 快速开始

准备 **Node.js ≥ 22.13**、npm 和 Git，合入代码卡需要 Git 2.38 或更高版本。后端仅使用 Node.js 内置模块与 Git CLI。前端依赖单独安装在 `frontend/`，根目录无需 `npm install`。

macOS 是主力开发平台，`launchd` 常驻指南仅适用于 macOS。CI 仅在 Linux（`ubuntu-26.04`）上运行。

**Windows 支持不完善（best-effort）。** WishRun 保留现有兼容代码，CI 不再验证 Windows。

在 Windows 上安装前端依赖后，可在 PowerShell 中运行 `npm run init`，再用 `node main.mjs` 或 `npm start` 启动。引擎 CLI 本身须支持 Windows。`scripts/*.sh` 和下方 Bash 临时目录示例需用 Git Bash 或 WSL，项目未提供 Windows 常驻服务指南。

```bash
npm ci --prefix frontend
npm run init
npm start
```

浏览器打开 `http://127.0.0.1:47100`。启动时会按需构建 `web/dist/`。

WishRun 启动后会自动检查 GitHub Releases，之后每 24 小时检查一次。有新版本时侧栏会提示。在「设置 → 常规 → 版本更新」可立即检查或关闭检查。WishRun 不会自己开始更新，也不改写源码目录。

内核由 macOS LaunchAgent 从发布目录启动时，点击「立即更新」就会下载、核对、构建并重启，新版起不来时自动退回上一版本，见[运维文档](docs/local-launchd-ops.md)第 8 节。从源码目录启动时，请执行 `git pull` 和 `npm ci --prefix frontend`，然后重启 WishRun。

只想体验界面时，安装前端依赖后直接用临时目录启动，避免改动已有任务和话题。

```bash
demo_home=$(mktemp -d) && INFINITE_CODE_HOME="$demo_home" node main.mjs --no-engine --data-dir "$demo_home/data"
```

### 跑通第一张代码卡

1. 按[引擎说明](harnesses/README.md)安装并登录所选 CLI。在「Agent 团队」为总管、主程和审查官选择引擎及模型。默认引擎为 `hermes-acp`。
2. 首次体验建议使用临时 Git 仓库。在侧栏选择「新建 → 新建项目 → 本地仓库」，确认默认主分支、专属主程、审查官和项目测试命令。新建时留空可能自动检测出测试命令。
3. 选择「新建 → 新建话题」，给总管一项小改动和可检查的验收条件。需要亲自验收时，请明确要求总管「审查通过后先等我确认，再合入」。

项目默认关闭内核的「审查通过后自动合入」。**关闭这个开关不等于强制人工审批。** 新话题默认开启 AUTO，总管仍可在审查通过后调用 `merge_build` 合入。

### 初始化与诊断

`npm run init` 可重复执行，默认创建 `~/.infinite-code/{data,logs,workspace}`。`npm run doctor` 只读检查环境，首次启动前如需自检，可先用 `npm run build:web` 生成前端产物。

**`--no-engine` 和 `--rpc` 仍会执行启动恢复。** 即使只调用 `get-diagnostics`，内核也可能把上次中断的任务标为失败、重置话题运行状态或补回排队记录。单次 RPC 也会占用数据目录锁，请先停止使用同一目录的服务。

```bash
node main.mjs --init --json
node main.mjs --doctor --json
node main.mjs --no-engine --rpc get-diagnostics
```

## 核心架构

WishRun 的内核是单个 Node.js 进程：HTTP 服务、任务编排、会话运行时、MCP 桥与引擎适配器同进程运行，状态保存在本机的两个 SQLite 库中。推理和改码由外部编码引擎 CLI 完成，引擎再通过每会话独立的 MCP 身份调用内核工具。模块清单与完整的运行期约束见[架构文档](docs/ARCHITECTURE.md)。

### 总体分层

```text
浏览器      frontend/ → web/dist/       React 19 + esbuild 单页工作台
   ↕ HTTP / SSE
服务        src/server.mjs              静态资源、RPC、消息流与会话流、文件浏览
            src/http.mjs                Host / Origin 护栏与局域网判定
   ↕
编排        src/core/                   状态机、依赖与构建队列、worktree、门禁、审查、合入、
                                        故障转移、定时调度、额度、原生 MCP 工具
   ↕                                    infinite-code.sqlite：项目、话题、任务卡与设置
会话        src/session-runtime.mjs     每会话串行队列与终态分发；kernel.sqlite：会话与运行历史
   ↕        src/mcp-bridge.mjs          回环 Streamable HTTP MCP 桥，按会话令牌识别调用者
适配        src/harness/registry.mjs    按 harnesses/*/harness.json 的 protocol 选择适配器族
   ↕        src/harness/{acp,stream-json,pi-rpc}/adapter.mjs
外部进程    编码引擎 CLI                12 个 ACP + 4 个 stream-json + 1 个 Pi RPC
```

注册表中的 17 份清单代表可接入的引擎，实际可用性取决于本机安装和登录状态。参见[多引擎验收](docs/engine-audit.md)。

### 数据与状态

| 存储 | 内容 | 职责 |
| --- | --- | --- |
| `infinite-code.sqlite` | 项目、Agent、话题与消息、任务卡、依赖与队列、定时调度、记忆、知识库文档、额度与设置 | 编排层的唯一事实来源，看板快照与 MCP 工具都从这里读写 |
| `todo_run_log` | 任务卡的运行日志行，按卡内顺序只追加 | 与卡片行分表存放，删卡时级联删除。旧库在启动时自动迁移，读出的内容与迁移前一致 |
| `kernel.sqlite` | 会话、消息与运行记录 | 由会话运行时独占，保存串行队列、运行终态和未确认停止等运行期状态 |
| `settlement_outbox` 与 `applied_settlements` | 运行库的待同步结果与编排库的处理记录 | 重启时核对归属，按运行标识补写已记录的话题、构建、审查和合入结果。若 Git 已合入但结果尚未写入运行库就中断，仍需[人工核对](docs/known-limitations.md) |
| `<data-dir>/worktrees/` | `repo` 代码卡的独立工作树 | 与任务分支一一对应，丢弃或删除卡片时只回收本目录内的工作树 |

`infinite-code.sqlite` 运行在 WAL 模式，连接使用 `synchronous=NORMAL`。进程崩溃或被强杀不会丢失已提交的数据；整机断电或操作系统崩溃时，最近几次尚未落盘的提交可能丢失，库会回到稍早的一致状态。每个数据目录由 `kernel.lock` 限制为单实例。内核每天自动备份两个数据库，在本机保留最近 3 组。升级迁移、备份与恢复见 [LaunchAgent 运维](docs/local-launchd-ops.md)。

### 任务卡流水线

1. **派发**：卡片的前置依赖全部完成且有空闲构建名额时出队，交给执行 Agent，项目任务默认由项目专属主程执行。`repo` 模式的代码卡获得独立分支与 worktree，`workspace` 模式直接在项目目录工作。
2. **构建**：主程在该工作目录实现改动。缺少判断依据时可调用 `ask_user` 挂起，等待总管或用户答复。
3. **测试门禁**：在同一工作目录执行项目测试命令，记录退出码、耗时、输出摘要和对应的 HEAD。接入 Git 仓库且提供 `test:affected` 脚本的项目，审查前先跑受影响的测试，通过不等于全量通过。配置了测试命令的项目，合入前要求全量测试已对合并后的结果实际执行且退出码为 0，尚无结果时由内核补跑。未配置时门禁记为 `Skipped`，表示跳过，不算通过。
4. **独立审查**：审查官在独立会话中只读检查改动，结论绑定提交 SHA。工作树出现未提交改动或 HEAD 变化后，常规合入不能沿用原结论。审查要求返工时卡片自动退回主程，连续返工超过上限（默认 3 次）后转入待决策。
5. **合入**：审查通过后，由内核自动合入（项目开关，默认关闭）、总管调用 `merge_build` 或用户放行。同一仓库的合入按先后排队，排在一起的卡合成一趟，共用一次全量测试后一起合入。没通过时拆开重测，只拦下有问题的那张，它可用 `retry_merge` 退回待验收后重试。项目开启 `require_human_for_deploy` 时，部署卡只能由用户放行，总管不能直接合入或标记完成。

| 不变量 | 约束 |
| --- | --- |
| 同会话串行 | 同一会话同时最多一个在途 prompt，新请求进入队列 |
| 终态唯一 | 每次运行只发一次完成、失败或停止终态，编排结算不会重入 |
| 工具调用预算 | MCP 工具调用与运行句柄的上限为 **120 秒** |
| 门禁语义 | 以实际执行的退出码判定，`Skipped` 不算通过 |
| 审查绑定 | 审查结论只对所绑定的提交 SHA 有效 |
| 停止确认 | 无法确认原回合已结束时保持「未确认停止」，保留名额与工作树，不续跑、不重派 |

项目测试门禁单独计时，默认 300 秒，项目可设为 30–3600 秒或用 0 继承。详见[运行期不变量](docs/ARCHITECTURE.md#关键运行期不变量)。

### 全局调度

- **依赖与并发**：`depends_on` 构成任务依赖图，前置卡未完成的卡停在构建队列，前置完成后自动解锁。全局构建并发上限默认为 2，名额在派发前同步预占；同一专属主程可同时处理多张卡。
- **隔离**：每张 `repo` 代码卡有独立的分支与 worktree，卡片之间不共享工作目录。项目专属主程不能派给其他项目。
- **自动唤醒**：话题开启 AUTO 后，所辖卡片的阶段变化、提问与失败会唤醒总管继续处理，唤醒记录写入唤醒日志。
- **看门狗与停滞自愈**：按会话心跳与工具活动判断停滞。静默的构建会话被停止后退回待开始，保留工作树与分支；静默的审查退回待验收；零输出的模型线路另加冷却。
- **模型选择与复审**　启动前若近期额度快照表明首选已耗尽，调度器会优先使用可用备选，保留显式指定的配置。审查默认优先选用与构建模型不同的家族，可在审查官配置中关闭「跨家族审查」。返工后，审查官会收到上次结论和增量摘要，仍须核对完整改动。
- **故障转移与冷却**：模型失败按类别判断能否切换，可切换时沿 Agent 的备选链换到下一条配置（每个 Agent 最多 8 条）。失败线路进入冷却，默认 60 分钟，额度耗尽默认 360 分钟。
- **额度闸门**：额度探针定期刷新用量。触发额度暂停时停止派发并记录暂停历史，恢复后继续出队。
- **定时调度**：按北京时间触发一次性、每小时、每天或每周规则，网页表单与 MCP 工具 `create_schedule` / `update_schedule` 均支持任务卡或话题目标，额度或限流失败可按 `retry_after` 规则延后重试。看板「待开始」列顶部的「定时调度」分区可折叠。话题标题前显示编号，在看板搜索 `T-05` 可找到 5 号话题，搜索 `#5` 可找到 5 号任务卡。
- **启动恢复与卫生**：启动时结算上次中断的运行并补回排队记录。启动和每日维护时清扫可再生的临时产物，见[软件工程卫生](docs/hygiene.md)。

### 会话与工具

- **会话身份**：内核为每个会话签发独立的 MCP 令牌，按令牌解析调用者的会话与角色，会话移除时吊销。
- **工具边界**：53 个原生 MCP 工具由 `src/core/mcp-tools.mjs` 中的单一清单定义，分为项目与 Agent、任务卡、话题、系统、记忆、定时、文档、声明式卡片和可交互产物九组。写操作默认只对总管开放（含复用安全停机、未确认停止保护与级联清理链路的 `delete_todo`，创建声明式卡片且由宿主生成权威事实快照的 `create_card`，以及让内核等待指定提交的 GitHub CI、出结论后只唤醒话题一次的 `wait_for_external`），任务卡会话只能调用明确允许的写工具，且受当前卡与项目范围约束（含仅允许正在执行的构建会话更新本卡简短进展的 `update_todo_progress`、维护本卡待办清单的 `write_todos` 以及向后兼容扩展多题/取舍/证据的 `ask_user`，审查与只读角色不可写）；只读工具（含按会话作用域分页读取完整话题原文的 `get_topic_messages` 及卡片与交付事实查询 `list_cards` / `get_card` / `get_delivery_snapshot`）也只返回调用者有权查看的数据。
- **只读审查**：ACP 引擎的审查会话按只读策略应答权限请求，拒绝写入类操作，并按引擎清单解析各引擎专属只读工具与命令形态（含 `antigravity-cli` 的只读命令与内核只读 MCP 工具白名单）。
- **话题标识、归属与上下文**：每个话题分配永久顺序编号 `T-xx`（删除不复用，在侧栏默认隐藏、悬停/聚焦或右键菜单可见，在命令面板支持按编号精准搜索、故障定位与一键复制排障信息，聊天头以话题名称为主不显示序号，故障事件、内核日志与外部通知同步附带编号）并记录最近未解决运行故障快照 `lastError`；新建话题默认独立，可通过侧栏话题右键「归属」菜单切换项目并联动看板跟随，未归属且存在项目时总管按三态分诊指引判断归属；显式开启 `INFINITE_CODE_AUTO_COMPACT=1` 后（默认关闭），总管回合结束、队列为空且上下文达警告阈值时可后台自动压缩，压缩期间新消息与唤醒串行排队。
- **会话可视块**：遇到趋势、同一指标的对比或多步进度时，总管可在回复里画条形图（`bar`）、折线图（`line`）或步骤流（`steps`），并可展开查看数据。多方案对比仍用 Markdown 表格。回复字数上限只计正文，不含可视块。在「设置 → 常规 → 对话默认」关闭「大总管会话可视块」（默认开启）后，总管从下一轮回复起不再画图，已有的图照常显示。
- **引擎版本跟随与连接同步**：全部 12 个 ACP 引擎实时跟随本机已安装的 CLI 版本（每次调用前检查叠加 20 秒后台轮询，本机更新后无需重启内核即可切换到新安装，旧进程在飞回合收尾后自动回收，新版启动或认证失败原样报错而不回退旧版，可用 `INFINITE_CODE_FOLLOW_LOCAL=0` 关闭）；`dsh-acp` 另在模型目录刷新后检测常驻连接选项与认证指纹一致性，空闲时安全重启连接，遇过期模型选项拒绝时自动重探重连并重试一次。
- **记忆与知识库**　启用记忆后，新会话在预算内优先保留全局、项目和 Agent 的生效约定和关键约束，再按任务或话题相关性选取记忆。执行者可提议新记忆，项目级直接生效，全局级须审核。长内容保存为知识库文档，按项目、话题和卡片索引。在「设置 → 安全与数据」可查看上次每日维护删除或跳过的文档数及跳过原因。
- **可交互产物**：Agent 可以把做好的静态网页目录发布到知识库的「产物中心」，每次发布生成一个不可修改的新版本。你可以在工作台里预览、切换版本、下载 ZIP，或复制 1 小时内有效的预览链接。网页须自包含，不支持 CDN 外链，React 等项目要先自行构建。预览在隔离沙箱中运行，限制见[已知限制](docs/known-limitations.md)。
- **技能与脚本**：团队技能 `.agents/skills/<name>/SKILL.md` 和脚本 `.agents/tools/<name>` 随任务卡提交审查，合入基准分支后进入后续卡片的提示词索引。
- **仓库浏览器**：目录树只列出 HEAD 已跟踪的文件，非 Git 目录、嵌套仓库或空仓回落为文件系统遍历。提交差异显示新旧行号，与任务卡差异共用自动换行设置。

### 安全与部署

- **网络**：HTTP 默认只监听 `127.0.0.1`，局域网访问需显式开启，并继续校验 Host 与 Origin。MCP 桥始终只监听回环地址，可选启用单用户登录。
- **跨项目隔离**：专属主程只服务所属项目，记忆写入与文档读取按项目收窄。
- **公开面**：[隐私扫描](scripts/privacy-scan.mjs)守住入库文件的公开面；公开导出树只读取提交内容，不含取证与内部审计件。
- **常驻与自检**：macOS 可用 LaunchAgent 常驻内核。`scripts/deploy-release.mjs` 把指定提交构建成独立的发布目录再切换，新版没有稳定应答时自动退回上一版本。`--doctor` 只读检查 Node.js、构建产物、数据目录、注册表和引擎 CLI，见 [LaunchAgent 运维](docs/local-launchd-ops.md)。

### 工作台前端

工作台是 React 19 单页应用，通过 SSE 接收内核事件，按已持有快照的摘要经 `get-state` 请求增量更新看板与话题状态，并在首次加载、重连、视图切换、异常与定期对账时回退全量快照。桌面端支持指针拖拽与键盘调节侧栏宽度、输入框高度和任务卡抽屉宽度（自动按视口重夹并本机记忆）；侧栏默认静默隐藏话题编号 `T-xx`（悬停、聚焦或右键可见）并展示故障红点、未读回复圆点与「待看」筛选，聊天头以话题名称为主（归属入口收敛至侧栏右键菜单）并提供一键复制排障信息。任务详情包含概览与门禁、差异页和会话记录，差异页提供行号、增删列与换行开关。额度页在消耗超前时显示警示，绑定 GitHub 仓库的项目显示 GitHub 标识和外链入口，Agent 配置的角色下拉可显示自定义角色。新建卡片、新建项目、目录选择器和许愿台等弹窗共用焦点管理，各页面共用同一套 Markdown 渲染。屏幕宽度不超过 860px 时改用手机布局，底部按钮为话题、看板、团队、额度和更多，调度、知识库、设置、搜索和许愿台收在「更多」里。话题对话页保留底部按钮，可直接切到其他页。返回键每次关闭最上面一层，在对话页则回到话题列表。「话题」上的数字是有未读回复的话题数，「看板」上的数字是待拍板数。

### 版本演进

| 常用操作 | 0.2.13（2026-12-25） | 0.2.14（2026-12-26） |
| --- | --- | --- |
| 在手机上切换页面 | 底部按钮是工作台、Agent、调度、知识库和额度，话题对话页没有底部按钮 | 底部按钮是话题、看板、团队、额度和更多，对话页也能直接切换 |
| 看总管的长回复 | 重点和普通文字看起来一样 | 要你拍板的事和最重要的结论带淡色底，颜色跟随主题 |
| 等 GitHub CI 出结果 | 总管要自己反复查询 | 总管交给内核等待，出结论后唤醒话题一次 |
| macOS 内存紧张时 | 照常启动新的构建、审查和测试 | 提前关闭闲置会话，严重不足时新的构建、审查和测试先等待，恢复后自动继续 |
| Agent 用 MCP 工具查看任务 | 返回整张卡的详情，占用较多上下文 | 默认返回摘要，需要时再取全文 |
| 核对任务分支与基准分支的差距 | 每次都重新计算，git 命令逐条执行 | 提交没变时 3 秒内沿用上次结果，互不依赖的只读 git 命令同时执行 |

完整变更见 [CHANGELOG.md](CHANGELOG.md)。

## 品牌与视觉

**念起，即行。**（Wish it. Run it.）

许愿式入口，30 年大厂工程交付——不会提需求？AI 总管帮你把天马行空的愿望聊透、拆清、做成能上线的代码。WishRun 为单个开发者提供一支「AI 工程团队」。在 **Git 仓库（`repo`）模式**下，代码卡按任务隔离，你能核验测试输出和审查所针对的提交，合入后也可自行用 Git 回滚。

[星环标志](web/logo.svg) 自带浅色底板，浅色背景直接使用，深色背景保留底板和外缘以凸显轮廓。需要跟随文字变色时可内联[单色版](web/logo-mono.svg)，由 `currentColor` 控制颜色。工作台内的[星球图标](frontend/src/components/BrandIllustrations.jsx)会随主题配色。

| 品牌设计参考 | 用法 |
| --- | --- |
| 米白 `#FCFFE7` × 新叶绿 `#67B970` | 米白留作大面积背景，新叶绿用于按钮、选中态和强调色块。绿色填充上必须配深色字。 |
| 文字 | 正文用墨绿 `#16261A`，次要文字用 `#4E6B55`。避免用新叶绿在米白底上排正文。 |
| 暗色 | 背景 `#10190F`，卡片表面 `#17231A`，文字 `#F3F8E0`。中性色保留暖调或绿调，禁用纯白和纯黑。 |
| 排版与空间 | 标题用衬线体，正文用无衬线体。大容器圆角 16px，控件圆角 8–12px，用暖色浅阴影与大面积留白分隔层次。 |

品牌名只有英文 `WishRun`，界面文案统一取自 i18n 的 `brand.*` 键。包名、仓库目录、MCP 服务名、环境变量前缀 `INFINITE_CODE_*` 与数据目录 `~/.infinite-code` 沿用原标识符 `infinite-code`，改名不影响已有数据和脚本。

当前界面默认使用[月青配色](frontend/src/lib/theme.js)。首屏和下图分别展示它的明暗主题，实际颜色以[主题样式](frontend/src/styles/tokens.css)为准。

![暗色看板，星图收藏对话与四泳道任务进度同屏显示](docs/assets/readme/board-dark.png)

<sub>演示数据为虚构。暗色与首屏明色使用同一组任务。</sub>

## 命令行参数与环境变量

| 参数或环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `INFINITE_CODE_HOME` | `~/.infinite-code` | 数据、日志与工作区的根目录 |
| `--host` / `INFINITE_CODE_HOST` | `127.0.0.1` | HTTP 监听地址，显式设置 `0.0.0.0` 会监听所有 IPv4 接口 |
| `--allowed-hosts` / `INFINITE_CODE_ALLOWED_HOSTS` | 空 | 逗号分隔的额外主机名，与设置页的 Host 允许名单合并。通过自定义域名访问时需列入名单，设置页的改动重启后生效 |
| `--port` / `INFINITE_CODE_PORT` | `47100` | HTTP 工作台端口 |
| `--mcp-port` / `INFINITE_CODE_MCP_PORT` | `port + 1` | MCP 桥只监听 `127.0.0.1`。若 HTTP 端口为 0，MCP 默认也用 0，由系统分配端口 |
| `--data-dir` / `INFINITE_CODE_DATA_DIR` | `~/.infinite-code/data` | 两个 SQLite 数据库与工作树的存放目录 |
| `--workspace` / `INFINITE_CODE_WORKSPACE` | `~/.infinite-code/workspace` | 会话默认工作目录 |
| `--harness` / `INFINITE_CODE_HARNESS` | `hermes-acp` | 注册的 Harness ID 或引擎名，见[引擎清单](harnesses/README.md) |
| `--no-build-web` / `INFINITE_CODE_SKIP_WEB_BUILD=1` | 关 | 跳过启动前的自动构建，产物缺失或落后时只警告 |
| `--no-engine` | 关 | 不挂载外部引擎适配器，不监听 MCP 桥。仍会执行[启动恢复](#初始化与诊断)，体验界面建议使用临时数据目录 |
| `--rpc <name> [--input '<json>']` | 无 | 执行[启动恢复](#初始化与诊断)后调用一次工作台 RPC，输出 JSON 后退出，不监听 MCP 桥 |
| `--init [--json]` | 关 | 幂等初始化目录 |
| `--doctor [--json]` | 关 | 只读自检，检查 Node.js、构建产物、数据目录、注册表和 CLI |
| `--check-update [--json]` | 关 | 单次检查正式版，遵循设置开关，不构建前端或启动服务。检查失败退出码为 1 |
| `--set-password [--username <名>] [--enable-auth]` | 关 | 设置密码并使旧会话失效。只从标准输入或 `IC_PASSWORD` 读取密码，在终端中输入两次且不回显，命令行传密码会以退出码 2 拒绝 |
| `--disable-auth` | 关 | 忘记密码时可在本机关闭登录，保留用户名和密码哈希 |
| `--trust-proxy` / `INFINITE_CODE_TRUST_PROXY=1` | 关 | 信任代理的 `X-Forwarded-Proto` 和 `X-Forwarded-For`，仅在可信代理后开启 |
| `INFINITE_CODE_FOLLOW_LOCAL=0` | 跟随 | 关闭[引擎跟随本机版本](harnesses/README.md#本机版本跟随)：npx 清单引擎按固定版本启动，运行中的引擎进程不随本机更新切换。仅作回退开关，重启后生效 |
| `INFINITE_CODE_AUTO_COMPACT=1` | 关 | 开启后在总管话题回合结束、队列为空且上下文达警告阈值时后台自动压缩，默认关闭 |
| `INFINITE_CODE_MERGE_TRAIN_MAX` | `4` | 同一仓库排队的卡最多几张共用一次全量测试一起合入，上限 16。设为 1 时逐张测试、逐张合入，重启后生效 |
| `INFINITE_CODE_ACP_IDLE_CLOSE_MS` | `900000` | 引擎会话闲置多少毫秒后关闭以释放内存，下一条消息在原会话恢复。任务结束后会立即关闭。设为 0 时两种都不关闭。默认只用于 Claude ACP，重启后生效，见[已知限制](docs/known-limitations.md) |
| `INFINITE_CODE_ACP_IDLE_CLOSE_ENGINES` | 空 | 逗号分隔的 Harness ID 或引擎名，让这些 ACP 引擎的闲置会话也关闭。引擎须宣告支持关闭和恢复，Hermes 不适用 |
| `INFINITE_CODE_HOST_PRESSURE_GUARD=0` | 开 | 关闭内存保护。默认在 macOS 内存紧张时提前关闭闲置会话（闲置满 1 分钟），严重不足时暂缓新的构建、独立审查和测试门禁，恢复后自动继续，正在运行的不受影响。其他系统不启用，重启后生效 |

## 开发与测试

```bash
npm ci --prefix frontend
npm run build:web
node --check main.mjs
npm test
node scripts/redact-evidence.mjs
```

`web/dist/` 不入库。内核开始监听前和 `npm test` 的 `pretest` 都会运行[产物检查](scripts/ensure-web-dist.mjs)。当 `index.html`、`app.js`、`app.css` 缺失、为空或比前端源码、构建配置、锁文件、`src/shared/` 更旧时，检查程序使用当前 Node.js 同步构建，失败则退出。单次 CLI 命令不触发构建。

`npm test` 跑全量。每个测试文件的第一行用 `// @tier unit`、`// @tier integration` 或 `// @tier render` 写明属于单元、集成还是渲染测试，三轨同时跑，每个文件只运行一次。只跑其中一轨用 `npm run test:unit`、`npm run test:integration` 或 `npm run test:render`。漏写或写错时 [分轨检查](scripts/test-tiers.mjs)会失败，并提示该写哪一种。

`npm run test:smoke` 用约 20 秒跑一小组核心路径，适合改动途中随手自查。冒烟通过不等于全量通过，不能代替合入前的全量测试。

`npm run test:cached` 也是全量，但输入没有变化的单元和集成测试沿用上次通过的结果，渲染测试始终实跑。[结果缓存](scripts/test-cache.mjs)默认关闭，结尾会写明实跑和沿用各多少个文件。

用 `npm run test:affected -- --list` 预览 Git 差异影响的测试文件，用 `npm run test:affected` 执行。默认从当前提交与 `main` 的共同祖先比较到工作树，包含未跟踪文件。改动代码时总会带上冒烟测试。牵连过多测试的改动，渲染测试只跑关系最近的一部分，`--json` 报告的 `strategy` 写明按哪种范围选的。影响范围不明时回退全量，执行时清单为空则返回退出码 2。

用 `npm run test:profile` 查看[耗时画像](scripts/test-profile.mjs)。默认列出最慢的 20 个文件及通过、失败和跳过数，完整 JSON 写到系统临时目录。文件耗时包含等待渲染槽位的时间，并发文件的耗时会重叠。运行 `npm run test:profile -- --suite render --top 10 --out render.json` 可只测渲染层并指定报告路径。也可以在命令末尾传入测试文件，如 `npm run test:profile -- test/readme.test.mjs`。

### 复现 README 截图

完成前端依赖安装后，准备本机 Chromium 或 Chrome、中文字体，以及装有 Pillow 的 Python 3。Pillow 只用于 PNG 调色板压缩。若检测不到浏览器，可将 `INFINITE_CODE_CHROMIUM` 设为可执行文件的绝对路径。

```bash
node scripts/readme-shots.mjs
```

[截图脚本](scripts/readme-shots.mjs)使用随机回环端口、全新的浏览器配置、临时 `--data-dir` 和 `--no-engine`。它先检查内核返回的数据库路径，再通过 HTTP RPC 配置 3 个示例 Agent，创建 1 个项目、2 个话题和 6 张任务卡。离线演示所需的卡片阶段、对话和审查示例只写入临时库，未调用模型。Git 差异和测试输出来自临时项目。

脚本在 1440×900、2 倍缩放下操作真实界面，检查页面文本、尺寸和文件大小。5 张 PNG 先写入同一文件系统的临时目录，全部通过后一次替换 [docs/assets/readme/](docs/assets/readme/)。更新已有图库需要 macOS 或 Linux 的文件系统支持目录原子交换。交换前会复核目标目录，交换后若发现旧目录有意外文件会先尝试回滚。若新图已发布但旧图清理失败，脚本会报告完整备份的路径。

时间、提交哈希和字体渲染可能随运行环境变化。脱敏脚本默认只扫描 `evidence/` 中的文本，提交前还需逐张检查图片。

已有的[通用渲染检查](scripts/a3-screenshot.py)使用 Python Playwright，可单独运行 `python3 scripts/a3-screenshot.py --spawn --themes light,dark --out-dir /tmp/ic-ui`。

## 安全边界与已知限制

- **网络与登录**　默认只监听本机，登录默认关闭。首次使用时先设置用户名和密码，再打开「设置 → 安全与数据 → 登录保护 → 要求登录」。同一区域可修改密码、调整会话期限或注销所有会话，保存即生效。登录不能替代网络边界。局域网模式仍校验 Host 和 Origin，仅限可信网络，不要直接暴露到公网。详见[安全策略](SECURITY.md)。
- **会话**　开启登录后，除 `POST /api/login`、`POST /api/logout` 和 `GET /api/auth/state` 外，`/api/*` 都需要有效的签名 Cookie，静态页面仍可公开访问。密码使用 scrypt 加盐哈希保存，同一 IP 和用户名连续失败 5 次锁定 60 秒。详见[登录实现](src/auth.mjs)。登录不会为明文 HTTP 增加传输加密。
- **引擎与工具**　默认 `hermes-acp` 继承当前 Hermes profile（`HERMES_HOME`，默认 `~/.hermes`）的模型配置和全局 `mcp_servers`；若在 Agent 配置填写非空 `profile`，`hermes-acp` 会按对应 Hermes profile 启动独立子进程实现技能、记忆与全局 MCP 隔离。内核另为每个会话注入独立的工具令牌，移除会话时吊销。开始任务前应检查引擎现有权限，Git 工作树只隔离代码改动。
- **本机数据**　每个数据目录由 `kernel.lock` 限制为单实例。`--data-dir` 和 `--init` 拒绝写入 `~/.hermes-web-ui/plugins/**`。请保护本机数据库和备份，尤其是启用外部通知后保存的通道凭据。

## 文档索引

| 文档 | 适合查阅的内容 |
| --- | --- |
| [CHANGELOG.md](CHANGELOG.md) | 近期变更与历史版本 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开发环境、构建、测试与提交要求 |
| [CONTRIBUTORS.md](CONTRIBUTORS.md) | 公开仓库贡献者与致谢名单 |
| [SECURITY.md](SECURITY.md) | 网络边界、凭据处理与私密报告渠道 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 运行期不变量、内核模块、工具、知识库与通知 |
| [README 事实核对清单](docs/readme-fact-check.md) | 逐项复核界面入口、适用范围、命令和截图依据 |
| [harnesses/README.md](harnesses/README.md) | 引擎接入方式、登录、能力和超时 |
| [docs/engine-audit.md](docs/engine-audit.md) | 多引擎实测、异常恢复与复测步骤 |
| [docs/errors.md](docs/errors.md) | JSON-RPC 与内部错误码登记表 |
| [docs/local-launchd-ops.md](docs/local-launchd-ops.md) | macOS LaunchAgent 常驻、日志、自检与停机 |

### 历史归档

[docs/archive/](docs/archive/) 收录 2026-12 之前的阶段文档，可能含已废设计。当前运行方式以架构文档和引擎清单为准。

| 文档 | 内容 |
| --- | --- |
| [01-feasibility.md](docs/archive/01-feasibility.md) | 独立运行可行性论证 |
| [02-kernel-minimal.md](docs/archive/02-kernel-minimal.md) | 最小内核与每会话 MCP 注入实测 |
| [03-a4-spec.md](docs/archive/03-a4-spec.md) | 未施工的 A4 阶段规格 |
| [04-mcp-isolation.md](docs/archive/04-mcp-isolation.md) | 已废弃的 Hermes profile 隔离方案 |
| [04-oss-alignment.md](docs/archive/04-oss-alignment.md) | 开源对标、harness.json 字段表（§4.2）与 K6 施工规格 |
| [05-k5-contracts.md](docs/archive/05-k5-contracts.md) | K5 契约测试与修复 |

## 许可证

[Apache-2.0](LICENSE)。历史取证材料的来源与脱敏范围见[安全策略](SECURITY.md)。
