// #361 Which commit a running kernel was started from. scripts/deploy-release.mjs writes .release-meta.json into every
// release it builds. Node resolves the `current` link when it loads main.mjs, so a process reads the file of the release
// it really runs, also after `current` has moved on.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const RELEASE_META = '.release-meta.json'
export const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

const ROOT = fileURLToPath(new URL('../', import.meta.url))

/** The metadata of the release in `dir`, or null when it is not a complete release. */
export function readReleaseMeta(dir) {
  try {
    const meta = JSON.parse(readFileSync(join(dir, RELEASE_META), 'utf8'))
    return COMMIT_SHA.test(meta.commitSha) ? meta : null
  } catch {
    return null
  }
}

/**
 * The release's own record comes first: a leftover INFINITE_CODE_RELEASE_SHA must not make old code look like the new
 * one to the watchdog. The variable is for kernels started some other way. null when neither names a commit.
 */
export function runningCommit(root = ROOT, env = process.env) {
  const named = env.INFINITE_CODE_RELEASE_SHA
  return readReleaseMeta(root)?.commitSha ?? (COMMIT_SHA.test(named) ? named : null)
}
