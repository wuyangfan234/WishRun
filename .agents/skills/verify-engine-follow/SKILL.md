---
name: verify-engine-follow
description: Use when changing how ACP engines follow the CLI installed on this host (install identity, launch resolution, the follower, discovery's install check) or when adding a harness that must follow local upgrades.
---

# 本机版本跟随（#229）的改动与验收

## 先读哪里

- 口径与逐引擎来源：`harnesses/README.md`「本机版本跟随」。
- 代码：`src/harness/install-identity.mjs`（安装身份，不执行任何命令）、`src/harness/launch-resolver.mjs`（统一启动解析）、`src/harness/acp/follow.mjs`（每个安装一个适配器实例，换安装即轮换）、`src/harness/model-discovery.mjs` 里带 `installId` 的几处、`src/core/orchestrator.mjs` 的 `checkLocalInstalls`。
- 用例：`test/k229-follow-local.test.mjs`（真进程，假代理 `test/fixtures/fake-acp-agent.mjs`）。

## 不能破的五条

1. 换安装后，新调用只落在新安装的进程上；被替换的实例不再拉起进程、不再对外给版本/模型/能力。
2. 在飞回合在旧进程上结束；同一会话的下一个调用等它结束，之前新进程不被问及该会话。
3. 未确认的停止（#130）继续占着旧进程，该会话的新调用被拒绝，其他会话不受影响。
4. 新安装启动失败、要登录、协议不符：原因原样显示，调用以同一原因失败，不回退旧版本。
5. `INFINITE_CODE_FOLLOW_LOCAL=0`：不算身份、不轮换、npx 按固定版本、不传伴随变量。

## 新增一个 harness

- 只有 `launch` 的清单什么都不用写。
- npx/uvx 清单要跟随本机命令：`_meta["infinite-code"].follow.commands`。适配器包另带 CLI 的（claude、codex 这类）：`follow.companion = { env, commands }`，并先在该适配器包的源码里确认它确实读这个环境变量。
- 把它加进 `test/k229-follow-local.test.mjs` 顶部的 `SOURCES`（并改那条用例里的数量），否则矩阵用例会红；加进去之后它自动获得一条「本机升级后下一次调用用新版本、旧进程退出」的真进程用例。

## 三个取证脚本（`evidence/k229/`）

- `node evidence/k229/host-resolve.mjs`：只读，列出本机每个清单解析到什么、身份前 12 位；开关开/关各一张表。不启动引擎。
- `node evidence/k229/render.mjs <仓库绝对路径> <输出目录>`：真内核 + 假 CLI + 无头 Chromium，走「在飞回合中替换 → 切换 → 新版本起不来 → 恢复」，输出截图和时间线。改了界面文案或 `status.follow` 字段必须重跑并看图。
- `evidence/k229/mutations.json` + `./.agents/tools/mutate`（推荐，#241 起；旧脚本 `node evidence/k229/mutate.mjs <树> [from] [to]` 保留兼容）：逐处去掉一个判断，#229 用例必须变红。先 `./.agents/tools/mutate evidence/k229/mutations.json --lint` 校验锚点，再直接 `./.agents/tools/mutate evidence/k229/mutations.json` 自动创建三份隔离副本并链接 `frontend/node_modules` 按区间并行执行、首尾基线校验、240s 进程组超时定位卡住用例并退出自动清理。新增判断就给它加一条变异；存活的变异要么补用例，要么像 M11/M45 那样用 `equivalent.pairedWith` 加「两处同时去掉」证明是重复防线。

## 写用例时的坑

- 不要用 `slow<毫秒>` 的回合去等墙钟：并行负载下会和断言赛跑。用 `until=<文件>`，测试自己写文件放行。
- `fs.utimesSync` 恢复不了 stat 的纳秒位。要造「stat 完全一样、只有内容不同」的文件，先把 mtime 设成整秒再取基准。
- `node --test --test-timeout=N` 对整个测试文件也生效，不是只对单条用例；想截断挂死的变异，用外层进程组超时。
- 变异让调用永远等待时用例会挂住而不是失败：这算红，但要指出卡在哪条用例上（脚本已做）。
- 用例不能碰到本机真实 CLI：`PATH` 只给沙箱 `bin` 加系统目录，`HOME` 指向沙箱，需要某个引擎时用 `INFINITE_CODE_<引擎>_BIN` 指到假 CLI。

## 报告里要如实写的

- 假 CLI 跑过的路径写「假 CLI」，不写成真引擎验证；没有真跑过 `claude update` 就写未验证。
- 界面证据要有明暗和中英各至少一张，并报页面异常数与横向溢出像素。
