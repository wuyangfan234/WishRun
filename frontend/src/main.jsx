import React from 'react'
import { createRoot } from 'react-dom/client'
import './styles/app.css'
import './styles/effort-slider.css'
import './styles/affectui-polish.css'
import { LocaleProvider } from './lib/i18n/index.js'
import App from './App.jsx'

const rootEl = document.getElementById('root')
if (rootEl) {
  createRoot(rootEl).render(<LocaleProvider><App /></LocaleProvider>)
}
