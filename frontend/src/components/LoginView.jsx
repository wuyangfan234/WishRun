import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useRef, useState } from 'react'
import { LogIn } from 'lucide-react'
import { login } from '../lib/api.js'

import { BrandMark } from './BrandIllustrations.jsx'

/**
 * #72 Login card: rendered by the auth gate in App.jsx instead of the workbench while login is on and the
 * browser has no valid session. Same SPA, same tokens (every colour comes from tokens.css, so all palettes ×
 * light/dark follow automatically). The password never leaves this component except in the POST body.
 */
export default function LoginView({ onLoggedIn }) {
  const WORKBENCH_NAME = translate('brand.name')
  const WORKBENCH_SLOGAN = translate('brand.slogan')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const userRef = useRef(null)
  const passRef = useRef(null)

  useEffect(() => { userRef.current?.focus() }, [])

  const submit = async e => {
    e.preventDefault()
    if (busy) return
    if (!username.trim() || !password) {
      setError(translate('login.enterYourUsernameAndPassword'))
      return
    }
    setBusy(true)
    setError('')
    try {
      await login(username.trim(), password)
      setPassword('')
      await onLoggedIn?.()
    } catch (err) {
      setPassword('')
      setError(String(err?.message || err))
      passRef.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ic-login-page" data-ic-ready="login" data-testid="login-page">
      <form className="ic-login-card" onSubmit={submit} aria-labelledby="ic-login-title" noValidate>
        <div className="ic-login-brand">
          <BrandMark size={40} />
          <div>
            <h1 id="ic-login-title" className="ic-login-title">{WORKBENCH_NAME}</h1>
            <div className="ic-hint">{WORKBENCH_SLOGAN}</div>
          </div>
        </div>

        <label className="ic-field">
          <span className="ic-label">{translate('login.username')}</span>
          <input
            ref={userRef}
            className="ic-input"
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={username}
            onChange={e => setUsername(e.target.value)}
            disabled={busy}
            data-testid="login-username"
          />
        </label>
        <label className="ic-field">
          <span className="ic-label">{translate('login.password')}</span>
          <input
            ref={passRef}
            className="ic-input"
            type="password"
            name="password"
            autoComplete="current-password"
            value={password}
            onChange={e => setPassword(e.target.value)}
            disabled={busy}
            data-testid="login-password"
          />
        </label>

        {error && (
          <div className="ic-login-error" role="alert" data-testid="login-error">{error}</div>
        )}

        <button type="submit" className="ic-btn primary ic-login-submit" disabled={busy} data-testid="login-submit">
          <LogIn size={15} strokeWidth={1.7} />
          <span>{busy ? translate('login.signingIn') : translate('login.signIn')}</span>
        </button>
        <p className="ic-hint ic-login-foot">{translate('login.forgotYourPasswordRun')} <code className="ic-mono">node main.mjs --set-password</code> {translate('login.onTheKernelHostToReset')}</p>
      </form>
    </div>
  )
}
