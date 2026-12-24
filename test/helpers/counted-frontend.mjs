// The frontend as shipped, built from the sources under test, with one line of code added at the top of the named
// components. A render test counts with it what React really renders, instead of measuring time.
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = fileURLToPath(new URL('../..', import.meta.url))

/** `probes`: { 'KanbanBoard.jsx': { component: 'TodoCard', code: 'globalThis.renders += 1' } }. The code sees the props. */
export async function buildCountedFrontend(outDir, probes) {
  const esbuild = createRequire(join(REPO, 'frontend/package.json'))('esbuild')
  mkdirSync(outDir, { recursive: true })
  copyFileSync(join(REPO, 'web/dist/index.html'), join(outDir, 'index.html'))
  const counted = []
  await esbuild.build({
    entryPoints: [join(REPO, 'frontend/src/main.jsx')], outfile: join(outDir, 'app.js'),
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022', jsx: 'automatic', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.svg': 'dataurl' },
    plugins: [{
      name: 'count-renders',
      setup(build) {
        build.onLoad({ filter: /[\\/]components[\\/]\w+\.jsx$/ }, ({ path }) => {
          const probe = probes[basename(path)]
          return probe && {
            loader: 'jsx',
            contents: readFileSync(path, 'utf8').replace(new RegExp(`^.*\\bfunction ${probe.component}\\(.*\\) \\{$`, 'm'), head => {
              counted.push(basename(path))
              return `${head}\n  ${probe.code}`
            }),
          }
        })
      },
    }],
  })
  assert.deepEqual(counted.sort(), Object.keys(probes).sort(), 'every named component was found and carries its line')
}
