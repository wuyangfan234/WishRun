---
name: hygiene-sweep
description: 新增会产生临时目录、浏览器 profile、日志或备份的代码路径，或修改卡片终态清理与启动/每日卫生清扫时，按归属登记、fail-closed 规则、只读评估、隔离复刻与变异表验证。
---

# 卫生清扫（#150）

规则与盘点见 `docs/hygiene.md`。实现：`src/core/hygiene.mjs`、`src/shared/safe-remove.mjs`、`src/shared/temp-registry.mjs`、`src/core/log-retention.mjs`。

## 新代码要产生临时目录时

1. 放在系统临时目录的直属子项，用 Node `mkdtemp` 加 `ic-` / `infinite-code-` / `wishrun-` 前缀（后缀正好 6 位），并且必须登记（见下面 2–4）。只有登记记录能证明所有权：未登记的目录不论名字多像本仓的、放了多久，都只进报告（`unconfirmed-name`），永远不会被自动删除。名字只用于报告分类，登记项的名称校验也只是附加条件。
2. 测试里（含 `test/helpers/*`、`test/contracts/*`、fixture）一律用 `test/helpers/temp-dir.mjs`：`tempDir(t, prefix)`（随 `t.after` 删除）或 `makeTempRoot(prefix)` / `removeTempRoot(root)`，不要直接 `mkdtempSync(join(tmpdir(), …))`。wiring 用例扫描 `test/**`，系统临时目录上的直接 `mkdtemp` 只允许 `TEST_TEMP_EXCLUDED` 里写明理由的文件；`makeTempRoot` 对非本仓形状的前缀直接抛错，需要路径里带空格之类的特殊名字时，放在登记根下面一层。两者都已登记（持有者为本进程，另记本工作树），进程正常结束时注销已删除的根。渲染用例把根交给 `startKernel` / `launchChromium` 就会自动登记为 `render-root`，并把启动的内核和浏览器（整个进程组）追加为持有者。
3. 脚本和 CLI 工具用 `makeRegisteredTemp(prefix, { worktree, todoId })`（`src/shared/temp-registry.mjs`，kind `script-temp`，持有者为脚本进程，会校验 owned 前缀）代替 `mkdtempSync`；`--keep` 之类有意保留的目录要 `unregisterTemp(path)`，否则脚本退出 10 分钟后就会被回收；注销后它只进报告，需人工删除。交给 `startKernel` / `launchChromium` 的根已由它们登记。`test/k150-hygiene.test.mjs` 的 wiring 用例会扫 `scripts/*.mjs` 与 `.agents/tools/*`，新增未登记的系统临时目录会让它变红。Shell `mktemp`、Python `tempfile` 无法登记，要写进 `docs/hygiene.md` 盘点表并给出手工建议。
4. 门禁与手工隔离测试（#233）：`src/core/gate-runner.mjs` 为每次门禁自动在系统临时目录创建带卡号前缀的受管临时根（`buildCardTempPrefix` → `ic-k<N>-gate-*` / `ic-<todoId>-gate-*` / `ic-gate-*`），设为子进程 `TMPDIR`（Windows 同步设 `TEMP`/`TMP`），以 `kind: test-temp` 登记门禁子进程组、工作树与 `todoId`，在正常/失败/超时/中止退出时经 `releaseGateTemp` 删除并仅在确认 `ENOENT` 后注销（删除失败保留登记并记 `tempCleanup`）。**严禁**主程或脚本裸跑 `TMPDIR=$(mktemp -d) npm test`（会在系统临时区留下无归属 `tmp.*`）；需要独立 `TMPDIR` 跑测试/变异/命令时统一用 `./.agents/tools/run-with-temp -- <cmd>`（或 `node scripts/run-with-temp.mjs -- <cmd>`），自动推导卡号、使用 `ic-k<N>-test-*` + `script-temp` 登记（含子进程组持有者）并退出自删。
5. 其他生产者创建后立刻 `registerTemp({ path, kind, holders: [{ pid, group }], worktree, todoId })`（只有一个持有者时也可写 `pid` / `group`），用完删除后 `unregisterTemp(path)`。`kind` 只能是 `test-temp`、`render-root`、`chrome-singleton`、`gate-shim`、`script-temp`。凡是会用到该目录的进程都要登记为持有者：用 `detached` 启动的子进程记 `group: true`（整个进程组）。启动子进程后立刻再调一次 `registerTemp` 追加它，同一路径再次登记只追加、不覆盖。`worktree` 填所在仓库或工作树，卡片终态和活跃卡保护都靠它归属。
6. 长期复用的缓存（如 `ic-npx-cache-*`）不要用 mkdtemp 形状，并加进 `EXCLUDED_TEMP_NAME`。
7. 渲染锁命名空间归 `sweepRenderLocks`（#143），卫生清扫不碰，别为它改 `EXCLUDED_TEMP_NAME`。

## 改清扫或终态清理时

- `safeRemove(target, { root, protect, expect })`（`src/shared/safe-remove.mjs`）是通用的安全删除原语：临时目录、登记文件、备份、空工作树目录都走它。例外只有两条专用路径，见下面「删除原语的边界」。归属不明的只进报告。
- 判不准就跳过：锁读不了或解析失败、目录枚举失败、扫描超过上限（`MTIME_SCAN_CAP` / `LOCK_SCAN_CAP`）、登记目录不安全、登记路径 `lstat` 报 `ENOENT` 以外的错误（`stat-failed`），都按「不能删」处理并写进 `skipped` 原因。不要把 `catch {}` 当成「没有锁」或「已消失」。
- 字段不全就是非法：登记记录的 `createdAt` 必须是有限正数，持有者必须合法（`holders` 或旧格式正整数 `pid`），读取和合并共用 `livenessProblem`。`kernel.lock` 解析后也要有正整数 `pid`，`{}` / `null` / 字符串都按 `lock-unreadable`。缺字段时一律当作「不知道」，不能当作「很久以前」或「没人在用」。
- 孤儿工作树的 `git status` 要带 `--ignored=matching`：被忽略的笔记、配置、构建产物同样无法从 Git 恢复，有就跳过（`ignored`）。只有指向所属仓库的 bootstrap 依赖链接（`isBootstrapSymlinkEntry`）不算，删工作树时只解除链接。
- 删除和注销要分开判断：只有确认路径已不存在（`lstat` 报 `ENOENT`）才 `unregisterTemp`，删除失败保留登记、把失败记下来（门禁 shim 记在结果的 `shimCleanup`）。先注销再删、或不管成败都注销，删除失败时残留就再也没人回收。
- 每日维护这类节流任务遇到「另一轮正在跑」时不能记成完成，否则会被节流整整一个周期；`tickMaintenance` 遇到清扫 `in-flight` 直接返回、不写完成时间。
- 登记文件删除结果要核对：`dropEntry` 失败记 `entry-remove-failed`，`registry.dropped` 只计确认删掉的；dry-run 的计划数在 `registry.wouldDrop`。
- 存活判断看登记项的全部持有者（`entryHolders` + `holderAlive`），不要只看 `entry.pid`。测试进程被 SIGKILL 后浏览器仍会运行（它是 `detached` 的独立进程组）；回归要真杀父进程、留着浏览器，再跑卡片清理和超龄清扫，不能先杀浏览器。
- 外来或非法的登记记录只报告，不删记录本身，它点名的目标记为 `unconfirmed-claim`。
- 不要恢复或新增「按名字 + 年龄」的兜底删除，也不要指望只加一个 `.git` 检查来补：非 Git 的用户目录照样会被误删。历史残留要回收只能靠人工（`hygiene-report --names` 列出后逐个确认）。变异 M65 守着这一条。
- 比较路径前，两边都要规范化成真实路径（`canonicalPath`）：清扫列举的是真实根加名称，记录里可能写的是软链别名，或者 macOS 上未解析的 `/var/folders/…`（真实路径是 `/private/var/…`）。只用 `resolve()` 规范化的一边永远对不上，保护会悄悄失效。用例要同时覆盖软链别名和 `os.tmpdir()` 原样两种写法。
- 新增卡片终态路径时在状态写库后调用 `hygieneService.scheduleCard(<写库前的 todo>, '<原因>')`，并在 `docs/hygiene.md` 第 2 节表格补一行。新增清扫入口要把 `getActivity()` 的活跃卡 ID 和工作树传给 `sweepTemp`。
- 当前日志 `.jsonl` 不按年龄删；要收敛体积，就靠轮转（改名为 `.1`）再删副本。日志一轮的计划一律调用 `logHygiene`（先轮转，再按轮转后的状态算上限），内核清扫和 `scripts/hygiene-report.mjs` 共用这一个入口，不要分开调用 `rotateLogFiles` 和 `capLogFiles`，否则 dry-run 报告会和实际执行不一致。
- 删除原语的边界：临时目录、登记文件、备份、空工作树目录走 `safeRemove`；日志只对日志目录里的普通 `*.jsonl` / `*.jsonl.1` 做 rename/unlink；孤儿工作树走 `removeWorktree`（带 `allowedRoot`）。文档里别写「所有删除都经 safeRemove」或「唯一的删除原语」。
- `firstSeen` 已改为稳定符号锚点（`文件#符号`），在 `src/core/orchestrator.mjs` 内增删行不再需要重算；仅改动错误码字面量或其所在符号名时运行 `node scripts/errors-registry.mjs --sync` 与 `node --test test/errors-registry.test.mjs`。

## 验证

1. `node --test test/k150-hygiene.test.mjs`（约 5 秒）。
2. 只读评估本机：`node scripts/hygiene-report.mjs`（加 `--names` 看名称，`--json` 出机器格式；`--log-rotate-bytes=`、`--log-cap-bytes=`、`--temp-roots=` 用于假设推演或隔离夹具）。它不删除、不碰登记表、不打开内核数据库。
3. 隔离复刻前后对比：`node evidence/k150-hygiene/replica.mjs`，检查 `check.dryRunChangedNothing=true`，`freedByWalk` 与 `freedReported` 只差被丢弃的登记文件字节数。
4. 变异表 `evidence/k150-hygiene/mutations.json`：新增护栏时加一项（锚点、替换、`expectRed` 写会变红的用例标题片段），然后 `node evidence/k150-hygiene/mutate.mjs --lint`（全表 0 STALE），`--run <ID,…>` 只跑本轮新增或改动的项。运行器逐项改坏、跑测试、按哈希核对还原，要求 `expectRed` 里的用例全部变红。

## 坑

- `node --test` 输出到管道时默认是 spec 格式，按 `^not ok` 统计要加 `--test-reporter=tap`，否则会把全红误判为全绿。
- 往目录里新建文件会刷新目录自己的 mtime；验证「子项新、目录旧」要改写已有文件的内容。
- 给软链设旧时间要用 `lutimesSync`：`utimesSync` 会跟随链接，改的是目标，而清扫用 `lstat` 读的是链接自身的 mtime（测试里的 `age()` 已经用 `lutimesSync`）。
- 外部根的清扫范围由 `hygieneLayout` 决定：测试、脚本、`--rpc`、`--no-engine` 都不清扫外部根；系统临时目录只在默认数据目录或 `INFINITE_CODE_HYGIENE_SYSTEM_TEMP=1` 时清扫。测试要显式传 `hygiene: { tempRoots: [...] }`。
- 内核门禁在常驻内核的 launchd 环境里跑 `npm test`，会继承 `INFINITE_CODE_DATA_DIR`（生产数据目录）和端口变量。测试里起 `main.mjs` 子进程，必须先剔除继承的 `INFINITE_CODE_*` 并显式传 `--data-dir`；只覆盖 `INFINITE_CODE_HOME` 不够，优先级是 `--data-dir` > `INFINITE_CODE_DATA_DIR` > `<HOME>/data`。漏了就会在门禁里撞上生产内核的 `kernel.lock`（exit 2），交互终端里却是绿的。复现：`INFINITE_CODE_DATA_DIR=<临时目录，kernel.lock 写 {"pid":1}>` 再跑该测试文件。
- 起子进程跑测试助手时去掉 `NODE_TEST_CONTEXT`，并用 `TMPDIR` 把它的临时根指到隔离目录。
- 测试里起的 `detached` 子进程（真/假浏览器）不会随测试进程退出：拿到 pid 后立刻 `t.after(() => process.kill(-pid, 'SIGKILL'))`，不要只在用例末尾杀。否则断言失败（尤其跑变异时）会留下孤儿进程。跑完变异后用 `ps -Ao pid,ppid,command` 查一遍 `fake-*` 残留。
- 变异会在真实系统临时目录留下东西：M46 让「退出时注销」失效，跑一次就留下几十条指向已删目录的登记；断言「助手应拒绝」的用例在变异下会真的建目录。会触发真实创建的断言一律给 `{ base: <mkRoot 隔离根> }`。跑完变异后用 `cleanupCardTemp({ roots: systemTempRoots(), worktree: <本工作树> })` 先 dry-run、再实删，只清本工作树的登记，并核对 `left for this worktree 0`。
- 有些护栏是纵深防御：比如去掉登记目录的软链检查，真实路径比对仍会拦住，单项变异不会变红。变异要改掉整个判定（见 M24），不要只拿掉其中一层就判「测试没咬住」。
