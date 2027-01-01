// #578 Who else works on this computer. Only the administrator sees this part of the settings.
import React, { useCallback, useEffect, useState } from 'react'
import { Pencil, Plus, Save, Trash2 } from 'lucide-react'
import { deleteAccount, fetchAccounts, rpc, saveAccount } from '../lib/api.js'
import { buildAccountPatch } from '../lib/auth-settings.js'
import { t } from '../lib/i18n/index.js'
import { imeGuardProps } from '../lib/ime.js'
import BusyButton from './BusyButton.jsx'
import { useConfirm } from './ConfirmDialog.jsx'
import useHoldPage from './useHoldPage.js'

const blank = { id: '', username: '', newPassword: '', confirmPassword: '' }

export default function AccountsSection({ Section, Row, enabled, onStateUpdated, notify }) {
  const [accounts, setAccounts] = useState(null)
  const [form, setForm] = useState(null) // an empty id adds an account
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('') // 'save' or the id that is being deleted
  const { confirm, confirmDiscard, dialog } = useConfirm()
  const editing = form && accounts?.find(a => a.id === form.id)
  const dirty = Boolean(form && (form.username !== (editing?.username || '') || form.newPassword || form.confirmPassword))
  useHoldPage('settings-accounts', dirty)

  const load = useCallback(() => fetchAccounts().then(setAccounts), [])
  const fail = useCallback(err => notify?.(String(err?.message || err), 'error'), [notify])
  useEffect(() => { load().catch(fail) }, [load, fail, enabled])

  const open = async next => {
    if (next && dirty && !await confirmDiscard()) return
    setForm(next)
    setError('')
  }
  // The first account makes the workbench name whose it is, the last one to go ends that.
  const changed = async text => {
    notify?.(text, 'success')
    await load()
    onStateUpdated?.(await rpc('get-state', {}))
  }

  const save = async e => {
    e.preventDefault()
    const { patch, error: problem } = buildAccountPatch(form, editing)
    if (problem) {
      setError(problem)
      return
    }
    setBusy('save')
    try {
      const { account } = await saveAccount(form.id, patch)
      setForm(null)
      await changed(t(form.id ? 'account.saved' : 'account.added', { username: account.username }))
    } catch (err) {
      setError(String(err?.message || err))
    } finally {
      setBusy('')
    }
  }

  const remove = async account => {
    const ok = await confirm({
      title: t('account.deleteTitle', { username: account.username }),
      message: t('account.deleteMessage', account.usage),
      testId: 'confirm-delete-account',
    })
    if (!ok) return
    setBusy(account.id)
    try {
      await deleteAccount(account.id)
      if (form?.id === account.id) setForm(null)
      await changed(t('account.deleted', { username: account.username }))
    } catch (err) {
      fail(err)
    } finally {
      setBusy('')
    }
  }

  const input = (key, label, props) => (
    <input className="ic-input" value={form[key]} disabled={busy === 'save'} onChange={e => { setForm({ ...form, [key]: e.target.value }); setError('') }}
      placeholder={label} aria-label={label} data-testid={`account-${key}`} {...props} {...imeGuardProps()} />
  )
  const editor = form && (
    <form className="ic-set-row is-stacked" onSubmit={save} noValidate data-testid="account-form">
      <div className="ic-set-row-text">
        <div className="ic-set-row-title">{form.id ? t('account.edit') : t('account.add')}</div>
        <div className="ic-set-row-desc">{form.id ? t('account.editHint') : t('account.addHint')}</div>
      </div>
      <div className="ic-auth-pw-grid">
        {input('username', t('login.username'), { autoFocus: true, autoComplete: 'off', autoCapitalize: 'none', spellCheck: false })}
      </div>
      <div className="ic-auth-pw-grid">
        {input('newPassword', t('login.password'), { type: 'password', autoComplete: 'new-password' })}
        {input('confirmPassword', t('account.repeatPassword'), { type: 'password', autoComplete: 'new-password' })}
      </div>
      {error && <div className="ic-login-error" role="alert" data-testid="account-error">{error}</div>}
      <div className="ic-row">
        <BusyButton type="submit" className="primary sm" busy={busy === 'save'} icon={Save} label={t('common.save')} busyLabel={t('common.saving')} data-testid="account-save" />
        <button type="button" className="ic-btn ghost sm" onClick={() => open(null)} disabled={busy === 'save'}>{t('common.cancel')}</button>
      </div>
    </form>
  )

  return (
    <Section title={t('account.others')} desc={t(enabled ? 'account.about' : 'account.needsLogin')} testId="settings-accounts" actions={(
      <button type="button" className="ic-btn sm" disabled={!enabled || Boolean(busy)} onClick={() => open(blank)} data-testid="account-add">
        <Plus size={13} />
        {t('account.add')}
      </button>
    )}>
      {form?.id === '' && editor}
      {accounts?.map(account => (
        <React.Fragment key={account.id}>
          <Row title={account.username} testId={`account-${account.id}`}
            desc={t(account.usage.active || account.usage.busy ? 'account.usageBusy' : 'account.usage', account.usage)}>
            <button type="button" className="ic-btn sm" disabled={Boolean(busy)} data-testid={`account-edit-${account.id}`}
              onClick={() => open({ ...blank, id: account.id, username: account.username })}>
              <Pencil size={12} />
              {t('account.edit')}
            </button>
            <button type="button" className="ic-btn sm ghost ic-btn-danger-ghost" disabled={Boolean(busy)} onClick={() => remove(account)}
              data-testid={`account-delete-${account.id}`}>
              <Trash2 size={13} />
              {t('common.delete')}
            </button>
          </Row>
          {form?.id === account.id && editor}
        </React.Fragment>
      ))}
      {dialog}
    </Section>
  )
}
