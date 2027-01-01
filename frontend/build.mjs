// Build pipeline for infinite-code standalone workbench frontend (React 19 + esbuild -> ../web/dist/).
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { WORKBENCH_NAME, WORKBENCH_SLOGAN } from './src/lib/brand.js'
import { WEB_BUILD_META } from '../src/shared/stream-heartbeat.mjs'
import { DEFAULT_PALETTE, LEGACY_PALETTE_ALIASES, PALETTES, PALETTE_STORAGE_KEY } from './src/lib/theme.js'
import { UI_SCALE_DEFAULT, UI_SCALE_MAX, UI_SCALE_MIN, UI_SCALE_PARAM, UI_SCALE_STEP, UI_SCALE_STORAGE_KEY } from './src/lib/ui-scale.js'
import { uiScaleCss } from './src/lib/ui-scale-css.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = resolve(HERE, '../web/dist')
const WATCH = process.argv.includes('--watch')

mkdirSync(OUT_DIR, { recursive: true })

// #481 `build` names this frontend, so that an open page notices when the kernel serves another one.
const indexHtml = build => `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />${build && `
  <meta name="${WEB_BUILD_META}" content="${build}" />`}
  <title>${WORKBENCH_NAME} · ${WORKBENCH_SLOGAN}</title>
  <link rel="icon" href="/web/logo.svg" type="image/svg+xml" />
  <script>
    (function () {
      try {
        var key = 'infinite-code:theme';
        var params = new URLSearchParams(window.location.search);
        var q = params.get('theme');
        var stored = window.localStorage.getItem(key);
        var pref = (q === 'light' || q === 'dark' || q === 'system')
          ? q
          : ((stored === 'light' || stored === 'dark' || stored === 'system') ? stored : 'system');
        if (q === 'light' || q === 'dark' || q === 'system') {
          try { window.localStorage.setItem(key, q); } catch (_) {}
        }
        var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        var resolved = pref === 'system' ? (prefersDark ? 'dark' : 'light') : pref;
        var root = document.documentElement;
        root.dataset.theme = resolved;
        root.dataset.scheme = resolved;
        root.dataset.themePref = pref;
        root.style.colorScheme = resolved;
        if (resolved === 'dark') root.classList.add('dark');
        else root.classList.remove('dark');
      } catch (_) {}
      try {
        var palettes = ${JSON.stringify(PALETTES.map(p => p.id))};
        var aliases = ${JSON.stringify(LEGACY_PALETTE_ALIASES)};
        var storedPalette = window.localStorage.getItem(${JSON.stringify(PALETTE_STORAGE_KEY)});
        var resolvedPalette = palettes.indexOf(storedPalette) >= 0
          ? storedPalette
          : (storedPalette && Object.prototype.hasOwnProperty.call(aliases, storedPalette) ? aliases[storedPalette] : ${JSON.stringify(DEFAULT_PALETTE)});
        document.documentElement.dataset.palette = resolvedPalette;
      } catch (_) {
        document.documentElement.dataset.palette = ${JSON.stringify(DEFAULT_PALETTE)};
      }
      var scale = ${UI_SCALE_DEFAULT};
      try {
        var fit = function (raw) {
          var n = raw && raw.trim() ? Number(raw) : NaN;
          return isFinite(n) ? Math.max(${UI_SCALE_MIN}, Math.min(${UI_SCALE_MAX}, Math.round(n / ${UI_SCALE_STEP}) * ${UI_SCALE_STEP})) : ${UI_SCALE_DEFAULT};
        };
        var asked = new URLSearchParams(window.location.search).get(${JSON.stringify(UI_SCALE_PARAM)}) || '';
        scale = /^[1-9]\\d{1,2}$/.test(asked) && fit(asked) === Number(asked) ? Number(asked) : fit(window.localStorage.getItem(${JSON.stringify(UI_SCALE_STORAGE_KEY)}));
      } catch (_) {}
      document.documentElement.dataset.uiScale = String(scale);
      document.documentElement.style.setProperty('--ui-scale-pref', String(scale / 100));
    })();
  </script>
  <link rel="stylesheet" href="/dist/app.css" />
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/dist/app.js"></script>
</body>
</html>
`

const writeIndex = build => writeFileSync(resolve(OUT_DIR, 'index.html'), indexHtml(build), 'utf8')

/** The same sources give the same name: a kernel restart without a frontend change is not a new build. */
function buildName() {
  const hash = createHash('sha256').update(indexHtml(''))
  for (const name of ['app.js', 'app.css']) hash.update(readFileSync(resolve(OUT_DIR, name)))
  return hash.digest('hex').slice(0, 16)
}

const buildOptions = {
  entryPoints: [resolve(HERE, 'src/main.jsx')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022', 'chrome115', 'safari16', 'firefox115'],
  jsx: 'automatic',
  outfile: resolve(OUT_DIR, 'app.js'),
  minify: !WATCH,
  sourcemap: false,
  legalComments: 'none',
  plugins: [uiScaleCss],
  // Keep the notice with the distributed component source even in minified builds.
  banner: { js: `/*! affectUI Free – Clean\n${readFileSync(resolve(HERE, 'src/components/affectui/LICENSE'), 'utf8').trim()}\n\naffectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.\n*/` },
  define: {
    'process.env.NODE_ENV': WATCH ? '"development"' : '"production"',
  },
  loader: {
    '.css': 'css',
    '.svg': 'dataurl',
    '.png': 'dataurl',
  },
}

if (WATCH) {
  writeIndex('')
  const ctx = await esbuild.context(buildOptions)
  await ctx.watch()
  console.log('[build:web] watching frontend/src -> web/dist/')
} else {
  const result = await esbuild.build({ ...buildOptions, metafile: true })
  writeIndex(buildName())
  const outputs = Object.entries(result.metafile?.outputs || {}).map(([file, info]) => {
    const kb = (info.bytes / 1024).toFixed(1)
    return `${file.split('/').slice(-2).join('/')} (${kb} KB)`
  })
  console.log(`[build:web] built: ${outputs.join(', ')}, web/dist/index.html`)
}
