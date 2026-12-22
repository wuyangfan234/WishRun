---
name: memory-governance
description: 修改 infinite-code 记忆首页、审核权限或整理逻辑时，在隔离内核验证首轮输入、会话身份和原文溯源。
---

1. 在当前工作树运行 `npm run build:web` 和 `node --test test/k37-memory-governance.test.mjs test/k62-memory-governance.test.mjs test/orca-upgrade.test.mjs`。测试会在临时目录启动回环内核和 MCP 桥，无需接入模型。
2. 验收首轮看 `--no-engine project=...` 诊断行。它从新 Agent 的会话消息读取首条输入。仅记录规范 ID 和测试短句，完整主程输入包含本轮记忆令牌。模型是否理解或执行规范须另行实测。
3. 首页计数包含分组、围栏和提示。检查 `src/core/memory-home.mjs` 返回的 `memories` 保持原始正文，`knownMemory` 只对原文计算哈希。缩小预算后用 `get_memory` 核实长文末段。
4. 权限测试用独立的总管话题、主程和审查会话。分别检查本项目生效、全局待审、跨项目与提示词写入被拒。合并批次末尾插入跨作用域组，确认前面的合并、归档和报告一起回滚。
5. 在临时实例的「设置 → 记忆」验证筛选、待审、冲突、归档恢复和整理报告。最终跑 `npm test`，保持旧索引与简报回归通过。
6. 改动首页顺序、任务上下文或 `memories_fts` 索引时，运行 `./.agents/tools/run-with-temp --card <卡号> -- node --test test/k298-memory-relevance.test.mjs test/k290-injection-diagnostics.test.mjs`。逐项比较旧首页能带上的规范、硬约束和可见正文长度。用恰好填满的首页验证 `no_room` 排版回退。无任务或 `INFINITE_CODE_MEMORY_RELEVANCE=off` 时核对文本逐字节不变。
7. 验索引时，在写入返回后直接查映射表和 `MATCH`，先测最后一条归档或删除，再检查重启和回滚。用已重建的多项目库拦截 SQL 返回值，确认词频聚合前已限定可注入文档。另建同名外来表，验证重建保留原表、附件扫描能找到仅在该表出现的引用。只在隔离库调用 `rebuild-memory-index`，归属冲突时应保留原表并降级。离线对照按 `recall-bench` 技能执行。
