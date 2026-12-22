# Worktree Tools (`.agents/tools/`)

本目录存放随仓库提交的可执行工程工具脚本（首行 shebang、第二行一句话说明、`chmod +x`），供主程、审查与验证会话在工作树根目录直接调用。本 README 为非可执行文档，不进入提示词脚本索引。

## 工具索引

| 工具 | 用途 | 常用调用 |
| --- | --- | --- |
| `./.agents/tools/mutate` | 通用隔离变异验证工具（`scripts/mutate-runner.mjs`）：按清单在隔离副本并行执行单点/多点变异、首尾基线、进程组超时定位卡住用例并输出结构化摘要 | `./.agents/tools/mutate <manifest.json> --lint` / `./.agents/tools/mutate <manifest.json>` |
| `./.agents/tools/run-with-temp` | 受管临时目录执行器（`scripts/run-with-temp.mjs`）：分配带卡号前缀且已登记的 `TMPDIR`，退出自删，替代裸 `TMPDIR=$(mktemp -d)` | `./.agents/tools/run-with-temp -- npm test` |
| `./.agents/tools/acp-permission-replay` | 只读回放 ACP 录帧，按工具与原因汇总权限应答 | `./.agents/tools/acp-permission-replay <frames.jsonl>` |
| `./.agents/tools/closure-deps` | 拆分工厂闭包（如 `createOrchestrator`）时列出待搬行区间引用的外层标识符（注入清单，标出定义行以判断是否需延迟查找），并核对新模块是否漏注入宿主作用域名、是否直接调用全局定时器（setTimeout/setImmediate/clear*/setInterval）或时钟（Date.now/performance.now）；启发式词法扫描，结论以测试为准 | `./.agents/tools/closure-deps scan src/core/orchestrator.mjs 100 200` / `./.agents/tools/closure-deps check src/core/<module>.mjs src/core/orchestrator.mjs` |
| `./.agents/tools/board-sync-bench` | 生产规模合成库下测量看板状态同步与渲染性能 | `./.agents/tools/board-sync-bench --seconds 20` |
| `./.agents/tools/core-bench` | 生产规模合成库下测量内核读写、调度与迁移耗时 | `./.agents/tools/core-bench --iters 300` |
| `./.agents/tools/memory-fts-bench` | 临时内核库里合成 300 和 3000 条记忆，测量[记忆首页任务相关性](../../docs/recall-baseline.md#记忆首页任务相关性298)的查询耗时、冷开库回填耗时、同步写入耗时与含自动索引的体积 | `./.agents/tools/memory-fts-bench --sizes 300,3000` |
| `./.agents/tools/recall-bench` | [只读召回基线、同卡双报告压缩对照、显式检索与记忆首页任务相关性对照](../../docs/recall-baseline.md) | `./.agents/tools/recall-bench --details`、`./.agents/tools/recall-bench --memory` |
| `./.agents/tools/render-lock-stress` | 多克隆并发跑 `npm test` 压测渲染锁命名空间隔离、机器级配额与超时 | `./.agents/tools/render-lock-stress 3` |
| `./.agents/tools/render-lock-trace` | 汇总 `IC_RENDER_TRACE=lock|1` 门禁日志的锁、机器级配额与浏览器清理统计 | `./.agents/tools/render-lock-trace run*.log` |
| `./.agents/tools/verify-webhook` | 临时内核与本地接收器端到端验证外部通知与证据脱敏 | `./.agents/tools/verify-webhook` |

> 仅限开发仓内部使用的专用工具随其对应源码一并排除在公开导出树之外，不在此表列举。

## 通用变异验证工具（`mutate`）速查

完整编写规范与坑点见 `.agents/skills/mutation-verify/SKILL.md`；实现在 `scripts/mutate-runner.mjs`。

### 常用命令

```bash
# 只读校验清单 schema 与全部变异锚点（不改仓库，不跑测试）
./.agents/tools/mutate <manifest.json> --lint

# 按清单配置在隔离副本中并行执行全部变异（自动链接配置的 node_modules，退出自删）
./.agents/tools/mutate <manifest.json>

# 局部抽检（按 ID、标签、1-based 序号区间）并输出结构化 JSON 报告
./.agents/tools/mutate <manifest.json> --only M01,M02 --json --out report.json
./.agents/tools/mutate <manifest.json> --from 1 --to 10 --parallel 2
./.agents/tools/mutate <manifest.json> --tag follow --timeout-ms 60000
```

### 清单 Schema（`infinite-code/mutation-manifest@1`）

```json
{
  "schema": "infinite-code/mutation-manifest@1",
  "name": "example-guards",
  "source": {
    "mode": "git-archive",
    "ref": "HEAD",
    "root": ".",
    "symlinks": ["frontend/node_modules"]
  },
  "test": {
    "mode": "node-test-files",
    "files": ["test/example.test.mjs"],
    "nodeArgs": ["--test-name-pattern=#241"],
    "fileConcurrency": 0
  },
  "execution": {
    "parallel": 2,
    "timeoutMs": 120000,
    "killGraceMs": 1500,
    "baseline": { "before": true, "after": true, "expectPassCount": 10 }
  },
  "mutations": [
    {
      "id": "M01",
      "name": "去掉单点守卫",
      "file": "src/example.mjs",
      "from": "if (!ok) return false\n",
      "to": "",
      "expectRed": ["rejects invalid input"]
    },
    {
      "id": "M02",
      "name": "行区间变异（带 expect 防漂移）",
      "file": "src/example.mjs",
      "lines": [12, 13],
      "expect": "if (limit > 0) return limit",
      "to": "if (false) return limit"
    },
    {
      "id": "M03",
      "name": "纵深防御单层等价项",
      "file": "src/a.mjs",
      "from": "if (!x) return\n",
      "to": "",
      "equivalent": { "reason": "b.mjs 仍有同层拦截；M04 同时去掉两处必须变红", "pairedWith": "M04" }
    },
    {
      "id": "M04",
      "name": "多处同时变异",
      "edits": [
        { "file": "src/a.mjs", "from": "if (!x) return\n", "to": "" },
        { "file": "src/b.mjs", "from": "if (!x) return\n", "to": "" }
      ]
    }
  ]
}
```

### 退出码

- `0`：全部基线通过，非等价变异全部变红（`RED` / `RED_TIMEOUT` 且满足 `expectRed`），等价变异通过且 `pairedWith` 联动校验通过（`--lint` 模式表示 schema 与锚点全部有效）。
- `1`：存在存活变异（`SURVIVED`）、基线失败（`BASELINE_FAIL` / `BASELINE_TIMEOUT`）、等价未验证或被杀（`EQUIVALENT_UNVERIFIED` / `EQUIVALENT_KILLED`）、预期失败名未命中（`UNEXPECTED_RED`）、锚点失效/空操作/还原不一致（`STALE` / `NOOP` / `RESTORE_MISMATCH`）。
- `2`：参数错误、清单读取或 schema 校验失败、安全路径拒绝或选择结果为空。
- `129` / `130` / `143`：收到 `SIGHUP` / `SIGINT` / `SIGTERM` 后已强杀子进程组并清理临时目录。
