---
name: recall-bench
description: 比较 WishRun 召回选择器、记忆首页或知识库目录改动时，离线重放固定问题，分别核对入口、可见答案、取原文与权限边界。
---

# 离线召回对照

1. 读取 `docs/recall-baseline.md` 和 `.agents/tools/recall-bench`。在仓库根运行 `./.agents/tools/recall-bench --train --details`，只使用训练集比较候选。实验使用合成行和只读处理器，不连接真实内核、不打开库。
2. 固定语料、角色、查询片段和预算。候选与现状走相同输入，按题号比较前五相关 ID、首个答案名次和取原文名次。只给实际呈现的文字计直接答案分。不可用金标筛选候选。
3. 候选冻结后运行 `./.agents/tools/recall-bench --details`，对照全套快照摘要。分别列出训练与留出集分子、分母和退步题号。若输入变化，单独标注并重跑两侧。
4. 核对越界标题、ID、数量、摘要泄露均为零，双入口逐一取回原文，已知 ID 与指纹无损且无误删。用 `./.agents/tools/run-with-temp --card <卡号> -- node --test test/k291-recall.test.mjs` 复核。离线成绩不能代替线上验证。

## 显式查询

1. 默认命令固定回放 #291 的字面查询。比较混合检索时运行 `./.agents/tools/recall-bench --query --train --details`。三种排序使用相同的权限、查询与语料，按训练集预选候选并先冻结题集、参数和启用判据。
2. 冻结后用 `./.agents/tools/recall-bench --query --details` 核对 `snapshot`、`gate` 和 `checks`，分别汇报原题、补充题与合并留出集的 Hit@5、MRR、无答案拒绝率及退步题号。不可用留出结果重新选择候选。
3. 运行 `./.agents/tools/run-with-temp --card <卡号> -- node --test test/k293-knowledge-search.test.mjs test/k291-recall.test.mjs`。比较剔除禁止行前后的完整响应，包含片段、来源、排序与截断。用隔离 SQLite 验证筛选、卡号关联和分页。

## 记忆首页任务相关性

1. 调整任务相关性的分词、门槛、权重或小节下限时，先运行 `./.agents/tools/recall-bench --memory --train --details` 和 `./.agents/tools/recall-bench --memory --sweep`。只用训练题比较候选，先提交参数和判据。
2. 冻结后运行 `./.agents/tools/recall-bench --memory --details`，核对 `snapshot` 和各配置的 `gate.passed`。分别汇报 `dense` 与 `lean` 的命中任务、非规范召回、规范保留、无关题进入任务区的条数和任务区精度，列出未带全和误入的题号。判据未通过就保留旧顺序为默认值。
3. 运行 `./.agents/tools/run-with-temp --card <卡号> -- node --test test/k298-memory-relevance.test.mjs test/k290-injection-diagnostics.test.mjs`，再用 `./.agents/tools/memory-fts-bench` 记录 300 和 3000 条时的耗时与索引体积。核对冷开库回填条数、同一首页两条路径的输出，以及按 `sqlite_schema.tbl_name` 汇总的 `dbstat` 体积（含映射表的自动索引）。排名统计量只能来自调用者可注入的行，预览和诊断不得写库。
