import { waitUntil } from './deterministic.mjs'

let visit = 0

// 每格只导航一次。在应用首次读取偏好前写入目标源，null 表示恢复默认。
// 同一 URL 也可能连续加载，等本次文档就绪后撤掉脚本，后续刷新仍读取真实保存值。
export async function openWithPreferences({ send, evaluate }, url, preferences, signal) {
  const mark = ++visit
  const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `if (window === top && location.origin === ${JSON.stringify(new URL(url).origin)}) {
      for (const [name, value] of Object.entries(${JSON.stringify(preferences)})) {
        const key = 'infinite-code:' + name
        if (value === null) localStorage.removeItem(key)
        else localStorage.setItem(key, value)
      }
      window.__matrixVisit = ${mark}
    }`,
  })
  try {
    const { errorText } = await send('Page.navigate', { url })
    if (errorText) throw new Error(errorText)
    await waitUntil(() => evaluate(`window.__matrixVisit === ${mark} &&
      !!document.querySelector('.ic-shell[data-ic-ready="true"] :is(.ic-topbar, .ic-chat-header)') &&
      document.documentElement.lang.startsWith(${JSON.stringify(preferences.locale)})`),
    { label: `应用就绪 ${url} (${preferences.locale})`, timeoutMs: 10_000, signal })
  } finally {
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }
}

// 先卸载脚本和 SSE，再关闭本轮服务。下一个子用例复用浏览器，独立建库和监听端口。
export async function closePageServer(server, pages, signal) {
  try {
    await Promise.all(pages.map(async page => {
      await page.send('Page.navigate', { url: 'about:blank' })
      await waitUntil(() => page.evaluate("location.href === 'about:blank' && document.readyState === 'complete'"),
        { label: '上个文档已卸载', signal })
    }))
  } finally {
    const closing = server.close()
    server.server.closeAllConnections()
    await closing
  }
}
