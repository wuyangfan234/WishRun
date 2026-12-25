// An ACP agent over stdio built like claude-agent-acp: every open session has an engine process of its own, that one has
// an MCP server below it, and the commands of a turn run below it too (#417). Not a test file. POSIX only.
//
// What it writes to $ENGINE_DIR:
//   <id>.pid, <id>-mcp.pid   the process of session <id> (s1, s2, …) and its MCP server, there before session/new answers
//   <name>.pid               a command, there before its prompt answers
//   <id>.json                what the session was told so far; it outlives the session's process, as Claude's transcript does
// What a test puts there:
//   forget       session/resume and session/load know no session
//   close-fails  session/close answers with an error and ends nothing
//   close-hold   session/close waits until the file is gone
//
// Env:
//   ENGINE_CAPS    what it advertises out of `load resume close` (default: all three)
//   ENGINE_SHARED  "1" → one process serves every session, as with Codex: MCP servers and commands run right below the engine
//
// A prompt is answered with `turns=<n>`, how many prompts this session remembers, and a sentence that makes it a delivery. A
// review prompt gets its verdict line; any other one leaves a file turn-<n>.txt when the session works in a Git worktree.
// Words in the prompt:
//   engine:run=<name>[@<dir>]   starts a command that the turn leaves running
//   engine:hold                 the turn goes on until session/cancel
//   engine:deaf                 as hold, and session/cancel is never answered
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const { ENGINE_DIR, ENGINE_CAPS = 'load resume close', ENGINE_SHARED } = process.env
const caps = ENGINE_CAPS.split(' ')
const open = new Map() // id -> { cwd, child, lines, mcp, held, deaf }
const file = name => join(ENGINE_DIR, name)
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const failure = (code, message) => Object.assign(new Error(message), { code })
let born = 0

// The session's process. Each line it reads starts a command; at the end of its input it takes its process group along.
const SESSION = `
pid() { echo "$2" > "$ENGINE_DIR/$1.pid.tmp" && mv "$ENGINE_DIR/$1.pid.tmp" "$ENGINE_DIR/$1.pid"; }
sleep 600 > /dev/null & pid "$1-mcp" $!
pid "$1" $$; echo ready
while read -r name dir; do (cd "\${dir:-.}" && exec sleep 600) > /dev/null & pid "$name" $!; echo started; done
kill 0`

async function start(id, cwd) {
  const session = { cwd }
  open.set(id, session)
  if (ENGINE_SHARED) {
    session.mcp = below(`${id}-mcp`, cwd)
    return
  }
  session.child = spawn('/bin/sh', ['-c', SESSION, 'session-engine', id], { cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: process.env })
  session.lines = createInterface({ input: session.child.stdout })[Symbol.asyncIterator]()
  await session.lines.next()
}

function below(name, cwd) {
  const child = spawn('sleep', ['600'], { cwd, stdio: 'ignore' })
  writeFileSync(file(`${name}.tmp`), String(child.pid))
  renameSync(file(`${name}.tmp`), file(`${name}.pid`))
  return child
}

async function run(session, name, dir = '') {
  if (!session.child) return below(name, dir || session.cwd)
  session.child.stdin.write(`${name} ${dir}\n`)
  return session.lines.next()
}

const memory = id => JSON.parse(readFileSync(file(`${id}.json`), 'utf8'))

async function restore({ sessionId, cwd }) {
  if (existsSync(file('forget')) || !existsSync(file(`${sessionId}.json`))) throw failure(-32002, `Resource not found: ${sessionId}`)
  if (!existsSync(cwd)) throw failure(-32603, `no such directory: ${cwd}`)
  await start(sessionId, cwd)
}

const handlers = {
  initialize: () => ({
    protocolVersion: 1, agentInfo: { name: 'session-engine', version: '1.0.0' },
    agentCapabilities: {
      loadSession: caps.includes('load'),
      sessionCapabilities: { ...(caps.includes('resume') ? { resume: {} } : {}), ...(caps.includes('close') ? { close: {} } : {}) },
    },
  }),
  async 'session/new'({ cwd }) {
    const sessionId = `s${++born}`
    writeFileSync(file(`${sessionId}.json`), '[]')
    await start(sessionId, cwd)
    return { sessionId }
  },
  'session/resume': restore,
  'session/load': restore,
  async 'session/prompt'({ sessionId, prompt }, id) {
    const session = open.get(sessionId)
    if (!session) throw failure(-32002, `Resource not found: ${sessionId}`)
    const text = prompt.map(block => block.text || '').join('\n')
    const told = [...memory(sessionId), text]
    writeFileSync(file(`${sessionId}.json`), JSON.stringify(told))
    for (const [, name, dir] of text.matchAll(/engine:run=([\w-]+)(?:@(\S+))?/g)) await run(session, name, dir)
    if (/engine:(hold|deaf)/.test(text)) {
      Object.assign(session, { held: id, deaf: text.includes('engine:deaf') })
      return undefined
    }
    const review = text.includes('VERDICT:')
    if (!review && existsSync(join(session.cwd, '.git'))) writeFileSync(join(session.cwd, `turn-${told.length}.txt`), `${told.length}\n`)
    const answer = `turns=${told.length}\n已经逐项核对完毕，结论是当前实现符合要求，相关文件都已保存在工作目录里，没有遗留问题。${review ? '\nVERDICT: APPROVED' : ''}`
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } } })
    return { stopReason: 'end_turn' }
  },
  'session/cancel'({ sessionId }) {
    const session = open.get(sessionId)
    if (session?.held === undefined || session.deaf) return
    send({ id: session.held, result: { stopReason: 'cancelled' } })
    session.held = undefined
  },
  async 'session/close'({ sessionId }) {
    while (existsSync(file('close-hold'))) await new Promise(resolve => setTimeout(resolve, 5))
    if (existsSync(file('close-fails'))) throw failure(-32603, 'cannot close')
    const session = open.get(sessionId)
    if (!session) throw failure(-32002, `Resource not found: ${sessionId}`)
    open.delete(sessionId)
    session.mcp?.kill()
    if (session.child) await new Promise(resolve => session.child.once('exit', resolve).stdin.end())
    return {}
  },
}

createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line)
  try {
    const result = await handlers[method]?.(params, id)
    if (id !== undefined && !(method === 'session/prompt' && result === undefined)) send({ id, result: result || {} })
  } catch (err) {
    if (id !== undefined) send({ id, error: { code: err.code || -32603, message: err.message } })
  }
}).on('close', () => process.exit(0))
