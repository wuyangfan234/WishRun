import React from 'react'
import { AlertTriangle, CheckCircle2, Copy, Download, RefreshCw, RotateCcw, Send } from 'lucide-react'
import { copyTextSafe } from '../lib/api.js'
import { t } from '../lib/i18n/index.js'
import { kernelText } from '../lib/i18n/kernel.js'
import { UPDATE_STEPS, phaseText, reloadAfterUpdate, selfUpdateView } from '../lib/self-update.js'
import { formatBytes } from '../lib/storage-view.js'

// These only look something up. A failure shows the commands that repair something and folds these away with the log.
const LOOKUPS = new Set(['status', 'report', 'log'])

const lines = text => text.split('\n').map(kernelText).join('\n')

function Commands({ commands, onCopy }) {
  if (!commands.length) return null
  return (
    <div className="ic-upd-cmds">
      {commands.map(({ id, command }) => {
        const label = t(`selfUpdate.command.${id}`)
        return (
          <div className="ic-upd-cmd" key={id} data-testid={`self-update-command-${id}`}>
            <span className="ic-upd-cmd-label">{label}</span>
            <code className="ic-mono">{command}</code>
            <button type="button" className="ic-btn icon sm ghost" onClick={() => onCopy(command)}
              title={t('selfUpdate.copyCommand', { name: label })} aria-label={t('selfUpdate.copyCommand', { name: label })}>
              <Copy size={13} aria-hidden="true" />
            </button>
          </div>
        )
      })}
    </div>
  )
}

function Progress({ status, view }) {
  const { phase, step, fraction } = view
  const title = phaseText(phase, status)
  const { download } = status
  const rate = download?.bytesPerSec > 0 ? ` · ${formatBytes(download.bytesPerSec)}/s` : ''
  const size = phase === 'downloading' && download?.received > 0 && (download.total
    ? `${formatBytes(download.received)} / ${formatBytes(download.total)}${rate}`
    : t('selfUpdate.downloaded', { size: formatBytes(download.received) }) + rate)
  return (
    <>
      <div className="ic-upd-head">
        <RefreshCw size={15} className="ic-spin" aria-hidden="true" />
        <strong role="status" data-testid="self-update-phase">{title}</strong>
        {size && <span className="ic-upd-size" data-testid="self-update-size">{size}</span>}
      </div>
      {step >= 0 && (
        <div className="ic-upd-bar" role="progressbar" aria-label={t('selfUpdate.progress')} aria-valuemin={0} aria-valuemax={UPDATE_STEPS.length}
          aria-valuenow={step} aria-valuetext={title} data-testid="self-update-bar">
          {UPDATE_STEPS.map((name, i) => (
            <span key={name} className={i < step ? 'is-done' : i === step ? `is-now${fraction === null ? ' is-open' : ''}` : ''}>
              <i style={i === step && fraction !== null ? { width: `${fraction * 100}%` } : undefined} />
              <small>{t(`selfUpdate.step.${name}`)}</small>
            </span>
          ))}
        </div>
      )}
    </>
  )
}

function Ask({ self }) {
  const { inFlight } = self.status
  return (
    <div className="ic-upd is-ask" role="alert" data-testid="self-update-ask">
      <div className="ic-upd-head"><AlertTriangle size={15} aria-hidden="true" /><strong>{t('selfUpdate.busyTitle', inFlight)}</strong></div>
      <p>{t('selfUpdate.busyDesc')}</p>
      <div className="ic-upd-actions">
        <button type="button" className="ic-btn sm primary" disabled={!!self.pending} onClick={() => self.start('wait')} data-testid="self-update-wait">{t('selfUpdate.wait')}</button>
        <button type="button" className="ic-btn sm" disabled={!!self.pending} onClick={() => self.start('interrupt')} data-testid="self-update-interrupt">{t('selfUpdate.interrupt')}</button>
        <button type="button" className="ic-btn sm ghost" disabled={!!self.pending} onClick={self.clearError}>{t('selfUpdate.notNow')}</button>
      </div>
    </div>
  )
}

function Active({ self, view, onCopy }) {
  const { status, pending, act } = self
  const note = view.stuck ? t('selfUpdate.stuck')
    : view.offline ? t(view.phase === 'restarting' ? 'selfUpdate.offline' : 'selfUpdate.reconnecting')
    : view.phase === 'waiting_idle' ? t('selfUpdate.waiting', status.inFlight)
    : status.cancellable ? t(status.whenBusy === 'interrupt' ? 'selfUpdate.willInterrupt' : 'selfUpdate.canCancel') : ''
  return (
    <div className="ic-upd" data-testid="self-update-panel" data-phase={view.phase}>
      <Progress status={status} view={view} />
      {note && <p data-testid="self-update-note">{note}</p>}
      {status.cancellable && !view.offline && (
        <div className="ic-upd-actions">
          {view.phase === 'waiting_idle' && (
            <button type="button" className="ic-btn sm" disabled={!!pending} onClick={() => act('restart-now')} data-testid="self-update-restart-now">{t('selfUpdate.restartNow')}</button>
          )}
          <button type="button" className="ic-btn sm" disabled={!!pending} onClick={() => act('cancel')} data-testid="self-update-cancel">{t('selfUpdate.cancel')}</button>
        </div>
      )}
      {view.stuck && <Commands commands={status.commands} onCopy={onCopy} />}
    </div>
  )
}

function Done({ self, view }) {
  const { status, pending, act } = self
  return (
    <div className="ic-upd is-done" data-testid="self-update-panel" data-phase={status.phase}>
      <div className="ic-upd-head"><CheckCircle2 size={15} aria-hidden="true" /><strong role="status">{t('selfUpdate.done', { version: status.to.version })}</strong></div>
      {view.reload && <p>{t('selfUpdate.reloadDesc')}</p>}
      {status.archive && <p className="ic-upd-fine">{t('selfUpdate.checksum', { sha256: status.archive.sha256 })}</p>}
      <div className="ic-upd-actions">
        {view.reload && <button type="button" className="ic-btn sm primary" onClick={() => reloadAfterUpdate(status)} data-testid="self-update-reload">{t('selfUpdate.reload')}</button>}
        <button type="button" className="ic-btn sm ghost" disabled={!!pending} onClick={() => act('dismiss')} data-testid="self-update-dismiss">{t('selfUpdate.dismiss')}</button>
      </div>
    </div>
  )
}

function Failed({ self, onCopy, onOpenTopic }) {
  const { status, pending, error, act, start, target } = self
  const { failure, reported, database } = status
  const stage = t(`selfUpdate.step.${failure.stage}`)
  return (
    <div className="ic-upd is-failed" data-testid="self-update-panel" data-phase={status.phase}>
      <div className="ic-upd-head">
        <AlertTriangle size={15} aria-hidden="true" />
        <strong role="alert">{t(status.phase === 'rolled_back' ? 'selfUpdate.rolledBack' : 'selfUpdate.failed', { version: status.currentVersion })}</strong>
      </div>
      <p>{failure.exitCode === null ? t('selfUpdate.failedAt', { stage }) : t('selfUpdate.failedAtCode', { stage, code: failure.exitCode })}</p>
      <pre className="ic-upd-reason" data-testid="self-update-reason">{lines(failure.message)}</pre>
      {database && database.restoreRequired !== false && (
        <p className="ic-upd-warn">{database.restoreRequired ? t('selfUpdate.databaseNeedsRestore') : kernelText(database.note)}</p>
      )}
      <div className="ic-upd-actions">
        <button type="button" className="ic-btn sm primary" disabled={!!pending} onClick={() => start()} data-testid="self-update-retry">
          <RotateCcw size={13} aria-hidden="true" />{t('selfUpdate.retry', { version: target })}
        </button>
        {!reported && (
          <button type="button" className="ic-btn sm" disabled={!!pending} aria-busy={pending === 'report'} onClick={() => act('report')} data-testid="self-update-report">
            <Send size={13} aria-hidden="true" />{t(pending === 'report' ? 'selfUpdate.reporting' : 'selfUpdate.report')}
          </button>
        )}
        <button type="button" className="ic-btn sm" onClick={() => onCopy(status.diagnostics)} data-testid="self-update-copy-diagnostics">
          <Copy size={13} aria-hidden="true" />{t('selfUpdate.copyDiagnostics')}
        </button>
        <button type="button" className="ic-btn sm ghost" disabled={!!pending} onClick={() => act('dismiss')} data-testid="self-update-dismiss">{t('selfUpdate.dismiss')}</button>
      </div>
      {reported && (
        <p className="ic-upd-sent" role="status" data-testid="self-update-reported">
          {t(reported.queued ? 'selfUpdate.reportedQueued' : 'selfUpdate.reported', { title: reported.title })}
          <button type="button" className="ic-btn sm ghost" onClick={() => onOpenTopic(reported.topicId)}>{t('selfUpdate.openTopic')}</button>
        </p>
      )}
      {error?.action === 'report' && <p className="ic-upd-warn" role="alert" data-testid="self-update-report-error">{t('selfUpdate.reportFailed', { error: error.message })}</p>}
      <Commands commands={status.commands.filter(c => !LOOKUPS.has(c.id))} onCopy={onCopy} />
      <details className="ic-upd-more" data-testid="self-update-more">
        <summary>{t('selfUpdate.more')}</summary>
        <Commands commands={status.commands.filter(c => LOOKUPS.has(c.id))} onCopy={onCopy} />
        {failure.log && <><p>{t('selfUpdate.log')}</p><pre>{failure.log}</pre></>}
      </details>
    </div>
  )
}

function Offer({ self }) {
  const { status, pending, start } = self
  return (
    <div className="ic-upd" data-testid="self-update-panel" data-phase={status.phase}>
      <p>{t('selfUpdate.offer')}</p>
      <div className="ic-upd-actions">
        <button type="button" className="ic-btn sm primary" disabled={!!pending} aria-busy={pending === 'start'} onClick={() => start()} data-testid="self-update-start">
          <Download size={13} aria-hidden="true" />{t('selfUpdate.start', { version: status.to.version })}
        </button>
      </div>
    </div>
  )
}

const MANUAL = { not_release: 'selfUpdate.manualNotRelease', no_launchd: 'selfUpdate.manualNoLaunchd', service: 'selfUpdate.manualService' }

/** The part of 「版本更新」 in the settings that updates this kernel, or says how a person can do it. */
export default function SelfUpdatePanel({ self, instructions, onOpenTopic, notify }) {
  const { status, error } = self
  const view = selfUpdateView(self)
  const onCopy = async text => {
    const ok = await copyTextSafe(text)
    notify?.(t(ok ? 'selfUpdate.copied' : 'selfUpdate.copyFailed'), ok ? 'success' : 'error')
  }
  if (view.kind === 'none') return null
  const problem = error && !self.asking && error.action !== 'report' && error.code !== 'SELF_UPDATE_BUSY'
  return (
    <>
      {self.asking ? <Ask self={self} />
        : view.kind === 'active' ? <Active self={self} view={view} onCopy={onCopy} />
        : view.kind === 'done' ? <Done self={self} view={view} />
        : view.kind === 'failed' ? <Failed self={self} onCopy={onCopy} onOpenTopic={onOpenTopic} />
        : view.kind === 'offer' ? <Offer self={self} />
        : (
          <div className="ic-upd" data-testid="self-update-panel" data-phase="manual">
            <p>{MANUAL[status.support?.reason] ? t(MANUAL[status.support.reason], { detail: kernelText(status.support.detail) }) : instructions}</p>
            <Commands commands={status.commands} onCopy={onCopy} />
          </div>
        )}
      {problem && <div className="ic-upd is-problem" role="alert" data-testid="self-update-error"><p>{error.message}</p></div>}
    </>
  )
}
