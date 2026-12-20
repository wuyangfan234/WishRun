---
name: render-lock-stress
description: 门禁出现渲染锁等待超时、或修改 test/helpers/real-render.mjs 的锁/队列逻辑时，用多工作树并发真实 npm test 与锁 trace 验证命名空间隔离、FIFO 和残留。
---

# 渲染锁：按工作树隔离 + 多槽 FIFO 信号量

## 机制（#143 / #249 / #253）

- `renderTest` / `acquireRenderLock()` 默认锁目录 = `<tmpdir>/infinite-code-render-<uid>-<key>.lock`，`key` 是 helper 所在仓库/工作树真实路径的 sha256 前 12 位（`renderLockDir()`）。不同工作树（并行任务卡的构建、门禁、复审）互不阻塞。
- `IC_RENDER_LOCK_KEY=<任意串>` 替换身份：给所有工作树设同一个值，可强行归入同一命名空间（机器资源吃紧时的兜底开关）。
- **可配置多槽并发（#253 起）**：`IC_RENDER_SLOTS`（`1..16`，无效值抛 `RangeError`）控制同一工作树内的最大真渲染并发槽数。未配置时采用保守默认值（`defaultRenderSlots()`）：CI 按 CPU 核数（`<=3` 核 `1` 槽、`>=4` 核 `2` 槽）；本机 `<=2` 核 `1` 槽、`>=3` 核默认 `2` 槽（实测单工作树由 ~527s 降至 ~273s 且 3 工作树并发下 `cleanupSigkills=0`；单工作树独享机器时可显式设 `IC_RENDER_SLOTS=3` 进一步压至 ~219s；设 `IC_RENDER_SLOTS=1` 可随时回退严格单槽互斥）。
  - 槽目录布局：槽 0 为 `<lock>`，槽 `N>=1` 为 `<lock>.slot-N`（各自使用独立非空目录原子 `rename` 抢占与 `<slotDir>-XXXXXX` 暂存目录），整个命名空间共享同一条 `<lock>.queue` FIFO 队列。
  - 严格队首 FIFO：仅最小活跃票据（`position === 0`）可回收过期/死亡槽并抢占编号最低的空闲槽；即便多个槽同时释放，后到者也绝不能插队。取消/超时/进程退出撤票；死 PID 票据、30s 未刷新的票据被任何人回收；自己的票被回收的等待者重新排到队尾。首次取锁与 `run-tests.mjs` 退出时清扫 tmpdir 里已死的命名空间（含 `.lock.slot-N`、暂存目录与 `.slot-N.browser.json`）。
- 默认等锁 240s（`IC_RENDER_LOCK_WAIT_MS` 覆盖），Node 用例超时 = 等锁 + body。
- 一个文件里循环注册的多个 `renderTest`（如 `chief-session-ui` 有 32 个），每个都在上一个结束后重新排到队尾：这是 FIFO 的预期行为，不要为了“热文件连续拿锁”去破坏排队。
- **按槽共享 Chromium（#249 / #253）**：`npm test` 经 `scripts/run-tests.mjs` 为当前工作树锁命名空间设置 `IC_RENDER_SHARED_OWNER_PID`，每个渲染槽独占 1 个无头 Chromium 宿主（槽 0 元数据 `<lock>.browser.json`，槽 `N>=1` 为 `<lock>.slot-N.browser.json`，配置根 `ic-shared-chrome-*` 已登记为 `render-root`）。每条用例通过 CDP `Target.createBrowserContext({ disposeOnDetach: true })` + `Target.createTarget` 获取独立匿名上下文并在结束时销毁；不同槽互不共享浏览器进程，崩溃自愈与孤儿上下文清扫均按槽隔离。单文件直跑 `node --test` 自动退化为进程内按槽共享并在 `after()`/`beforeExit` 清理；需测试浏览器崩溃/信号或自定义启动参数的用例通过 `isolatedBrowser: true`、`extraArgs` 或 `IC_RENDER_ISOLATED_BROWSER=1` 回退冷启。`scripts/run-tests.mjs` 正常/信号退出前并行等待全部槽的宿主与浏览器进程组彻底退出并清扫单例、临时根与残留锁。

## 验证

```sh
node --test test/render-lock.test.mjs test/k253-render-slots.test.mjs  # 锁/多槽信号量回归（私有锁目录）
.agents/tools/render-lock-stress 3                                     # 本工作树 + 2 个同提交临时克隆并发真实 npm test，跑完删克隆
.agents/tools/render-lock-trace <log>...                               # 汇总已有的 IC_RENDER_TRACE=lock|1 日志
```

判据：每路 rc=0、`lockTimeouts=0`；每路 `namespaces` 只有一个且互不相同；`sameSlotOverlaps=0`（同槽严格互斥）；`maxSameNamespaceConcurrency <= slotsObserved`（且多槽下 `>= 2`、`sameNamespaceParallelHoldS > 0`）；`parallel hold seconds` 明显大于 0（跨工作树确实并行渲染）；`cleanupSigkills=0`；`new temp entries` 里 chromium 与 render-lock 为 0。

## 坑

- 证明“按工作树隔离”时必须让全部并发路共用同一个 TMPDIR（宿主机默认 TMPDIR 或外层单次 `run-with-temp`）。给每路分别设独立 `TMPDIR` 会让锁天然分开，什么也证明不了。
- 旧代码（#143 之前的工作树）仍用全局 `infinite-code-render-<uid>.lock`，与新命名空间互不可见；新旧混跑时旧工作树之间照样会互相排队。
- trace 行在 TAP 输出里带 `# ` 前缀；`render-lock.test.mjs` 及其子进程只操作私有锁（`ns=render.lock` 或非 `.test.mjs` 进程名），统计渲染用例时要排除。
- macOS 的 Chrome for Testing 临时目录写在 `getconf DARWIN_USER_TEMP_DIR`，不跟 `TMPDIR`；残留只能看前后差集，且同时段其他卡的运行也会产生条目，要结合 `pgrep -f 'node --test'` 判断归属。
- 进程内等待者在用例里一律传 `t.signal`（用例结束时无论成败都会 abort）；否则断言失败后挂着的等待者会在 `t.after` 删目录后继续轮询。
- 改锁逻辑后逐项做单点变异（用 `.agents/tools/mutate` 跑隔离并行红绿验证）：全局命名空间、去掉“只有队首可抢”、取消不撤票、不回收死票/停更票、票被清后不重排、退出不撤票、释放不整理队列、不清扫死命名空间/多槽锁与多槽 `.browser.json`、不刷新心跳、队列目录改回递归 mkdir、多槽退回单槽/忽略 `IC_RENDER_SLOTS`、跨槽共享同一 `metaFile`、`shutdownSharedBrowser` 漏停非 0 槽——每项都应让回归测试变红。变异要在独立 TMPDIR 下跑（统一用 `./.agents/tools/run-with-temp -- …` 或 `.agents/tools/mutate`，禁止裸跑 `TMPDIR=$(mktemp -d)`）。
