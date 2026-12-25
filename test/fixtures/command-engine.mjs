// An ACP agent over stdio that starts real processes, as a coding engine does for its sessions and tools (#414).
// Not a test file. POSIX only.
//
// Every process it starts, itself included, writes its PID to $ENGINE_DIR/<name>.pid once it can be signalled as
// described, and then sleeps (`sleep 600`). session/new starts `session-<n>` in the session's directory: the resident
// engine process claude-agent-acp keeps per session.
//
// Like Claude Code it starts to talk by itself when a command ends and no prompt is running.
//
// Env:
//   ENGINE_COMMANDS  the commands of a prompt whose text is not a list itself; `#` in a name is the prompt's number
//   ENGINE_STUBBORN  "1" → outlives stdin EOF and SIGTERM
//   ENGINE_DEAF      "1" → never answers session/cancel
//   ENGINE_DAEMON    a name → started with the engine, in a process group of its own (Hermes' shared gateway)
//   ENGINE_CHILD     a name → started with the engine, in its process group
// A prompt starts its commands and then runs until session/cancel. Each is { name, cwd?, stubborn?, wrapped? }:
//   stubborn  ignores SIGTERM
//   wrapped   runs under a shell that the engine kills on session/cancel, so the command itself is left to PID 1
import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const { ENGINE_DIR, ENGINE_COMMANDS = '[]', ENGINE_STUBBORN, ENGINE_DEAF, ENGINE_DAEMON, ENGINE_CHILD } = process.env
const sessions = new Map() // id -> { cwd, prompt, wrappers }
let prompts = 0

function start({ name, cwd, stubborn = false, wrapped = false, detached = false }) {
  const sleep = `${stubborn ? 'trap "" TERM; ' : ''}echo $$ > "$PID_FILE.tmp" && mv "$PID_FILE.tmp" "$PID_FILE"; exec sleep 600`
  return spawn('/bin/sh', wrapped ? ['-c', '/bin/sh -c "$1" & wait', 'sh', sleep] : ['-c', sleep], {
    cwd, detached, stdio: 'ignore', env: { ...process.env, PID_FILE: join(ENGINE_DIR, `${name}.pid`) },
  })
}

const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')

const handlers = {
  initialize: () => ({ protocolVersion: 1, agentInfo: { name: 'command-engine', version: '1.0.0' }, agentCapabilities: { sessionCapabilities: { resume: {} } } }),
  'session/new'({ cwd }) {
    const sessionId = `session-${sessions.size + 1}`
    sessions.set(sessionId, { cwd, wrappers: [] })
    start({ name: sessionId, cwd })
    return { sessionId }
  },
  'session/prompt'({ sessionId, prompt }, id) {
    const session = sessions.get(sessionId)
    const { text } = prompt[0]
    prompts++
    session.prompt = id
    for (const command of JSON.parse(text.startsWith('[{') ? text : ENGINE_COMMANDS)) {
      const child = start({ cwd: session.cwd, ...command, name: command.name.replace('#', prompts) })
      if (command.wrapped) session.wrappers.push(child)
      child.on('exit', () => {
        if (session.prompt !== undefined) return
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'A command ended.' } } } })
      })
    }
  },
  'session/cancel'({ sessionId }) {
    const session = sessions.get(sessionId)
    if (ENGINE_DEAF || session?.prompt === undefined) return
    for (const wrapper of session.wrappers.splice(0)) wrapper.kill('SIGKILL')
    send({ id: session.prompt, result: { stopReason: 'cancelled' } })
    session.prompt = undefined
  },
}

if (ENGINE_STUBBORN) {
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
}
if (ENGINE_DAEMON) start({ name: ENGINE_DAEMON, detached: true, stubborn: true })
if (ENGINE_CHILD) start({ name: ENGINE_CHILD, stubborn: true })
writeFileSync(join(ENGINE_DIR, 'engine.pid.tmp'), String(process.pid))
renameSync(join(ENGINE_DIR, 'engine.pid.tmp'), join(ENGINE_DIR, 'engine.pid'))

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  const result = handlers[method]?.(params, id)
  if (id !== undefined && method !== 'session/prompt') send({ id, result: result || {} })
}).on('close', () => { if (!ENGINE_STUBBORN) process.exit(0) })
