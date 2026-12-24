// #150 end-to-end producer: creates temp roots the way real tests do, through the real helpers, then either cleans
// up and exits normally (mode "clean") or idles until it is killed (mode "hold"). After the browser is up it
// registers the render root once more, the way a second helper on the same root does (startKernel after
// launchChromium): that must add to the root's holders, never drop the browser.
//   node test/helpers/k150-producer.mjs '<json>'   { tempDir, realRender, binary, mode }
// tempDir / realRender are file URLs of copies of test/helpers/temp-dir.mjs and real-render.mjs (in a fake worktree,
// so the registrations carry that worktree). Prints one JSON line when everything exists.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const o = JSON.parse(process.argv[2])
const { makeTempRoot, removeTempRoot } = await import(o.tempDir)
const { launchChromium, registerRenderRoot, stop } = await import(o.realRender)

const acp = makeTempRoot('infinite-code-acp-')
const render = mkdtempSync(join(tmpdir(), 'ic-e2e-render-'))
const browser = await launchChromium({ binary: o.binary, userDataDir: join(render, 'chrome') })
registerRenderRoot(join(render, 'state'))
process.stdout.write(JSON.stringify({ acp, render, browserPid: browser.proc.pid, producerPid: process.pid }) + '\n')

if (o.mode === 'clean') {
  await stop(browser.proc)
  removeTempRoot(acp)
  rmSync(render, { recursive: true, force: true })
  process.exit(0)
}
if (o.mode === 'exit') process.exit(1)
setInterval(() => {}, 1000)
