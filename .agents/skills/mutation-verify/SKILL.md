---
name: mutation-verify
description: 为护栏、状态机或回归用例做单点/多点变异红绿验证时，用 .agents/tools/mutate 配合清单文件在隔离副本并行运行、首尾基线校验、进程组超时定位卡住用例并核验等价项。
---

# 通用变异验证（`.agents/tools/mutate`）

实现在 `scripts/mutate-runner.mjs`，可执行入口在 `.agents/tools/mutate`。全流程只在受管隔离副本（`ic-k<N>-mutate-*`，经 `#150` 登记表管理并在退出或信号中断时自删）上改写文件，绝不触碰原始仓库或工作树。

## 何时使用

- 新增或修改核心护栏、状态机、权限/安全校验、并发控制或回归测试，需要证明「去掉任一判断，测试确实变红」。
- 存在纵深防御双层拦截，需要同时验证「单层去掉等价、两层同时去掉变红」（如 `#229` 的 `M11` + `M45`）。
- 变异可能导致调用永不返回（挂死），需要在进程组超时后自动定位卡住的具体用例名。

## 工作流

1. 编写 JSON 清单（`schema: "infinite-code/mutation-manifest@1"`），放在本卡取证目录或临时目录中。
2. 先跑只读校验，确认 schema 合法且全部锚点在目标树上唯一命中、无空操作、无越界路径：

```sh
./.agents/tools/mutate <manifest.json> --lint
```

3. 执行全量或区间并行变异验证：

```sh
./.agents/tools/mutate <manifest.json>
./.agents/tools/mutate <manifest.json> --parallel 3 --json --out /tmp/mutate-report.json
./.agents/tools/mutate <manifest.json> --only M01,M02 --source-mode working-tree
```

4. 读取摘要与退出码：只有退出码为 `0` 且 `survived=0`、`baselineFail=0` 才算全数咬住。出现 `SURVIVED` 时要么补用例，要么确认为纵深防御重复拦截并补一条多处同时变异作为 `pairedWith`。

## 清单关键字段

- `source`：
  - `mode`：`"git-archive"`（从已提交 `ref` 导出，默认于 Git 仓库）、`"working-tree"`（含未提交改动的隔离副本）或 `"copy"`（普通目录副本）。
  - `ref`：`git-archive` 使用的提交/分支（默认 `"HEAD"`）。
  - `symlinks`：复制到隔离树后以符号链接挂回的大目录（如 `["frontend/node_modules"]`，支持 `{ "path": "...", "required": true }`）。
- `test`：
  - `mode: "node-test-files"`（推荐）：直接以 `node [nodeArgs...] <file>` 并行运行各测试文件，实时流式输出 TAP，挂死时能精确定位到未结束的那条用例。
  - `mode: "command"`：运行任意测试命令（推荐传 `string[]` 参数数组避免 shell 转义；也支持 shell 字符串，经 `/bin/sh -c` 执行）。若使用 `node --test`，务必带 `--test-reporter=tap`。
  - `env` / `stripEnv`：注入或剔除子进程环境变量（支持 `PREFIX_*` 通配；运行器会自动剔除 `NODE_TEST_CONTEXT` 并为每个区间分配独立 `TMPDIR`）。
- `execution`：
  - `parallel`：区间并行度；也可通过 `slices` 显式划分区间（`{ from, to }` 或 `{ ids }`，须无重叠覆盖全部变异）。
  - `timeoutMs` / `killGraceMs`：单轮外层超时与 `SIGTERM` → `SIGKILL` 宽限（整组强杀，防止孙进程孤儿残留）。
  - `baseline`：`{ before: true, after: true, expectPassCount?, minPassCount? }`。任一区间首尾基线红即判定失败；首基线红会立即中止该区间（不产出假红）。
- `mutations[]`：
  - 文本替换：`{ file, from, to, occurrence? }`（默认 `occurrence: "unique"`，要求精确命中 1 次；支持 `"all"` 或正整数第 N 次）。
  - 行区间替换：`{ file, lines: [start, end], expect?, to }`（1-based 闭区间，强烈建议填 `expect` 防行号漂移）。
  - 多处同时变异：使用 `edits: [...]` 数组（可跨文件或同文件多处；同文件行区间禁止重叠）。
  - `expectRed`：可选字符串数组，要求失败用例名中必须包含全部指定片段，否则判 `UNEXPECTED_RED`。
  - `equivalent`：禁止裸写 `true`，必须写 `{ reason, pairedWith }`（联动核验对应配对变异在本次运行中确实变红）或显式 `{ reason, verify: "reason-only" }`。若标为等价却被测试杀掉，判 `EQUIVALENT_KILLED`。

## 路径安全与临时目录卫生

- 所有 `file`、`test.files`、`source.symlinks` 均校验为安全相对 POSIX 路径（拒绝绝对路径、`..`、反斜杠与指向副本外的符号链接）。
- 隔离副本与子进程 `TMPDIR` 统一放在受管根 `ic-k<N>-mutate-XXXXXX` 下（`makeRegisteredTemp` + 子进程组持有者登记）；正常结束、失败、超时及 `SIGINT`/`SIGTERM`/`SIGHUP` 都会先终止子进程组，再删除并仅在确认 `ENOENT` 后注销登记。`--keep` 保留副本供排障，同时注销登记避免卫生清扫静默删除。

## 常见坑

- **`node --test --test-timeout=N` 对整个测试文件也生效**：不要靠它截断挂死变异，改用清单 `execution.timeoutMs` 的外层进程组超时。
- **`node --test` 多文件模式会缓冲单文件输出**：要让挂死变异指明卡在哪条用例，优先用 `test.mode: "node-test-files"`（每个文件直接由 `node` 执行，跑完一条输出一条 TAP）。
- **未提交改动用 `--source-mode working-tree`**：默认 `git-archive` 只读取已提交的 `HEAD`，开发未提交时直接跑会看不到工作区改动。
- **部分抽检含 `pairedWith` 的等价项**：单独跑 `--only M11` 时因未包含 `M45` 会默认判 `EQUIVALENT_UNVERIFIED`；请一并传入 `--only M11,M45`（或仅在排障时加 `--no-verify-paired`）。
