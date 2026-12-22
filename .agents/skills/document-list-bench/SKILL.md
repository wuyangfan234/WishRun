---
name: document-list-bench
description: 优化知识库列表、目录指纹或显式检索时，分开测量 SQLite 返回正文、首屏传输和 Chromium 交互，用合成库复核权限、深链与编辑。
---

# 知识库列表对照

- 改码前先在当前工作树核对 HEAD。只用合成数据。使用 `./.agents/tools/run-with-temp --card <卡号> -- ./.agents/tools/document-list-bench`，把标准输出保存到本卡证据目录。每档含 3 篇约 19.9 万字符长文。工具按是否存在 `listDocumentsPage` 选择新旧接口，`phase` 表示接口代际，版本以实际提交为准。
- 每条路径在独立进程中测量。冷样本取 10 次重开连接的首次调用，暖样本取预热后 20 次调用，均含序列化。冷样本没有清空系统文件缓存。单独一轮跟踪 SQLite 语句返回 JS 的 `content` 与 `head` 字节，不代表磁盘读取量。相关性检索需要遍历可见正文，并为命中页生成脱敏片段。
- 复测时比较 `corpus` 和四条路径的 `digest`。提示词输出含已知文档指纹。列表结构变化允许摘要值不同，其余差异要解释。核对同长度文尾修改、同时间戳分页和去掉不可见文档之后响应是否一致。
- 真渲染先构建 `npm run build:web`，再通过 `run-with-temp` 跑 `node --test test/k294-documents-render.test.mjs`。默认使用 43 篇，不写图。另设 `IC_K294_EVIDENCE=after` 可用 300/3000 篇各运行 6 轮，`before` 供没有服务端分页的旧实现使用。设置 `IC_K294_OUT` 为本卡在 `evidence/` 下独立的目录名，避免覆盖历史对照。使用共享 Chromium 的 `renderTest` 和 `observeInPage`，统计实际响应字节、首屏请求数和 DOM 就绪 P95。将同状态旧新截图交给用户确认。
