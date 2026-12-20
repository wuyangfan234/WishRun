---
name: stream-json-harness
description: Use when adding or debugging a stream-json (one process per prompt, JSON lines) harness in infinite-code.
---

# 接入 / 排查 stream-json 族 harness（#65）

## 判族

- CLI 有 ACP 入口（`<cli> acp`、`--acp`）→ 走 ACP 族，写普通 `harness.json`，不要用本族。
- CLI 只有「一次性 prompt + 逐行 JSON」（`-p --output-format stream-json`、`exec --json`、`-x --stream-json`）→ 本族：
  `_meta["infinite-code"].protocol = "stream-json"`，适配器 `src/harness/stream-json/adapter.mjs`。

## 写清单（`harnesses/<id>/harness.json`）

1. `launch.command` 必填（不支持只有 `distribution` 的条目）；prompt 走参数时 `launch.args` 里恰好一个 `{{prompt}}`，走 stdin 时不能有。
2. `streamJson.dialect` 选 `claude | codex | cursor | antigravity | zcode`（`src/harness/stream-json/dialects.mjs`）。没有对应方言就先加方言 + 用真录制做单测，不要硬套。
3. 能力矩阵必须如实：`loadSession=false`、`resumeSession=false`、`interject=false`、`checkpoint="restart"`；`compaction` 只写上游声明的。
4. 每会话 MCP：CLI 能用参数接 MCP 时写 `streamJson.mcpArgs`（占位符 `{{mcpConfigJson}}` / `{{mcpServersJson}}` / `{{mcpName}}` / `{{mcpUrl}}` / `{{mcpUrlJson}}`），并把 `http_mcp` 设为 true；不能就留空 + `http_mcp=false`，内核会以 `HARNESS_MCP_UNSUPPORTED` 拒绝开会话（这是有意的，不许绕过）。
5. 写 `envAllowlist`（HOME、PATH、TMPDIR、LANG + 该 CLI 的 key 名），否则子进程继承全部 env。
6. 超时只收 `initializeMs`（`--version` 握手与首行 JSON）、`idleMs`、`exitGraceMs`、`mcpListedMs`；未登录会卡在交互登录的 CLI（amp）靠 `initializeMs` 兜住。

## 真测

- `node evidence/k65/real-chain.mjs --scratch <dir> <id>` 跑真进程（握手 → 带 MCP 的工具回合 → 重开）。没装的 CLI 优先装进 scratch：npm 包用 `npm --prefix <scratch>/npm install --registry https://registry.npmjs.org`（本机默认镜像会落后），curl 安装脚本用 `HOME=<scratch>/x-home` 隔离；不碰用户 PATH 与 shell rc。
- 只有模拟器（`test/fixtures/stream-json-mock.mjs`）跑过的路径，报告里必须标「模拟器」，不能写成真 CLI 验证。
- 坑：`claude -p` 会被用户级 `~/.claude/settings.json` 的 env 覆盖网关地址，取证时加 `--setting-sources project`；codex 走自定义网关用 `-c model_provider=… -c model_providers.<n>.env_key=…`。

## 改代码后

- 新增错误码字面量必须写成 `code: '<NAME>'` 才会被 `scripts/errors-registry.mjs` / `test/errors-registry.test.mjs` 扫到；符号改名或首现位置变化时运行 `node scripts/errors-registry.mjs --sync`（纯行号移动无需重算）。
- `HARNESS_STREAM_ERROR` 是包裹型码（`src/shared/failure-classifier.mjs` WRAPPER 集合）：错误文本先走规则表，所以错误 message 里要带 CLI 原文与 stderr 尾部。
