---
name: render-lock-stress
description: 门禁出现渲染锁等待超时、或修改 test/helpers/real-render.mjs 的锁/队列/机器级配额逻辑时，用多工作树并发真实 npm test 与锁 trace 验证命名空间隔离、跨工作树配额、FIFO 和残留。
---

# 渲染锁：按工作树隔离 + 多槽 FIFO 信号量 + 机器级配额

## 机制（#143 / #249 / #253 / #318）

- `renderTest` / `acquireRenderLock()` 默认锁目录 = `<tmpdir>/infinite-code-render-<uid>-<key>.lock`，`key` 是 helper 所在仓库/工作树真实路径的 sha256 前 12 位（`renderLockDir()`）。不同工作树各有本地队列，机器级配额耗尽时才需要跨树等待。
- `IC_RENDER_LOCK_KEY=<任意串>` 替换身份：给所有工作树设同一个值，可强行归入同一命名空间（机器资源吃紧时的兜底开关）。
- **可配置多槽并发（#253 起）**：`IC_RENDER_SLOTS`（`1..16`，无效值抛 `RangeError`）控制同一工作树内的最大真渲染并发槽数。未配置时采用保守默认值（`defaultRenderSlots()`）：CI 按 CPU 核数（`<=3` 核 `1` 槽、`>=4` 核 `2` 槽）；本机 `<=2` 核 `1` 槽、`>=3` 核默认 `2` 槽（实测单工作树由 ~527s 降至 ~273s 且 3 工作树并发下 `cleanupSigkills=0`；单工作树独享机器时可显式设 `IC_RENDER_SLOTS=3` 进一步压至 ~219s；设 `IC_RENDER_SLOTS=1` 可随时回退严格单槽互斥）。
  - 槽目录布局：槽 0 为 `<lock>`，槽 `N>=1` 为 `<lock>.slot-N`（各自使用独立非空目录原子 `rename` 抢占与 `<slotDir>-XXXXXX` 暂存目录），整个命名空间共享同一条 `<lock>.queue` FIFO 队列。
  - 严格队首 FIFO：仅最小活跃票据（`position === 0`）可回收过期/死亡槽并抢占编号最低的空闲槽；即便多个槽同时释放，后到者也绝不能插队。取消/超时/进程退出撤票；死 PID 票据、30s 未刷新的票据被任何人回收；自己的票被回收的等待者重新排到队尾。首次取锁与 `run-tests.mjs` 退出时清扫 tmpdir 里已死的命名空间（含 `.lock.slot-N`、暂存目录与 `.slot-N.browser.json`）。
- **机器级配额（#318）**。每个 `renderTest` 先拿本工作树槽位，再进入同一用户共用的 FIFO 队列。配额目录是 `<系统临时根>/infinite-code-render-<uid>-global.lock[.slot-N|.queue]`。macOS 和 Linux 均取系统 `/tmp` 的真实路径，Windows 取 `%LOCALAPPDATA%\Temp`。门禁各自的 `TMPDIR` 只影响工作树锁。所有并发门禁应使用相同的配额根和上限。测试可用 `IC_RENDER_GLOBAL_DIR` 指向预建的私有配额根。
- 默认并发数取核数除以 2、内存 GiB 除以 4 和 4 的最小值，向下取整且至少为 1。10 核 24 GiB 默认 4。可用 `IC_RENDER_GLOBAL_SLOTS=1..16` 覆盖，`off` 或 `0` 关闭全局限制。`acquireRenderLock()` 同样受配额约束。显式传入 `dir` 的私有测试锁需另传 `quota` 才参与。排配额队时每 30 秒续期一次工作树槽位，取到令牌后再刷新一次，确保 150 秒过期时间覆盖用例执行。
- **浏览器进程也占配额**。用例结束会还令牌。空闲的共享宿主保留 `<令牌目录>.host`，直到 Chromium 进程组退出。队首先复用自己的工作树和槽位，再选无宿主的空位。满载时给一个空闲宿主写 `retire` 请求，等宿主自行关停再交接。其他工作树只检查 PID 存活，不通过配额文件里的 PID 杀进程。清扫只回收宿主和浏览器都已退出的标记。独立冷启动优先借空位，容量耗尽时关闭本槽空闲宿主。
- **并发探针**。#249 和 #253 各用一张 FIFO 票在外层预留所需容量，内层使用私有配额根验证浏览器复用和跨树隔离。若外层低于同步屏障要求，先独占外层全部额度，再用夹具显式指定的并发数运行（双实例隔离需要 2，四路环形屏障需要 4）。普通用例始终受外层上限约束。
- 默认等锁 90s（#318 起，原 240s；工作树槽位与配额共用这一份预算，`IC_RENDER_LOCK_WAIT_MS` 覆盖，`npm run test:affected` 未设置时用 300s），Node 用例超时 = 等锁 + body。超时报错首行保持原格式（锁路径、`owner pid-timestamp-id=` / `owners(slots=N)=` / 配额 `owners(tokens=K)=`、`N queued ahead: <票据>`），其后逐行列出：阶段（worktree/quota）与已等时长、每个槽位持有者的 pid/存活/持有时长/工作树/测试文件/用例名/最近步骤、排在前面的每张票据（pid、存活、已排时长、工作树、用例名）、等待者自己的最近步骤；`err.renderLock` 带同样的结构化数据。持有者信息来自持锁标记里的 `holder.json`（取锁时写入，之后每有新步骤 200ms 内刷新），排队者信息来自票据文件内容；步骤环形缓冲在不开 `IC_RENDER_TRACE` 时也记录。
- 一个文件里循环注册的多个 `renderTest`（如 `chief-session-ui` 有 32 个），每个都在上一个结束后重新排到队尾：这是 FIFO 的预期行为，不要为了“热文件连续拿锁”去破坏排队。
- **按槽共享 Chromium（#249 / #253）**：`npm test` 经 `scripts/run-tests.mjs` 为当前工作树锁命名空间设置 `IC_RENDER_SHARED_OWNER_PID`，每个渲染槽独占 1 个无头 Chromium 宿主（槽 0 元数据 `<lock>.browser.json`，槽 `N>=1` 为 `<lock>.slot-N.browser.json`，配置根 `ic-shared-chrome-*` 已登记为 `render-root`）。每条用例通过 CDP `Target.createBrowserContext({ disposeOnDetach: true })` + `Target.createTarget` 获取独立匿名上下文并在结束时销毁；不同槽互不共享浏览器进程，崩溃自愈与孤儿上下文清扫均按槽隔离。单文件直跑 `node --test` 自动退化为进程内按槽共享并在 `after()`/`beforeExit` 清理；需测试浏览器崩溃/信号或自定义启动参数的用例通过 `isolatedBrowser: true`、`extraArgs` 或 `IC_RENDER_ISOLATED_BROWSER=1` 回退冷启。`scripts/run-tests.mjs` 正常/信号退出前并行等待全部槽的宿主与浏览器进程组彻底退出并清扫单例、临时根与残留锁。
- **调试端口由 Chromium 自己绑（#395）**：所有启动都用 `--remote-debugging-port=0`，再从 `<profile>/DevToolsActivePort` 读真实端口（启动前先删旧文件，Chromium 退出时不删它），共享宿主写进 `.browser.json` 的也是这个端口。`launchChromium()` 不接受 `debugPort`，用 `openPage(browser.debugPort)` 打开页面；同一用例里开了两个浏览器时它们共用一个端口，要传对象 `openPage(browser)`。`freePorts()` 返回前已释放端口，只给要求固定端口参数的内核用。被抢端口的 Chromium 不报错，会改听 `[::1]`，查 `127.0.0.1` 的一方只会等到超时。
- **全量的槽位数（#367）**：`npm test` 把渲染测试放进单独一轨，占用 max(默认槽数, 机器配额 − 1) 个槽，10 核机器上是 3 个，给别的门禁留 1 份配额；选测仍用默认槽数。压测要固定槽数时显式设 `IC_RENDER_SLOTS`，它始终优先。

## 验证

```sh
.agents/tools/run-with-temp -- node --test test/render-lock.test.mjs test/k249-shared-chromium.test.mjs test/k253-render-slots.test.mjs
.agents/tools/render-lock-stress 3                                     # 本工作树 + 2 个同提交临时克隆并发真实 npm test，跑完删克隆
.agents/tools/render-lock-trace <log>...                               # 汇总已有的 IC_RENDER_TRACE=lock|1 日志
```

判据：每路 rc=0、`lockTimeouts=0`；`quotaAcrossLogs.maxConcurrency <= quotaAcrossLogs.tokens`（跨工作树同时持令牌数不超配额，工具退出码已包含）；每路 `namespaces` 只有一个且互不相同；`sameSlotOverlaps=0`（同槽严格互斥）；`maxSameNamespaceConcurrency <= slotsObserved`（且多槽下 `>= 2`、`sameNamespaceParallelHoldS > 0`）；`parallel hold seconds` 明显大于 0（跨工作树确实并行渲染）；`cleanupSigkills=0`；`new temp entries` 里 chromium 与 render-lock 为 0。

## 坑

- 证明“按工作树隔离”时必须让全部并发路共用同一个 TMPDIR（宿主机默认 TMPDIR 或外层单次 `run-with-temp`）。给每路分别设独立 `TMPDIR` 会让锁天然分开，什么也证明不了。
- macOS 沙箱里 `getconf DARWIN_USER_TEMP_DIR` 可能返回门禁自己的 `TMPDIR`。跨工作树配额用系统 `/tmp` 加 UID，浏览器单例仍按系统临时目录登记。压测时同机其他卡的门禁也在用同一批令牌，各路等待时长会包含它们；跨日志的 `quotaAcrossLogs` 只统计本次几路。需要可复现的并发证明时用 `test/k253-render-slots.test.mjs` 的 #318 探针（独立 TMPDIR、共同配额根，3 工作树 × 2 槽、配额 3、文件握手门控，每次交接均核对存活浏览器 PID 与进程组）。
- 依赖多个 renderTest 同时持锁的屏障探针（环形等待）必须显式设 `IC_RENDER_GLOBAL_SLOTS` 不小于所需并发，否则低核机器上默认配额会让屏障等到超时。
- 旧代码（#143 之前的工作树）仍用全局 `infinite-code-render-<uid>.lock`，与新命名空间互不可见；新旧混跑时旧工作树之间照样会互相排队。
- trace 行在 TAP 输出里带 `# ` 前缀；`render-lock.test.mjs` 及其子进程只操作私有锁（`ns=render.lock` 或非 `.test.mjs` 进程名），统计渲染用例时要排除。
- macOS 的 Chrome for Testing 临时目录写在 `getconf DARWIN_USER_TEMP_DIR`，不跟 `TMPDIR`；残留只能看前后差集，且同时段其他卡的运行也会产生条目，要结合 `pgrep -f 'node --test'` 判断归属。
- 进程内等待者在用例里一律传 `t.signal`（用例结束时无论成败都会 abort）；否则断言失败后挂着的等待者会在 `t.after` 删目录后继续轮询。
- 改锁逻辑后逐项做单点变异（#318 起加上：配额根改回跟 `TMPDIR`、取令牌不重新盖时间戳、排配额不续期、配额超时不退还工作树槽位、配额不按 FIFO、诊断缺持有者信息、空闲浏览器超额、宿主已死但浏览器存活时误回收）（用 `.agents/tools/mutate` 跑隔离并行红绿验证）：全局命名空间、去掉“只有队首可抢”、取消不撤票、不回收死票/停更票、票被清后不重排、退出不撤票、释放不整理队列、不清扫死命名空间/多槽锁与多槽 `.browser.json`、不刷新心跳、队列目录改回递归 mkdir、多槽退回单槽/忽略 `IC_RENDER_SLOTS`、跨槽共享同一 `metaFile`、`shutdownSharedBrowser` 漏停非 0 槽——每项都应让回归测试变红。变异要在独立 TMPDIR 下跑（统一用 `./.agents/tools/run-with-temp -- …` 或 `.agents/tools/mutate`，禁止裸跑 `TMPDIR=$(mktemp -d)`）。
