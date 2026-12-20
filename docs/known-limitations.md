# 已知限制

## Windows 支持不完善（best-effort）

WishRun 保留现有的 Windows 兼容代码，CI 不再验证 Windows。建议使用 WSL 运行 WishRun，或用 Git Bash 执行 Bash 脚本。直接在 Windows 上运行时，请自行验证所用引擎和脚本的兼容性。

## Hermes 跨进程的停止需要人工确认（#130）

Hermes v1.0.4 把回合放在网关里执行，`hermes acp` 进程退出或 WishRun 内核重启后，原回合可能仍在运行或排队。ACP 协议没有「回合已结束」的会话更新，Hermes 的 `session/resume` / `session/load` 回包也不带运行或排队状态，WishRun 因此拿不到可核实的终态或空闲证明。这类停止一直保持「未确认」，不会因等待、重复停止、进程退出或重连成功而自动放行。卡片详情会列出原因与引擎会话 ID，请在 Hermes 侧确认该会话没有运行或排队的回合，再点「确认已停止」。确认只解除 WishRun 的占位，不向引擎发送任何请求，也不关闭或删除该会话。

停止记录在发起停止时就写入数据库。Hermes 回合在 `session/prompt` 发出前还会写入在飞记录，内核被强杀（SIGKILL、崩溃）后重启时，这条记录转为未确认停止，不会自动续跑。本地放弃的回合（如 `/compact` 超时），以及 `hermes acp` 崩溃导致的构建、审查、总管或执行者回合失败，在确认前都不结算，并保留任务、工作树、并发名额和话题队列。话题的「确认已停止」在话题顶部的提示里。以下情况不在这一保证内：

- **停止记录写库失败**：在飞记录写不进库时回合不会发出（fail-closed，有故障注入测试）。停止记录（`pending_acp_stop`）写库失败仍只记入日志：本内核内的停止照常在内存中保持；这条 UPDATE 与在飞记录是同一条语句，失败时原有的在飞记录留在库里，内核被强杀后会按「内核在原回合运行中退出」恢复为未确认。这一点由代码结构推得，没有做停止记录写库失败的故障注入验证。原回合回包后清除记录的写入如果失败，记录会多留一次，重启后需要人工确认一次。
- **断电**：记录的持久性依赖 SQLite 的落盘保证。macOS 上 WishRun 没有开启 `PRAGMA fullfsync`，断电时最近一次提交可能丢失。
- **审查不占构建名额**：这一点与之前相同。审查会话的未确认停止会保留审查 owner、卡片和工作树，但不计入 `maxConcurrentBuilds`。
- **连接检测跨内核偏保守**：Hermes 连接检测的会话只存在于 adapter 内，内核重启后无从判断它是否已结束。因此上一内核留下的检测记录一律要求人工确认，即使原回合其实已经结束，或者内核恰好在登记之后、`session/prompt` 写出之前被强杀（这时引擎侧查不到该回合，核对后确认即可）。提示里的引擎会话 ID 是发 prompt 之前登记的；会话若在登记之后被重开，检测不会发送，见 ARCHITECTURE。记忆整理用的是运行时会话，不受此限。

### 回滚注意

回滚到不含 #130 的版本不能直接 revert。旧代码不认识 `sessions.inflight_acp_prompt` 和编排库的 `kv_state.maintenance_turns`，还会把 `session/resume` 成功当作已停止的证据：旧 adapter 一次 resume 成功（verified）就会清掉新库里留下的 `pending_acp_stop`，旧编排层随即续跑、重派或另开会话。旧代码还把任何带数值错误码的回包、缺 `stopReason` 的成功回包都当作原回合已结束。因此 adapter、运行时（`session-runtime`）和编排层只能整组回滚到同一版本，不能只回其中一部分；回滚也沿用 fail-closed：下面的核对没有清空就不回滚，宁可推迟。回滚前请先处理全部未确认停止：在引擎侧核实后，在卡片、话题、记忆页和设置页逐一点「确认已停止」，直到这些提示都消失；再核对运行库 `kernel.sqlite` 中 `SELECT id FROM sessions WHERE pending_acp_stop IS NOT NULL OR inflight_acp_prompt IS NOT NULL` 没有结果，话题库 `infinite-code.sqlite` 的 `kv_state` 里没有 `maintenance_turns`。

## 会话结算的四项已知限制

#57 的四轮审查已验证成功、失败、中断和停止的正常路径。以下四项问题仅在运行库（`kernel.sqlite`）与话题库（`infinite-code.sqlite`）结算不同步的极端时序下观察到，包括话题库或运行库遇到写锁、跨库写入期间重启、停止回执迟到或丢失。#57 已停止，未合入 `main`。下文的「当前行为」仅指 #57 分支 `e1e1c38` 的审查结果（知识库内审查文档），不代表主线已复现或已修复。

四项限制的共同根因是两库没有跨库事务。OPT-5 已分两片落地双库 Outbox：

- **OPT-5 切片 1（#254，话题回合与停止暂停意图）**：在 `kernel.sqlite` 新增 `settlement_outbox`（与 `runs` 终态、助手回复和 `stop_intent` 单事务原子落盘），在 `infinite-code.sqlite` 新增 `applied_settlements` 按 `run_id` 幂等消费，并在启动对账时先重放未消费 outbox、以 `runs.session_id` 核对归属且读取终态以运行库为准。下方四项在话题回合路径上已闭环并配有故障注入与单点变异回归。
- **OPT-5 切片 2（#256，任务卡构建 / 独立审查 / 合入终态与重启对账）**：将同一套 `settlement_outbox` + `applied_settlements`（按 `run_id` 幂等）扩展到任务卡生命周期终态：
  - 构建（`build`）与独立审查（`review`）的助手回复、工具计数、`runs` 终态与 `settlement_outbox` 在 `kernel.sqlite` 单事务内原子落盘（写锁时整体回滚并入缓冲，未落盘前编排层绝不提前消费）；合入与非 Git 验收收口在 Git 合入 / 收口完成或合入失败后经 `commitExternalOutbox` 单事务写入 `settlement_outbox`（Git 合入成功按 `merge:<todoId>:<mergeCommitSha>` 稳定键去重）。
  - 编排层在 `infinite-code.sqlite` 单事务（`withTransaction` / 嵌套保存点）内原子写入卡片状态、回复聊天记录、门禁/审查结论、交付/摘要卡、完工流水待同步记录与 `applied_settlements`，再回标 `applied_at`；保留 `reviewSha` 绑定与脏工作树失效校验、`enqueueRepoAutoMerge` 同仓串行合入锁及 `#130` 未确认停止的 fail-closed 占位；启动对账先检核并重放未消费任务卡 outbox（核对 `runs.session_id` / `todo_id` 归属并兼容旧库无 outbox 已完成运行恢复），再处理真正被中断的孤儿运行，避免重启/强杀/写锁下丢失终态或重复派发/重复合入/重复收取审查结论。
- **当前明确保留的边界（未覆盖项）**：
  - **Git 合入与写 outbox 之间强杀**：Git 仓库变更与 `kernel.sqlite` 无法组成单个 ACID 事务；若进程恰好在 `git merge` 已推进基准分支之后、`commitExternalOutbox` 写入 `kernel.sqlite` 之前被强杀，库内尚无 `merge_completed` outbox，重启对账将按 `#52` 将该卡退回 `failed` 并提示合入前核对基准分支。
  - **断电**：与 `#130` 一节相同，macOS 上 SQLite 未开启 `PRAGMA fullfsync`，系统断电时最近一次提交仍可能丢失。
  - **范围与验证边界**：方案卡一键批判（`activePlanCritiques`）未纳入任务卡主流程 outbox；故障注入与 `SIGKILL` 验证基于可编程适配器、真实 SQLite 写锁、真实 Git 仓库与真实子进程强杀，未在真实在线云端引擎的取消/锁竞争下实测。

### 1. 停止回执晚于终态，新消息绕过暂停

- **现象**　用户没有点击「继续发送」，停止期间发来的人工消息仍被执行。
- **触发条件**　看门狗已完成终态结算，引擎尚未返回取消回执，此时用户发送一条新消息。
- **当前行为**　停止回执返回时仍只执行了 1 轮，回执显示 `queuePaused=false`、`remainingQueueCount=0`，实际队列有 1 条消息。回执返回后，用户未点击「继续发送」，又发送了一条新消息。新增消息与原排队消息先后执行，累计轮次从 1 增至 3。
- **影响**　这段时间内入队的人工消息可能在用户确认前执行。
- **根因**　运行终态与队列暂停分开提交，生成回执时沿用了新消息入队前的队列快照。
- **后续方向**　通过 outbox 应用停止意图，在会话锁内重读队列，用同一话题库事务清理新增自动提醒、暂停剩余人工消息，再生成回执。

### 2. 取消已生效，回执异常却清除了暂停意图

- **现象**　当前轮次已经停止，待发人工消息却没有暂停。
- **触发条件**　两个独立实验均可复现。一次只锁话题库的 `topics`，另一次只锁运行库的 `runs`。两次实验中，适配器都先结束当前请求，再抛出取消异常。
- **当前行为**　运行库记录 `runs.status=stopped`，人工消息仍在话题队列中，`queue_paused=false`。
- **影响**　停止前已排队的人工消息可能在下次出队时自动发出，无需用户确认。
- **根因**　两库尚未完成结算时，#57 的 `stopTopicOnce()` 异常分支调用 `clearStopIntent()`，提前清除了暂停意图。
- **后续方向**　区分引擎明确拒绝取消与回执异常。若已见停止终态或仍有待结算记录，保留 outbox 中的停止意图，直到话题库成功提交暂停状态。

### 3. 重启时判错归属，同一 runId 发出两次终态

- **现象**　两个话题针对同一 `runId` 收到互相矛盾的终态。
- **触发条件**　故障诊断尚未结束时重启，另一会话的置顶话题也引用了该轮次。
- **当前行为**　第一次启动向错误的置顶话题发出 `stopped`，第二次启动向原话题发出 `failed`，两次 `runId` 相同。
- **影响**　跨会话重复引用破坏了每轮只发一次终态的约束。同一会话内的重复引用还可能导致暂停标记丢失。
- **根因**　重启时两库的归属信息不一致，恢复逻辑按话题顺序选取所有者，未先核对运行库的 `runs.session_id`。
- **后续方向**　重放 outbox 时用 `runs.session_id`、诊断标记和停止标记核对归属。冲突时保留待处理记录，确认归属后按 `runId` 幂等结算。

### 4. 已成功提交的回复被改判或丢失

- **现象**　运行库已提交回复并记录 `completed`，话题中却看不到回复，终态也发生变化。
- **触发条件与当前行为**

  | 触发条件 | 话题侧结果 |
  | --- | --- |
  | 已有模型冷却记录，运行成功时话题库被写锁阻塞 | `completed` → `failed`，回复未写入话题 |
  | 回复已写入运行库，话题库等待重试时内核重启 | `completed` → `stopped`，回复未恢复到话题 |

- **影响**　用户在话题历史中看不到已提交的回复，可能把成功的轮次当作失败或中断。
- **根因**　回复与话题状态分属两个事务，话题写入失败或重启恢复时没有沿用运行库已提交的成功结果。
- **后续方向**　将回复和成功结果一起写入运行库，按 outbox 记录幂等补写话题。补写失败只标记待同步，读取时保留 `completed`。

### 核对入口

- [话题与任务卡编排](../src/core/orchestrator.mjs) 的 `stopTopicRun()`、`finalizeTopicStopLocked()`、`consumeTopicSettlementSync()`、`flushPendingTopicOutbox()`、`drainTopicQueue()`、`consumeBuildSettlement()`、`consumeReviewSettlement()`、`consumeMergeSettlementSync()`、`flushPendingTodoOutbox()`、`flushPendingOutbox()`、`getTodoRunStatus()` 处理话题与任务卡终态消费与防重复派发，`handleRuntimeEvent()`、`replayPendingTopicOutboxAtBoot()`、`replayPendingTodoOutboxAtBootSync()`、`replayPendingTodoOutboxAtBootAsync()`、`reconcileInterruptedRunsAtBoot()`、`reconcileInterruptedTopicsAtBoot()` 处理终态与重启对账。
- [会话运行时](../src/session-runtime.mjs) 的 `execute()`（`commitTerminalInKernelTx`）、`commitExternalOutbox()`、`stop()`、`recordStopIntent()`、`listPendingOutbox()`、`markOutboxApplied()`、`getAuthoritativeRunState()`、`getLatestRunForSession()` 处理运行库单事务落盘、取消与权威读取。核对 #57 的实现时，另见该提交的 `commitTerminal()` 和编排器的 `commitTopicSettlement()`。
- [错误码登记表](errors.md#一内核错误码登记表)中的 `STATE_NOT_PERSISTED` 条目仅见于 #57，未随该分支合入主线。在保留该提交的仓库中运行 `git show e1e1c38:docs/errors.md | grep STATE_NOT_PERSISTED` 可查阅原条目。
