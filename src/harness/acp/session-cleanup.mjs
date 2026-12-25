import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

export function probeDirectory(workspace) {
  const cwd = resolve(workspace, '.acp-probe')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return cwd
}

// Only a throwaway probe owns its history. Ordinary retirement releases resources
// without deleting history. Agents like Hermes advertise neither operation.
// Resolves to whether the session is released: false when the agent has no way to, or refused.
export async function releaseSession(request, caps, sessionId, { probe = false, log = console } = {}) {
  if (!sessionId) return false
  let released = Boolean(caps?.close)
  for (const action of ['close', 'delete']) {
    if (!caps?.[action] || (action === 'delete' && !probe)) continue
    try {
      await request(`session/${action}`, { sessionId }, { timeoutMs: 2000 })
    } catch (err) {
      if (err?.code === -32002) continue
      released = false
      log.warn?.(`[acp] session/${action} failed`, { code: err?.code })
    }
  }
  return released
}
