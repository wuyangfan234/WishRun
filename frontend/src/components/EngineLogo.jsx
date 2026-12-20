import React from 'react'
import { resolveEngineLogoSpec } from '../lib/engine-logos.js'
import { t as translate } from '../lib/i18n/index.js'

function renderShape(shape, idx) {
  const { tag, ...attrs } = shape
  switch (tag) {
    case 'circle': return <circle key={idx} {...attrs} />
    case 'rect': return <rect key={idx} {...attrs} />
    case 'polygon': return <polygon key={idx} {...attrs} />
    default: return <path key={idx} {...attrs} />
  }
}

/**
 * Accessible local SVG brand emblem for a registered (or unknown/fallback) coding CLI harness.
 * Renders inside a uniform rounded badge plate with automatic light/dark token contrast and zero external assets.
 */
export default function EngineLogo({
  harnessId = '',
  id = '',
  engine = '',
  vendor = '',
  name = '',
  size = 24,
  missing = false,
  className = '',
  testId = '',
}) {
  const spec = resolveEngineLogoSpec({ harnessId, id, engine, vendor })
  const displayName = String(name || spec.brand || harnessId || id || engine || '').trim() || spec.brand
  const alt = translate('harnessMatrix.logoAlt', { name: displayName })
  const px = Math.max(16, Number(size) || 24)
  const glyphSize = Math.round(px * 0.68)
  const keyId = String(harnessId || id || engine || spec.key)
  const cls = [
    'ic-engine-logo',
    missing ? 'is-missing' : '',
    spec.isFallback ? 'is-fallback' : '',
    className,
  ].filter(Boolean).join(' ')

  return (
    <span
      className={cls}
      style={{ width: px, height: px }}
      data-testid={testId || `engine-logo-${keyId}`}
      data-engine-logo={spec.key}
      data-fallback={spec.isFallback ? 'true' : undefined}
    >
      <svg
        width={glyphSize}
        height={glyphSize}
        viewBox={spec.viewBox}
        fill="none"
        role="img"
        aria-label={alt}
        focusable="false"
        className="ic-engine-logo-svg"
      >
        <title>{alt}</title>
        {spec.shapes.map(renderShape)}
      </svg>
    </span>
  )
}
