import React, { useEffect, useMemo, useState } from 'react'
import { Choice } from './FormChoice.jsx'
import { ArrowUpRight, CheckCircle2, Cloud, Globe, Link2, Network, Power, QrCode, RefreshCw, ShieldCheck, ShieldAlert, Trash2 } from 'lucide-react'
import { copyTextSafe, remoteAccess } from '../lib/api.js'
import { t } from '../lib/i18n/index.js'
import { addressQr } from '../lib/address-qr.js'
import BusyButton from './BusyButton.jsx'
import CopyMark, { useCopied } from './CopyMark.jsx'
import useHoldPage from './useHoldPage.js'
import { useRemoteStatus } from './useRemoteStatus.js'

const reason = key => t('remote.error.' + (key || 'failed'))
const outside = { target: '_blank', rel: 'noopener noreferrer' }

function Section({ title, icon: Icon, action, children, id }) {
  return (
    <section className="ic-set-section ic-remote" data-testid={'remote-' + id}>
      <header className="ic-set-section-head">
        <h2 className="ic-set-section-title"><Icon size={16} />{title}</h2>
        {action}
      </header>
      <div className="ic-set-list">{children}</div>
    </section>
  )
}

function Matrix({ value }) {
  const cells = useMemo(() => addressQr(value), [value])
  const size = cells.length + 8
  const path = cells.map((row, y) => row.map((dark, x) => dark ? 'M' + x + ' ' + y + 'h1v1h-1z' : '').join('')).join('')
  return (
    <svg role="img" aria-label={t('remote.scan', { value })} viewBox={`-4 -4 ${size} ${size}`} width={size * (size > 60 ? 3 : 5)}
      shapeRendering="crispEdges">
      <rect x="-4" y="-4" width={size} height={size} fill="white" />
      <path d={path} fill="black" />
    </svg>
  )
}

function Address({ url, notify, smart = false }) {
  const [copied, markCopied] = useCopied()
  const [show, setShow] = useState(false)
  const copy = async () => {
    const ok = await copyTextSafe(url)
    if (ok) markCopied()
    notify?.(ok ? t('remote.copied') : t('remote.copyFailed'), ok ? 'success' : 'error')
  }
  return (
    <div className="ic-ra-address">
      <div className="ic-ra-line">
        <span className="ic-ra-grow">
          <small>{smart ? t('remote.smart') : t('remote.direct')}</small>
          <a className="ic-mono" {...outside} href={url}>{url} <ArrowUpRight size={13} /></a>
        </span>
        <button type="button" className="ic-btn sm ghost" title={t('remote.copy')} onClick={copy} aria-label={t('remote.copy')}>
          <CopyMark copied={copied} size={15} />
        </button>
        <button type="button" className="ic-btn sm ghost" aria-expanded={show} title={t('remote.qr')}
          onClick={() => setShow(!show)} aria-label={t('remote.qr')}><QrCode size={16} /></button>
      </div>
      {show && <div className="ic-ra-matrix"><Matrix value={url} /></div>}
    </div>
  )
}

function BoardSettings({ data, run, busy }) {
  const [draft, setDraft] = useState(null)
  const mode = draft?.mode ?? data.mode
  const selected = draft?.selected ?? data.selected
  const manual = draft?.manual ?? data.manual
  const edit = patch => setDraft(prev => ({ mode, selected, manual, revision: prev?.revision ?? data.revision, ...patch }))
  const stale = draft && data.revision !== draft.revision
  useHoldPage('settings-remote-origin', Boolean(draft))
  return (
    <>
      <div className="ic-ra-line">
        <div className="ic-ra-grow">
          <strong>{t('remote.board')}</strong>
          <a className="ic-mono" data-testid="remote-origin" href={data.board.origin} {...outside}>{data.board.origin}</a>
          {data.board.fallback && <small>{t('remote.fallback')}</small>}
        </div>
        <Choice value={mode} aria-label={t('remote.board')} data-testid="remote-mode"
          onChange={mode => edit({ mode })} options={['follow', 'selected', 'manual'].map(value => ({ value, label: t('remote.mode.' + value) }))} />
      </div>
      {mode === 'manual' && <input className="ic-input" data-testid="remote-manual" type="url" value={manual} onChange={e => edit({ manual: e.target.value })}
        aria-label={t('remote.mode.manual')} placeholder="https://desk.example.org" />}
      {mode === 'selected' && (
        <Choice aria-label={t('remote.mode.selected')} value={selected} onChange={selected => edit({ selected })}
          options={[{ value: '', label: t('remote.choose') }, ...data.entries.map(e => ({ value: e.id, label: e.origin }))]} />
      )}
      {draft && <div className="ic-ra-line">
        {stale && <small role="alert">{reason('stale')}</small>}
        <button type="button" className="ic-btn sm ghost" onClick={() => setDraft(null)}>{t('remote.reset')}</button>
        <BusyButton className="primary sm" data-testid="remote-apply" label={t('remote.apply')} busy={busy === 'board'}
          disabled={Boolean(stale || (mode === 'selected' && !data.entries.some(e => e.id === selected)) || (mode === 'manual' && !manual.trim()))}
          onClick={async () => { if (await run('preferences', draft, 'board')) setDraft(null) }} />
      </div>}
    </>
  )
}

export default function RemoteAccessSettings({ Switch, notify, onSecurity, hosts, setHosts }) {
  const { data, refresh, failed } = useRemoteStatus()
  const [busy, setBusy] = useState('')
  const [token, setToken] = useState('')
  const [zones, setZones] = useState([])
  const [zone, setZone] = useState(null)
  const [choice, setChoice] = useState('')
  const [prefix, setPrefix] = useState('')
  const [domain, setDomain] = useState('')
  const [ns, setNs] = useState('')
  const [external, setExternal] = useState('')
  const [rejected, setRejected] = useState(null)
  const [error, setError] = useState('')
  const tunnel = data?.tunnel
  const selection = tunnel?.selection
  // A failed check keeps its address editable, but it has already been submitted.
  // Typing again clears the result and protects the new draft.
  useHoldPage('settings-remote', Boolean(token || (external && !rejected) || domain || (prefix && prefix !== selection?.prefix)))
  useEffect(() => {
    if (!selection) return
    setPrefix(selection.prefix)
    setChoice(selection.zoneId)
  }, [selection?.prefix, selection?.zoneId])
  if (!data) return <div role="status">{failed ? reason('failed') : t('remote.loading')}</div>
  const active = ['starting', 'verifying', 'connected', 'reconnecting'].includes(tunnel.phase)
  const listed = zones.find(z => z.id === choice)
  const zoneName = listed?.name ?? (choice === selection?.zoneId ? tunnel.zoneName : '')
  const preview = zoneName && prefix.trim() ? 'https://' + prefix.trim().toLowerCase() + '.' + zoneName : ''
  const eligible = data.protected && zone?.active && zone?.delegated && zone.zoneId === choice && preview
  const run = async (action, body, label = action) => {
    if (busy && action !== 'disconnect') return
    setError('')
    setBusy(label)
    try {
      const reply = await remoteAccess(action, body)
      if (action === 'preferences') notify?.(t('remote.saved'), 'success')
      return reply
    } catch (err) {
      setError(err.reason || 'failed')
      notify?.(reason(err.reason), 'error')
    } finally { setBusy(''); refresh() }
  }
  const prefs = (patch, label) => run('preferences', { revision: data.revision, ...patch }, label)
  const verify = async () => {
    const res = await run(token ? 'validate' : 'zones', token ? { token } : {})
    if (!res?.zones?.length) return
    setZones(res.zones)
    setToken('')
    if (res.zones.some(z => z.id === choice)) return inspect(choice)
    setZone(null)
    if (choice !== selection?.zoneId) setChoice('')
  }
  const inspect = async id => {
    setChoice(id)
    setZone(null)
    if (id) setZone((await run('inspect', { zoneId: id }))?.zone)
  }
  const detect = async (origin, label) => {
    setRejected(null)
    const res = await run('detect', { origin }, label)
    if (!res) return
    if (res.result.color === 'red' && !res.external.some(e => e.origin === res.result.origin)) setRejected(res.result)
    else if (!label) setExternal('')
  }
  const pin = entry => (
    <BusyButton className="sm" data-testid="remote-pin" busy={busy === entry.id} disabled={data.mode === 'selected' && data.selected === entry.id}
      label={data.mode === 'selected' && data.selected === entry.id ? t('remote.pinned') : t('remote.pin')}
      onClick={() => prefs({ mode: 'selected', selected: entry.id }, entry.id)} />
  )
  const action = (name, icon, disabled, onClick, primary = false) => (
    <BusyButton label={t('remote.action.' + name)} icon={icon} busy={busy === name}
      className={primary ? 'primary sm' : 'sm'} data-testid={'remote-' + name}
      disabled={Boolean(disabled || (busy && busy !== name && name !== 'disconnect'))} onClick={onClick} />
  )
  const badge = (color, label) => <span className={'ic-badge ' + (color === 'green' ? 'success' : color === 'red' ? 'danger' : color === 'yellow' ? 'warn' : '')}>{label}</span>
  const addresses = origin => <>
    <Address url={origin} notify={notify} />
    <Address url={origin + '/go'} notify={notify} smart />
  </>
  const guide = <button type="button" data-testid="remote-login" className="ic-btn sm" onClick={onSecurity}>{t('remote.enable')}</button>
  return (
    <>
      <div className={'ic-ra-auth ic-ra-line' + (data.protected ? '' : ' is-warning')} role="status">
        {data.protected ? <ShieldCheck size={18} /> : <ShieldAlert size={18} />}
        <div className="ic-ra-grow">
          <strong>{data.protected ? t('remote.protected') : t('remote.unprotected')}</strong>
          {!data.protected && <div>{t('remote.require')}</div>}
        </div>
        {!data.protected && guide}
      </div>
      {(failed || error) && <div className="ic-ra-alert" role="alert">{reason(error)}</div>}
      <Section id="cloud" icon={Cloud} title={t('remote.cloud')} action={
        <span data-testid="remote-phase" data-phase={tunnel.phase}>
          {badge(tunnel.phase === 'connected' ? 'green' : tunnel.phase === 'error' ? 'red' : '', t('remote.phase.' + tunnel.phase))}
        </span>
      }>
        <div className="ic-ra-group">
          {tunnel.origin && !zone && <a {...outside} href={tunnel.origin} className="ic-mono">{tunnel.origin}</a>}
          <p>{t('remote.nsHelp')}</p>
          <details>
            <summary>{t('remote.setup')}</summary>
            <ol>
              <li><a {...outside} href="https://dash.cloudflare.com/">{t('remote.step1')}</a></li>
              <li>{t('remote.step2')}</li><li>{t('remote.step3')}</li>
            </ol>
            <div className="ic-ra-line">
              <input className="ic-input ic-ra-grow" aria-label={t('remote.domain')} value={domain} placeholder="example.org"
                onChange={e => { setDomain(e.target.value); setNs('') }} />
              {action('ns', Globe, !domain, async () => setNs((await run('ns', { domain }))?.servers.join(', ') || ''))}
            </div>
            {ns && <small>{t('remote.actual', { value: ns })}</small>}
          </details>
          <label className="ic-ra-label" htmlFor="ra-credential">
            {t('remote.credential')}{tunnel.configured && <span className="ic-badge">{tunnel.masked} {t('remote.configured')}</span>}
          </label>
          <div className="ic-ra-line">
            <input id="ra-credential" className="ic-input ic-ra-grow" type="password" spellCheck={false} autoComplete="new-password"
              value={token} placeholder={tunnel.configured ? t('remote.replace') : t('remote.paste')}
              disabled={active || !!busy || !data.protected} onChange={e => setToken(e.target.value)} />
            {token || !tunnel.configured ? action('validate', ShieldCheck, !token.trim() || active || !data.protected, verify)
              : action('zones', RefreshCw, !data.protected, verify)}
          </div>
          <small>{t('remote.scopes')} <a {...outside} href="https://dash.cloudflare.com/profile/api-tokens">{t('remote.create')}</a></small>
          <div className="ic-ra-grid">
            <div className="ic-ra-zone">
              <label htmlFor="remote-zone">{t('remote.domain')}</label>
              <Choice id="remote-zone" disabled={!zones.length || !!busy} value={choice} data-testid="remote-zone"
                aria-label={t('remote.domain')} onChange={id => inspect(id)}
                options={[
                  { value: '', label: zones.length ? t('remote.chooseZone') : t('remote.awaitZone') },
                  ...(!listed && choice && zoneName ? [{ value: choice, label: zoneName, disabled: true }] : []),
                  ...zones.map(z => ({ value: z.id, label: z.name + (z.active ? '' : t('remote.pending')) })),
                ]} />
            </div>
            <label>{t('remote.prefix')}
              <input className="ic-input" value={prefix} data-testid="remote-prefix" disabled={!choice} placeholder="desk"
                onChange={e => setPrefix(e.target.value)} />
            </label>
          </div>
          {zone && <small>{t('remote.actual', { value: zone.actual.join(', ') })} · {t('remote.assigned', { value: zone.assigned.join(', ') })}
            {' '}{zone.delegated && zone.active ? t('remote.delegated') : reason(!zone.active ? 'zone' : 'ns')}</small>}
          {preview && <output className="ic-mono" data-testid="remote-preview">{preview}</output>}
          {tunnel.reason && <div role="alert" className="ic-ra-alert">{reason(tunnel.reason)}</div>}
          {tunnel.binary?.phase === 'downloading' && <small>{t('remote.download', { value: Math.round(tunnel.binary.bytes / 1024) })}</small>}
          <div className="ic-ra-line">
            {(!active || (preview && preview !== tunnel.origin)) && action('connect', Power, !eligible || (active && tunnel.phase !== 'connected'),
              () => run('connect', { zoneId: choice, prefix }), true)}
            {active && action('disconnect', Power, false, () => run('disconnect'))}
            {selection && action('reconnect', RefreshCw, !data.protected || (active && tunnel.phase !== 'connected'), () => run('reconnect'))}
            {tunnel.origin && pin({ id: 'cloudflare' })}
          </div>
          <small>{t('remote.recovery')}</small>
        </div>
        {tunnel.origin && addresses(tunnel.origin)}
      </Section>
      <Section id="external" icon={Link2} title={t('remote.external')}>
        <div className="ic-ra-group">
          <p>{t('remote.externalHelp')}</p>
          <div className="ic-ra-line">
            <input className="ic-input ic-ra-grow" type="url" data-testid="remote-url" aria-label={t('remote.external')} value={external}
              disabled={busy === 'detect'} placeholder="https://desk.example.org" onChange={e => { setExternal(e.target.value); setRejected(null) }} />
            {action('detect', CheckCircle2, !external.trim(), () => detect(external), true)}
          </div>
          <details>
            <summary>{t('remote.frp')}</summary>
            <p>{t('remote.frpHelp', { port: data.port })}</p>
            <pre className="ic-mono">{`serverAddr = "example.org"
serverPort = 7000

[[proxies]]
name = "infinite-code"
type = "http"
localIP = "127.0.0.1"
localPort = ${data.port}
customDomains = ["desk.example.org"]`}</pre>
          </details>
        </div>
        {[...(rejected ? [rejected] : []), ...data.external].map(entry => (
          <div key={entry.origin} data-health={entry.color}>
            <div className="ic-ra-group">
              <div className="ic-ra-line">
                {badge(entry.color, t('remote.health.' + entry.color))}
                <strong className="ic-ra-grow">{entry.origin}</strong>
                {entry.id && <BusyButton className="sm" icon={RefreshCw} busy={busy === 'test' + entry.id}
                  label={t('remote.check')} onClick={() => detect(entry.origin, 'test' + entry.id)} />}
                {entry.id && <BusyButton className="ghost sm" icon={Trash2} busy={busy === 'remove' + entry.id}
                  label={t('remote.remove')} onClick={() => run('remove', { id: entry.id }, 'remove' + entry.id)} />}
              </div>
              {entry.reason && <div className={'ic-ra-alert' + (entry.color === 'yellow' ? ' is-warning' : '')}>{reason(entry.reason)} {!data.protected && guide}</div>}
              {entry.color === 'green' && <div>{pin(entry)}</div>}
            </div>
            {entry.color === 'green' && addresses(entry.origin)}
          </div>
        ))}
      </Section>
      <Section id="network" icon={Network} title={t('remote.lan')}>
        <div className="ic-ra-group">
          <div className="ic-ra-line">
            <div className="ic-ra-grow"><strong>{t('remote.lanSwitch')}</strong><small>{t('remote.lanHelp')}</small></div>
            <Switch checked={data.lan.enabled} testId="remote-lan" disabled={!!busy} label={t('remote.lanSwitch')} onChange={lan => prefs({ lan }, 'lan')} />
          </div>
          {data.lan.errors.length > 0 && <small role="alert">{reason('lan')} {data.lan.errors.join(', ')}</small>}
          <div className="ic-ra-line">
            <strong className="ic-ra-grow"><label htmlFor="remote-preference">{t('remote.routing')}</label></strong>
            <Choice id="remote-preference" value={data.preference} disabled={!!busy} data-testid="remote-preference"
              aria-label={t('remote.routing')} onChange={preference => prefs({ preference }, 'route')}
              options={[{ value: 'lan_first', label: t('remote.lanFirst') }, { value: 'always_public', label: t('remote.public') }]} />
          </div>
          <small>{data.preference === 'lan_first' ? t('remote.handoff') : t('remote.publicOnly')}</small>
        </div>
        {data.lan.urls.map(url => <Address key={url} url={url} notify={notify} />)}
      </Section>
      <Section id="rules" icon={Globe} title={t('remote.rules')}>
        <div className="ic-ra-group">
          <BoardSettings data={data} busy={busy} run={run} />
        </div>
        <div className="ic-ra-group">
          <label className="ic-ra-label" htmlFor="ra-hosts">{t('remote.hosts')}</label>
          <p>{t('remote.hot')}</p>
          <textarea id="ra-hosts" className="ic-textarea ic-mono ic-hosts-input" rows={2} value={hosts} onChange={e => setHosts(e.target.value)}
            spellCheck={false} placeholder="desk.example.org" data-testid="input-allowed-hosts" />
          <small data-testid="allowed-hosts-active">{t('remote.active', { value: data.access.allowedHosts.join(', ') || '—' })}</small>
        </div>
      </Section>
    </>
  )
}
