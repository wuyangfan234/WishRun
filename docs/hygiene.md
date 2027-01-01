# 软件工程卫生（#150）

WishRun 运行和开发时会留下可再生产物：卡片工作树、测试与渲染的临时目录、浏览器单例目录、内核日志和备份。#150 把它们放进同一个生命周期：卡片进入终态时清理该卡的瞬时产物，内核启动后和每日维护时统一清扫，并输出统计。规则只删能确认归属的生成物，确认不了的只计数和给出手工建议。

实现：`src/core/hygiene.mjs`（清扫）、`src/shared/safe-remove.mjs`（通用的安全删除原语，内核与测试助手共用；日志与孤儿工作树是两条专用删除路径，约束见第 4 节）、`src/shared/temp-registry.mjs`（临时目录登记表）、`src/core/log-retention.mjs`（日志轮转与硬上限），接入点在 `src/core/orchestrator.mjs` 和 `main.mjs`。测试：`test/k150-hygiene.test.mjs`；变异表：`evidence/k150-hygiene/mutations.json`（`node evidence/k150-hygiene/mutate.mjs --lint` / `--run <ID,…|roundN|all>`）。

## 1. 盘点

下表按代码实际路径逐项列出。「归属」一栏决定能否自动删除：WishRun 自有根、内容可校验或已登记的产物才进入自动清理。

| 产物 | 生产者 | 位置 | 原有清理 | 归属依据 | #150 策略 |
| --- | --- | --- | --- | --- | --- |
| 卡片工作树与分支 | `startBuild` → `ensureWorktree` | `<dataDir>/worktrees/<项目>-<卡号>-<id>` | 合入成功且工作树干净时删除工作树和已合入分支；丢弃、删卡、删项目时删除工作树，分支只删已合入的 | 内核自有根 | 原逻辑不变。根下没有任何卡引用的目录按孤儿处理，见第 3 节 |
| 门禁 node shim | `src/core/gate-runner.mjs`（`ic-gate-node-*`） | 系统临时目录 | 门禁结束时删除，确认目录已不存在才注销登记；删除失败时登记保留，失败记在门禁结果的 `shimCleanup`；内核在门禁中途被杀会残留 | 登记表（`kind: gate-shim`，持有者为门禁子进程的整个进程组，另记工作树与 `todoId`） | 持有者全部退出 10 分钟后回收；卡片终态时立即回收 |
| 门禁临时目录（`TMPDIR`） | `src/core/gate-runner.mjs`（`ic-k<N>-gate-*` / `ic-<todoId>-gate-*` / `ic-gate-*`） | 系统临时目录 | 每轮门禁创建并作为子进程 `TMPDIR`（Windows 同步设 `TEMP`/`TMP`），正常结束、失败、超时或中止时删除，确认 `lstat` 报 `ENOENT` 才注销登记；删除失败时登记保留，失败记在门禁结果的 `tempCleanup`；内核中途被 SIGKILL 会残留 | 登记表（`kind: test-temp`，持有者为门禁子进程的整个进程组，另记工作树与 `todoId`） | 持有者全部退出 10 分钟后回收；卡片终态时立即回收 |
| 测试临时根 | `test/**`（用例、`test/helpers/*`、`test/contracts/*`）在系统临时目录建的根（`ic-*`、`infinite-code-*`、`wishrun-*`） | 系统临时目录 | 用例 `t.after` / `finally` 删除；超时、SIGKILL 会残留 | 一律经 `test/helpers/temp-dir.mjs` 的 `makeTempRoot` / `tempDir` 创建并登记（持有者为测试进程，另记工作树），进程正常结束时注销已删除的根；`makeTempRoot` 拒绝非本仓形状的前缀。`k150-hygiene` 的 wiring 用例扫描 `test/**` 下所有 `.mjs` / `.cjs` / `.js`，在系统临时目录直接 `mkdtemp` 的只允许两处显式排除：`test/helpers/evidence-out.mjs`（取证输出，跑完供人查看，有意保留）、`test/helpers/k150-producer.mjs`（模拟把根交给 `launchChromium` 登记的脚本）。未登记的残留无法确认归属 | 登记的在持有者全部退出后回收；未登记的只报告（`unconfirmed-name`），不论名字和年龄都不删 |
| ACP 测试目录 | `test/harness-acp.test.mjs`（`infinite-code-acp-*`） | 系统临时目录 | 用例删除；中断残留 | 经 `makeTempRoot` 登记 | 同上 |
| 渲染测试根 | 渲染用例自建的 `mkdtemp` 根，交给 `startKernel` / `launchChromium`；共享 Chromium 宿主创建的 `ic-shared-chrome-*` | 系统临时目录 | 用例 / 共享宿主退出或收到终止信号时删除；超时、SIGKILL 会残留 | 两个助手把「允许的系统临时根的直属子项、且名称符合 mkdtemp 形状」的祖先登记为 `render-root`（共享浏览器根由 `makeRegisteredTemp('ic-shared-chrome-', { kind: 'render-root' })` 创建并追加浏览器进程组）。持有者是测试进程或宿主进程，加上助手在这个根上启动的每个进程：内核，以及浏览器（POSIX 上记整个进程组）。启动后立即追加，不覆盖已有持有者。每个 `renderTest` 结束、共享宿主关闭和进程退出时注销已删除的根 | 同上；测试/宿主进程被杀而浏览器还在运行时，根保留到浏览器退出 |
| Chromium 单例目录 | Chromium 自建（`com.google.chrome.for.testing.*`、`org.chromium.Chromium.*`），profile 里的 `SingletonSocket` 软链指向它 | 系统临时目录（macOS 为 `DARWIN_USER_TEMP_DIR`，不跟 `$TMPDIR`） | 浏览器正常退出时自删；被杀时残留 | 只有经 profile 软链定位、且是允许的系统临时根直属子项的才算本仓浏览器；软链指向别处的只记录不碰 | `launchChromium` 登记，持有者为浏览器的进程组；`stop()` 确认浏览器退出后经 `safeRemove` 删除，确认删掉（或已不在）才注销，删除失败保留登记并记在进程上。未登记的（历史残留、其他程序的浏览器）只计数 |
| 渲染 profile | 渲染用例 | 各用例临时根下 | 随临时根删除 | 同测试临时根 | 同测试临时根 |
| Node 脚本临时根 | `scripts/replay-map-update.mjs`（`ic-replay-map-update-*`）、`smoke-card.mjs`（`infinite-code-card-*`、`infinite-code-card-ws-*`）、`smoke-engine.mjs`（`infinite-code-smoke-*`、`infinite-code-ws-*`）、`probe-g13-hermes.mjs`（`infinite-code-g13-*`）、`smoke-harness.mjs`（`ic-harness-*`）；只在本机、不进公开树的官网工具也按同样方式登记 | 系统临时目录 | 脚本 `finally` 删除；`--keep` 时有意保留；SIGKILL 残留 | `makeRegisteredTemp` 登记（`script-temp`，持有者为脚本进程，另记仓库）；`--keep` 时注销 | 持有者退出 10 分钟后回收；`--keep` 保留的不再登记，只报告，需人工删除 |
| 受管临时测试目录助手 | `scripts/run-with-temp.mjs` / `.agents/tools/run-with-temp`（`ic-k<N>-test-*` / `ic-<todoId>-test-*` / `ic-test-*`） | 系统临时目录 | 子命令正常退出、失败或收到 `SIGINT`/`SIGTERM`/`SIGHUP` 时删除并注销；`--keep` 时注销并保留；包装进程被 SIGKILL 时残留 | `makeRegisteredTemp`（`script-temp`）+ 追加子进程组持有者，另记工作树与 `todoId`；卡号自动从 `--card`、环境变量、工作树名或分支推导 | 持有者全部退出 10 分钟后回收；卡片终态时立即回收；`--keep` 保留的注销后只报告 |
| 通用变异验证副本根 | `scripts/mutate-runner.mjs` / `.agents/tools/mutate`（`ic-k<N>-mutate-*` / `ic-<todoId>-mutate-*` / `ic-mutate-*`） | 系统临时目录 | 正常结束、失败、超时或收到 `SIGINT`/`SIGTERM`/`SIGHUP` 时先杀子进程组，再删除并仅确认 `ENOENT` 后注销；`--keep` 时注销并保留；进程被 SIGKILL 时残留 | `makeRegisteredTemp`（`script-temp`）+ 追加子进程组持有者，另记工作树与 `todoId`；隔离副本与各区间 `TMPDIR` 全部位于该根内 | 持有者全部退出 10 分钟后回收；卡片终态时立即回收；`--keep` 保留的注销后只报告 |
| Node 脚本渲染根 | `scripts/readme-shots.mjs`（`ic-readme-*`）、`verify-notifications.mjs`（`ic-push-ui-*`），以及只在本机的官网工具的截图根 | 系统临时目录 | 脚本 `finally` 删除；SIGKILL 残留 | 交给 `startKernel` / `launchChromium`，与渲染测试根一样登记为 `render-root` | 同渲染测试根 |
| Shell 脚本临时目录 | `scripts/evidence.sh`（`ic-evidence.XXXX`，删除中间文件、目录本身作为输出保留）、`scripts/verify-public-tree.sh`（`ic-public-tree.XXXXXX`，结束时删除，`--keep` 保留）、`.agents/tools/render-lock-stress`（`render-lock-stress.XXXXXX` 输出目录保留；`render-lock-clones.XXXXXX` 由 EXIT trap 删除） | 系统临时目录 | 见左；SIGKILL 时 trap 不执行，会残留 | `mktemp` 形状，与手工 scratch 无法区分，无法登记 | 只报告：`ic-*` 前缀的计入手工 scratch，`render-lock-*` 不计入；见第 6 节 |
| Python 截图临时目录 | `scripts/a3-screenshot.py`（Python `tempfile.mkdtemp`：`infinite-code-a3-*` 内核数据根，`finally` 删除；`infinite-code-ui-*` 截图输出，保留） | 系统临时目录 | 见左；SIGKILL 时 `infinite-code-a3-*` 残留 | 后缀是 8 位 Python 随机串，不符合 Node 6 位规则，也未登记 | 暂不自动回收，计入手工 scratch；见第 6 节 |
| 渲染锁命名空间 | `test/helpers/real-render.mjs`（#143 / #249 / #253 / #318） | `infinite-code-render-<uid>-<哈希>.lock`、`.lock.slot-N`、`.lock.queue`、`.lock[.slot-N]-XXXXXX`、`.lock[.slot-N].browser.json`（及写入中的 `.tmp` / `.init`）；机器级配额 `infinite-code-render-<uid>-global.lock`、`.slot-N`、`.queue` 与暂存目录，按用户 ID 隔离（macOS 和 Linux 使用系统 `/tmp`，不跟门禁 `TMPDIR`），持锁标记内带 `holder.json`。每个存活的 Chromium 在对应全局槽旁保留 `.host` 标记，接到 `retire` 后由宿主自清，宿主与浏览器进程组都已退出才回收残留 | `sweepRenderLocks` / `shutdownSharedBrowser` | — | 卫生清扫一律不碰，#143/#249/#253/#318 语义不变 |
| npx 缓存 | `src/harness/acp/adapter.mjs`（`ic-npx-cache-<引擎>`） | 系统临时目录 | 无（跨启动复用） | — | 排除，不清理 |
| 内核 JSONL 日志 | `main.mjs` 的 frame log、`mcp-calls.jsonl`、`runtime-faults.jsonl` | `<KERNEL_HOME>/logs` | 每日超过 50 MB 轮转为 `.1`，`.1` 超过保留天数删除 | 内核自有根 | 当前 `.jsonl` 不按年龄删。JSONL 家族硬上限 256 MB：先从最旧的 `.1` 删起，仍超限就把当前文件从大到小轮转并删掉轮转出的副本，直到收敛 |
| launchd 日志、部署脚本 | launchd、人工 | `<KERNEL_HOME>/logs/*.log` 等 | 无 | 外部持有 | 只计入容量视图，不改名不删除 |
| 裁剪备份 | `trim-storage`（`trim-<时间戳>.jsonl`） | `<dataDir>/backups` | 无 | 内核自有根 + 文件名 | 备份保留策略 |
| SQLite 快照 | 迁移和部署前的人工 `.backup`、快照目录 | `<KERNEL_HOME>/backups` | 无 | 内核备份目录 + 文件头 `SQLite format 3` | 备份保留策略；`-wal`、`-shm`、`-journal` 与主文件同组处理 |
| 双库备份组（#355 / #614） | `src/core/backup.mjs`（每日定时器、`scripts/backup-now.mjs`、部署前备份、原地恢复前备份） | `<KERNEL_HOME>/backups/db-sets/<类别>-<UTC 时间>-<随机>`；数据目录不属于该 home 时在 `<数据目录>/backups/db-sets` | 新备份组落盘压缩（默认内置 `zstd`，Node 22.13–22.14 回退 `gzip`，`manifest.json` 为 format 2，恢复与校验透明解压；旧 format 1 未压缩组兼容列出、恢复与清理）。`daily`、`deploy`、`manual` 三池合并为共享配额（默认 5 组，可经 `INFINITE_CODE_BACKUP_KEEP` 或 `backup-now.mjs --keep` 配置），并保留当前与上一版本各至少 1 组；`restore` 独立保留最新 2 组 | 组名 + `manifest.json`（format 1 / format 2） | 清扫不按年龄删，不论旧未压缩或新压缩备份组，报告里均计入 `managed`。原地恢复留下的 `raw-<UTC 时间>-<随机>` 同样计入 `managed`，只能手工删除 |
| 双库备份的临时目录（#355） | 同上（`.tmp-<组名>`） | 同一备份目录 | 正常结束、失败、取消时自删；进程被杀会残留 | 固定命名 + 备份目录里的 `.backup.lock` | 锁的持有者还在运行就跳过（`backup-in-flight`），与目录年龄无关；持有者退出后，下次备份或清扫时删除。锁超过 2 小时视为进程号被复用 |
| 发布目录（#361） | `scripts/deploy-release.mjs` | `<KERNEL_HOME>/releases/<提交号>`，每个约 20 MB；构建中为 `<提交号>.staging-<进程号>-<随机>`，下载包为同名 `.tar`（#377） | 构建失败时自删；部署成功后只留 3 个，当前与上一版本必留，进程已退出的 staging 一并删除 | 目录名为提交号 + `.release-meta.json` | 清扫不碰。`reports/` 下每次部署一份约 2 KB 的报告，不清理 |
| 附件 | 上传 | `<dataDir>/attachments/<YYYY-MM>/att-<12 位十六进制>.<扩展名>`，写入中为同名加 `.<8 位十六进制>.tmp` | 每日保留清理删过期且未引用的附件，以及没有数据库行的孤儿文件（#441，规则见 [ARCHITECTURE.md](ARCHITECTURE.md)） | 命名、位置、数据库行与引用 | 清扫不碰，列为保护路径 |
| 话题与临时卡工作区 | `<workspace>/adhoc/*` | 工作区 | 交付文件和话题目录保留 | 用户文件 | 只在第 3 节指定的临时目录里回收已登记产物 |
| Agent 手工 scratch | 主程、审查、验证会话自行创建（`/tmp/ic-*`、`mktemp -t` 形状的 `ic-*.XXXXXXXX`、裸 `mktemp -d` 的 `tmp.*` 无前缀目录） | `/tmp`、系统临时目录 | 无（已禁止裸跑 `TMPDIR=$(mktemp -d) ...`，统一改用 `.agents/tools/run-with-temp` / `scripts/run-with-temp.mjs`） | 不经本仓代码创建；名字形状与上面 shell、Python 脚本的产物相同，无法区分，归属无法确认 | 只报告，见第 6 节 |
| 仓库 `evidence/` | 已提交取证资产 | 仓库内 | — | Git 跟踪 | 永不删除 |
| Hermes 数据 | 外部工具 | `~/.hermes/**` | — | 外部 | 永不删除，列为保护路径 |

## 2. 卡片终态清理

以下路径在状态写库后各调用一次 `scheduleCard`。清理在调用方返回后异步执行，失败只写日志和 `kv_state.hygiene.cards`（最近 30 条），不影响卡片流转：

| 触发 | 代码位置 | 记录原因 |
| --- | --- | --- |
| 合入成功 | `mergeBuildLocked` | `merged` |
| 非代码卡经 `merge_build` 完成 | `mergeBuildLocked` 末段 | `completed` |
| 标记完成 | `completeTodoLocked` | `completed` |
| 关闭 | `closeTodo` | `closed` |
| 取消、丢弃 | `stopAndResetTodo` | `cancelled`、`discarded` |
| 删除卡片 | `deleteTodoSafely` | `deleted` |
| 删除项目 | `deleteProjectSafely`（逐卡） | `project-deleted` |

清理内容是登记表中归属该卡的临时目录：登记时的工作树（规范化真实路径）等于卡的工作树，或登记了该卡 ID，并且登记的持有者全部已退出（任一持有者还在运行就记为 `active-pid` 跳过，例如测试进程被杀后仍在运行的浏览器）。工作树和分支沿用原逻辑，不新增删除。执行前再查一次活跃状态：卡在 `queued`、`building`、`reviewing`、`merging`，或有构建、审查、门禁、准备中的运行时，记为 `card-active` 并跳过；同一登记若也归属另一张活跃卡，同样跳过。保留清理把超期卡片归档时只改数据库，该卡残留的临时目录由清扫在持有者全部退出后回收。

## 3. 启动与每日清扫

| 触发 | 条件 |
| --- | --- |
| 启动 | 启动对账完成后延时 60 秒；距上次清扫不足 1 小时则跳过（防重启循环） |
| 每日维护 | `tickMaintenance`，原日志轮转是清扫的第一步。遇到另一次清扫（手动、启动）还在跑时，这一轮不算完成、不写完成时间，下一次轮询重新执行，不会因此被节流 24 小时 |
| 手动 | `run-hygiene-sweep`，默认 dry-run，传 `dryRun:false` 才执行 |

### 设置页怎样读这份报告

在「设置 → 安全与数据」查看最近一次每日维护。主进程每 15 秒轮询，按写入 `maintenance.daily` 的上次运行时间加 24 小时计算下次预计时间。重启后沿用同一记录，错过的检查在恢复调度后补跑一次。其他清扫正忙时留待下次轮询，避免提前归档或清理后丢失计数。

`get-retention-status` 保留原有 `lastDailyRetention`，新增 `dailyMaintenance`，按当次结果展示各步骤的处理数、跳过原因和错误状态。旧记录缺项显示为未记录。仅当截止时间已知、删除与跳过都为零且查询成功时，才说明没有过期文档。文档字节按内容估算，SQLite 可复用空闲页，数据库文件未必缩小。目录与日志的释放量包括轮转替换的旧副本，附件另计。

- 「预估可释放空间」用 `get-retention-status` 的 `preview: true` 参数，只读测量并按已保存的保留期预演。预演不覆盖每日记录和 `hygiene.last`，不删除文件。附件按当前引用估算，实际清理时会重新检查。每类最多遍历 2 万项，超限或读不全标为估算。工作区下的分类已包含在工作区总量中。系统临时目录只统计有效登记的目标。
- 「立即清理」沿用 `run-retention-cleanup` 和输入框里的天数，结果单独展示。它只执行保留清理，不会触发整轮维护或延后下一次。文档、过期附件、孤儿附件各限 200 项，受保护项不占名额。详见 [保留清理](ARCHITECTURE.md)。
- 全部清扫入口共用下列保留条件。日志默认每个文件超过 50 MiB 轮转，JSONL 总上限默认 256 MiB。每轮最多处理 50 组普通备份和备份临时目录、20 个孤儿工作树、100 个登记的系统临时目录、20 个登记的工作区临时目录。达到上限后留到下轮检查。发布版本和双库备份仍由各自的发布和备份流程轮换。

### 清扫范围

- **日志**：按大小轮转、`.1` 过期删除、硬上限。三步的计划都从同一份文件清单算出，dry-run 在模拟的「本轮轮转之后」状态上算上限，所以和实删的计划一致。当前 `.jsonl` 不按年龄删，只会因大小或上限被轮转；非 JSONL 文件不碰。`overCap` 只在文件操作失败时保持为真。
- **备份**：`<dataDir>/backups` 和 `<KERNEL_HOME>/backups`。每类（SQLite 快照、裁剪备份）最新 N 份始终保留，其余超过保留天数才删。认 SQLite 看文件头，不看扩展名；快照目录必须只含 SQLite 文件及其伴随文件。主文件已不在的伴随文件超期后删除。其余文件和目录列为 unknown，不删。双库备份组（`db-sets` 下及直接存放的 format 1 未压缩组与 format 2 压缩组）由 `src/core/backup.mjs` 自己按共享配额（`daily`/`deploy`/`manual` 默认共享 5 组且保留当前与上一版本必留，`restore` 独立 2 组）管理，清扫识别为 `managed` 不删，只清理中断备份留下的 `.tmp-*`。
  - `backups` 根目录或内部条目为指向外部的软链时，清扫不跟随、不清理其目标，也保留软链本身。根目录是软链时整根跳过。直接子项（含 `db-sets`）是软链时列入 `unknown`。两种情况都在跳过统计中记为 `symlink`。遍历和删除前若发现真实路径已改变或无法确认，也会跳过并记录原因。
- **孤儿工作树**：`<dataDir>/worktrees` 下没有任何卡（含归档卡）引用的目录。只删除满年龄阈值、分支提交已合入所属项目默认分支、`git status --porcelain --untracked-files=all --ignored=matching` 为空的 Git 工作树，经所属仓库 `git worktree remove` 移除，分支保留。有未提交改动的记为 `dirty`；有被 Git 忽略的文件或目录（本机笔记、配置、构建产物）的记为 `ignored`，同样跳过，因为它们无法从 Git 恢复。唯一不算数的忽略项是 WishRun 自己放进去的依赖链接（bootstrap 软链：`node_modules`、`.venv`、`venv`，且指向所属仓库内；用 `isBootstrapSymlinkEntry` 判定），删除工作树时只解除链接，目标不动。读不了 Git 的、普通目录、软链都跳过并报告；空目录直接删除。本仓卡片的工作树跑过 `npm test` 后会有 `web/dist/`（被忽略的构建产物），因此会以 `ignored` 跳过，需要时按第 6 节手工处理。有卡正在准备工作树时整段跳过。终态卡仍存在的工作树只列入 `terminalResidue`。
- **工作区临时产物**仅限内核自有工作区的 `tmp/`、`evidence/tmp/` 及归档完成卡 `adhoc/<卡号>/` 下的这两处。有效登记、全部持有者退出、登记及整个候选目录均超过 30 天和已设置保留期，才能进入回收计划。关联卡还须已结束且归档，并超过相同期限。检查到项目、Git 元数据、锁、链接、归属变化、读取失败或超过 1000 个子项时保留。先预演，删除前复核。正式证据、交付文件、自定义工作区、未登记的旧产物始终保留。没有可验证的临时目录登记时，可释放量为零。
- **临时目录**：只删除有效登记项（见第 1 节）；未登记的条目一律只报告。归属活跃卡（`getActivity` 给出的卡 ID 与工作树）的登记项在启动、每日、手动三个入口都以 `card-active` 跳过。`/tmp` 在 macOS 上只计数。

数据目录之外的根由 `hygieneLayout` 决定（`main.mjs` 调用）：`--rpc`、`--no-engine`、`node --test` 下的内核一律不清扫外部根，也不做启动清扫。系统临时目录只有两种情况会清扫：数据目录正是默认位置 `~/.infinite-code/data`，或显式设置 `INFINITE_CODE_HYGIENE_SYSTEM_TEMP=1`（设为 `0` 时默认位置也关闭）。这样手工在其他 `INFINITE_CODE_HOME` 上启动的隔离实例不会清扫宿主的临时目录。`<KERNEL_HOME>/backups` 在数据目录属于该 home 时清扫。

默认值（`kv_state.hygiene.config`，`save-hygiene-config` 修改，越界值钳制）：

| 键 | 默认 | 范围 | 含义 |
| --- | --- | --- | --- |
| `dryRun` | `false` | 布尔 | `true` 时自动清扫（启动、每日、卡片终态）只出报告 |
| `tempMinAgeHours` | 24 | 1–8760 | 未登记的同形状目录顶层多久没变化，在报告里算作「人工清理候选」（不触发删除） |
| `registeredMinAgeMinutes` | 10 | 1–10080 | 登记项的最短年龄（持有者全部退出之外的额外条件） |
| `logMaxTotalMB` | 256 | 16–1048576 | JSONL 日志家族硬上限 |
| `backupKeep` | 3 | 1–100 | 每类备份始终保留的最新份数（不含双库备份组） |
| `backupRetentionDays` | 0 | 0–3650 | 0 表示跟随设置里的保留天数（默认 30） |
| `orphanWorktreeMinAgeHours` | 24 | 1–8760 | 孤儿工作树多久没变化才可删 |

接口：

- `get-hygiene-status`：配置、最近一次清扫报告、最近的卡片清理、各根目录、是否在运行。
- `run-hygiene-sweep`：`{ dryRun }`，同一时刻只跑一次，并发调用返回 `{ ran: false, reason: 'in-flight' }`。
- `save-hygiene-config`：`{ config }` 或直接传键值。
- `get-retention-status` 增加 `hygiene`（最近一次报告），`get-storage-stats` / `get-diagnostics` 的维护记录增加 `hygiene` 摘要。

报告按类给出 `removed`、`wouldRemove`、`skipped`（含跳过原因计数）、`errors`，以及 `bytesFreed`、`bytesWouldFree` 和汇总 `totals`。持久化的列表各保留 20 条，计数保留全量。

## 4. 安全护栏

- 删除原语：`safeRemove` 是通用的安全删除原语，不是唯一的删除路径。临时目录、登记文件、备份、空的工作树目录（以及渲染助手里的 Chromium 单例目录）经它删除：目标必须是被清扫根目录的直属子项（解析真实路径后比较），本身不是软链，类型符合预期。`rm` 删除目录树时只删除内部软链本身，不跟随。另有两条专用路径，不经 `safeRemove`：
  - 日志（`src/core/log-retention.mjs`）：只对日志目录里直接存放的普通文件 `*.jsonl` / `*.jsonl.1` 做 `rename` / `unlink`；软链、目录和其他文件名一律不碰。
  - 孤儿工作树：目标是 `worktreesRoot` 真实路径的直属子项，不是软链、未被引用、超过年龄阈值、不在保护路径内，`.git` 是 `gitdir:` 文件，`git status`（含未跟踪与被忽略的文件，bootstrap 依赖链接除外）为空，目录内没有仓库本体；确认已合入后由 `removeWorktreeAfterMerge`（`allowedRoot` = `worktreesRoot`）执行 `git worktree remove`，分支保留。
- 保护路径：系统临时目录清扫会避开数据目录、日志目录、工作区、各项目仓库、附件目录及其上级路径。工作区专项清扫仅允许第 3 节中的登记临时产物；`~/.hermes` 与 `$HERMES_HOME` 两个方向都保护（不删它们之内的东西，也不删包含它们的祖先目录）。项目仓库放在临时目录下也不会被当作残留删除。
- 未登记的目录不删：自动清扫（启动、每日、手动、卡片终态）只删除有有效登记记录、类型与归属都能确认的目录。没有登记的，不论名字多像本仓的 mkdtemp（`ic-` / `infinite-code-` / `wishrun-` 加 6 位后缀）、放了多久、里面是什么（Git 仓库、`evidence/`、个人笔记），一律只进报告：名字像本仓的计入 `report.unconfirmedName`（总数、超过 `tempMinAgeHours` 未变化的候选数、前 20 个名称），其他家族前缀计入 `manualScratch`，Chromium 单例目录计入 `chromeSingleton`。名字只用于报告分类，不作为所有权依据。
- 登记目录：必须是当前用户拥有的真实目录（不是软链），真实路径正好是 `<根>/infinite-code-temp-registry-<uid>`。登记、读取、注销都先过这项检查；不满足时不写、不读、不删，该根整体 fail-closed（不做登记项清理），只在报告的 `registry.unsafe` 里记录。
- 登记项：必须是普通文件，属于本项目，路径是登记表所在根目录的直属子项，文件名与路径哈希一致，名称符合该类型的命名规则，`createdAt` 是有限正数，并且至少有一个持有者（合法的 `holders`，或旧格式的正整数 `pid`）。缺持有者或缺登记时间的记录不能当作「没人在用」或「登记很久了」。伪造的、越界的、外来的、读不出的、字段不全的记录只报告，登记文件和目标都不动；这类记录点名的目标在报告里记为 `unconfirmed-claim`。点名的路径先规范化成真实路径再比较，所以记录经软链别名、或用 macOS 上未解析的 `/var/…` 形式指向根内目录，同样记为 `unconfirmed-claim`。确认属于本项目的登记文件也经 `safeRemove` 删除；只有确认删掉才计入 `registry.dropped`，删除失败记入 `errors`（`entry-remove-failed`），登记保留，目标的删除结果照常报告。
- 持有者：每条登记记录 `holders`（`[{ pid, group }]`）。`group: true` 表示整个 POSIX 进程组，组长退出后组里还有进程（如 Chromium 的辅助进程）也算存活；`EPERM` 按存活处理。同一路径再次登记只会追加持有者，保留最早的登记时间、工作树和卡号。持有者格式不合法（不是 1–16 个 `{ 正整数 pid, 布尔 group }`）的记录按非法记录处理：只报告，目标记为 `unconfirmed-claim`。旧格式只有 `pid` 的记录视为单个持有者。
- 登记路径的状态：`lstat` 报 `ENOENT` 才算已消失，丢弃登记；其他错误（权限、IO、名称过长等）记为 `stat-failed`，登记保留并报告。
- 年龄与存活（fail-closed）：登记项看全部持有者，任一存活即跳过；所有临时目录都检查目录内（含一层子目录）的 `kernel.lock`。锁文件除「不存在」以外的任何读取或解析失败、解析后没有正整数 `pid`（`{}`、`null`、字符串、0、负数、小数）、目录枚举失败，都按存活处理（`lock-unreadable`、`scan-failed`）；顶层条目超过 1000 个或子目录超过 200 个时不做判断，跳过并报告 `scan-truncated`。
- 永不删除：正式证据（不含第 3 节说明的登记临时产物）、Git 跟踪文件、SQLite 业务数据、附件、文档（文件系统清扫不碰业务库文档；超期且不受保护的数据库文档由每日维护 `runRetentionCleanup` 按 `retentionDays` 独立回收，见 [ARCHITECTURE.md](ARCHITECTURE.md)）、记忆、用户仓库与主工作树、其他项目目录、未知归属目录、`~/.hermes/**`。
- 失败、无权限只记录到报告的 `errors`，不抛出。

## 5. 实测

宿主只读评估：`node scripts/hygiene-report.mjs --json`，2026-12-17 08:14 北京时间（第 6 轮重跑，结果在 `evidence/k150-hygiene/host-dryrun.json`）。dry-run 不删除、不改登记表、不打开内核数据库，输出不含路径。日志计划和内核清扫调用的是同一个 `logHygiene`（先轮转，再按轮转后的状态算上限），所以报告里的删除数量和实际执行一致。`--log-rotate-bytes=`、`--log-cap-bytes=`、`--temp-roots=` 用于假设推演或隔离夹具，默认值与内核一致。

| 类别 | 清理前 | 可确认归属并将删除 | 只报告 |
| --- | --- | --- | --- |
| 系统临时目录（1 个根） | 4792 项，约 8.91 GB | 0：本机现有残留都没有登记 | 624 个名字像本仓 mkdtemp 但未登记的目录（596 个超过 24 小时未变化，列为人工清理候选）；2779 个未登记的 Chromium 单例目录（每个约 0 字节）；96 个家族前缀的手工 scratch |
| 内核日志 | JSONL 家族约 212 MB | 0：未超过 256 MB 上限，也没有待轮转的文件 | — |
| 内核备份 | 16 组 SQLite 快照，均在 30 天内 | 0 | 1 个非 SQLite 文件列为 unknown |
| 工作树 | 2 个目录 | 需内核数据库判断引用，由内核的 `run-hygiene-sweep` 处理 | — |

系统临时目录里体积最大的是 Agent 手工 scratch（单个数百 MB 到 1.5 GB），它们不经本仓代码创建，名字形状又与本仓 shell、Python 脚本的产物相同，归属无法确认，不自动删除。第 1 轮的评估曾按名称规则计划删除 596 个测试残留（约 135 MB）；第 6 轮起名称不再作为所有权依据，这些目录改为只报告（即上表 596 个人工清理候选），需要时按第 6 节人工处理。

隔离环境的清理前后对比（种子数据、真内核、真 git）见 `test/k150-hygiene.test.mjs` 的「daily maintenance + RPCs」用例：先 dry-run 一个都不删，再实删，断言删除对象、`bytesFreed`、保留对象和持久化的状态报告。从真实生产者到终态清理的端到端用例见「end to end」：子进程经真实助手（`makeTempRoot`、`launchChromium`）创建 ACP 根、渲染根和 Chromium 单例目录，正常结束时全部注销；被 SIGKILL 后残留的三者在其卡片关闭时被清掉。

## 6. 紧急止血与手工建议

紧急止血：清扫行为有问题时，先用 `save-hygiene-config` 设 `{ "dryRun": true }`。启动、每日、卡片终态三个自动入口随即只出报告、不删除，不需要重启内核。回滚代码只能停止后续删除，已经删掉的日志、备份、临时目录无法通过回滚恢复，只能从外部备份找回。

手工建议

自动清理不处理以下内容，需要时人工确认后删除：

1. 用 `node scripts/hygiene-report.mjs --names` 列出将删除和只报告的条目名称（不含路径）。
2. Agent 手工 scratch：先确认没有在飞的卡还在用（按卡号对照看板），再删除。禁止裸跑 `TMPDIR=$(mktemp -d) npm test`（会产生无归属 `tmp.*` 目录、卫生清扫不会自动删）；需要独立 `TMPDIR` 跑测试或脚本时，统一用 `./.agents/tools/run-with-temp -- <命令>`（或 `node scripts/run-with-temp.mjs -- <命令>`），它会创建带卡号前缀且已登记的目录（`ic-k<N>-test-*`）并在退出时自删；在 Node 代码里需要自动回收的临时目录用 `makeRegisteredTemp` 或 `registerTemp` 登记。只起本仓形状的名字不会被自动回收。
3. 名字像本仓 mkdtemp 但未登记的目录（报告里的 `unconfirmedName`，多为本卡之前的测试残留）：用 `--names` 列出名称，逐个确认不是 Git 仓库、不含 `evidence/` 或个人文件、没有进程在用，再人工删除。
4. 历史遗留的 Chromium 单例目录：每个只含 `SingletonSocket` 和 `SingletonCookie`，几乎不占空间，只占 inode。确认没有正在运行的 Chrome for Testing 后可以整批删除。
5. 数据目录根下的人工 `*.bak-*` 快照不在备份目录里，清扫不处理，需要时手工迁入备份目录或删除。
6. 脚本产物：`scripts/a3-screenshot.py` 的 `infinite-code-ui-*` 是截图输出，看完即可删；`infinite-code-a3-*` 只在脚本被杀时残留，确认没有对应的 `node main.mjs` 进程后可删。`ic-evidence.*`、`ic-public-tree.*`（`--keep`）、`render-lock-stress.*` 是脚本的输出或排查目录，看完即可删；`render-lock-clones.*` 只在脚本被杀时残留，确认没有运行中的 `render-lock-stress` 后可删。
7. 以 `ignored` 跳过的孤儿工作树：先在该目录里 `git status --ignored` 看清被忽略的内容。只有构建产物（如 `web/dist/`）时可以删除这些内容后等下次清扫，或用 `git worktree remove --force` 手工移除。

## 7. 假设与限制

- 临时目录的所有权只认登记记录，名字只用于报告分类。代价是本卡之前留下的测试残留（没有登记）不会自动回收，需要按第 6 节人工清理；此后由已登记的生产者留下的残留，在持有者全部退出后自动回收。
- 进程负载很高时 `kill(pid, 0)` 可能短暂返回 EPERM，这时按存活处理，下次清扫再回收。
- Windows 只尽力支持：登记表可用，Chromium 单例目录规则未在 Windows 上验证。
