import React from 'react'
import { t as translate } from '../lib/i18n/index.js'

// A mark has a translucent fold and a solid silhouette. Keep its geometry
// identical in a 16 px badge, the picker and the raster saved on request.
const marks = [
  {
    id: 'fly', name: () => translate('projectMark.glider'),
    fold: 'M5 16 27 5 14 26 13 18Z',
    ink: 'M5 15.8 27 5 12.6 17.4Z M27 5 21 26 14.4 19Z',
  },
  {
    id: 'peak', name: () => translate('projectMark.summit'),
    fold: 'M12 25 21 13 29 25Z',
    ink: 'M3 25 13 9 18 17 12 25Z M24 9a3.2 3.2 0 1 1-6.4 0A3.2 3.2 0 1 1 24 9',
  },
  {
    id: 'bloom', name: () => translate('projectMark.bloom'),
    fold: 'M16 14C2 14 13 1 16 5 19 1 30 14 16 14ZM16 18C2 18 13 31 16 27 19 31 30 18 16 18Z',
    ink: 'M13.5 16C7 6 0 15 6 20Q10 22 13.5 16M18.5 16C25 6 32 15 26 20Q22 22 18.5 16M18.1 16a2.1 2.1 0 1 1-4.2 0 2.1 2.1 0 1 1 4.2 0',
  },
  {
    id: 'prism', name: () => translate('projectMark.prism'),
    fold: 'M5.7 11 15 16.4V27L5.7 21.6Z M17 16.4 26.3 11v10.6L17 27Z',
    ink: 'M6.5 9.2 16 4 25.5 9.2 16 14.6Z M17 16.4 26.3 11v10.6L17 27Z',
  },
  {
    id: 'sail', name: () => translate('projectMark.sail'),
    fold: 'M14.1 8 4.3 20H14Z M4 22H28L22.8 26H8Z',
    ink: 'M16 4V20H26Z M7 22H24L21 26H11Z',
  },
  {
    id: 'star', name: () => translate('projectMark.dawn'),
    fold: 'M6 6Q16 13 26 6 19 16 26 26 16 19 6 26 13 16 6 6Z',
    ink: 'M16 3C17 12 20 15 29 16 20 17 17 20 16 29 15 20 12 17 3 16 12 15 15 12 16 3Z',
  },
  {
    id: 'leaf', name: () => translate('projectMark.leaf'),
    fold: 'M7 24C1 9 15 7 26 6L7 24Z',
    ink: 'M8 26 26 6Q25 29 8 26',
  },
  {
    id: 'orbit', name: () => translate('projectMark.orbit'),
    fold: 'M7 18.5A9.2 9.2 0 0 1 23 10Q16 15.5 7 18.5M9 23Q18 20.5 25 15A9.2 9.2 0 0 1 9 23Z',
    ink: 'M7 16.8A9 9 0 0 1 21.6 9Q14 14.6 7 16.8 M6.3 15.8C-5 27.5 29 12.8 25.7 9.4L23 9.6C37 3.2 27 17.5 8.2 22.2Q-2 24.1 6.3 15.8Z',
  },
]

export function projectMarkFor(project) {
  const key = project?.name?.trim() || project?.id || project?.displayName || ''
  let hash = 0
  for (const ch of key) hash = (Math.imul(31, hash) + ch.codePointAt(0)) >>> 0
  return marks[((hash ^ (hash >>> 12)) >>> 0) % marks.length]
}

export function ProjectMark({ mark }) {
  return (
    <svg viewBox="0 0 32 32" fill="currentColor" className="ic-project-mark" aria-hidden="true" data-mark={mark.id}>
      <path d={mark.fold} opacity=".48" />
      <path d={mark.ink} />
    </svg>
  )
}

// Track presets by file identity only. A user-supplied PNG with the same
// filename should never be mistaken for a built-in mark.
const presets = new WeakMap()

// Reuse the existing upload/preview/cancel flow. Rasterize only the specific
// mark chosen, with the colours visible in the picker. No network or SVG input.
function markFile(mark, button) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 192
  const ctx = canvas.getContext('2d')
  const { color, backgroundColor } = getComputedStyle(button)
  ctx.scale(6, 6)
  ctx.fillStyle = backgroundColor
  ctx.fillRect(0, 0, 32, 32)
  ctx.fillStyle = color
  ctx.globalAlpha = 0.48
  ctx.fill(new Path2D(mark.fold))
  ctx.globalAlpha = 1
  ctx.fill(new Path2D(mark.ink))
  const pixels = atob(canvas.toDataURL('image/png').split(',')[1])
  return new File([Uint8Array.from(pixels, ch => ch.charCodeAt(0))], 'wishrun-' + mark.id + '.png', { type: 'image/png' })
}

export function ProjectMarkChoices({ project, model, file, reset, disabled, onPick, onError }) {
  const selected = file ? presets.get(file)
    : model.initial && (reset || !project?.avatarUrl) ? projectMarkFor(project).id : null
  return (
    <div className="ic-project-marks" role="group" aria-label={translate('projectMark.choose')}>
      {marks.map(mark => (
        <button type="button" key={mark.id} disabled={disabled} title={mark.name()} aria-label={mark.name()} aria-pressed={mark.id === selected}
          style={{ color: model.color, backgroundColor: model.background }} data-testid={'project-mark-' + mark.id}
          onClick={event => {
            try {
              const file = markFile(mark, event.currentTarget)
              presets.set(file, mark.id)
              onError?.('')
              onPick(file)
            } catch {
              onError?.(translate('projectMark.unavailable'))
            }
          }}>
          <ProjectMark mark={mark} />
        </button>
      ))}
    </div>
  )
}
