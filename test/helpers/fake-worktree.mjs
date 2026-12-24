// A directory that holds copies of repository modules and of everything they import. Lock names, shared-browser scopes
// and temp roots derive from the path of the module that asks, so each copy behaves like a worktree of its own.
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { importClosure } from '../../scripts/test-tiers.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

export function copyWithImports(target, ...entries) {
  const files = new Set(entries.flatMap(entry => [...importClosure(REPO_ROOT, entry)]))
  for (const file of files) {
    mkdirSync(dirname(join(target, file)), { recursive: true })
    copyFileSync(join(REPO_ROOT, file), join(target, file))
  }
  return target
}
