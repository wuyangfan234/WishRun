// Loaded by Pi itself (`pi --extension <this file>`), never imported by the kernel.
//
// Pi runs tools without asking anyone, and its RPC protocol has no approval frame. This extension adds the missing step:
// its tool_call handler asks the kernel through ctx.ui.confirm (an extension_ui_request on stdout) and blocks the call
// unless the answer is an explicit yes. Everything else blocks: a dismissed dialog resolves to false, and Pi blocks the
// tool when a tool_call handler throws (AgentSession._beforeToolCall).
// It also connects the MCP servers of the kernel session, so the user's own mcp.json is not needed or read.
//
// The import below is resolved by Pi's extension loader (jiti aliases), not from this repository.
import { createMcpExtension } from '@earendil-works/pi-coding-agent'

const ENV = 'INFINITE_CODE_PI_GATE'
const STATE = Symbol.for('infinite-code.pi-gate')
const MAX_FIELD_CHARS = 4096
const MAX_REQUEST_CHARS = 1024 * 1024
const BLOCKED = 'Blocked by the permission policy of this session. A read-only session may read files, run commands that do not write, and call read-only kernel tools. Do not retry the same call.'

// Pi may run this factory more than once per process. The variable is removed on first use, because Pi hands its own
// environment to every shell command and the MCP address carries the session token.
function settings() {
  const raw = process.env[ENV]
  delete process.env[ENV]
  if (raw) globalThis[STATE] = JSON.parse(raw)
  if (!globalThis[STATE]) throw new Error(`${ENV} is not set: this extension only runs under the infinite-code kernel`)
  return globalThis[STATE]
}

// A command is sent whole, since the policy decides on it. Other long fields (file contents) are shortened.
const shorten = (key, value) => (typeof value === 'string' && key !== 'command' && value.length > MAX_FIELD_CHARS ? `${value.slice(0, MAX_FIELD_CHARS)}…` : value)

export default async function infiniteCodeGate(pi) {
  const { key, servers } = settings()
  pi.on('tool_call', async (event, ctx) => {
    const request = JSON.stringify({ toolCallId: event.toolCallId, toolName: event.toolName, input: event.input }, shorten)
    if (request.length > MAX_REQUEST_CHARS) return { block: true, reason: 'The tool arguments are too large to be checked against the permission policy.' }
    const allowed = await ctx.ui.confirm(key, request, { signal: ctx.signal })
    return allowed === true ? undefined : { block: true, reason: BLOCKED }
  })
  if (servers.length) {
    await createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) })(pi)
    for (const { name, config } of servers) pi.registerMcpServer(name, config)
  }
  // Pi emits session_start before it reads stdin, so this frame always precedes the first command response.
  pi.on('session_start', (_event, ctx) => { ctx.ui.setStatus(key, 'ready') })
}
