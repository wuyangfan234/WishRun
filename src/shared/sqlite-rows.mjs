const STATEMENT = Symbol('statement')

/**
 * Stream rows of a node:sqlite statement. The only place in src/ that may call `.iterate()` (#384).
 *
 * On Node 22.13–22.15 the iterator holds a raw pointer to its statement and does not keep it alive. Once the garbage
 * collector takes the statement, the next row throws «statement has been finalized» or crashes the process. A local
 * variable does not help, not even with `void statement` after the loop: optimised code drops it once it is not read
 * again. So the iterator itself carries the statement, for as long as anyone can ask it for a row.
 */
export function iterateRows(statement, ...params) {
  const rows = statement.iterate(...params)
  rows[STATEMENT] = statement
  return rows
}

const MAX_BATCHES = 5

/**
 * Run a cleanup statement that changes at most `batchLimit` rows, its last parameter, until nothing is left or it ran
 * MAX_BATCHES times; the next pass takes the rest. Every run commits on its own, so no write lock is held for long and an
 * error keeps what the batches before it did. Returns the number of rows changed.
 */
export function runInBatches(statement, params, batchLimit = 2000) {
  let rows = 0
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const changes = Number(statement.run(...params, batchLimit).changes)
    rows += changes
    if (changes < batchLimit) break
  }
  return rows
}
