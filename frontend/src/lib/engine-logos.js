// #242 Local static vector logos for every registered harness (zero external network assets, zero hardcoded hex).
// All colors reference theme-aware CSS custom properties defined in frontend/src/styles/tokens.css (`--engine-*`).
// Pure ES module (no JSX/React) so Node tests can verify coverage, provenance, and accessibility directly.
//
// Asset provenance & license:
//   Every SVG path below is an original minimal 24x24 geometric emblem authored in WishRun under Apache-2.0 for
//   nominative identification of the corresponding third-party coding CLI. Brand names and trademarks belong to
//   their respective owners (listed per engine in `ENGINE_LOGO_SPECS`).

const LICENSE_NOTE = 'Apache-2.0 (original minimal geometric SVG authored for WishRun); brand/trademark belongs to respective owner'

export const ENGINE_LOGO_SPECS = Object.freeze({
  'claude-acp': Object.freeze({
    key: 'claude-acp',
    aliases: Object.freeze(['claude', 'claude-code']),
    brand: 'Claude Code',
    owner: 'Anthropic, PBC',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // 12-ray sunburst starburst mark
      { tag: 'path', d: 'M12 2.6V7.4M12 16.6V21.4M2.6 12H7.4M16.6 12H21.4M5.3 5.3L8.7 8.7M15.3 15.3L18.7 18.7M18.7 5.3L15.3 8.7M8.7 15.3L5.3 18.7', stroke: 'var(--engine-claude)', strokeWidth: 2.15, strokeLinecap: 'round' },
      { tag: 'path', d: 'M8.4 3.5L10.3 8.1M13.7 15.9L15.6 20.5M20.5 8.4L15.9 10.3M8.1 13.7L3.5 15.6', stroke: 'var(--engine-claude)', strokeWidth: 1.55, strokeLinecap: 'round', opacity: 0.85 },
      { tag: 'circle', cx: 12, cy: 12, r: 2.35, fill: 'var(--engine-claude)' },
    ]),
  }),
  'codex-acp': Object.freeze({
    key: 'codex-acp',
    aliases: Object.freeze(['codex', 'openai']),
    brand: 'Codex',
    owner: 'OpenAI, L.L.C.',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Six-lobed interwoven hexagonal knot
      { tag: 'path', d: 'M12 3.3C14.1 3.3 15.8 4.6 16.3 6.5C18.3 6.8 19.8 8.5 19.8 10.6C19.8 11.9 19.2 13.1 18.2 13.9C18.7 15.8 17.8 17.9 16 18.9C14.8 19.6 13.3 19.6 12 19.1C10.7 19.6 9.2 19.6 8 18.9C6.2 17.9 5.3 15.8 5.8 13.9C4.8 13.1 4.2 11.9 4.2 10.6C4.2 8.5 5.7 6.8 7.7 6.5C8.2 4.6 9.9 3.3 12 3.3Z', stroke: 'var(--engine-ink)', strokeWidth: 1.65, strokeLinejoin: 'round', fill: 'none' },
      { tag: 'polygon', points: '12,8.4 15.1,10.2 15.1,13.8 12,15.6 8.9,13.8 8.9,10.2', stroke: 'var(--engine-ink)', strokeWidth: 1.45, strokeLinejoin: 'round', fill: 'none' },
      { tag: 'path', d: 'M12 8.4V3.5M15.1 10.2L19.1 7.9M15.1 13.8L18.4 16.8M12 15.6V19.1M8.9 13.8L5.6 16.8M8.9 10.2L4.9 7.9', stroke: 'var(--engine-ink)', strokeWidth: 1.35, strokeLinecap: 'round' },
    ]),
  }),
  'hermes-acp': Object.freeze({
    key: 'hermes-acp',
    aliases: Object.freeze(['hermes']),
    brand: 'Hermes Agent',
    owner: 'Nous Research',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Winged Hermes crest with central staff & beacon
      { tag: 'path', d: 'M12 5.2V19.6', stroke: 'var(--engine-hermes)', strokeWidth: 1.9, strokeLinecap: 'round' },
      { tag: 'path', d: 'M11.6 10.4C8.9 9.7 6.2 8.1 3.6 6.2C4.4 9.5 6.6 11.8 10.4 12.6M11.4 13.8C8.8 13.5 6.4 12.7 4.7 11.5C5.6 14.1 7.6 15.6 10.5 16', stroke: 'var(--engine-hermes)', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' },
      { tag: 'path', d: 'M12.4 10.4C15.1 9.7 17.8 8.1 20.4 6.2C19.6 9.5 17.4 11.8 13.6 12.6M12.6 13.8C15.2 13.5 17.6 12.7 19.3 11.5C18.4 14.1 16.4 15.6 13.5 16', stroke: 'var(--engine-hermes)', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' },
      { tag: 'circle', cx: 12, cy: 4.5, r: 1.65, fill: 'var(--engine-hermes)' },
    ]),
  }),
  'kimi-acp': Object.freeze({
    key: 'kimi-acp',
    aliases: Object.freeze(['kimi', 'moonshot']),
    brand: 'Kimi Code',
    owner: 'Moonshot AI',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Architectural bold K + luminous moon beacon
      { tag: 'path', d: 'M6.2 4.8V19.2', stroke: 'var(--engine-ink)', strokeWidth: 2.5, strokeLinecap: 'round' },
      { tag: 'path', d: 'M16.2 5.4L8.6 12.2L17.4 19.2', stroke: 'var(--engine-ink)', strokeWidth: 2.35, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' },
      { tag: 'circle', cx: 17.8, cy: 6.2, r: 2.2, fill: 'var(--engine-kimi)' },
    ]),
  }),
  'antigravity-cli': Object.freeze({
    key: 'antigravity-cli',
    aliases: Object.freeze(['antigravity', 'agy']),
    brand: 'Antigravity',
    owner: 'Google LLC',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Levitating geometric delta-A chevron over a floating orbit arc
      { tag: 'path', d: 'M5.2 17.6L11.2 4.9C11.5 4.2 12.5 4.2 12.8 4.9L18.8 17.6', stroke: 'var(--engine-antigravity)', strokeWidth: 2.3, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' },
      { tag: 'path', d: 'M8.4 14.2C10.5 12.6 13.5 12.6 15.6 14.2', stroke: 'var(--engine-antigravity-b)', strokeWidth: 2.0, strokeLinecap: 'round', fill: 'none' },
      { tag: 'circle', cx: 12, cy: 18.6, r: 1.55, fill: 'var(--engine-antigravity-b)' },
    ]),
  }),
  'dsh-acp': Object.freeze({
    key: 'dsh-acp',
    aliases: Object.freeze(['dsh', 'deepseek']),
    brand: 'DeepSeek Harness',
    owner: 'DeepSeek',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Stylized geometric leaping whale emblem
      { tag: 'path', d: 'M4.2 14.2C4.2 9.4 7.7 6.2 12.5 6.2C16.1 6.2 18.8 8.3 19.6 11.4C20.2 13.6 18.6 16.5 15.2 17.6C12.2 18.5 8.1 18.1 5.6 16.4C4.7 15.8 4.2 15.1 4.2 14.2Z', fill: 'var(--engine-deepseek)', opacity: 0.2 },
      { tag: 'path', d: 'M4.6 13.8C4.8 9.2 8.2 6.4 12.7 6.4C16.1 6.4 18.7 8.4 19.4 11.3C20.0 13.6 18.4 16.4 15.1 17.4C12.2 18.3 8.3 17.9 5.9 16.2L3.5 17.4L4.4 14.9', stroke: 'var(--engine-deepseek)', strokeWidth: 1.85, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' },
      { tag: 'path', d: 'M10.4 13.6C11.9 14.4 14.2 14.3 15.8 13.2', stroke: 'var(--engine-deepseek)', strokeWidth: 1.55, strokeLinecap: 'round', fill: 'none' },
      { tag: 'circle', cx: 14.6, cy: 10.2, r: 1.25, fill: 'var(--engine-deepseek)' },
    ]),
  }),
  'opencode-acp': Object.freeze({
    key: 'opencode-acp',
    aliases: Object.freeze(['opencode']),
    brand: 'OpenCode',
    owner: 'SST / Anomaly Innovations',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Signature nested blocky square-in-square OpenCode monogram
      { tag: 'rect', x: 4.2, y: 4.2, width: 15.6, height: 15.6, rx: 2.2, stroke: 'var(--engine-ink)', strokeWidth: 2.25, fill: 'none' },
      { tag: 'rect', x: 8.6, y: 8.6, width: 6.8, height: 6.8, rx: 0.9, fill: 'var(--engine-ink)', opacity: 0.35 },
      { tag: 'rect', x: 9.8, y: 11.4, width: 4.4, height: 4.0, rx: 0.6, fill: 'var(--engine-ink)' },
    ]),
  }),
  'qwen-acp': Object.freeze({
    key: 'qwen-acp',
    aliases: Object.freeze(['qwen']),
    brand: 'Qwen Code',
    owner: 'Alibaba Cloud / Qwen',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Six-pointed geometric rosette / woven hexagon star
      { tag: 'polygon', points: '12,3.2 19.5,7.5 19.5,16.5 12,20.8 4.5,16.5 4.5,7.5', stroke: 'var(--engine-qwen)', strokeWidth: 1.75, strokeLinejoin: 'round', fill: 'var(--engine-qwen)', opacity: 0.16 },
      { tag: 'polygon', points: '12,3.2 19.5,7.5 19.5,16.5 12,20.8 4.5,16.5 4.5,7.5', stroke: 'var(--engine-qwen)', strokeWidth: 1.75, strokeLinejoin: 'round', fill: 'none' },
      { tag: 'path', d: 'M12 7.2L16.2 9.6V14.4L12 16.8L7.8 14.4V9.6L12 7.2Z', stroke: 'var(--engine-qwen)', strokeWidth: 1.55, strokeLinejoin: 'round', fill: 'none' },
      { tag: 'circle', cx: 12, cy: 12, r: 1.85, fill: 'var(--engine-qwen)' },
    ]),
  }),
  'cline-acp': Object.freeze({
    key: 'cline-acp',
    aliases: Object.freeze(['cline']),
    brand: 'Cline',
    owner: 'Cline Bot Inc.',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Minimalist Cline robot head with antennae & bright eyes
      { tag: 'rect', x: 5.2, y: 6.4, width: 13.6, height: 11.4, rx: 3.2, stroke: 'var(--engine-ink)', strokeWidth: 1.85, fill: 'none' },
      { tag: 'path', d: 'M12 6.4V3.8M3.2 11.2V13.4M20.8 11.2V13.4', stroke: 'var(--engine-ink)', strokeWidth: 1.8, strokeLinecap: 'round' },
      { tag: 'circle', cx: 9.6, cy: 11.9, r: 1.45, fill: 'var(--engine-ink)' },
      { tag: 'circle', cx: 14.4, cy: 11.9, r: 1.45, fill: 'var(--engine-ink)' },
      { tag: 'path', d: 'M9.8 15.1H14.2', stroke: 'var(--engine-ink)', strokeWidth: 1.45, strokeLinecap: 'round', opacity: 0.72 },
    ]),
  }),
  'auggie-acp': Object.freeze({
    key: 'auggie-acp',
    aliases: Object.freeze(['auggie', 'augment']),
    brand: 'Auggie',
    owner: 'Augment Code',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Split-prism architectural A chevrons
      { tag: 'path', d: 'M4.5 18.2L10.3 5.4H13.7L19.5 18.2', stroke: 'var(--engine-auggie)', strokeWidth: 2.15, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' },
      { tag: 'path', d: 'M8.5 14.2H15.5', stroke: 'var(--engine-auggie)', strokeWidth: 2.0, strokeLinecap: 'round' },
      { tag: 'path', d: 'M12 9.4V18.2', stroke: 'var(--engine-auggie)', strokeWidth: 1.55, strokeLinecap: 'round', opacity: 0.7 },
    ]),
  }),
  'devin-acp': Object.freeze({
    key: 'devin-acp',
    aliases: Object.freeze(['devin', 'cognition']),
    brand: 'Devin',
    owner: 'Cognition AI, Inc.',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Interlocking geometric Cognition nodes forming a stylized D-arc
      { tag: 'path', d: 'M6.8 5.2H12.2C16.2 5.2 19 8.1 19 12C19 15.9 16.2 18.8 12.2 18.8H6.8V5.2Z', stroke: 'var(--engine-devin)', strokeWidth: 1.9, strokeLinejoin: 'round', fill: 'none' },
      { tag: 'circle', cx: 11.4, cy: 12, r: 2.5, fill: 'var(--engine-devin)', opacity: 0.25 },
      { tag: 'circle', cx: 11.4, cy: 12, r: 1.5, fill: 'var(--engine-devin)' },
      { tag: 'circle', cx: 16.8, cy: 8.6, r: 1.25, fill: 'var(--engine-devin)' },
    ]),
  }),
  'cursor-cli': Object.freeze({
    key: 'cursor-cli',
    aliases: Object.freeze(['cursor']),
    brand: 'Cursor CLI',
    owner: 'Anysphere, Inc.',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Isometric 3D faceted cube with directional cursor face
      { tag: 'polygon', points: '12,3.1 19.7,7.5 12,12 4.3,7.5', fill: 'var(--engine-ink)', opacity: 0.24 },
      { tag: 'polygon', points: '19.7,7.5 19.7,16.5 12,20.9 12,12', fill: 'var(--engine-ink)', opacity: 0.52 },
      { tag: 'polygon', points: '4.3,7.5 12,12 12,20.9 4.3,16.5', fill: 'var(--engine-ink)', opacity: 0.9 },
      { tag: 'polygon', points: '12,3.1 19.7,7.5 19.7,16.5 12,20.9 4.3,16.5 4.3,7.5', stroke: 'var(--engine-ink)', strokeWidth: 1.25, strokeLinejoin: 'round', fill: 'none' },
    ]),
  }),
  'amp-cli': Object.freeze({
    key: 'amp-cli',
    aliases: Object.freeze(['amp']),
    brand: 'Amp',
    owner: 'Sourcegraph, Inc.',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Geometric pulse-lightning A emblem
      { tag: 'path', d: 'M13.2 3.8L6.2 13.4H11.6L10.8 20.2L17.8 10.6H12.4L13.2 3.8Z', fill: 'var(--engine-amp)', opacity: 0.22 },
      { tag: 'path', d: 'M13.2 3.8L6.2 13.4H11.6L10.8 20.2L17.8 10.6H12.4L13.2 3.8Z', stroke: 'var(--engine-amp)', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' },
    ]),
  }),
  'qoder-cli': Object.freeze({
    key: 'qoder-cli',
    aliases: Object.freeze(['qoder']),
    brand: 'Qoder CLI',
    owner: 'Qoder',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Precision Q ring with diagonal code-tail slash
      { tag: 'circle', cx: 11.4, cy: 11.4, r: 6.4, stroke: 'var(--engine-qoder)', strokeWidth: 2.2, fill: 'none' },
      { tag: 'path', d: 'M14.2 14.2L19.4 19.4', stroke: 'var(--engine-qoder)', strokeWidth: 2.4, strokeLinecap: 'round' },
      { tag: 'circle', cx: 11.4, cy: 11.4, r: 1.7, fill: 'var(--engine-qoder)' },
    ]),
  }),
  'zcode-cli': Object.freeze({
    key: 'zcode-cli',
    aliases: Object.freeze(['zcode', 'zai']),
    brand: 'ZCode',
    owner: 'Z.ai',
    source: 'local-svg:wishrun-geometric',
    license: LICENSE_NOTE,
    viewBox: '0 0 24 24',
    shapes: Object.freeze([
      // Bold geometric stepped Z ribbon
      { tag: 'path', d: 'M5.4 6.2H18.6L5.4 17.8H18.6', stroke: 'var(--engine-zcode)', strokeWidth: 2.45, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' },
      { tag: 'circle', cx: 18.6, cy: 6.2, r: 1.35, fill: 'var(--engine-zcode)' },
      { tag: 'circle', cx: 5.4, cy: 17.8, r: 1.35, fill: 'var(--engine-zcode)' },
    ]),
  }),
})

export const FALLBACK_ENGINE_LOGO = Object.freeze({
  key: 'fallback',
  aliases: Object.freeze([]),
  brand: 'CLI Engine',
  owner: 'WishRun',
  source: 'local-svg:wishrun-fallback',
  license: 'Apache-2.0',
  isFallback: true,
  viewBox: '0 0 24 24',
  shapes: Object.freeze([
    { tag: 'rect', x: 3.6, y: 4.8, width: 16.8, height: 14.4, rx: 3.2, stroke: 'var(--engine-ink)', strokeWidth: 1.7, fill: 'none' },
    { tag: 'path', d: 'M7.6 9.6L10.8 12L7.6 14.4M12.6 14.4H16.4', stroke: 'var(--engine-ink)', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' },
  ]),
})

export const ENGINE_LOGO_KEYS = Object.freeze(Object.keys(ENGINE_LOGO_SPECS))

const ALIAS_LOOKUP = new Map()
for (const spec of Object.values(ENGINE_LOGO_SPECS)) {
  ALIAS_LOOKUP.set(spec.key.toLowerCase(), spec)
  for (const alias of spec.aliases) ALIAS_LOOKUP.set(alias.toLowerCase(), spec)
}

/**
 * Resolve a local static vector logo spec by harness id, engine id, or vendor.
 * Always returns a valid spec (falling back to FALLBACK_ENGINE_LOGO for unknown/custom engines).
 */
export function resolveEngineLogoSpec({ harnessId = '', id = '', engine = '', vendor = '' } = {}) {
  const candidates = [harnessId, id, engine, vendor]
    .map(v => String(v || '').trim().toLowerCase())
    .filter(Boolean)
  for (const c of candidates) {
    if (ALIAS_LOOKUP.has(c)) return ALIAS_LOOKUP.get(c)
    const stripped = c.replace(/(?:-acp|-cli)$/i, '')
    if (stripped && ALIAS_LOOKUP.has(stripped)) return ALIAS_LOOKUP.get(stripped)
  }
  return FALLBACK_ENGINE_LOGO
}
