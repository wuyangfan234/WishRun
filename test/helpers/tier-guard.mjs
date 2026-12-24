// #367 Holds a test to the tier its first line claims (scripts/test-tiers.mjs) while it runs. scripts/run-tests.mjs
// loads this file into every test process of the unit and integration tracks and names the tier in IC_TEST_TIER:
//   unit         no child process, no listening port
//   integration  no real browser
// A violation throws where it happens and also fails the file, so a test that catches the error does not pass.
// What a child process starts is out of reach here. A real browser has one way in, launchChromium() in
// real-render.mjs, and that one asks tierForbidsBrowser() itself.
import childProcess from 'node:child_process'
import { realpathSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, sep } from 'node:path'

const BROWSER = /^(?:google[ -]chrome(?: for testing| canary)?(?:-stable|-beta)?|chrome|chromium(?:-browser)?|chrome-headless-shell|microsoft edge|msedge|firefox|webkit)(?:\.exe)?$/i

const real = path => { try { return realpathSync(path) } catch { return path } }

/** Whether a command is an installed browser. A stand-in that a test wrote into its temp directory is not. */
export function isInstalledBrowser(command) {
  const path = String(command ?? '')
  return BROWSER.test(basename(path)) && ![tmpdir(), real(tmpdir())].some(root => real(path).startsWith(root + sep))
}

export const tierForbidsBrowser = (env = process.env) => env.IC_TEST_TIER === 'unit' || env.IC_TEST_TIER === 'integration'

function refuse(tier, what, instead) {
  process.on('exit', () => { process.exitCode ||= 1 })
  const message = `${basename(process.argv[1] || '')} declares tier ${tier} but ${what}. `
    + `Change its first line to "// @tier ${instead}", see scripts/test-tiers.mjs`
  process.stderr.write(`[tier-guard] ${message}\n`)
  throw new Error(message)
}

const tier = process.env.IC_TEST_TIER
if (process.env.NODE_TEST_CONTEXT && !process.execArgv.includes('--test') && tierForbidsBrowser()) {
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const original = childProcess[name]
    const guarded = function (command, ...rest) {
      if (tier === 'unit') refuse(tier, `starts a child process (${name} ${basename(String(command))})`, 'integration')
      if (isInstalledBrowser(command)) refuse(tier, `starts a real browser (${basename(String(command))})`, 'render')
      return original.call(this, command, ...rest)
    }
    // util.promisify(execFile) reads its promise version from here.
    Object.defineProperties(guarded, Object.getOwnPropertyDescriptors(original))
    childProcess[name] = guarded
  }
  syncBuiltinESMExports()
  if (tier === 'unit') {
    Server.prototype.listen = function () { refuse(tier, 'listens on a port', 'integration') }
  }
}
