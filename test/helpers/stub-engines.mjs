import { symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { detectSpecFor } from '../../src/harness/detect-specs.mjs'
import { createHarnessRegistry } from '../../src/harness/registry.mjs'
import { stubCli } from './spawn-env.mjs'

/**
 * #436: put a stand-in for every engine CLI into `dir` and return it, to be the PATH of a kernel that runs with engines.
 * Three seconds after its start a kernel asks every installed engine for its models. It also looks for them outside
 * PATH (/opt/homebrew/bin, /usr/local/bin, desktop apps), so without stand-ins it starts the developer's real ones with
 * the test's HOME. A real `grok` outlives the kernel, by seconds when that is killed, and writes ~/.grok/sessions/ into
 * the directory that the test is removing (ENOTEMPTY).
 */
export function stubEngines(dir) {
  const [first, ...others] = engineCommands()
  const file = stubCli(dir, first)
  for (const name of others) {
    if (process.platform === 'win32') stubCli(dir, name)
    else symlinkSync(file, join(dir, name)) // macOS scans every new script at its first start, 0.3s each
  }
  return dir
}

/** Every command under which the kernel looks for an engine: launched itself, followed, or handed to a wrapper. */
function engineCommands() {
  return new Set(createHarnessRegistry({ log: {} }).list().flatMap(manifest => {
    const { follow } = manifest._meta['infinite-code']
    return [
      manifest.launch?.command, ...(detectSpecFor(manifest)?.commands || []),
      ...(follow?.commands || []), ...(follow?.companion?.commands || []),
    ].filter(Boolean)
  }))
}
