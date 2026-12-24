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
