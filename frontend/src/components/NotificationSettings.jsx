import React, { useEffect, useState } from 'react'
import { Choice } from './FormChoice.jsx'
import NumberField from './NumberField.jsx'
import { BellOff, CheckCircle2, RefreshCw, Send } from 'lucide-react'
import { formatShanghaiTime, rpc } from '../lib/api.js'
import { useRemoteStatus } from './useRemoteStatus.js'
import { t } from '../lib/i18n/index.js'

function Field({ label, value, change, ...props }) {
  return (
    <label className="ic-push-field">
      {label}
      <input className="ic-input" value={value} onChange={e => change(e.target.value)} {...props} />
    </label>
  )
}

const privateField = { autoComplete: 'new-password', type: 'password', onFocus: e => e.target.select() }

function Channel({ name, title, enabled, patch, Switch, test, busy, dirty, ready, children }) {
  return (
    <section className="ic-set-list ic-push-channel" data-testid={'push-channel-' + name}>
      <div className="ic-push-line">
        <h3 className="ic-set-row-title">{title}</h3>
        <Switch label={title} checked={enabled} onChange={enabled => patch({ enabled })} testId={'push-' + name} />
      </div>
      {children}
      <button type="button" className="ic-btn sm" disabled={busy || dirty || !ready}
        data-testid={'push-test-' + name} onClick={() => test(name)}>
        <Send size={13} />{t(busy === name ? 'push.sending' : 'push.try')}
      </button>
    </section>
  )
}

function Feishu({ config, ...props }) {
  const title = t('push.feishu')
  const masked = config.url.endsWith('****')
  return (
    <Channel name="feishu" title={title} enabled={config.enabled} ready={!!config.url} {...props}>
      <Field label={t('push.url')} aria-label={t('push.address', { title })} data-testid="push-url-feishu"
        {...privateField} type={masked ? 'text' : 'password'} value={config.url} required={config.enabled}
        placeholder={t('push.urlHint')} change={url => props.patch({ url })} />
      <Field {...privateField} label={t('push.secret')} value={config.secret} change={secret => props.patch({ secret })} />
    </Channel>
  )
}

// Server酱 Turbo channel numbers (sct.ftqq.com → 消息通道). '' leaves the choice to the website.
const SERVERCHAN_CHANNELS = ['', '9', '66', '0']
// Referral sign-up page supplied by the user; keep it byte-for-byte, no tracking parameters.
const SERVERCHAN_SIGNUP = 'https://sct.ftqq.com/r/1000083'

function ServerChan({ config, legacy, ...props }) {
  const title = t('push.serverchan')
  const masked = config.key.endsWith('****')
  const known = SERVERCHAN_CHANNELS.includes(config.channel)
  return (
    <Channel name="serverchan" title={title} enabled={config.enabled} ready={!!config.key} {...props}>
      {legacy && <div className="ic-hint ic-push-legacy" role="note" data-testid="push-legacy-webhook">{t('push.serverchanLegacy')}</div>}
      <Field label={t('push.serverchanKey')} aria-label={t('push.serverchanKey')} data-testid="push-key-serverchan"
        {...privateField} type={masked ? 'text' : 'password'} value={config.key} required={config.enabled}
        placeholder="SCT…" change={key => props.patch({ key })} />
      <div className="ic-push-field">
        <label htmlFor="push-serverchan-channel">{t('push.serverchanChannel')}</label>
        <Choice id="push-serverchan-channel" data-testid="push-channel-serverchan-select" value={config.channel}
          aria-label={t('push.serverchanChannel')} onChange={channel => props.patch({ channel })}
          options={[
            ...SERVERCHAN_CHANNELS.map(value => ({ value, label: t('push.serverchanChannel' + (value || 'Default')) })),
            ...(!known ? [{ value: config.channel, label: config.channel }] : []),
          ]} />
      </div>
      <div className="ic-set-section-desc">
        {t('push.serverchanHint')}{' '}
        <a href={SERVERCHAN_SIGNUP} target="_blank" rel="noopener noreferrer" data-testid="push-serverchan-signup">
          {t('push.serverchanSignup')}
        </a>
      </div>
    </Channel>
  )
}

function History({ rows, refresh, busy }) {
  return (
    <section className="ic-set-section">
      <div className="ic-push-line">
        <h2 className="ic-set-section-title">{t('push.history')}</h2>
        <button type="button" className="ic-btn ghost sm" onClick={refresh} disabled={busy}><RefreshCw size={13} />{t('push.refresh')}</button>
      </div>
      <div className="ic-set-list" data-testid="push-history">
        {!rows.length && <div className="ic-set-empty">{t('push.empty')}</div>}
        {rows.map(row => (
          <div className="ic-set-row" key={row.id}>
            <div className="ic-set-row-text">
              <div className="ic-set-row-title">
                {row.todoNumber ? '#' + row.todoNumber + ' ' : ''}{t('push.' + row.event)} · {t('push.' + row.channel)}
              </div>
              <div className="ic-set-row-desc">
                {formatShanghaiTime(row.at, { includeSeconds: true })} · {t('push.attempts', { n: row.attempts })}
                {row.count > 1 && ' · ' + t('push.count', { n: row.count })}
                {row.detail && ' · ' + row.detail}
              </div>
            </div>
            <div className="ic-set-row-control">
              <span className="ic-hint">{t('push.ms', { n: row.elapsedMs })}</span>
              <span className={'ic-badge ' + (row.outcome === 'sent' ? 'success' : ['queued', 'cancelled'].includes(row.outcome) ? '' : 'danger')}>
                {t('push.' + row.outcome)} {row.status || ''}
              </span>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

export default function NotificationSettings({ Switch, notify, onDirtyChange, onRemote }) {
  const { data } = useRemoteStatus()
  const [base, setBase] = useState(null)
  const [draft, setDraft] = useState(null)
  const [rows, setRows] = useState([])
  const [busy, setBusy] = useState('')
  const [failed, setFailed] = useState(false)
  const dirty = JSON.stringify(base) !== JSON.stringify(draft)
  useEffect(() => { onDirtyChange(dirty) }, [dirty, onDirtyChange])

  function accept({ settings, deliveries }) {
    setBase(settings)
    setDraft(settings)
    setRows(deliveries)
  }
  useEffect(() => {
    let active = true
    rpc('get-notifications').then(res => { if (active) accept(res) }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [])

  async function request(action) {
    setBusy(action)
    try {
      if (action === 'save') {
        const { legacyWebhookConfigured, boardOrigin, ...settings } = draft
        const saved = await rpc('save-notifications', {
          ...settings, windowMinutes: Number(draft.windowMinutes), minIntervalSec: Number(draft.minIntervalSec),
        })
        accept(saved)
        notify?.(t('push.saved'), 'success')
      } else if (action === 'refresh') {
        const data = await rpc('get-notifications')
        if (dirty) setRows(data.deliveries)
        else accept(data)
      } else {
        const { result, deliveries } = await rpc('test-notification', { channel: action })
        setRows(deliveries)
        notify?.(t('push.' + result.outcome) + (result.detail ? ' · ' + result.detail : ''), result.outcome === 'sent' ? 'success' : 'error')
      }
    } catch (err) {
      const reason = { NOTIFY_SENDKEY_INVALID: 'push.serverchanInvalid', NOTIFY_CHANNEL_RETIRED: 'push.serverchanRetired' }[err.code]
      notify?.(t(reason || (err.status === 400 ? 'push.invalid' : 'push.error')), 'error')
    } finally { setBusy('') }
  }

  if (!draft) return <div className="ic-hint" role="status">{t(failed ? 'push.error' : 'push.loading')}</div>
  const patch = (key, changes) => setDraft({ ...draft, [key]: { ...draft[key], ...changes } })
  const active = (base.feishu.enabled || base.serverchan.enabled) && Object.values(base.events).some(Boolean)
  return (
    <form data-testid="push-settings" onSubmit={e => { e.preventDefault(); if (!busy && dirty) request('save') }}>
      <fieldset className="ic-push-form" disabled={!!busy}>
        <section className="ic-set-section">
          <div className="ic-push-line">
            <h2 className="ic-set-section-title">{t('push.events')}</h2>
            <span className={'ic-badge ' + (active ? 'success' : '')} role="status">
              {active ? <CheckCircle2 size={13} /> : <BellOff size={13} />}{t(active ? 'push.on' : 'push.off')}
            </span>
          </div>
          <div className="ic-set-list ic-push-grid">
            {Object.entries(draft.events).map(([event, checked]) => (
              <div className="ic-push-line" key={event}>
                <span className="ic-set-row-title">{t('push.' + event)}</span>
                <Switch label={t('push.' + event)} checked={checked} onChange={v => patch('events', { [event]: v })} testId={'push-' + event} />
              </div>
            ))}
          </div>
          <div className="ic-set-section-desc">{t('push.eventHint')}</div>
        </section>
        <section className="ic-set-section">
          <h2 className="ic-set-section-title">{t('push.channels')}</h2>
          <div className="ic-push-columns">
            <Feishu config={draft.feishu} patch={changes => patch('feishu', changes)}
              Switch={Switch} busy={busy} dirty={dirty} test={request} />
            <ServerChan config={draft.serverchan} legacy={draft.legacyWebhookConfigured} patch={changes => patch('serverchan', changes)}
              Switch={Switch} busy={busy} dirty={dirty} test={request} />
          </div>
          <div className="ic-set-section-desc">{t('push.testHint')}</div>
        </section>
        <section className="ic-set-section">
          <h2 className="ic-set-section-title">{t('push.frequency')}</h2>
          <div className="ic-set-list ic-push-options">
            <div className="ic-push-line" data-testid="push-quiet">
              <span className="ic-set-row-title">{t('push.quiet')}</span>
              <Switch label={t('push.quiet')} checked={draft.quiet.enabled} onChange={enabled => patch('quiet', { enabled })} />
            </div>
            <div className="ic-push-columns">
              {['start', 'end'].map(key => (
                <Field key={key} type="time" required disabled={!draft.quiet.enabled} label={t('push.' + key)}
                  value={draft.quiet[key]} change={v => patch('quiet', { [key]: v })} />
              ))}
              {['windowMinutes', 'minIntervalSec'].map(key => (
                <div key={key} className="ic-push-field">
                  <label htmlFor={`push-${key}`}>{t('push.' + key)}</label>
                  <NumberField id={`push-${key}`} asNumber required size="lg" value={draft[key]}
                    min={key === 'windowMinutes' ? 1 : 0} max={key === 'windowMinutes' ? 1440 : 3600}
                    onChange={v => setDraft(prev => ({ ...prev, [key]: v }))} />
                </div>
              ))}
            </div>
            <div className="ic-push-field">
              {t('push.board')}
              {data && <small>{t('remote.source.' + data.mode)}</small>}
              <output data-testid="board-origin" className="ic-mono">{data?.board.origin || draft.boardOrigin || '—'}</output>
              <button type="button" className="ic-btn sm" onClick={onRemote}>{t('remote.notifyLink')}</button>
            </div>
            <div className="ic-set-section-desc">{t('push.quietHint')}</div>
          </div>
        </section>
        <History rows={rows} refresh={() => request('refresh')} busy={!!busy} />
      </fieldset>
      {dirty && (
        <div className="ic-set-savebar">
          <span>{t('push.dirty')}</span><span className="ic-spacer" />
          <button type="button" className="ic-btn ghost sm" disabled={!!busy} onClick={() => setDraft(base)}>{t('push.reset')}</button>
          <button type="submit" data-testid="push-save" className="ic-btn primary sm" disabled={!!busy}>{t('push.save')}</button>
        </div>
      )}
    </form>
  )
}
