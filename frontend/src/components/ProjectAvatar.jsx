import React, { useState } from 'react'
import { Folder } from 'lucide-react'
import { projectMarkFor, ProjectMark } from './ProjectMarks.jsx'
import { projectAvatarModel } from '../lib/project-avatar.js'

// Empty names keep the folder fallback. Broken images use the same stable
// mark as projects without a custom image.
export default function ProjectAvatar({
  project,
  size = 'sm',
  className = '',
  previewSrc = '',
  decorative = true,
  testId = undefined,
}) {
  const m = projectAvatarModel(project, size, { previewSrc })
  const [failedSrc, setFailedSrc] = useState('')
  const showImage = Boolean(m.imageUrl) && failedSrc !== m.imageUrl
  return (
    <span
      className={`ic-project-avatar ${showImage ? 'is-image' : ''} ${className}`.trim()}
      style={{
        '--pa-size': `${m.size}px`,
        background: showImage ? 'var(--surface-row)' : m.background,
        color: m.color,
      }}
      data-tone={m.tone}
      data-size={m.size}
      data-avatar-kind={showImage ? 'image' : 'color'}
      data-testid={testId}
      aria-hidden={decorative ? 'true' : undefined}
      role={!decorative && !showImage ? 'img' : undefined}
      aria-label={!decorative && !showImage ? m.label : undefined}
    >
      {showImage ? (
        <img
          className="ic-project-avatar-img"
          src={m.imageUrl}
          alt={decorative ? '' : m.label}
          draggable={false}
          onError={() => setFailedSrc(m.imageUrl)}
        />
      ) : m.initial
        ? <ProjectMark mark={projectMarkFor(project)} />
        : <Folder size={Math.round(m.size * 0.6)} strokeWidth={1.8} />}
    </span>
  )
}
