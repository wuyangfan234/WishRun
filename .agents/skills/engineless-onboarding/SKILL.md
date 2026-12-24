---
name: engineless-onboarding
description: 改首启向导、默认角色或「无引擎」路径时，用真实的空引擎夹具（只含 node 的 PATH + 临时 HOME）跑真内核与 Chromium 验收。
---

# 空引擎夹具与首启向导验收

## 何时用

- 改 `frontend/src/components/OnboardingModal.jsx`、`frontend/src/lib/onboarding.js`、`src/shared/demo-seed.mjs`。
- 改 `src/core/db.mjs` 的 `DEFAULT_BUILTINS` 或空库种子。
- 需要证明「没装任何引擎的机器」能走通某条路径。

## 夹具：真实的「一个引擎都没有」

`--no-engine` 只是不挂适配器，诊断仍会在本机 PATH 上找到已装的 CLI（报 `unknown`，向导会当作可选）。要让 `get-diagnostics` 真实报出全部 `not-installed`，内核进程必须看不到任何引擎命令：

- `PATH` 只放一个目录，里面只有指向 `process.execPath` 的 `node` 软链；
- `HOME` 指向临时目录（`detect-specs.mjs` 会额外搜 `~/.local/bin`、`~/.kimi-code/bin` 等 home 目录和全局 npm bin）；
- `/opt/homebrew/bin`、`/usr/local/bin` 与桌面应用副本是写死的绝对路径，`PATH`/`HOME` 都挡不住：用 `--import` 预载包一层 `fs.statSync`，让其中的引擎命令（从 `DETECT_SPECS` 推导，不手写名单）查不到。漏掉时，本机真装了的引擎一加清单，夹具断言就每次必红；
- 带 `INFINITE_CODE_SKIP_WEB_BUILD=1`，dist 由 `pretest` 预先构建。

先断言夹具本身：`[...new Set(diag.harnesses.map(h => h.status.state))]` 必须等于 `['not-installed']`，否则后面的断言测的不是空引擎。参考 `test/onboarding-render.test.mjs` 的 `startEnginelessKernel`。

## 必验项

1. 第 0 步：`guide-engine-missing` 出现，`guide-install-codex-acp` / `guide-install-dsh-acp` 文本与 `harnesses/<id>/harness.json` 推导出的安装命令一致。
2. 「稍后配置」跳过后，第 0 步徽章是「稍后配置」，序号圈不是对勾（跳过不等于完成）。
3. SSE 刷新（另建一个话题）后向导停在原步骤（`wasOpenRef` 语义）。
4. 末步摘要四角色顺序 `agent-chief, agent-builder, agent-reviewer, agent-assistant`；末步自动滚进可视区，「进入工作台」可见。
5. 完成后 `onboardingCompleted=true`，刷新页面向导不再出现，示例卡在看板上。
6. 英文界面向导内无汉字（`/\p{Script=Han}/u`）。
7. 有引擎的机器另跑一次（真 PATH、不带 `--no-engine`）：自动选中可用引擎，不出现 `guide-harness-unusable`。

## 坑

- HTTP RPC 返回 `{ ok, result }`，`seedDemoProject` 的 `call` 要返回 `result`；内核 `dispatchRpc` 直接返回结果。两种调用方都要包对。
- 命令里的包名（`@agentclientprotocol/codex-acp@2.14.1`）默认会在 `-` 和 `/` 后折行。现役做法是按空格拆词、每个词再在 `/` 后拆段，段内 `white-space: nowrap`，段间 `<wbr>`。断言用 Range 量每段 `getClientRects()` 只有一行，另断言 `scrollWidth <= clientWidth + 1`（不许横向裁切）。
- 截图看 `vision_analyze` 前用 `K71_SHOTS=<scratch 目录>` 让测试写图，别写进仓库。
- `src/shared/errors.mjs` 与 `docs/errors.md` 的 `firstSeen` 已采用稳定符号锚点（`文件#符号`），往 `src/core/db.mjs` 增删行不再导致锚点失效；仅在新增错误码或改名/移除错误码所在函数时同步两处（可运行 `node scripts/errors-registry.mjs --sync`）。
