// affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
"use client"

import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ChevronDown, ExternalLink, Link2 } from 'lucide-react'

// AI Answer (Clean), source cards. RichContent remains the only Markdown
// renderer. Show only links actually rendered in the saved answer. Never
// request remote favicons or metadata, or derive citations from prose.
type AnswerSource = { url: string; title: string; host: string }
type SourcesProps = {
  body: RefObject<HTMLElement | null>
  content: string
  label: string
}

function sourcesFrom(body: HTMLElement): AnswerSource[] {
  const links = new Map<string, AnswerSource>()
  const nodes = body.querySelectorAll<HTMLAnchorElement>('a.ic-md-link[target="_blank"][href]')
  for (const a of nodes) {
    if (!/^https?:\/\//i.test(a.getAttribute('href') || '')) continue
    if (!['http:', 'https:'].includes(a.protocol) || !a.hostname || a.username || a.password) continue
    if (a.origin === window.location.origin || links.has(a.href)) continue
    links.set(a.href, { url: a.href, title: a.textContent?.trim() || a.host, host: a.host })
  }
  return [...links.values()]
}

export function AnswerLinks({ body, content, label }: SourcesProps) {
  const [sources, setSources] = useState<AnswerSource[]>([])
  const [open, setOpen] = useState(false)
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLUListElement>(null)
  useLayoutEffect(() => {
    const element = body.current
    if (element) setSources(sourcesFrom(element))
  }, [body, content])

  useLayoutEffect(() => {
    if (open) list.current?.scrollIntoView({ block: 'nearest' })
  }, [open])

  if (!sources.length) return null
  return (
    <div className="ic-answer-links" onKeyDown={e => {
      if (open && e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
        trigger.current?.focus({ preventScroll: true })
      }
    }}>
      <button type="button" className="ic-answer-links-btn" ref={trigger} aria-expanded={open}
        aria-controls={id} onClick={() => setOpen(value => !value)}>
        <Link2 size={13} aria-hidden="true" /> {label} {sources.length}
        <ChevronDown size={11} aria-hidden="true" />
      </button>
      <ul className="ui-ansc__sources" ref={list} id={id} aria-label={label} hidden={!open}>
        {open && sources.map(({ url, title, host }) => (
          <li key={url} className="ui-ansc__source-wrap">
            <a className="ui-ansc__source" href={url} rel="noopener noreferrer" target="_blank" title={url}>
              <span dir="auto">{title}</span>
              <span><bdi>{host}</bdi><ExternalLink size={11} aria-hidden="true" /></span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  )
}
