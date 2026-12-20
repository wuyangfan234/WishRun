---
name: verify-topic-executor
description: 在隔离内核复核同一话题切换真实执行者时的消息归属、附件、停止和重启恢复。
---

# 话题执行者验证

先运行 `npm run build:web` 和 `node --test test/topic-executor.test.mjs`。检查 Chromium 用例确实执行。真实引擎验证会消耗模型额度，使用无敏感信息的短消息，关闭备用切换，不建卡、不派工。

## 启动隔离实例

使用已配置模型且不含生产 MCP 的临时 Hermes 环境。下面的 `PROBE_HERMES_HOME` 指向该目录。其他 CLI 沿用本机登录。两次启动都用同一组目录，端口每次从启动日志读取。

```sh
./.agents/tools/run-with-temp --keep -- sh -c '
  root="$TMPDIR"
  INFINITE_CODE_HOME="$root" HERMES_HOME="${PROBE_HERMES_HOME:?需要隔离的 Hermes 配置目录}" \
    node main.mjs --host 127.0.0.1 --port 0 --mcp-port 0 \
      --data-dir "$root/data" --workspace "$root/workspace"
'
```

上述命令会创建带前缀的隔离目录并在退出时打印路径（`--keep` 便于第二次启动复用同一目录）；两次验证结束且核对完日志后手工删除该目录。不要裸用 `root=$(mktemp -d)` 遗留无归属临时目录。

写入前核对 `/api/system/info` 的 `dbPath`。在临时团队里设置总管和两个不同引擎的执行者。使用明确的话题标题，避免自动标题带入首条标记。固定同一个话题，按以下步骤验证。

1. 总管 → 执行者 A → 总管 → 执行者 B。每个身份首次发送一个独立随机标记，要求仅列出当前对话可见的所有标记，不调用工具。两位执行者各附一个无敏感信息的文本文件和相对链接。切回时不重复提供标记。
2. 分别让三路生成长文本。确认已有 `session/prompt` 后在界面停止，对照 `logs/acp-frames*.jsonl` 的 `session/cancel`、对应请求的 `cancelled` 与 `kernel.sqlite` 的 `runs.status`。另记内核进程退出耗时。
3. 正常停止临时内核，再调用 `start_topic_probe`。打开同一话题，逐一要求复述近期摘要中出现过的标记，明确包含助手回复。核对 `sessions.session_role`、`agent_id`、`cwd`、内核会话 ID 和实际 ACP 输入。区分内核会话复用、底层新建和有限历史窗口。
4. 回到 A，另建话题。对照 `get-state`、侧栏选中行、`[data-testid=topic-executor]` 的值、首项和可见胶囊。刷新时记录 URL 的 `topic` 参数与实际话题 ID，避免把打开另一个话题误判为继承选择。

用 `topic_messages.run_id` 关联回复和 `runs.id`，以引擎、时间和请求正文核对 ACP 帧。只导出测试标记、时间、回合状态和脱敏会话标识。原始帧、配置和数据库留在隔离目录。异常先用单引擎对照复现，区分登录、模型回答与跨引擎故障。
