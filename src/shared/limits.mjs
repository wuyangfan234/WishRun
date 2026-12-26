// Call budgets shared by the plugin context and the MCP bridge. One source so they cannot drift apart (G15).

// docs/STUDIO_CTX.md: an RPC / tool / action call lives at most 120 s. The plugin's deferRunEnd rollback switch
// and its run-end queue are built on this; nothing in the kernel may wait longer on one call.
export const RUN_TIMEOUT_MS = 120000

// Deterministic test gate timeout defaults (standalone kernel has no 120 s Studio callback ceiling).
export const DEFAULT_TEST_GATE_TIMEOUT_SEC = 300
export const DEFAULT_TEST_GATE_TIMEOUT_MS = DEFAULT_TEST_GATE_TIMEOUT_SEC * 1000
export const MIN_TEST_GATE_TIMEOUT_SEC = 30
export const MAX_TEST_GATE_TIMEOUT_SEC = 3600

// Fast-fail pre-response timeout: if a turn receives zero text, zero reasoning, and zero tool calls
// (e.g. Hermes internally sleeping 600s on a dead 429 route), cut off and fail over within 2 minutes.
export const DEFAULT_FIRST_RESPONSE_TIMEOUT_MS = 120000

// #441 PRAGMA journal_size_limit of both databases. A long read keeps the WAL from being reused, so it grows, and without
// a limit the file then stays at that size until the last connection closes. With one, the first write after the WAL starts
// over cuts the file back to 64 MiB. It does not stop the growth while the read is still open.
export const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024

export function clampTestGateTimeoutSec(raw, fallback = DEFAULT_TEST_GATE_TIMEOUT_SEC) {
  const n = Math.floor(Number(raw))
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.max(MIN_TEST_GATE_TIMEOUT_SEC, Math.min(MAX_TEST_GATE_TIMEOUT_SEC, n))
}
