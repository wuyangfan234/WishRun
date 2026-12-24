// @tier integration @area server files
// Regression locks for docs/adversarial-audit-round1.md (#73 adversarial audit, round 1).
// Each test was run on the pre-fix code first and failed there; see evidence/k73-adversarial-audit/.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { storeAttachment } from '../src/attachments.mjs'
import { createAuthGate, LOGIN_RATE_LIMIT } from '../src/auth.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {} }
// 1x1 PNG (each test recolours one byte so the sha256 dedupe never merges two fixtures).
const pngBytes = seed => {
  const buf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  return Buffer.concat([buf, Buffer.from([seed & 0xff])])
}
const audit = { actor: 'user', actorKind: 'user', source: 'ui' }
const DAY = 24 * 60 * 60 * 1000

// ---- F1: memory_history is part of the "any text column anywhere" reference scan

test('F1 direct: an attachment referenced only by memory_history counts as referenced', () => {
  const dataDir = makeTempRoot('ic-r1-f1a-')
  const core = createCoreEngine({ dataDir, log: quiet, startupRecovery: false, drainOnStartup: false })
  try {
    const att = storeAttachment({ db: core.db, dataDir, buffer: pngBytes(1), originalName: 'arch.png', claimedMime: 'image/png', scope: 'memory' }).attachment
    const mem = core.db.saveMemory({ scope: 'global', category: 'architecture', title: 'diagram', content: `see /api/attachments/${att.id}` }, audit)
    core.db.saveMemory({ id: mem.id, content: 'diagram moved elsewhere' }, audit)
    assert.doesNotMatch(core.db.getMemory(mem.id).content, new RegExp(att.id), 'precondition: the live row no longer references the image')
    assert.match(JSON.stringify(core.db.listMemoryHistory({ memoryId: mem.id })), new RegExp(att.id), 'precondition: history still does')
    assert.equal(core.db.isAttachmentReferenced(att.id), true)
    assert.equal(core.db.referencedAttachmentIds([att.id]).has(att.id), true)
  } finally {
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('F1 retention: an expired attachment that an undoable memory edit still references survives, undo keeps a working image', () => {
  const dataDir = makeTempRoot('ic-r1-f1b-')
  const core = createCoreEngine({ dataDir, log: quiet, startupRecovery: false, drainOnStartup: false })
  try {
    const kept = storeAttachment({ db: core.db, dataDir, buffer: pngBytes(2), originalName: 'kept.png', claimedMime: 'image/png', scope: 'memory' }).attachment
    const orphan = storeAttachment({ db: core.db, dataDir, buffer: pngBytes(3), originalName: 'orphan.png', claimedMime: 'image/png', scope: 'memory' }).attachment
    const mem = core.db.saveMemory({ scope: 'global', category: 'general', title: 'm', content: `![x](/api/attachments/${kept.id})` }, audit)
    core.db.saveMemory({ id: mem.id, content: 'text only now' }, audit)
    const [edit] = core.db.listMemoryHistory({ memoryId: mem.id })

    const res = core.db.runRetentionCleanup({ retentionDays: 30, now: Date.now() + 60 * DAY })
    // Reverse guard: a never-referenced expired orphan is still collected in the same pass.
    assert.equal(res.attachmentsDeleted, 1)
    assert.equal(core.db.getAttachment(orphan.id), null)
    assert.equal(existsSync(orphan.localPath), false)

    assert.ok(core.db.getAttachment(kept.id), 'history-referenced attachment row must survive retention')
    assert.equal(existsSync(kept.localPath), true, 'history-referenced attachment file must survive retention')
    const undone = core.db.undoMemoryHistory(edit.id, audit)
    assert.match(undone.memory.content, new RegExp(kept.id))
    assert.ok(core.db.getAttachment(undone.memory.content.match(/att-[0-9a-f]+/)[0]), 'the image the undo restored still exists')
  } finally {
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('F1 HTTP: DELETE /api/attachments/<id> answers 409 while only memory_history references it', async () => {
  const dataDir = makeTempRoot('ic-r1-f1c-')
  const core = createCoreEngine({ dataDir, log: quiet, startupRecovery: false, drainOnStartup: false })
  const srv = createStandaloneServer({ core, log: quiet })
  const { port } = await srv.listen(0)
  try {
    const att = storeAttachment({ db: core.db, dataDir, buffer: pngBytes(4), originalName: 'h.png', claimedMime: 'image/png', scope: 'memory' }).attachment
    const mem = core.db.saveMemory({ scope: 'global', category: 'general', title: 'h', content: `/api/attachments/${att.id}` }, audit)
    core.db.deleteMemory(mem.id, audit) // undoable 'delete' history row keeps the old content
    const r = await fetch(`http://127.0.0.1:${port}/api/attachments/${att.id}`, { method: 'DELETE', headers: { origin: `http://127.0.0.1:${port}` } })
    assert.equal(r.status, 409)
    assert.equal((await r.json()).code, 'ATTACHMENT_IN_USE')
    assert.equal(existsSync(att.localPath), true)
  } finally {
    await srv.close()
    core.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// ---- F2: behind --trust-proxy the login limiter keys on the address the trusted proxy appended

function fakeAuthDb() {
  let cfg = { enabled: true, username: 'admin', passwordHash: 'scrypt$x', secret: 'test-secret-value', sessionDays: 7 }
  return { getAuthConfig: () => ({ ...cfg }), updateAuthConfig: p => { cfg = { ...cfg, ...p }; return { ...cfg } } }
}

async function attemptLogin(gate, xff, remoteAddress = '127.0.0.1') {
  const req = { method: 'POST', headers: xff === undefined ? {} : { 'x-forwarded-for': xff }, socket: { remoteAddress } }
  let reply = null
  const res = { setHeader() {} }
  await gate.handle(req, res, '/api/login', gate.check(req, '/api/login'), {
    readJsonBody: async () => ({ username: 'admin', password: 'wrong-password' }),
    sendJson: (_r, status, body) => { reply = { status, code: body.code } },
  })
  return reply
}

test('F2 direct: a client cannot reset its login lock by rotating the left-most X-Forwarded-For entry', async () => {
  const gate = createAuthGate({ db: fakeAuthDb(), trustProxy: true, verifyPasswordFn: async () => false })
  const replies = []
  for (let i = 0; i < LOGIN_RATE_LIMIT.maxFails + 2; i++) {
    // nginx `proxy_add_x_forwarded_for` appends the real peer (203.0.113.7) after whatever the client sent.
    replies.push(await attemptLogin(gate, `10.0.0.${i}, 203.0.113.7`))
  }
  assert.deepEqual(replies.slice(0, LOGIN_RATE_LIMIT.maxFails).map(r => r.status), Array(LOGIN_RATE_LIMIT.maxFails).fill(401))
  assert.deepEqual(replies.slice(LOGIN_RATE_LIMIT.maxFails).map(r => r.code), ['AUTH_RATE_LIMITED', 'AUTH_RATE_LIMITED'])
})

test('F2 reverse guards: distinct real clients are limited separately; without trustProxy the header is ignored', async () => {
  const proxied = createAuthGate({ db: fakeAuthDb(), trustProxy: true, verifyPasswordFn: async () => false })
  for (let i = 0; i < LOGIN_RATE_LIMIT.maxFails; i++) await attemptLogin(proxied, '198.51.100.1')
  assert.equal((await attemptLogin(proxied, '198.51.100.1')).code, 'AUTH_RATE_LIMITED')
  assert.equal((await attemptLogin(proxied, '198.51.100.2')).status, 401, 'another client behind the same proxy is not locked out')

  const direct = createAuthGate({ db: fakeAuthDb(), trustProxy: false, verifyPasswordFn: async () => false })
  for (let i = 0; i < LOGIN_RATE_LIMIT.maxFails; i++) await attemptLogin(direct, `192.0.2.${i}`, '127.0.0.9')
  assert.equal((await attemptLogin(direct, '192.0.2.200', '127.0.0.9')).code, 'AUTH_RATE_LIMITED', 'socket address is the key')
})
