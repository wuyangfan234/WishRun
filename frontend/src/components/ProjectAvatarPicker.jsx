import React, { useEffect, useRef, useState } from 'react'
import { RotateCcw, Upload, X } from 'lucide-react'
import { t as translate } from '../lib/i18n/index.js'
import { formatFileSize } from '../lib/api.js'
import {
  MAX_PROJECT_AVATAR_DIMENSION,
  PROJECT_AVATAR_ACCEPT,
  formatProjectAvatarLimit,
  projectAvatarModel,
  projectAvatarRejection,
} from '../lib/project-avatar.js'
import ProjectAvatar from './ProjectAvatar.jsx'
import { ProjectMarkChoices } from './ProjectMarks.jsx'

export default function ProjectAvatarPicker({
  project,
  pendingFile = null,
  pendingReset = false,
  disabled = false,
  error = '',
  onSelectFile,
  onReset,
  onCancelPending,
  onError,
  testIdPrefix = 'project-avatar',
}) {
  const inputRef = useRef(null)
  const [previewUrl, setPreviewUrl] = useState('')

  useEffect(() => {
    if (!pendingFile) {
      setPreviewUrl('')
      return undefined
    }
    const url = URL.createObjectURL(pendingFile)
    setPreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [pendingFile])

  const model = projectAvatarModel(project, 48)
  const hasSavedAvatar = Boolean(project?.avatarUrl)
  const hasPending = Boolean(pendingFile || pendingReset)
  const showingImage = Boolean(pendingFile ? previewUrl : (hasSavedAvatar && !pendingReset))
  const previewProject = pendingReset && !pendingFile
    ? { ...project, avatarUrl: '' }
    : project

  const handleFileChange = e => {
    const file = e.target.files?.[0] || null
    e.target.value = ''
    if (!file) return
    const reason = projectAvatarRejection(file)
    if (reason) {
      const size = formatProjectAvatarLimit()
      const msg = reason === 'empty'
        ? translate('projectAvatar.emptyFile')
        : reason === 'blocked'
          ? translate('projectAvatar.blockedFile')
          : reason === 'too_large'
            ? translate('projectAvatar.tooLarge', { actual: formatFileSize(file.size), size })
            : translate('projectAvatar.unsupportedType')
      onError?.(msg)
      return
    }
    onError?.('')
    onSelectFile?.(file)
  }

  return (
    <div className="ic-project-avatar-picker" data-testid={testIdPrefix}>
      <div className="ic-project-avatar-picker-preview">
        <ProjectAvatar
          project={previewProject}
          previewSrc={pendingFile ? previewUrl : ''}
          size={48}
          decorative={false}
          testId={`${testIdPrefix}-preview`}
        />
      </div>
      <div className="ic-project-avatar-picker-body">
        <div className="ic-project-avatar-picker-head">
          <span className="ic-label">{translate('projectAvatar.label')}</span>
          {hasPending && (
            <span className="ic-badge accent" data-testid={`${testIdPrefix}-pending`}>
              {translate('projectAvatar.unsavedChange')}
            </span>
          )}
        </div>
        <div className="ic-project-avatar-picker-actions">
          <input
            ref={inputRef}
            type="file"
            accept={PROJECT_AVATAR_ACCEPT}
            disabled={disabled}
            onChange={handleFileChange}
            className="ic-sr-only"
            aria-label={translate('projectAvatar.chooseFileAria', { name: model.label })}
            data-testid={`${testIdPrefix}-input`}
          />
          <button
            type="button"
            className="ic-btn sm"
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
            aria-label={showingImage
              ? translate('projectAvatar.changeAria', { name: model.label })
              : translate('projectAvatar.uploadAria', { name: model.label })}
            data-testid={`${testIdPrefix}-upload`}
          >
            <Upload size={13} aria-hidden="true" />
            <span>{showingImage ? translate('projectAvatar.change') : translate('projectAvatar.upload')}</span>
          </button>
          {hasSavedAvatar && !pendingReset && (
            <button
              type="button"
              className="ic-btn ghost sm"
              disabled={disabled}
              onClick={() => { onError?.(''); onReset?.() }}
              aria-label={translate('projectAvatar.resetAria', { name: model.label })}
              data-testid={`${testIdPrefix}-reset`}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{translate('projectAvatar.reset')}</span>
            </button>
          )}
          {hasPending && (
            <button
              type="button"
              className="ic-btn ghost sm"
              disabled={disabled}
              onClick={() => { onError?.(''); onCancelPending?.() }}
              aria-label={translate('projectAvatar.cancelAria', { name: model.label })}
              data-testid={`${testIdPrefix}-cancel`}
            >
              <X size={13} aria-hidden="true" />
              <span>{translate('projectAvatar.cancelChange')}</span>
            </button>
          )}
        </div>
        <ProjectMarkChoices
          project={project} model={model} file={pendingFile} reset={pendingReset}
          disabled={disabled} onPick={onSelectFile} onError={onError}
        />
        <div className="ic-hint">
          {translate('projectAvatar.hint', { size: formatProjectAvatarLimit(), maxPx: MAX_PROJECT_AVATAR_DIMENSION })}
        </div>
        {error && (
          <div className="ic-project-avatar-error" role="alert" data-testid={`${testIdPrefix}-error`}>
            {error}
          </div>
        )}
      </div>
    </div>
  )
}
