---
name: webhook-verification
description: 修改 infinite-code 外部通知（飞书 / Server酱）时，用临时内核、本地接收器与 Chromium 核验去重、投递隔离、脱敏和看板深链。
---

1. 在当前工作树运行 `npm run build:web` 和 `node --test test/k38-webhook-notify.test.mjs`。接收器只监听回环地址，飞书签名用本轮随机值在内存内校验。不要将请求头、原始 URL、请求体或数据库写入证据目录。
2. Server酱 用本机假 sctapi：设 `INFINITE_CODE_SERVERCHAN_BASE=http://127.0.0.1:<port>`（仅测试用，不进 UI/文档），断言请求路径是 `/<SendKey>.send`。夹具只用假 key（形如 `SCT` + 一串 0 + `fakekey`），仓库内不得出现真实 SendKey。内核子进程继承该环境变量，`scripts/verify-notifications.mjs` 已按此接线。
3. 从真实状态变化验证触发点。合入用临时仓库、文件写入适配器、真实门禁和 Git 合入。接收器先保留响应，确认合入 RPC 已返回且 main 的提交与卡片一致，再结束响应并断言恰好收到一次。该用例只验证内核链路，不代表外部引擎或真实微信/飞书验收。
4. 测试聚合和退避时注入 `clock` 与 `notificationSleep`，分别检查请求次数、首条记录的累计次数和超窗后的同码失败。请求超时保留一个真实挂起的本地连接，同时确认另一通道可以成功。
5. 运行 `node scripts/verify-notifications.mjs`。脚本使用临时目录，默认重建 `evidence/k38-webhook-notify/` 中的中英文截图和 `render.json`；卡内验收不想动 evidence/ 时设 `VERIFY_NOTIFICATIONS_OUT=<scratch 目录>`。核对 1440 和 390 宽的溢出列表为空，配置保存没有触发外发，测试按钮仅发送一次，SendKey 回显 `SCT****`，注册链接原样为 `https://sct.ftqq.com/r/1000083`，部署提醒的 desp 看板链接打开目标卡片。
6. 改动 `src/` 中 `code: 'XXX'` 字面量或其所在符号名时，同步 `src/shared/errors.mjs` 与 `docs/errors.md`（可用 `node scripts/errors-registry.mjs --sync`，`test/errors-registry.test.mjs` 守门）；纯源码行移动不再影响稳定符号锚点 `firstSeen`。新增通知相关列仍放在 `webhook-notify.mjs` 内幂等 `ALTER TABLE`，避免在 `db.mjs` 中段插列。
7. 英文词典 `en.js` 不允许出现汉字（k36 扫描），品牌名在英文里写 `ServerChan`。提交前运行 `npm test` 和 `node scripts/redact-evidence.mjs`。
