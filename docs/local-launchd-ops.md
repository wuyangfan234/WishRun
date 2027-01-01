# 本机 macOS LaunchAgent 运维与停机逃生口

本文记录 WishRun 内核（仓库 `infinite-code`）在 macOS 上通过用户级 `launchd` LaunchAgent 常驻运行的默认配置、常用控制命令、显式停机逃生口、日志与 FD 上限，以及只读自检方法。

> 所有 `launchctl` 命令均面向当前登录用户的 GUI 域 `gui/$(id -u)`；macOS 无 `/usr/bin/sh`，配套脚本请统一使用 `/bin/sh`。

## 1. 服务配置概览

| 项目 | 值 | 说明 |
| --- | --- | --- |
| Label | `ai.infinite-code.kernel` | 服务目标为 `gui/$(id -u)/ai.infinite-code.kernel` |
| plist 路径 | `~/Library/LaunchAgents/ai.infinite-code.kernel.plist` | plist XML 内 `launchd` 不展开 `~` 与环境变量，须填写绝对路径 |
| 工作目录 | `~/.infinite-code/releases/current` | 对应 `WorkingDirectory`，入口为其中的 `main.mjs`。`current` 指向已部署的提交，见第 8 节。尚未迁移的机器仍是仓库目录 |
| 运行目录 | `~/.infinite-code` | `INFINITE_CODE_HOME`；数据目录 `INFINITE_CODE_DATA_DIR=~/.infinite-code/data` |
| HTTP 监听 | `127.0.0.1:47100` | `--host 127.0.0.1 --port 47100`（`INFINITE_CODE_HOST` / `INFINITE_CODE_PORT`），默认仅本机回环 |
| MCP 桥监听 | `127.0.0.1:47101` | `--mcp-port 47101`（`INFINITE_CODE_MCP_PORT`），内核约束恒定仅绑本机回环 |
| 启动与保活 | `RunAtLoad=true`、`KeepAlive.PathState`、`ThrottleInterval=30` | 两次拉起至少间隔 30 秒，运行超过 30 秒后退出的会立即拉起 |
| 标准输出日志 | `~/.infinite-code/logs/kernel.out.log` | `StandardOutPath` |
| 标准错误日志 | `~/.infinite-code/logs/kernel.err.log` | `StandardErrorPath` |
| FD 上限 | `SoftResourceLimits=16384` / `HardResourceLimits=65536` | 对应 `NumberOfFiles` |

模板是 [`docs/launchd/ai.infinite-code.kernel.plist`](launchd/ai.infinite-code.kernel.plist)，换掉其中的 `YOUR_USER` 和 `node` 路径即可使用。

注意事项：
- **回环安全边界**：默认仅监听本机回环 `127.0.0.1:47100`（HTTP 工作台/API）与 `127.0.0.1:47101`（Streamable HTTP MCP 桥）。MCP 桥始终只绑回环地址；开放局域网（修改 `--host` 并配置允许的 Host/Origin）或调整端口属于部署边界变更，需先明确确认。
- **内嵌完整 `PATH`**：`launchd` 不加载交互式 shell 配置文件，`EnvironmentVariables.PATH` 必须显式包含 `node`（`>=22.13.0`）、`git` 及已启用 ACP 引擎 CLI（如 `hermes`）所在目录（例如 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、系统默认路径及 `~/.hermes/bin`）。
- **前端产物在部署时构建**：从发布目录启动时，`web/dist/` 已随发布构建好，内核启动时只核对新鲜度，发布目录里没有 `node_modules`，也不会再构建。直接从仓库启动时，`web/dist/` 的新鲜度检查与按需构建发生在内核进程内、HTTP 监听之前（`scripts/ensure-web-dist.mjs`，用当前 `node` 执行 `frontend/build.mjs`），不需要改 plist。前提是仓库里装过 `npm ci --prefix frontend`；构建失败时进程以退出码 `1` 退出，原因与修复命令写在 `kernel.err.log`，`KeepAlive` 会按 `ThrottleInterval` 反复拉起，修好后自动恢复。
- **单实例锁（G22）**：启动时会通过 `O_EXCL` 独占 `~/.infinite-code/data/kernel.lock`。异常退出残留的陈旧锁会在下次启动时自动回收；若已有存活实例持锁，第二个进程将以退出码 `2`（`KERNEL_DATADIR_LOCKED`）拒绝启动。

## 2. 常用启停与状态命令

```bash
# 首次注册并加载服务
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/ai.infinite-code.kernel.plist"

# 强制重启已加载的服务（先终止旧进程再按当前已加载定义拉起）
launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"

# 停止并从当前登录会话的 launchd 卸载服务（不禁用下次登录自动加载）
launchctl bootout "gui/$(id -u)/ai.infinite-code.kernel"

# 查看服务运行状态、PID、路径、KeepAlive 条件与资源上限
launchctl print "gui/$(id -u)/ai.infinite-code.kernel"
```

运维提示：
- **修改 plist 后必须重载**：仅执行 `kickstart -k` 不会重新读取磁盘上已改动的 plist（例如 `NumberOfFiles`、`PATH` 或端口参数）；请先执行 `bootout`，再执行 `bootstrap`。
- **勿用裸 `kill` 停机**：未启用停机逃生口时，直接杀死进程会被 `KeepAlive` 在 `ThrottleInterval`后自动重新拉起。
- **变更切换前先卸载**：重构 SQLite schema、修改入口接线或执行人工维护前，先运行 `launchctl bootout` 停止常驻实例，确认端口与 `kernel.lock` 释放后再操作。

### 2.1 重启时避免截断在飞回复

> 本节的脚本只重启 plist 指向的那份代码，不换版本，也不检查重启结果。换版本请用第 8 节的 `scripts/deploy-release.mjs`，它带观察和回滚。

在 WishRun 自身的部署任务卡或运行中的会话内触发常驻内核重启时，直接执行 `launchctl kickstart -k` 或延迟过短会在流式回复尚未结束时关闭内核，导致回复被截断、任务进入失败状态并依赖自动续跑兜底。建议统一按以下口径操作：

1. **先落盘交付报告，再安排延迟重启**：先在任务卡完成交付报告与变更核验落盘，再调度重启，避免在重启倒计时内持续输出长正文。
2. **延迟窗口默认/建议 45 秒（不低于 35 秒），最终回复尽量简短**：为当前回合预留足够时间完成流式输出与终态写库；调度完成后只输出简短收尾说明。
3. **恢复后只核验、不二次重启**：内核拉起或任务续跑恢复后，仅执行只读健康核验（PID、版本、端口监听、日志与 SQLite 完整性），不要再次触发 `kickstart -k` 或重复调度重启。
4. **推荐使用内置延迟重启脚本**：仓库提供 `scripts/kernel-restart-delayed.mjs`（默认 `45` 秒、硬下限 `30` 秒、以 `detached` + `stdio: ignore` + `unref` 非阻塞返回，仅传入最小系统环境变量而不透传凭据；`--dry-run` 可在非 macOS 环境校验参数与命令）：

```bash
# 仅校验参数并打印调度时间与命令，不启动后台进程（跨平台可运行）
node scripts/kernel-restart-delayed.mjs --delay 45 --dry-run

# 在 macOS 上后台分离调度 45 秒后重启（立即返回）
node scripts/kernel-restart-delayed.mjs --delay 45
```

## 3. 显式停机逃生口（`autostart.disabled`）

plist 通过 `KeepAlive.PathState` 绑定逃生口文件 `~/.infinite-code/autostart.disabled`（XML 中使用展开后的绝对路径）：

```xml
<key>KeepAlive</key>
<dict>
  <key>PathState</key>
  <dict>
    <key>/Users/YOUR_USER/.infinite-code/autostart.disabled</key>
    <false/>
  </dict>
</dict>
```

语义：仅当 `~/.infinite-code/autostart.disabled` **不存在**（`false`）时，`launchd` 才维持进程常驻并在退出后自动重启；一旦创建该文件，保活条件即失效。

### 暂停保活并停机（保留 plist 注册）

```bash
# 1. 创建逃生口标记，阻止 launchd 自动拉起
touch "$HOME/.infinite-code/autostart.disabled"

# 2. 创建标记不会停止当前进程，须手动发送 SIGTERM 使其优雅退出
launchctl kill SIGTERM "gui/$(id -u)/ai.infinite-code.kernel"

# 3. 确认监听端口已释放且服务未被拉起
lsof -nP -iTCP:47100 -iTCP:47101 -sTCP:LISTEN
```

> 说明：由于 plist 同时设置了 `RunAtLoad=true`，重新登录或重新执行 `launchctl bootstrap` 时仍会触发一次加载启动（退出后不会再被 `KeepAlive` 复活）；单独执行 `launchctl bootout` 也只会从当前登录会话卸掉服务，只要 plist 仍在 `~/Library/LaunchAgents/`，下次登录时 GUI 域会自动重新加载。若需要长期彻底停用且跨重启禁止拉起，请先执行 `launchctl disable "gui/$(id -u)/ai.infinite-code.kernel"`（禁用状态跨重启保持），再执行 `launchctl bootout "gui/$(id -u)/ai.infinite-code.kernel"`；或者将 plist 移出 `~/Library/LaunchAgents/`。

### 恢复常驻运行

```bash
# 移除逃生口标记；PathState 重新满足后 launchd 会自动拉起服务
rm -f "$HOME/.infinite-code/autostart.disabled"

# 如需立即触发或确认拉起
launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"
```

> 若停机期间曾执行过 `disable`，恢复时须先执行 `launchctl enable "gui/$(id -u)/ai.infinite-code.kernel"` 再 `bootstrap`；若仅执行过 `bootout`，移除标记文件后请改用第 2 节的 `launchctl bootstrap` 重新加载（若曾移出 plist，请先移回 `~/Library/LaunchAgents/`）。

## 4. 日志、FD 上限与只读自检

### 4.1 日志路径

- 标准输出：`~/.infinite-code/logs/kernel.out.log`
- 标准错误：`~/.infinite-code/logs/kernel.err.log`

```bash
tail -n 100 -f "$HOME/.infinite-code/logs/kernel.out.log" "$HOME/.infinite-code/logs/kernel.err.log"
```

同目录 `~/.infinite-code/logs/` 下还会记录 ACP 帧日志（如 `acp-frames.jsonl`）；排查导出或共享日志前注意避免泄露会话令牌与环境凭据。

### 4.2 文件描述符（FD）上限

macOS `launchd` 默认的 `maxfiles` soft 上限仅为 `256`，多会话并发与子进程拉起时容易触发 `EMFILE` / `Errno 24`。仅调高 `HardResourceLimits` **不会**自动抬高进程的 soft 上限，plist 中需同时配置：

```xml
<key>SoftResourceLimits</key>
<dict>
  <key>NumberOfFiles</key>
  <integer>16384</integer>
</dict>
<key>HardResourceLimits</key>
<dict>
  <key>NumberOfFiles</key>
  <integer>65536</integer>
</dict>
```

核对运行中服务的生效值：

```bash
launchctl print "gui/$(id -u)/ai.infinite-code.kernel" | grep maxfiles
# 期望输出：
#   maxfiles (soft) => 16384
#   maxfiles (hard) => 65536
```

### 4.3 运行与数据自检

1. **环境与前端产物自检**（纯只读，在运行中的发布目录执行，不会争抢 `kernel.lock`；直接从仓库启动时改为仓库目录）：

   ```bash
   cd "$HOME/.infinite-code/releases/current"
   npm run doctor
   # 如需机器可读 JSON 输出：
   node main.mjs --doctor --json
   ```

   核查项包括 Node.js 版本（`>=22.13.0`）、`web/dist/` 构建产物（缺失 fail、落后于源码 warn）、数据目录护栏，以及已注册 Harness 清单与 CLI 可用性。

2. **SQLite 完整性只读自检**（覆盖业务编排库 `infinite-code.sqlite` 与会话运行库 `kernel.sqlite`）：

   ```bash
   sqlite3 -readonly "$HOME/.infinite-code/data/infinite-code.sqlite" "PRAGMA integrity_check;"
   sqlite3 -readonly "$HOME/.infinite-code/data/kernel.sqlite" "PRAGMA integrity_check;"
   ```

   两库均输出 `ok` 表示 B-tree 与索引完整性正常。两库运行在 WAL 模式下（伴随 `-wal` / `-shm` 文件），不要直接复制库文件，会拷到撕裂的快照。备份用第 6 节的脚本，不需要停服。

3. **端口监听与 HTTP 探活**：

   ```bash
   lsof -nP -iTCP:47100 -iTCP:47101 -sTCP:LISTEN
   curl -sf http://127.0.0.1:47100/up
   ```

   期望 47100 与 47101 均仅绑定 `127.0.0.1`，且 `/up` 返回 `{"ok":true,"pid":…,"sha":"…","startedAt":"…"}`。`/up` 不需要登录，`sha` 是正在运行的提交，不从发布目录启动时为 `null`。

## 5. 核心库存储布局与持久性档位（#187）：升级、备份与回滚

### 5.1 改了什么

- **运行日志独立成表**：卡片 `buildChat` 里 `role: "run"` 的运行日志行存进 `todo_run_log` 表（一行一条，按卡内追加顺序编号），`todos.build_chat_json` 只留对话行。读出来的 `buildChat`（内容、顺序、对话 24 条 / 运行日志 240 条两类上限）与之前相同；运行日志冲刷只往新表追加，不再重写整张卡片行，卡片的 `updated_at` 也不再因冲刷而变化。
- **持久性档位**：核心库连接使用 `PRAGMA synchronous = NORMAL`（`src/core/db.mjs` 的 `CORE_DB_SYNCHRONOUS`，用户已拍板）。WAL 模式下，进程崩溃或被杀不丢已提交的数据，库文件不会损坏；整机断电或操作系统崩溃时，最后几次尚未落盘的提交可能丢失，库回到稍早的一致状态（每个事务要么全有要么全无）。
- **WAL 体积**：两个库的连接都设 `PRAGMA journal_size_limit` 为 64 MiB（#441，`src/shared/limits.mjs` 的 `WAL_SIZE_LIMIT_BYTES`）。有长时间打开的读事务时 `-wal` 仍会增长，读事务结束后的下一轮写入会把文件截回 64 MiB 以内。

### 5.2 升级：启动时自动迁移

带 #187 的版本每次打开核心库都会检查是否还有卡片行里留着运行日志行，有就在**一个事务**里搬进 `todo_run_log`：

- 只改存放位置，不裁剪内容、不改 `updated_at`；搬完后检查用的部分索引为空，之后每次启动的检查不读任何卡片行。
- 可重复执行：已搬的卡不会再搬；新库、空库无事可做。
- 失败不动旧数据：事务整体回滚，内核照常启动，日志里出现 `[core] run-log rows not moved to todo_run_log, retried at the next start`，下次启动重试。期间未搬的卡读写照常，对它的第一次追加写入会顺带把这张卡搬完。
- 成功时日志里有一行 `[core] run-log rows moved to todo_run_log`，带卡数、行数与耗时。
- 耗时（`.agents/tools/core-bench` 在合成库上实测，Apple Silicon 本机）：710 张卡、每卡约 35 KB 对话（共约 1.4 万条运行日志行）约 0.4 秒；710 张卡全部顶到 240 条上限（17 万行）约 1.2 秒。迁移期间内核尚未开始服务。

### 5.3 备份

迁移本身不自动备份。部署前先做一组双库备份（见第 6 节，不需要停服）：

```bash
node scripts/backup-now.mjs --kind deploy
```

### 5.4 回滚

**回到 #187 之前的版本**有两条路，都要先停服：

1. **保留升级后的数据（推荐）**：把运行日志行并回卡片行，再启动旧版本。

   ```bash
   node scripts/run-log-restore.mjs            # 预览：只读，报告有多少张卡、多少行
   node scripts/run-log-restore.mjs --apply    # 并回；内核仍在运行时会拒绝执行
   ```

   并回在一个事务里完成，只改存放位置（`buildChat` 读出不变、`updated_at` 不变）；留下的空表和索引旧版本不会用到，可以不管。之后再次升级到带 #187 的版本，启动时会重新迁移，结果相同。

2. **恢复 5.3 的备份**：按 6.3 原地恢复。备份之后产生的数据会丢失。

如果没有并回就直接启动了旧版本：数据不丢，但旧版本看不到表里的运行日志（卡片详情的运行日志区为空，对话行都在），它新写的运行日志行序号会从 1 重新开始。此时停服后执行一次 `--apply`，或者直接升回带 #187 的版本（启动时会把旧版本新写的行接在原有行之后）。

**只把持久性档位改回 FULL**：把 `CORE_DB_SYNCHRONOUS` 改为 `'FULL'` 后重启即可。该设置按连接生效、不写进库文件，不涉及任何数据变更。

## 6. 双库备份与恢复（#355 / #614）

### 6.1 自动备份

常驻内核启动 5 分钟后开始检查，最近一组每日备份满 24 小时才再做一组。是否到期只看备份目录里的文件，所以反复重启不会重复备份，停机多天也只补一组。备份失败会写进日志，1 小时后重试。`--rpc` 和 `--no-engine` 启动的内核不自动备份。

每组备份是一个目录，放在 `~/.infinite-code/backups/db-sets/` 下，例如 `daily-20261223T025242394Z-c6045a`（时间为 UTC）：

- `kernel.sqlite.zst` 和 `infinite-code.sqlite.zst`（Node 22.13–22.14 回退为 `.gz`）：两库各一份完整快照，经 `quick_check` 后由 Node 内置 `zlib` 落盘压缩，恢复与校验时透明解压；旧版未压缩的 format 1 备份组（`kernel.sqlite` / `infinite-code.sqlite`）仍可正常列出、校验、恢复与清理。
- `manifest.json`：format 2（含压缩算法、压缩前后大小与双份 sha256、类别、时间、应用版本及运行提交号）；旧版为 format 1。

两库总是先备份 `kernel.sqlite`，后备份 `infinite-code.sqlite`。会话库里标为“已应用”的结果，编排库里一定有对应记录，恢复后不会丢回复。反过来就会丢，原因写在 `src/core/backup.mjs` 开头。**不要把不同组的两个文件混在一起用。**

| 类别 | 何时产生 | 保留 |
| --- | --- | --- |
| `daily` | 内核定时器 | 与 `deploy`、`manual` 合并共享配额：默认最新 5 组（可由 `INFINITE_CODE_BACKUP_KEEP` 或 `--keep` 配置），并保留当前与上一版本各至少 1 组 |
| `deploy` | 部署前，自动或手动执行脚本 | 同上（共享配额） |
| `manual` | 随时，手动执行脚本 | 同上（共享配额） |
| `restore` | 原地恢复之前自动产生 | 独立保留最新 2 组，不与前三类互相挤占 |

共享配额下，即使升级后连续多天产生新的 `daily` / `manual` 备份，上一版本（按 `version` 或发布目录 `commit` 区分）的最新一组备份仍会保留，不会被挤出。压缩后典型单组体积可降至原来的 20% 左右（如 ~600 MB → ≤120 MB），5 组共享配额常规占用 <1 GB。磁盘可用空间不到两库未压缩大小的 1.5 倍时拒绝备份。

备份里有额度提供方的 API Key。目录权限为 0700，文件为 0600，只留在本机，不会自动复制到 NAS 或其他位置。默认的 `db-sets` 目录如果权限更宽，备份时会收紧到 0700。`backups` 或 `db-sets` 是软链接时拒绝备份并写进日志；要备份到别处，请用 `--out-dir` 明确指定，指定的目录保留原有权限，里面每组仍是 0700。附件和文档附带的文件不在备份范围内。

### 6.2 立即备份

内核运行时也可以执行：

```bash
node scripts/backup-now.mjs                  # 手动备份
node scripts/backup-now.mjs --kind deploy    # 部署前备份
node scripts/backup-now.mjs --keep 5         # 指定共享配额上限
```

`--keep` 指定 `daily`/`deploy`/`manual` 三池共享保留组数（1–100，默认 5 或取环境变量 `INFINITE_CODE_BACKUP_KEEP`），`--db-dir` 指定数据目录，`--out-dir` 指定备份目录，`--json` 输出机器可读结果。退出码 0 表示成功，1 表示失败且没有留下半成品，2 表示参数错误。参数给了空值（例如部署脚本里的变量没有设置）按参数错误处理，不会退回默认目录；恢复脚本也一样。

### 6.3 恢复

先列出备份组，选定一组后校验：

```bash
ls -1 "$HOME/.infinite-code/backups/db-sets"
node scripts/restore-backup.mjs --group "$HOME/.infinite-code/backups/db-sets/<组名>"
```

只带 `--group` 时不改动原库与备份（旧未压缩组直接原地校验；压缩组会在受登记临时目录中解压复核并自动清理），会核对 sha256、`quick_check` 和双库一致性。要查看旧数据，用 `--to` 解到一个空目录，原库不受影响：

```bash
node scripts/restore-backup.mjs --group "$HOME/.infinite-code/backups/db-sets/<组名>" --to "$HOME/wishrun-restore"
```

替换现有数据库要先停服，并同时给出两个确认参数：

```bash
launchctl bootout "gui/$(id -u)/ai.infinite-code.kernel"
node scripts/restore-backup.mjs --group "$HOME/.infinite-code/backups/db-sets/<组名>" --in-place --confirm-restore
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/ai.infinite-code.kernel.plist"
```

- 以下情况一律拒绝：`kernel.lock` 被占用或内容无法识别，内核端口仍在监听（默认 47100，用 `--port` 指定其他端口），或有其他进程打开着数据库。
- 替换前会先备份现库，路径打印在结果里。要撤销，就用那一组再恢复一次。
- 现库已损坏、无法通过校验时，改为原样复制到备份目录下的 `raw-<时间>-<随机>`。无论备份目录是默认的还是用 `--out-dir` 指定的，保留规则和卫生清扫都不会删它，确认不需要后手工删除。
- 备份之后产生的数据会丢失。

### 6.4 原地恢复中途被打断

替换两个数据库之前，脚本先在数据目录写入 `restore-in-progress.json`，两个都换完才删除。进程在中途被杀、断电或目录同步失败时，这个标记会留下，两个数据库可能来自不同时刻。此时内核以退出码 2 拒绝启动，日志里有 `KERNEL_RESTORE_INCOMPLETE`；备份和离线写库命令也会拒绝。

先停服，再选一个方向执行：

```bash
node scripts/restore-backup.mjs --resume      # 继续完成，双库都来自选定的备份组
node scripts/restore-backup.mjs --rollback    # 回到恢复前，双库都是原来的
```

数据目录或端口不是默认值时，加上 `--db-dir`、`--port`。这一步再被打断也可以重新执行，并且可以换方向。**不要手工删除标记后直接启动内核。** 数据目录里的 `*.restore-*` 文件是继续和回滚的依据，完成后会自动删除。

## 7. 启动时的数据库故障与检查（#357）

### 7.1 按退出码处理

`main.mjs` 拿到 `kernel.lock` 并确认没有未完成的恢复后，先检查已有的 `kernel.sqlite` 和 `infinite-code.sqlite`，再执行原有的初始化与迁移。两库通过后才开始监听 MCP 和 HTTP。以下故障会立即结束本次启动，进程不会自行重试或从备份覆盖原库。

| 退出码 | `category` | `code` | 处置 |
| --- | --- | --- | --- |
| 20 | `not_a_database` | `DB_NOT_A_DATABASE` | 文件头缺少 SQLite 标识。先核对数据目录，保留文件原件 |
| 21 | `corrupt` | `DB_CORRUPT` | 有 SQLite 标识但文件截断、SQLite 报损坏或 `quick_check` 未通过。先停服，按第 6 节校验备份 |
| 22 | `migration_failed` | `DB_MIGRATION_FAILED` | 必需的初始化或迁移 SQL 失败。核对升级版本，保留原库排查 |
| 23 | `disk` | `DB_DISK` | 检查剩余空间、只读挂载、目录权限和 I/O 错误 |
| 24 | `schema_newer` | `DB_SCHEMA_NEWER` | 换回能读取此库的版本。禁止手工降低 `user_version` |
| 25 | `locked` | `DB_LOCKED` | SQLite 返回 `BUSY` 或 `LOCKED`。等待其他写入者退出，不要删除 WAL 或锁文件 |

数据目录已由其他内核持有（`KERNEL_DATADIR_LOCKED`）和上次原地恢复未完成（`KERNEL_RESTORE_INCOMPLETE`）仍为退出码 2。现有建表与补列逻辑没有单独的迁移序号，两库支持的 `PRAGMA user_version` 都为 0。`schema_version` 仅用于判断本次启动有无结构变化。第 5 节的可重试运行日志搬迁仍按原约定处理。

**若 launchd 反复拉起，请先按第 3 节暂停保活。** `KeepAlive.PathState` 只检查停机标记，无法按上表的退出码停止重启，`SuccessfulExit` 也只能区分成功与失败。模板把 `ThrottleInterval` 设为 30，数据库故障时最多每 30 秒重试一次，磁盘空间等问题排除后会自动恢复。部署新版本时遇到这些故障会直接回滚，见第 8 节。

### 7.2 读取故障报告

上述退出码对应的故障报告是标准错误最后一行 `ok` 为 `false` 的 JSON。Node 的实验性功能警告和 `--rpc` 模式下的普通日志可能在前面另占几行。报告只写固定文案和库文件名，不回显原始 SQL、文件内容、异常堆栈或本机绝对路径。

```json
{"ok":false,"code":"DB_CORRUPT","category":"corrupt","database":"kernel.sqlite","message":"数据库已损坏或未通过完整性检查","remedy":"停止服务并保留原件。用 node scripts/restore-backup.mjs --group <备份组目录> 校验备份","suggestedBackup":"../backups/db-sets/daily-20261223T025242394Z-c6045a"}
```

未打开具体库时省略 `database`。从发布目录启动时多一个 `sha` 字段，写明是哪个提交报的（第 8 节）。`suggestedBackup` 只从第 6 节的默认备份目录选取，按清单创建时间从新到旧，要求两个已校验快照都是普通文件、版本能读取、长度和 SHA-256 与清单一致。没有符合条件的组就省略此字段。自定义 `--out-dir` 的备份请自行指定。

备份路径相对于**启动时的数据目录**。默认布局以 `../backups/db-sets/` 开头，独立数据目录以 `backups/db-sets/` 开头。若通过其他路径别名指向默认数据目录，报告可能用 `$INFINITE_CODE_HOME` 表示工作台根目录。先解析成实际路径，然后在仓库目录按第 6 节运行 `node scripts/restore-backup.mjs --group "备份组路径"`。单给 `--group` 只校验。建议先用 `--to` 在空目录验证恢复结果。

### 7.3 何时执行 quick_check

正常关闭并成功关库后，内核在释放锁前将退出时间、每库上次检查通过时间与文件信息写入数据目录的 `database-clean.json`，刷盘后原子改名。下次持锁启动先取走标记。运行中没有标记，进程被强杀后无法沿用旧记录。#360 起，没有正常关完时也会写这个文件，但其中 `databases` 为空，两库照样要检查。

- 按库判断。没有可信标记、回收了陈旧锁、上次通过检查已满 7 天、主文件或 WAL、回滚日志的文件标识、大小或时间变化时，启动早期执行 `PRAGMA quick_check(1)`。检测到运行期间其他连接的提交或库被替换，关闭时不为该库记录干净状态。
- 新建库和发生结构变更的库在初始化后检查。普通重启不会刷新检查时间。每次检查记录 `quick_check start` 和 `quick_check end`，结束行带 `ok` 与耗时 `ms`。检查失败不会进入服务监听。
- 本机抽测使用 macOS arm64、Node 22.23.2、隔离的合成会话库，向 `messages` 写入 6,156 条各 64 KiB 的消息，库大小 406,773,760 字节（约 388 MiB）。三次移除临时库标记后执行 `--no-engine --rpc get-diagnostics`，会话库检查分别用时 253、141、97 毫秒，紧接每次的干净重启均跳过检查。未清系统缓存，结果只表示该样本的检查耗时。

限制：非 WAL 模式下，占用检查只能发现正在读写的连接，空闲连接可能不被识别；`kernel.lock`、PID 与端口检查仍然有效。

如果提示无法识别恢复标记，说明标记文件本身已损坏：

1. 保持停服，把 `restore-in-progress.json` 移出数据目录。
2. 立即按 6.3 重新做一次原地恢复。要完成原来的恢复，就选原来那一组；要回到恢复前，就选中断那次产生的 `restore-*` 组。

### 7.4 上次退出与近期卡顿（#360）

「设置 → 高级与诊断 → 系统诊断」的「上次退出与近期卡顿」显示这两项，也可以直接读只读 RPC `get-runtime-pulse`，登录要求与 `get-diagnostics` 相同。数据不进 `get-state`。

`lastExit` 取自 `database-clean.json` 的 `exit` 字段。没有上次运行时为 `null`。

| `reason` | 含义 | 有什么 |
| --- | --- | --- |
| `stopped` | 正常停机 | 退出时间、信号 |
| `incomplete` | 开始停机后没有走完，例如超时被 launchd 强杀 | 开始停机的时间、信号 |
| `uncaughtException` | 未捕获的异常 | 退出时间、退出码、错误摘要 |
| `killed` | 没留记录，锁也没释放：被 `SIGKILL`、内存不足或断电 | 最后一次写库的时间 |
| `unrecorded` | 没留记录，但锁已释放：多为启动阶段失败，见 7.1 | 最后一次写库的时间 |

- 非正常退出时，若那次运行记过未处理的错误，会附上最近一条。摘要只有一行，最长 200 字，引号里的内容和像密钥的长串会被去掉。完整记录在日志目录的 `runtime-faults.jsonl`。
- `--rpc` 单次命令不算一次内核运行，会把读到的退出记录原样传下去。

`events` 只记本次运行，重启后清空，卡顿和疑似休眠各留最新 50 条。每条卡顿和休眠也会写一行 `[pulse]` 日志。

- **内核卡顿**：事件循环停了超过 2 秒，期间确实在忙。
- **疑似系统休眠**：停了 30 秒以上，期间进程没有运行。Linux 的单调时钟在休眠时停走，看墙钟多走了多少。macOS 和 Windows 的单调时钟照走，看事件循环是否空闲。把系统时间往前拨 30 秒以上也会记成这一类。
- 停了 2 到 30 秒但进程没有运行时不记录，通常是电脑太忙，没有轮到内核。

## 8. 从发布目录运行、部署与自动回滚（#361）

直接从仓库运行时，合入的代码会落在内核自己的目录里，进程一旦崩溃被拉起，跑的就是还没放行的版本。改为从发布目录运行后，合入与上线分开，只有执行部署才会换版本。

```text
~/.infinite-code/releases/
  <提交号>/              指定提交的完整内容（不含 evidence/）、构建好的 web/dist 和 .release-meta.json
  current -> <提交号>    LaunchAgent 从这里启动
  reports/<时间>-<提交号>.json   每次部署一份报告
```

### 8.1 部署

```bash
node scripts/deploy-release.mjs main --delay 45    # 在任务卡里部署：立即返回，45 秒后切换
node scripts/deploy-release.mjs main --wait        # 在终端里部署：等到观察结束
```

重启会打断正在运行的构建和审查，部署前先看一眼看板。`--wait` 不要在任务卡或内核会话里用，重启会中断它。其余选项见 `--help`。

1. 用 `git archive` 导出指定提交，未提交的改动不会进去。复制一份仓库里已装好的 `frontend/node_modules` 来构建前端，构建完删除。已装的版本与该提交的 `package-lock.json` 不一致时拒绝，先在仓库执行 `npm ci --prefix frontend`。
2. 做一组 `deploy` 类别的双库备份（第 6 节）。
3. 把后面的工作交给独立的观察进程。它不受终端关闭或内核重启影响。
4. 观察进程切换 `current` 并重启服务，再每 0.5 秒查一次 `/up`。新进程须在 120 秒内开始应答，提交号正确，并连续应答 5 秒。内核在两库通过检查和迁移后才开始监听，所以应答也说明迁移已完成。
5. 通过后清理旧目录，默认共留 3 个，当前版本和上一版本不会被删。

构建前和观察进程切换前都会核对上一版本。发布目录名须与 `.release-meta.json` 中的 `commitSha` 一致，`main.mjs` 和 `web/dist/` 下的 `index.html`、`app.js`、`app.css` 须为可读的非空普通文件。预检、构建或备份失败时，`current` 和运行中的进程保持不变。

重启命令失败、到期仍未收到目标提交的稳定应答、应答进程退出或 PID 变化，都会触发回滚。新版在标准错误日志里写入第 7 节的数据库故障报告也会触发回滚（`DB_LOCKED` 除外，它会等到超时）。观察进程会再次核对上一版本。只有核对通过才会切回并重启，否则保留现有指针，不再重启。

| 退出码 | 报告里的 `status` | 含义 |
| --- | --- | --- |
| 0 | `deployed` | 部署成功。没有 `--wait` 时，0 只表示已交给观察进程，结果看报告 |
| 1 | `aborted` | 没有切换。构建、备份等前置步骤失败时没有报告文件 |
| 2 | — | 参数错误 |
| 3 | `rolled_back` | 已回滚，上一版本恢复应答 |
| 4 | `rollback_failed` | 回滚失败，需要人工处理。`rollbackFailure.reason` 为 `not_started` 表示上一版本未通过预检，未执行回切。请查看 `rollbackFailure.detail` 并核对 `current` 和 `/up` |

要退回某个旧版本，把它的提交号当作部署目标再执行一次。目录还在时不会重新构建。

观察进程自己被强杀或整机断电时不会回滚，报告停在 `observing` 或 `rolling_back`。这时按 `/up` 核对版本，再决定重新部署还是退回。

### 8.2 回滚时的数据库

**回滚只换代码，不会自动恢复数据库**，否则部署后写入的数据会丢。报告的 `database` 字段写明判断和处理办法：

- `restoreRequired` 为 `false`：没有不可逆迁移，旧版继续使用现有数据库。
- `restoreRequired` 为 `true`：新版提高了数据库的 `PRAGMA user_version`，旧版会以 `DB_SCHEMA_NEWER` 拒绝启动。终端里标红提示。
- `restoreRequired` 为 `null`：读不出数据库版本，需要人工检查。
- `restoreCommand`：用部署前那组备份原地恢复的完整命令，包含停服和重新加载。确认可以丢弃部署后的写入再执行，恢复前会先备份现库（6.3）。

以后的迁移如果让旧版无法使用数据库，必须同时提高 `user_version`，否则部署脚本看不出需要恢复。

### 8.3 从仓库直接启动迁移过来

迁移会重启内核，需要人工放行。**在普通终端里执行**：在任务卡里 `bootout` 会连同自己的会话一起停掉，后面的 `bootstrap` 就不会执行。

```bash
cd "$HOME/projects/infinite-code"
PLIST="$HOME/Library/LaunchAgents/ai.infinite-code.kernel.plist"
CURRENT="$HOME/.infinite-code/releases/current"

# 1. 构建第一个发布目录，备份双库，建立 current。不影响运行中的内核
node scripts/deploy-release.mjs main --init

# 2. 留一份旧 plist，再改三处。ProgramArguments 的第 1 项须是 main.mjs 的路径，先核对
cp "$PLIST" "$HOME/.infinite-code/backups/ai.infinite-code.kernel.plist.direct"
/usr/libexec/PlistBuddy -c "Print :ProgramArguments" "$PLIST"
/usr/libexec/PlistBuddy -c "Set :ProgramArguments:1 $CURRENT/main.mjs" -c "Set :WorkingDirectory $CURRENT" -c "Set :ThrottleInterval 30" "$PLIST"
plutil -lint "$PLIST"

# 3. 重新加载，核对提交号
launchctl bootout "gui/$(id -u)/ai.infinite-code.kernel"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
curl -sf --retry 60 --retry-delay 2 --retry-connrefused http://127.0.0.1:47100/up
readlink "$CURRENT"
```

这一次没有上一个发布目录，不能自动回滚。`/up` 不应答时按 8.4 退回。之后的部署都走 8.1。服务启动的不是 `current` 时，部署脚本会拒绝执行。

### 8.4 退回直接从仓库启动

```bash
PLIST="$HOME/Library/LaunchAgents/ai.infinite-code.kernel.plist"
cp "$HOME/.infinite-code/backups/ai.infinite-code.kernel.plist.direct" "$PLIST"
launchctl bootout "gui/$(id -u)/ai.infinite-code.kernel"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
```

退回后运行的是仓库工作树当时的代码，可能比发布目录新。数据库不用动。以后想再启用发布目录，先删除 `releases/current` 这个软链，再从 8.3 开始。

### 8.5 应用内更新（#377）

检查到新的正式版后，侧栏和「设置 → 常规 → 版本更新」会出现「立即更新」。点击一次就会完成下载、核对、安装依赖、构建、备份、切换、重启和健康检查，后半段用的就是 8.1 的部署脚本和观察进程。页面不用刷新，内核恢复后自动显示结果。

只有 launchd 从 `releases/current` 启动的内核才能这样更新。从源码目录启动、不在 macOS 上或服务指向别处时，界面会说明原因，并给出可复制的手动命令，不会改动源码目录。

**正在运行的任务**

- 下载和构建不影响任何任务，切换前可以取消。
- 点击更新时如果有任务卡或对话在运行，界面会显示数量并让你选择。默认是等它们结束再重启，也可以选择不等。
- 构建完成后会再查一次。等待期间新开始的任务也会等，因此可能要等很久，可以随时改为立即重启或取消。
- 最后一次检查到重启之间有几秒用来备份和切换，这期间新开始的任务仍会被中断。

**下载内容怎么核对**

- 只接受 `vX.Y.Z` 形式的正式版标签，只从 GitHub 的公开仓下载，跳转到其他域名时拒绝。
- 解压后按 Git 的算法计算目录树编号，必须与标签提交的目录树一致，`package.json` 的版本也要与标签一致，否则丢弃。前端依赖按锁文件里的哈希安装，不运行安装脚本。
- 发布方目前没有提供官方校验值。下载包的 SHA-256 只作记录，不代表校验通过。上面的核对能发现下载损坏和内容不符，但标签和目录树都来自 GitHub，发布账号被盗时发现不了。

**失败之后**

- 切换前失败时，运行中的版本不受影响。切换后失败时按 8.1 自动回滚，数据库的处理见 8.2。
- 界面会显示失败阶段、原因、当前版本和可以直接执行的命令。「复制诊断信息」和「把错误发给总管」使用同一份内容，其中的日志和错误原文会先去掉凭据。没有可用的总管话题时会明确提示没有发送。
- 更新状态保存在数据目录的 `self-update.json`，内核重启后接着显示。

在终端里更新到公开版，效果相同，但不会等待正在运行的任务：

```bash
node "$HOME/.infinite-code/releases/current/scripts/deploy-release.mjs" --tag v0.2.12 --wait
```

加上 `--build-only` 只准备发布目录，不切换也不重启。
