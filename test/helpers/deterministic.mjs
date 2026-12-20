// Shared deterministic test synchronization helpers (zero third-party dependencies).
// Replaces wall-clock guesses (`slow<ms>`, fixed `setTimeout`, single-shot rAF) with explicit
// cross-process file gates, in-process deferred gates, bounded condition waits, and in-page
// MutationObserver / CSS-settle / mid-exit probes.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inspect } from 'node:util'

function atomicWrite(path, content) {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(tmp, String(content))
  renameSync(tmp, path)
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

/**
 * Bounded async/sync condition waiter for unit and process tests.
 * Supports `waitUntil(fn, { timeoutMs, intervalMs, label, signal })` or `waitUntil(fn, timeoutMs, label)`.
 */
export async function waitUntil(fn, options = {}, legacyLabel) {
  const opts = typeof options === 'number'
    ? { timeoutMs: options, label: legacyLabel }
    : (typeof options === 'string' ? { label: options } : (options || {}))
  const timeoutMs = opts.timeoutMs ?? 10_000
  const intervalMs = opts.intervalMs ?? 15
  const label = opts.label ?? 'condition'
  const signal = opts.signal
  signal?.throwIfAborted()
  const deadline = performance.now() + timeoutMs
  let last
  for (;;) {
    try {
      const value = await fn()
      signal?.throwIfAborted()
      if (value) return value
      last = `result=${inspect(value)}`
    } catch (err) {
      signal?.throwIfAborted()
      if (err?.fatal) throw err
      last = `error=${err?.stack || inspect(err)}`
    }
    const left = deadline - performance.now()
    if (left <= 0) break
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, Math.min(intervalMs, Math.max(1, left)))
      signal?.addEventListener('abort', done, { once: true })
    })
    signal?.throwIfAborted()
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}; last ${last}`)
}

/**
 * Cross-process file handshake gate: child writes `readyPath` when it reaches the observed point,
 * then blocks until the test calls `release()` to create `releasePath`.
 */
export function createFileGate(dir, name = 'gate') {
  const readyPath = join(dir, `${name}.ready`)
  const releasePath = join(dir, `${name}.release`)
  const gate = {
    readyPath,
    releasePath,
    readyToken: `ready=${readyPath}`,
    untilToken: `until=${releasePath}`,
    promptTokens: `ready=${readyPath} until=${releasePath}`,
    isReady: () => existsSync(readyPath),
    isReleased: () => existsSync(releasePath),
    readReady: () => (existsSync(readyPath) ? readFileSync(readyPath, 'utf8') : ''),
    markReady(content = '1') {
      atomicWrite(readyPath, content)
    },
    release(content = '1') {
      atomicWrite(releasePath, content)
    },
    reset() {
      rmSync(readyPath, { force: true })
      rmSync(releasePath, { force: true })
    },
    waitReady({ timeoutMs = 15_000, intervalMs = 15, label = `${name} ready`, signal } = {}) {
      return waitUntil(() => existsSync(readyPath), { timeoutMs, intervalMs, label, signal })
    },
    waitReleased({ timeoutMs = 15_000, intervalMs = 15, label = `${name} released`, signal } = {}) {
      return waitUntil(() => existsSync(releasePath), { timeoutMs, intervalMs, label, signal })
    },
    /**
     * POSIX `/bin/sh` snippet: atomically publishes `readyPath`, waits until `releasePath` exists
     * (bounded by `maxPolls * 0.02s`), then executes `body`.
     */
    shWait(body = '', { ready = true, maxPolls = 1500 } = {}) {
      const rTmp = shellQuote(`${readyPath}.tmp`)
      const rDst = shellQuote(readyPath)
      const gDst = shellQuote(releasePath)
      const lines = []
      if (ready) lines.push(`printf 'ready\\n' > ${rTmp} && mv ${rTmp} ${rDst}`)
      lines.push(`n=0; while [ ! -f ${gDst} ] && [ "$n" -lt ${maxPolls} ]; do sleep 0.02; n=$((n+1)); done`)
      if (body) lines.push(body)
      return lines.join('\n')
    },
    /**
     * Cross-platform Node CLI command string (suitable for project `testCommand` or child spawns):
     * writes a tiny `.cjs` helper into `dir` so the command stays short (< 200 chars, well under
     * the 500-char `testCommand` limit) and free of shell-quoting issues. The helper atomically
     * publishes `readyPath`, polls until `releasePath` exists (or `maxMs`), then exits.
     */
    nodeWaitCommand({ exitCode = 0, stdout = '', pollMs = 20, maxMs = 60_000, ready = true } = {}) {
      const scriptPath = join(dir, `${name}-wait.cjs`)
      const body = [
        "const fs = require('node:fs')",
        ready ? `const r = ${JSON.stringify(readyPath)}; fs.writeFileSync(r + '.tmp', String(process.pid)); fs.renameSync(r + '.tmp', r)` : '',
        `const g = ${JSON.stringify(releasePath)}`,
        `const until = Date.now() + ${Number(maxMs)}`,
        `const t = setInterval(() => {`,
        `  if (fs.existsSync(g) || Date.now() >= until) {`,
        `    clearInterval(t)`,
        stdout ? `    process.stdout.write(${JSON.stringify(String(stdout))})` : '',
        `    process.exit(${Number(exitCode)})`,
        `  }`,
        `}, ${Number(pollMs)})`,
      ].filter(Boolean).join('\n') + '\n'
      writeFileSync(scriptPath, body)
      return `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`
    },
  }
  return gate
}

/**
 * In-process async gate: `enter()` records arrival and awaits `release()` / `releaseOne()`.
 * Ideal for holding intercepted RPCs (e.g. `get-state`) or mock adapter turns without wall-clock sleeps.
 */
export function createDeferredGate({ open = false } = {}) {
  let isOpen = Boolean(open)
  let enteredCount = 0
  const parked = []
  const arrivalWaiters = []

  const notifyArrivals = () => {
    for (let i = arrivalWaiters.length - 1; i >= 0; i--) {
      if (enteredCount >= arrivalWaiters[i].count) {
        const waiter = arrivalWaiters.splice(i, 1)[0]
        waiter.resolve(enteredCount)
      }
    }
  }

  return {
    get enteredCount() { return enteredCount },
    get parkedCount() { return parked.length },
    get isOpen() { return isOpen },
    enter() {
      enteredCount += 1
      notifyArrivals()
      if (isOpen) return Promise.resolve()
      const d = Promise.withResolvers()
      parked.push(d)
      return d.promise
    },
    waitEntered(count = 1, { timeoutMs = 10_000, label = `gate arrival #${count}` } = {}) {
      if (enteredCount >= count) return Promise.resolve(enteredCount)
      return new Promise((resolve, reject) => {
        const entry = { count, resolve: v => { clearTimeout(timer); resolve(v) } }
        const timer = setTimeout(() => {
          const idx = arrivalWaiters.indexOf(entry)
          if (idx >= 0) arrivalWaiters.splice(idx, 1)
          reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label} (entered=${enteredCount})`))
        }, timeoutMs)
        arrivalWaiters.push(entry)
      })
    },
    releaseOne(value) {
      const next = parked.shift()
      if (!next) return false
      next.resolve(value)
      return true
    },
    release(value) {
      isOpen = true
      while (parked.length) parked.shift().resolve(value)
    },
    close() {
      isOpen = false
    },
  }
}

/** Expression resolving after `n` animation frames (for paint/layout commits, not async state polling).
 *  Falls back to a macrotask turn when `document.hidden` is true because Chromium pauses rAF in background tabs. */
export function waitFramesExpr(n = 2) {
  const count = Math.max(1, Number(n) || 1)
  return `new Promise(resolve => { if (document.hidden) { setTimeout(() => resolve(true), 0); return } let left = ${count}; const step = () => { if (document.hidden || --left <= 0) resolve(true); else requestAnimationFrame(step) }; requestAnimationFrame(step) })`
}

export const settleFrames = (evaluate, n = 2) => evaluate(waitFramesExpr(n))

/**
 * Browser-side expression checking that `selector` exists, matches `extraExpr`, has no running
 * CSS animations/transitions (including on its enclosing view-panel), and holds identical bounding
 * coordinates across two animation frames.
 */
export function settledDomExpr(selector, extraExpr = 'true') {
  return `new Promise(resolve => {
    const read = () => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el || !(${extraExpr})) return null
      const panel = el.closest('[data-view-panel]')
      const anims = [...(el.getAnimations ? el.getAnimations() : []), ...(panel?.getAnimations ? panel.getAnimations() : [])]
      if (anims.some(a => a.playState === 'running')) return null
      const r = el.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) return null
      return [Math.round(r.x * 10), Math.round(r.y * 10), Math.round(r.width * 10), Math.round(r.height * 10)]
    }
    const a = read()
    if (!a) return resolve(false)
    requestAnimationFrame(() => {
      const b = read()
      resolve(Boolean(b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3]))
    })
  })`
}

export function waitCssSettled(evaluate, selector, { timeoutMs = 10_000, extraExpr = 'true', label = `${selector} settled`, signal } = {}) {
  return waitUntil(() => evaluate(settledDomExpr(selector, extraExpr)), { timeoutMs, intervalMs: 30, label, signal })
}

/**
 * Arm an in-page MutationObserver + short poll timer before triggering an action so CDP round-trips
 * and Node polling intervals never inflate timing or miss transient states.
 */
export async function armInPageObserver(evaluate, {
  key = '__icDetObs',
  readyExpr,
  triggerExpr = '',
  captureExpr = '({})',
  timeoutMs = 5000,
  pollMs = 10,
  watchRoot = 'document.body',
  attributes = true,
} = {}) {
  const k = JSON.stringify(key)
  await evaluate(`(() => {
    const prev = window[${k}]
    if (prev && typeof prev.cleanup === 'function') prev.cleanup()
    const ready = () => Boolean(${readyExpr})
    const capture = () => (${captureExpr})
    let done = false
    let obs = null
    let poll = 0
    let timer = 0
    let started = 0
    let resolvePromise
    const promise = new Promise(resolve => { resolvePromise = resolve })
    const finish = ok => {
      if (done) return
      done = true
      obs?.disconnect()
      clearInterval(poll)
      clearTimeout(timer)
      resolvePromise({ ok: Boolean(ok), elapsedMs: performance.now() - started, data: capture() })
    }
    const check = () => { if (ready()) finish(true) }
    obs = new MutationObserver(check)
    const root = (${watchRoot}) || document.documentElement
    obs.observe(root, { childList: true, subtree: true, characterData: true, attributes: ${Boolean(attributes)} })
    poll = setInterval(check, ${Number(pollMs)})
    timer = setTimeout(() => finish(ready()), ${Number(timeoutMs)})
    window[${k}] = { promise, cleanup: () => finish(ready()), markStart: () => { started = performance.now() } }
    started = performance.now()
    ${triggerExpr ? `${triggerExpr};` : ''}
    check()
    return true
  })()`)
  return {
    key,
    async wait() {
      try {
        return await evaluate(`window[${k}].promise`)
      } finally {
        await evaluate(`(() => { const o = window[${k}]; o?.cleanup?.(); delete window[${k}] })()`).catch(() => {})
      }
    },
    async cleanup() {
      await evaluate(`(() => { const o = window[${k}]; o?.cleanup?.(); delete window[${k}] })()`).catch(() => {})
    },
  }
}

/**
 * Trigger an action inside the page and observe its DOM readiness with in-page `performance.now()`.
 */
export async function observeInPage(evaluate, opts) {
  const handle = await armInPageObserver(evaluate, opts)
  return handle.wait()
}

/**
 * Deterministic mid-exit reopen helper for `usePresence` modals/popovers/trays:
 * installs a MutationObserver that fires `reopenExpr` the instant `selector` enters
 * `data-presence="closing"` (or `.is-closing`), then verifies `presence === 'open'`.
 */
export async function reopenMidExit(evaluate, {
  selector,
  closeExpr = '',
  triggerClose = null,
  reopenExpr,
  timeoutMs = 5000,
} = {}) {
  const key = '__icMidExitReopen'
  await evaluate(`(() => {
    const prev = window[${JSON.stringify(key)}]
    if (prev?.cleanup) prev.cleanup()
    const sel = ${JSON.stringify(selector)}
    const isClosing = el => Boolean(el && (el.dataset?.presence === 'closing' || el.classList?.contains('is-closing')))
    let done = false
    let obs = null
    let timer = 0
    let resolveDone
    const promise = new Promise(resolve => { resolveDone = resolve })
    const finish = result => {
      if (done) return
      done = true
      obs?.disconnect()
      clearTimeout(timer)
      resolveDone(result)
    }
    const check = () => {
      const el = document.querySelector(sel)
      if (!isClosing(el)) return false
      const presenceBeforeReopen = el.dataset?.presence || (el.classList.contains('is-closing') ? 'closing' : '')
      obs?.disconnect()
      ${reopenExpr}
      finish({ sawClosing: true, presenceBeforeReopen })
      return true
    }
    obs = new MutationObserver(check)
    obs.observe(document.body, { attributes: true, subtree: true, childList: true, attributeFilter: ['data-presence', 'class'] })
    timer = setTimeout(() => finish({ sawClosing: false, presenceBeforeReopen: document.querySelector(sel)?.dataset?.presence || 'unmounted' }), ${Number(timeoutMs)})
    window[${JSON.stringify(key)}] = { promise, cleanup: () => finish({ sawClosing: false, presenceBeforeReopen: 'aborted' }) }
    ${closeExpr ? `${closeExpr};` : ''}
    check()
    return true
  })()`)
  try {
    if (typeof triggerClose === 'function') await triggerClose()
    return await evaluate(`window[${JSON.stringify(key)}].promise`)
  } finally {
    await evaluate(`(() => { const o = window[${JSON.stringify(key)}]; o?.cleanup?.(); delete window[${JSON.stringify(key)}] })()`).catch(() => {})
  }
}
