import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  Archive,
  ArrowUpCircle,
  RefreshCw,
  RotateCcw,
  Check,
  CheckCheck,
  ChevronDown,
  Edit3,
  ExternalLink,
  Eye,
  FolderPlus,
  Folders,
  Link2,
  MessageSquarePlus,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Trash2,
  X,
  Zap,
} from 'lucide-react'
import { OrbitAgentsIcon, OrbitBoardIcon, OrbitPinIcon, OrbitPlusIcon, OrbitScheduleIcon, OrbitTopicIcon } from './Icons.jsx'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'
import { BOARD_PANE_ID } from '../lib/board-view.js'
import { copyText } from '../lib/api.js'
import { railFlyoutPosition, readSidebarProjectsCollapsed, writeSidebarProjectsCollapsed } from '../lib/sidebar.js'
import { foldTopicErrorsIntoAttention, getTopicErrorState, showsTopicErrorMark, topicCode, topicErrorDetail, topicShareText } from '../lib/topic-locator.js'
import { listedTopics, topicTotals } from '../lib/state-view.js'
import ProjectAvatar from './ProjectAvatar.jsx'
import ProjectGithubBadge from './ProjectGithubBadge.jsx'
import {
  EMPTY_TOPIC_STATS,
  isTopicRunning,
  projectTopicCount,
  scopeTopics,
  topicStats,
  topicOwnership,
  topicStatsTitle,
} from '../lib/topic-scope.js'
import { topicAttentionCounts, unreadTopicIds } from '../lib/topic-unread.js'
import { uiPx } from '../lib/ui-scale.js'

const UPDATE_ICONS = { offer: ArrowUpCircle, busy: RefreshCw, done: RefreshCw, failed: AlertTriangle }

/**
 * #38 Unified left sidebar (aligned with the legacy plugin's Sidebar):
 * 252px expanded column / 68px icon rail on desktop, off-canvas drawer (always expanded) on mobile.
 * Rows keep their icon on one x in both states; the rail shows a name tooltip to the right of the aside
 * and turns the project / topic lists into two flyout entries.
 */
export default function Sidebar({
  update, // what sidebarUpdate() in lib/self-update.js makes of the version check and the updater, or null
  onUpdate,
  navItems,
  settingsItem,
  view,
  projects,
  topics,
  todos,
  activeProjectId,
  activeTopicId,
  readCursors = null,
  topicReplies = null,
  onMarkAllTopicsRead,
  pendingByTopic = null,
  rail,
  isMobile,
  mobileOpen,
  projectsFirst = false,
  confirmDeleteTopicId,
  onToggleRail,
  onCloseMobile,
  onNavigate,
  onSelectProject,
  onSelectTopic,
  onCreateTopic,
  onOpenCreateTodo,
  onAddProject,
  onEditProject,
  onCreateAgent,
  onCreateSchedule,
  onDeleteTopic,
  onOpenSearch,
  topicScope = 'all',
  onChangeTopicScope,
  onAssignTopic,
  onPinTopic,
  onArchiveTopic,
  showArchived = false,
  onToggleShowArchived,
  topicPage = null,
  todoCounts = null,
  onLoadMoreTopics,
  onNotify,
}) {
  const isRail = Boolean(rail) && !isMobile
  const UpdateTag = update?.href ? 'a' : 'button'
  const UpdateIcon = update && (update.href ? ExternalLink : UPDATE_ICONS[update.tone])
  const asideRef = useRef(null)
  const [projectsOpen, setProjectsOpen] = useState(false)
  const [projectsCollapsed, setProjectsCollapsed] = useState(() => readSidebarProjectsCollapsed())
  const [tip, setTip] = useState(null)
  const [railMenu, setRailMenu] = useState(null) // { kind: 'projects' | 'topics', left, top }
  const lastRailMenuRef = useRef(null)
  if (railMenu) lastRailMenuRef.current = railMenu
  const railMenuPresence = usePresence(Boolean(railMenu), 130, 'ic-pop-exit')
  const shownRailMenu = railMenu || lastRailMenuRef.current
  const menuRef = useRef(null)
  // #80 「归属到项目」 popover: { topicId, left, top } anchored to the ownership badge.
  const [assignMenu, setAssignMenu] = useState(null)
  const assignRef = useRef(null)
  // #87 Right-click / 「⋯」 actions menu on a topic row: { topicId, left, top }. Desktop rows reveal quiet T-xx +
  // delete + unpinned pin on hover; touch collapses row actions into the single 「⋯」 button (「归属…」 and Autopilot live here).
  const [ctxMenu, setCtxMenu] = useState(null)
  const ctxRef = useRef(null)
  // Unified `+ 新建` menu anchored to the single top create trigger (topic / todo / project / agent / schedule).
  const [newMenu, setNewMenu] = useState(null) // null | { left, top, width }
  const lastNewMenuRef = useRef(null)
  if (newMenu) lastNewMenuRef.current = newMenu
  const newMenuPresence = usePresence(Boolean(newMenu), 130, 'ic-pop-exit')
  const shownNewMenu = newMenu || lastNewMenuRef.current
  const newBtnRef = useRef(null)
  const newMenuRef = useRef(null)
  // "Needs a look" includes unread replies, pending decisions and visible faults. Filtering clears nothing.
  const [attentionOnly, setAttentionOnly] = useState(false)

  // #80 The topic list no longer follows the selected project: default scope 'all' shows every live topic,
  // 'project' shows this project's topics + the unassigned ones (never hidden).
  const effectiveScope = topicScope === 'project' && activeProjectId ? 'project' : 'all'
  // #59 rows = the kernel's page (referenced-only rows are for lookups); archived rows trail in their own group
  // when 「显示已归档」 is on. Counts come from the page totals, not from the rows loaded so far.
  const pageTopics = useMemo(() => listedTopics(topics), [topics])
  const topicRows = useMemo(
    () => scopeTopics(pageTopics, { scope: effectiveScope, activeProjectId, projects }),
    [pageTopics, effectiveScope, activeProjectId, projects],
  )
  const archivedRows = useMemo(() => (showArchived ? pageTopics.filter(t => t.archived) : []), [pageTopics, showArchived])
  const liveTopics = useMemo(() => pageTopics.filter(t => !t.archived), [pageTopics])
  const totals = topicPage ? topicTotals({ topics, page: { topics: topicPage } }) : topicTotals({ topics })
  const liveTotal = Math.max(totals.live, liveTopics.length)
  const statsByTopic = useMemo(() => topicStats(todos, todoCounts?.byTopic), [todos, todoCounts])
  const activeProjectObj = projects.find(p => p.id === activeProjectId) || null
  const activeProjectLabel = activeProjectObj ? (activeProjectObj.displayName || activeProjectObj.name) : ''
  const projectScopeCount = Math.max(projectTopicCount(pageTopics, activeProjectId), Number(topicPage?.byProject?.[activeProjectId] || 0))
  // Topic numbers (T-xx) and the red fault mark; both stay out of the way on kernels that send neither.
  const errorMarkTitle = tp => {
    const detail = topicErrorDetail(getTopicErrorState(tp))
    return detail ? translate('topicLocator.sidebarErrorMark', { detail }) : translate('topicLocator.sidebarErrorMarkPlain')
  }
  const copyTopicShare = async tp => {
    const ok = await copyText(topicShareText(tp, window.location.origin))
    onNotify?.(ok ? translate('topicLocator.sidebarCopied', { label: topicCode(tp) || tp.id }) : translate('topicLocator.sidebarCopyFailed'), ok ? 'success' : 'error')
  }

  useEffect(() => {
    setProjectsOpen(Boolean(mobileOpen && isMobile && projectsFirst))
  }, [mobileOpen, isMobile, projectsFirst])
  // #457 The phone drawer: off screen it cannot hold focus (`inert` below), so opening takes focus in and closing gives
  // it back. Tab is not trapped, because the menus it opens are drawn outside it.
  useDialogFocus(asideRef, { open: Boolean(isMobile && mobileOpen), trap: false, bodySelector: '' })
  useBackLayer(isMobile && (newMenu || ctxMenu || assignMenu), LAYER.sheet, () => {
    setNewMenu(null)
    setCtxMenu(null)
    setAssignMenu(null)
  })

  useEffect(() => {
    if (!assignMenu) return () => {}
    const onDown = e => {
      if (assignRef.current?.contains(e.target)) return
      setAssignMenu(null)
    }
    const onKey = e => {
      if (e.key === 'Escape') setAssignMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [assignMenu])

  const openAssignAt = (tp, r) => {
    const width = uiPx(232)
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
    const below = r.bottom + 4
    const top = below + uiPx(260) > window.innerHeight ? Math.max(8, r.top - uiPx(260) - 4) : below
    setAssignMenu({ topicId: tp.id, left, top, width })
  }

  useEffect(() => {
    if (!ctxMenu) return () => {}
    const close = () => setCtxMenu(null)
    const onDown = e => {
      if (ctxRef.current?.contains(e.target)) return
      if (e.target.closest?.('[data-ctx-anchor]')) return
      close()
    }
    const onKey = e => {
      if (e.key === 'Escape') {
        close()
        return
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      const items = [...(ctxRef.current?.querySelectorAll('[role="menuitem"]:not([aria-disabled="true"])') || [])]
      if (!items.length) return
      e.preventDefault()
      const i = items.indexOf(document.activeElement)
      const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i - 1 + items.length) % items.length
      items[next].focus()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    ctxRef.current?.querySelector('[role="menuitem"]:not([aria-disabled="true"])')?.focus()
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [ctxMenu])

  const openTopicContextMenu = (tp, e) => {
    e.preventDefault()
    e.stopPropagation()
    setAssignMenu(null)
    const fromAnchor = e.type === 'click'
    if (fromAnchor && ctxMenu?.topicId === tp.id) {
      setCtxMenu(null)
      return
    }
    // Keyboard (ContextMenu key / Shift+F10) fires with clientX/Y = 0; touch/mobile `⋯` anchor opens by the button.
    const r = e.currentTarget.getBoundingClientRect()
    const fromKeyboard = !fromAnchor && e.clientX === 0 && e.clientY === 0
    const width = uiPx(200)
    const height = 248 // 6 items (#59 added 归档 / 恢复, then the copy-locator item)
    const menuH = isMobile ? 272 : uiPx(height)
    const x = fromAnchor ? r.right - width : (fromKeyboard ? r.left + 24 : e.clientX)
    const y = fromAnchor ? r.bottom + 4 : (fromKeyboard ? r.bottom : e.clientY)
    const left = Math.max(8, Math.min(x, window.innerWidth - width - 8))
    const top = y + menuH + 8 > window.innerHeight ? Math.max(8, (fromAnchor ? r.top - menuH - 4 : y - menuH)) : y
    setCtxMenu({ topicId: tp.id, left, top, width })
  }

  useEffect(() => {
    if (!newMenu) return () => {}
    const onDown = e => {
      if (newMenuRef.current?.contains(e.target) || newBtnRef.current?.contains(e.target)) return
      setNewMenu(null)
    }
    const onKey = e => {
      if (e.key === 'Escape') {
        setNewMenu(null)
        newBtnRef.current?.focus?.()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [newMenu])

  const toggleNewMenu = e => {
    setTip(null)
    setRailMenu(null)
    if (newMenu) {
      setNewMenu(null)
      return
    }
    const rect = (e?.currentTarget || newBtnRef.current)?.getBoundingClientRect?.()
    if (!rect) return
    const width = uiPx(212)
    const left = isRail
      ? Math.min(rect.right + 8, window.innerWidth - width - 8)
      : Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    const top = isRail
      ? Math.max(8, Math.min(rect.top, window.innerHeight - uiPx(230)))
      : Math.min(rect.bottom + 6, window.innerHeight - uiPx(230))
    setNewMenu({ left, top, width })
  }

  const runNewAction = fn => () => {
    // The menu item leaves before the form closes. Give the dialog a
    // persistent trigger to return to, as the phone's More sheet already does.
    if (!isMobile && fn === onOpenCreateTodo) newBtnRef.current?.focus({ preventScroll: true })
    setNewMenu(null)
    onCloseMobile?.()
    fn?.()
  }

  const hideTip = useCallback(() => setTip(null), [])

  // Leaving the rail (or the drawer) closes any tooltip / flyout it owned.
  useEffect(() => {
    if (!isRail) {
      setTip(null)
      setRailMenu(null)
    }
  }, [isRail])

  useEffect(() => {
    if (!railMenu) return () => {}
    const onDown = e => {
      if (menuRef.current?.contains(e.target)) return
      if (e.target.closest?.('[data-rail-menu]')) return
      setRailMenu(null)
    }
    const onKey = e => {
      if (e.key === 'Escape') setRailMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [railMenu])

  const showTipFor = el => {
    if (!isRail || railMenu || !el || !asideRef.current) return
    const label = el.getAttribute('data-tip')
    if (!label) return
    const pos = railFlyoutPosition(asideRef.current.getBoundingClientRect(), el.getBoundingClientRect(), window.innerHeight)
    setTip({ label, ...pos })
  }

  const onPointerOver = e => {
    const el = e.target.closest?.('[data-tip]')
    if (el && asideRef.current?.contains(el)) showTipFor(el)
    else if (tip) setTip(null)
  }

  const onFocusIn = e => {
    const el = e.target.closest?.('[data-tip]')
    if (el) showTipFor(el)
  }

  const openRailMenu = (kind, e) => {
    setTip(null)
    if (railMenu?.kind === kind) {
      setRailMenu(null)
      return
    }
    const pos = railFlyoutPosition(asideRef.current.getBoundingClientRect(), e.currentTarget.getBoundingClientRect(), window.innerHeight, { align: 'start' })
    setRailMenu({ kind, ...pos })
  }

  const closeAfter = fn => (...args) => {
    setRailMenu(null)
    fn?.(...args)
  }

  const tipAttr = label => (isRail ? { 'data-tip': label } : {})
  const runningTopics = liveTopics.filter(t => isTopicRunning(t, statsByTopic.get(t.id))).length
  // #350 Counted from the Wish Desk's cards, not from `topic.waiting`, which stays set while its card is put aside.
  const waitingOf = tp => Boolean(pendingByTopic?.get(tp.id))
  const waitingTopics = liveTopics.filter(waitingOf).length
  // Unread replies (looking at the topic clears them) are separate from pending decisions (answering clears them).
  // A running topic keeps its pulse dot and never counts as unread.
  const unreadIds = useMemo(() => unreadTopicIds(liveTopics, {
    cursors: readCursors, replies: topicReplies, runningOf: tp => isTopicRunning(tp, statsByTopic.get(tp.id)),
  }), [liveTopics, readCursors, topicReplies, statsByTopic])
  const unreadOf = tp => unreadIds.has(tp.id)
  const attended = tp => unreadOf(tp) || waitingOf(tp)
  // Match the row's red mark, including the running state of its cards.
  const faultedOf = tp => showsTopicErrorMark(tp, { running: isTopicRunning(tp, statsByTopic.get(tp.id)) })
  const attention = foldTopicErrorsIntoAttention(topicAttentionCounts(liveTopics, unreadOf, waitingOf), liveTopics, { faulted: faultedOf, attended })
  // The topic open on the workbench stays listed while the filter is on: it has just become read by being looked at.
  const listRows = attentionOnly
    ? topicRows.filter(r => (r.topic.id === activeTopicId && view === 'workbench') || attended(r.topic) || faultedOf(r.topic))
    : topicRows
  const attentionTitle = attentionOnly
    ? translate(attention.error > 0 ? 'topicUnread.filterTitleOnWithErrors' : 'topicUnread.filterTitleOn', attention)
    : attention.attention > 0
      ? translate(attention.error > 0 ? 'topicUnread.filterTitleOffWithErrors' : 'topicUnread.filterTitleOff', attention)
      : translate('topicUnread.filterTitleNone')

  const renderProjectRow = p => {
    const activeCount = todos.filter(t => t.projectId === p.id && !['done', 'closed'].includes(t.phase)).length
    const isSel = activeProjectId === p.id
    const label = p.displayName || p.name
    return (
      <div
        key={p.id}
        role="button"
        tabIndex={0}
        className={`ic-nav-item ${isSel ? 'active' : ''}`}
        title={translate('sidebar.selectAsTheDefaultProjectFor', { label })}
        onClick={() => onSelectProject(p.id)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelectProject(p.id)
          }
        }}
      >
        <span className="ic-nav-item-left">
          <span className="ic-sb-icon">
            <ProjectAvatar project={p} size="sm" />
          </span>
          <span className="ic-nav-item-label">{label}</span>
          {/* the row is a div[role=button], so the badge may be a real link */}
          <ProjectGithubBadge project={p} interactive />
        </span>
        <span className="ic-nav-item-actions">
          {activeCount > 0 && <span className="ic-count-pill">{activeCount}</span>}
          <button
            type="button"
            className="ic-btn icon sm ghost ic-hover-action"
            title={translate('project.editProject')}
            aria-label={translate('sidebar.editProject', { label })}
            onClick={e => {
              e.stopPropagation()
              onEditProject(p)
            }}
          >
            <Edit3 size={12} />
          </button>
        </span>
      </div>
    )
  }

  // #59 / #244 Archived row: clean single-line row, muted title, static restore button, quiet hover-only code.
  const renderArchivedRow = tp => {
    const isActive = activeTopicId === tp.id && view === 'workbench'
    const code = topicCode(tp)
    const by = tp.archivedBy === 'auto' ? translate('sidebar.autoArchived') : translate('sidebar.manuallyArchived')
    const at = tp.archivedAt ? new Date(tp.archivedAt).toLocaleDateString(localeTag(), { timeZone: 'Asia/Shanghai' }) : ''
    return (
      <div
        key={tp.id}
        role="button"
        tabIndex={0}
        className={`ic-nav-item ic-topic-row is-archived ${isActive ? 'active' : ''}`}
        aria-current={isActive ? 'page' : undefined}
        title={translate('sidebar.archivedHint', { title: code ? `${code} ${tp.title}` : tp.title, by, third: at ? ` · ${at}` : '' })}
        data-testid={`topic-row-${tp.id}`}
        data-topic-number={code ? Number(tp.number) : undefined}
        data-topic-archived="true"
        aria-haspopup="menu"
        onClick={() => onSelectTopic(tp)}
        onContextMenu={e => openTopicContextMenu(tp, e)}
        onKeyDown={e => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelectTopic(tp)
          }
        }}
      >
        <span className="ic-topic-row-line">
          <span className="ic-nav-item-left">
            <span className="ic-sb-icon"><Archive size={12} strokeWidth={1.6} aria-hidden="true" /></span>
            <span className="ic-nav-item-label">{tp.title}</span>
          </span>
          <span className="ic-topic-tail">
            {code && <span className="ic-topic-code" data-testid={`topic-code-${tp.id}`}>{code}</span>}
            <button
              type="button"
              className="ic-btn sm ghost ic-topic-restore"
              title={translate('sidebar.restoreToTheTopOfActive')}
              aria-label={translate('sidebar.restoreTopic', { title: tp.title })}
              data-testid={`topic-restore-${tp.id}`}
              onClick={e => {
                e.stopPropagation()
                onArchiveTopic?.(tp, false)
              }}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{translate('common.restore')}</span>
            </button>
          </span>
        </span>
      </div>
    )
  }

  // #88 / #244 Minimal single-line topic row: [status slot when running/error/unread] title … [pending / filled pin] + hover action group.
  const renderTopicRow = ({ topic: tp, unassignedTail }) => {
    if (tp.archived) return renderArchivedRow(tp)
    const isConfirm = confirmDeleteTopicId === tp.id
    const isActive = activeTopicId === tp.id && view === 'workbench'
    const stats = statsByTopic.get(tp.id) || EMPTY_TOPIC_STATS
    const running = isTopicRunning(tp, stats)
    const waiting = waitingOf(tp)
    const own = topicOwnership(tp, projects)
    const statsTitle = topicStatsTitle({ ...stats, human: pendingByTopic?.get(tp.id) || 0 })
    const assigned = own.kind === 'project'
    const runTitle = running ? (stats.active > 0 ? translate('sidebar.activeCards', { active: stats.active }) : translate('sidebar.leadSessionRunning')) : ''
    const unread = unreadOf(tp)
    const unreadTitle = unread ? translate('topicUnread.unreadReply') : ''
    const code = topicCode(tp)
    // A running row keeps its pulse dot; an idle row with a fault on record shows the red mark in the same slot.
    const errMark = showsTopicErrorMark(tp, { running })
    const errTitle = errMark ? errorMarkTitle(tp) : ''
    const autopilotText = translate('sidebar.autopilot', { value: tp.autopilot ? translate('sidebar.on') : translate('sidebar.off') })
    const pinButton = (
      // #77 / #244 Pin toggle: filled pin badge is shown only when pinned; unpinned pin action stays hidden at rest
      // (revealed in the desktop hover overlay and always reachable in the topic actions menu).
      <button
        type="button"
        className={`ic-btn icon sm ghost ic-topic-pin ${tp.pinned ? 'is-pinned' : ''}`}
        title={tp.pinned ? translate('sidebar.unpin') : translate('sidebar.pinTopic')}
        aria-label={tp.pinned ? translate('sidebar.unpinTopic', { title: tp.title }) : translate('sidebar.pinTopic2', { title: tp.title })}
        aria-pressed={Boolean(tp.pinned)}
        data-testid={`topic-pin-${tp.id}`}
        onClick={e => {
          e.stopPropagation()
          onPinTopic?.(tp, !tp.pinned)
        }}
      >
        <OrbitPinIcon size={12} strokeWidth={tp.pinned ? 1.9 : 1.65} filled={Boolean(tp.pinned)} />
      </button>
    )
    return (
      <div
        key={tp.id}
        role="button"
        tabIndex={0}
        className={`ic-nav-item ic-topic-row ${isActive ? 'active' : ''} ${running ? 'is-running' : ''} ${waiting ? 'is-waiting' : ''} ${unread ? 'is-unread' : ''} ${tp.pinned ? 'is-pinned' : ''} ${isConfirm ? 'is-confirm' : ''}`}
        aria-current={isActive ? 'page' : undefined}
        title={`${tp.pinned ? translate('sidebar.pinned') : ''}${code ? `${code} ` : ''}${tp.title}\n${own.kind === 'project' ? translate('sidebar.project', { label: own.label }) : translate('board.noProject')} · ${statsTitle} · ${autopilotText}${unread ? `\n${unreadTitle}` : ''}`}
        data-testid={`topic-row-${tp.id}`}
        data-topic-number={code ? Number(tp.number) : undefined}
        data-topic-error={errMark ? 'true' : undefined}
        data-topic-owner={own.kind}
        data-topic-running={running ? 'true' : 'false'}
        data-topic-unread={unread ? 'true' : 'false'}
        data-topic-pinned={tp.pinned ? 'true' : 'false'}
        data-topic-autopilot={tp.autopilot ? 'true' : 'false'}
        data-unassigned-tail={unassignedTail ? 'true' : undefined}
        aria-haspopup="menu"
        onClick={() => onSelectTopic(tp)}
        onContextMenu={e => openTopicContextMenu(tp, e)}
        onKeyDown={e => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelectTopic(tp)
          }
        }}
      >
        <span className="ic-topic-row-line">
          <span className="ic-nav-item-left">
            <span className="ic-sb-icon" title={runTitle || errTitle || unreadTitle || undefined}>
              {running && <span className="ic-pulse-dot" aria-hidden="true" data-testid={`topic-running-${tp.id}`} />}
              {errMark && <span className="ic-topic-err-mark" role="img" aria-label={errTitle} title={errTitle} data-testid={`topic-error-${tp.id}`}><AlertTriangle size={12} strokeWidth={2.4} aria-hidden="true" /></span>}
              {!errMark && unread && <span className="ic-unread-dot" aria-hidden="true" data-testid={`topic-unread-${tp.id}`} />}
            </span>
            <span className="ic-nav-item-label">{tp.title}</span>
          </span>
          <span className="ic-topic-tail">
            <span className="ic-topic-acts" data-testid={`topic-acts-${tp.id}`}>
              {code && <span className="ic-topic-code" data-testid={`topic-code-${tp.id}`}>{code}</span>}
              <button
                type="button"
                className={`ic-btn sm ic-topic-del ${isConfirm ? 'danger' : 'icon ghost'}`}
                title={isConfirm ? translate('quota.clickAgainToDelete') : translate('topic.delete')}
                aria-label={translate('sidebar.deleteTopic', { title: tp.title })}
                data-testid={`topic-delete-${tp.id}`}
                onClick={e => onDeleteTopic(e, tp.id)}
              >
                {isConfirm ? translate('sidebar.confirm') : <Trash2 size={12} />}
              </button>
              {!tp.pinned && pinButton}
            </span>
            {waiting && <span className="ic-badge warn">{translate('sidebar.pending')}</span>}
            {tp.pinned && pinButton}
            <button
              type="button"
              className="ic-btn icon sm ghost ic-topic-more-btn"
              title={translate('sidebar.actionsFor', { title: tp.title })}
              aria-label={translate('sidebar.actionsFor', { title: tp.title })}
              aria-haspopup="menu"
              aria-expanded={ctxMenu?.topicId === tp.id}
              data-ctx-anchor="true"
              data-testid={`topic-more-${tp.id}`}
              onClick={e => openTopicContextMenu(tp, e)}
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </button>
          </span>
        </span>
        {/* Screen readers still get ownership, run state, card stats, autopilot and unread status. */}
        <span className="ic-sr-only">
          {translate('sidebar.topicDetails', { first: assigned ? translate('sidebar.assignTo', { label: own.label }) : translate('board.noProject'), second: running ? translate('punctuation.suffix', { text: runTitle }) : '', statsTitle })}
          {tp.autopilot && translate('punctuation.suffix', { text: translate('sidebar.autopilotOn') })}
          {unread && translate('topicUnread.srSuffix')}
        </span>
      </div>
    )
  }

  const assignTopic = assignMenu ? liveTopics.find(t => t.id === assignMenu.topicId) || null : null
  const ctxTopic = ctxMenu ? pageTopics.find(t => t.id === ctxMenu.topicId) || null : null
  const lastAssignRef = useRef(null)
  if (assignMenu && assignTopic) lastAssignRef.current = { menu: assignMenu, topic: assignTopic }
  const assignMenuPresence = usePresence(Boolean(assignMenu && assignTopic), 130, 'ic-pop-exit')
  const shownAssign = (assignMenu && assignTopic) ? { menu: assignMenu, topic: assignTopic } : lastAssignRef.current
  const lastCtxRef = useRef(null)
  if (ctxMenu && ctxTopic) lastCtxRef.current = { menu: ctxMenu, topic: ctxTopic }
  const ctxMenuPresence = usePresence(Boolean(ctxMenu && ctxTopic), 130, 'ic-pop-exit')
  const shownCtx = (ctxMenu && ctxTopic) ? { menu: ctxMenu, topic: ctxTopic } : lastCtxRef.current
  const pickAssign = projectId => {
    const tp = assignTopic
    setAssignMenu(null)
    if (tp && String(tp.projectId || '') !== projectId) onAssignTopic?.(tp, projectId)
  }

  // Unassigned topics trail behind project-assigned rows under a single separator when both exist.
  const firstTailIndex = listRows.findIndex(r => r.unassignedTail)
  const tailCount = firstTailIndex >= 0 ? listRows.length - firstTailIndex : 0

  const lists = (
    <div className="ic-sb-scroll" aria-hidden={isRail || undefined} inert={isRail || undefined}>
      <div className={`ic-nav-section ic-sb-section ic-sb-section--projects${!isMobile && projectsCollapsed ? ' is-collapsed' : ''}`}>
        {isMobile ? (
          <button
            type="button"
            className="ic-sb-row ic-sb-project-toggle"
            aria-expanded={projectsOpen}
            aria-controls="sidebar-projects"
            onClick={() => setProjectsOpen(open => !open)}
          >
            {activeProjectObj
              ? <ProjectAvatar project={activeProjectObj} size={16} />
              : <Folders size={16} strokeWidth={1.6} aria-hidden="true" />}
            <span>{translate('sidebar.project2', { count: projects.length })}</span>
            <span className="ic-sb-label">{activeProjectLabel || translate('sidebar.noProjectSelected')}</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        ) : (
          <div className="ic-section-head ic-projects-section-head">
            <button
              type="button"
              className="ic-section-head-toggle"
              aria-expanded={!projectsCollapsed}
              aria-controls="sidebar-projects"
              data-testid="sidebar-projects-toggle"
              onClick={() => setProjectsCollapsed(collapsed => {
                const next = !collapsed
                writeSidebarProjectsCollapsed(next)
                return next
              })}
            >
              <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" className="ic-section-head-caret" />
              <span>{translate('sidebar.project2', { count: projects.length })}</span>
              {projectsCollapsed && activeProjectLabel && (
                <span className="ic-section-head-current">{activeProjectLabel}</span>
              )}
            </button>
          </div>
        )}
        <div className="ic-sb-section-list" id="sidebar-projects" hidden={isMobile ? !projectsOpen : projectsCollapsed}>
          {projects.length === 0 ? (
            <button type="button" className="ic-nav-item ic-sb-empty-row" onClick={onAddProject}>
              <span className="ic-nav-item-left">
                <span className="ic-sb-icon"><OrbitPlusIcon size={14} strokeWidth={1.7} /></span>
                <span className="ic-nav-item-label">{translate('project.addFirst')}</span>
              </span>
            </button>
          ) : (
            projects.map(renderProjectRow)
          )}
        </div>
      </div>

      <div className="ic-nav-section ic-sb-section ic-sb-section--topics">
        <div className="ic-section-head ic-topic-section-head">
          <span>{translate('sidebar.leadTopics')}</span>
          <span className="ic-topic-scope" role="group" aria-label={translate('sidebar.topicScope')} data-testid="topic-scope">
            <button
              type="button"
              className={`ic-topic-scope-btn ${effectiveScope === 'all' ? 'active' : ''}`}
              aria-pressed={effectiveScope === 'all'}
              title={translate('sidebar.showAllTopicsAcrossProjects', { liveTotal })}
              data-testid="topic-scope-all"
              onClick={() => onChangeTopicScope?.('all')}
            >
              <span className="ic-topic-scope-label">{translate('common.all')}</span>{' '}<span className="ic-topic-scope-n">{liveTotal}</span>
            </button>
            {/* Keep both words whole. Below 196px both counts move into the titles.
                At larger widths this count can still drop out if a fallback font needs more room. */}
            <button
              type="button"
              className={`ic-topic-scope-btn ic-topic-scope-fit ${effectiveScope === 'project' ? 'active' : ''}`}
              aria-pressed={effectiveScope === 'project'}
              disabled={!activeProjectId}
              title={activeProjectId
                ? translate('sidebar.showTopicsFollowedByUnassignedTopics', { activeProjectLabel, projectScopeCount })
                : translate('sidebar.noProjectSelected')}
              data-testid="topic-scope-project"
              onClick={() => onChangeTopicScope?.('project')}
            >
              <span className="ic-topic-scope-label">{translate('sidebar.scopeProject')}</span>{' '}<span className="ic-topic-scope-n">{projectScopeCount}</span>
            </button>
            {/* #59 「显示已归档」: third segment of the scope chips (visible without scrolling); count in title / aria. */}
            <button
              type="button"
              className={`ic-topic-scope-btn ic-topic-archived-toggle ${showArchived ? 'active' : ''}`}
              aria-pressed={showArchived}
              aria-label={translate('sidebar.archivedTopics', { first: showArchived ? translate('sidebar.hide') : translate('sidebar.show'), archived: totals.archived })}
              onClick={onToggleShowArchived}
              data-testid="topic-show-archived"
              title={showArchived ? translate('sidebar.hideArchivedTopics', { archived: totals.archived }) : translate('sidebar.showArchivedTopicsRestorableAtThe', { archived: totals.archived })}
            >
              <Archive size={12} strokeWidth={1.8} aria-hidden="true" />
            </button>
            {/* Fourth segment, icon only: the count is a corner badge that takes no width in the 252px head. */}
            <button
              type="button"
              className={`ic-topic-scope-btn ic-topic-attn-toggle ${attentionOnly ? 'active' : ''} ${attention.attention > 0 ? 'has-items' : ''}`}
              aria-pressed={attentionOnly}
              title={attentionTitle}
              disabled={!attentionOnly && attention.attention === 0}
              data-testid="topic-attention-filter"
              onClick={() => setAttentionOnly(on => !on)}
            >
              <Eye size={12} strokeWidth={1.8} aria-hidden="true" />
              <span className="ic-sr-only">{translate('topicUnread.filter')}</span>
              {attention.attention > 0 && (
                <span className="ic-topic-attn-count" aria-hidden="true" data-testid="topic-attention-count">{attention.attention}</span>
              )}
            </button>
          </span>
          {!isMobile && attention.unread > 0 && (
            <button
              type="button"
              className="ic-topic-mark-read"
              title={translate('topicUnread.markAllReadTitle', { unread: attention.unread })}
              aria-label={translate('topicUnread.markAllReadTitle', { unread: attention.unread })}
              data-testid="topic-mark-all-read"
              onClick={onMarkAllTopicsRead}
            >
              <CheckCheck size={12} strokeWidth={1.9} aria-hidden="true" />
              <span className="ic-sr-only">{translate('topicUnread.markAllRead')}</span>
            </button>
          )}
        </div>
        <div className="ic-sb-section-list" data-testid="topic-list" data-topic-scope={effectiveScope}>
          {/* #59 archived group first when shown, so turning the switch on never means scrolling past 100 rows. */}
          {archivedRows.length > 0 && (
            <>
              <div className="ic-topic-group-sep is-archived" data-testid="topic-archived-sep">{translate('common.archived')} {totals.archived}</div>
              {archivedRows.map(tp => renderArchivedRow(tp))}
              <div className="ic-topic-group-sep" data-testid="topic-live-sep">{translate('sidebar.active')} {liveTotal}</div>
            </>
          )}
          {liveTopics.length === 0 ? (
            <div className="ic-sb-empty-hint">{translate('sidebar.noTopicsYetClickNewTo')}</div>
          ) : (
            <>
              {effectiveScope === 'project' && projectScopeCount === 0 && (
                <div className="ic-sb-empty-hint">{translate('punctuation.quote')}{activeProjectLabel}{translate('sidebar.hasNoTopics')}</div>
              )}
              {attentionOnly && listRows.length === 0 && (
                <div className="ic-sb-empty-hint" data-testid="topic-attention-empty">{translate('topicUnread.empty')}</div>
              )}
              {listRows.map((row, i) => (
                <React.Fragment key={row.topic.id}>
                  {i === firstTailIndex && (
                    <div className="ic-topic-group-sep" data-testid="topic-unassigned-sep">{translate('sidebar.unassigned')} {tailCount}</div>
                  )}
                  {renderTopicRow(row)}
                </React.Fragment>
              ))}
            </>
          )}
          {totals.hasMore && (
            <button
              type="button"
              className="ic-nav-item ic-topic-more"
              onClick={onLoadMoreTopics}
              data-testid="topic-load-more"
              title={translate('sidebar.loadMoreByLatestActivityOf', { count: liveTopics.length, liveTotal })}
            >
              <span className="ic-nav-item-left">
                <span className="ic-sb-icon" />
                <span className="ic-nav-item-label">{translate('sidebar.loadMore', { count: liveTopics.length, liveTotal })}</span>
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  )

  const railTopicsTip = waitingTopics > 0 ? translate('sidebar.leadTopicPending', { liveTotal, waitingTopics }) : translate('sidebar.leadTopic', { liveTotal })
  const railMid = (
    <div className="ic-sb-railmid" aria-hidden={!isRail || undefined}>
      <button
        type="button"
        className={`ic-sb-row ${railMenu?.kind === 'projects' ? 'active' : ''}`}
        data-rail-menu="projects"
        {...tipAttr(translate('sidebar.project2', { count: projects.length }))}
        aria-label={translate('settings.projects', { count: projects.length })}
        aria-expanded={railMenu?.kind === 'projects'}
        tabIndex={isRail ? 0 : -1}
        onClick={e => openRailMenu('projects', e)}
      >
        <Folders size={16} strokeWidth={1.6} />
      </button>
      <button
        type="button"
        className={`ic-sb-row ${railMenu?.kind === 'topics' ? 'active' : ''}`}
        data-rail-menu="topics"
        {...tipAttr(attention.unread > 0 ? translate('topicUnread.railTip', { base: railTopicsTip, unread: attention.unread }) : railTopicsTip)}
        aria-label={translate('sidebar.leadTopics2', { liveTotal })}
        aria-expanded={railMenu?.kind === 'topics'}
        tabIndex={isRail ? 0 : -1}
        onClick={e => openRailMenu('topics', e)}
      >
        <OrbitTopicIcon size={16} strokeWidth={1.65} />
        {(waitingTopics > 0 || runningTopics > 0 || attention.unread > 0) && (
          <span className={`ic-sb-rail-dot ${waitingTopics > 0 ? 'warn' : ''}`} aria-hidden="true" data-testid="rail-topics-dot" />
        )}
      </button>
    </div>
  )

  const navRow = item => {
    const Icon = item.icon
    const isActive = view === item.id
    return (
      <button
        key={item.id}
        type="button"
        className={`ic-sb-row ic-rail-btn ${isActive ? 'active' : ''}`}
        onClick={() => onNavigate(item.id)}
        aria-label={item.label}
        aria-current={isActive ? 'page' : undefined}
        title={isRail ? undefined : item.label}
        {...tipAttr(item.label)}
      >
        <Icon size={16} strokeWidth={1.6} />
        <span className="ic-sb-label">{isMobile ? item.shortLabel || item.label : item.label}</span>
      </button>
    )
  }

  return (
    <aside
      ref={asideRef}
      className={`ic-sidebar ${isRail ? 'is-rail' : ''} ${mobileOpen ? 'open' : ''}`}
      aria-label={translate('sidebar.sidebarNavigation')}
      data-rail={isRail ? 'true' : 'false'}
      inert={isMobile && !mobileOpen}
      onMouseOver={onPointerOver}
      onMouseLeave={hideTip}
      onFocus={onFocusIn}
      onBlur={hideTip}
      onClickCapture={hideTip}
    >
      {/* First stop in the sidebar, past every topic row. app.css shows it only while the page has a board. */}
      {!isMobile && (
        <a
          className="ic-skip-link"
          href={`#${BOARD_PANE_ID}`}
          data-testid="skip-to-board"
          onClick={e => {
            e.preventDefault() // focus only: the address stays that of the topic
            document.getElementById(BOARD_PANE_ID)?.focus()
          }}
        >
          {translate('sidebar.skipToBoard')}
        </a>
      )}
      <div className="ic-sb-head">
        {isMobile ? (
          <>
            <span className="ic-sb-head-title">{translate('sidebar.workspace')}</span>
            <button type="button" className="ic-btn icon sm ghost" onClick={onCloseMobile} aria-label={translate('sidebar.closeSidebar')}>
              <X size={15} />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="ic-sb-row ic-sb-toggle"
              onClick={onToggleRail}
              aria-label={isRail ? translate('sidebar.expandSidebar') : translate('sidebar.collapseSidebar')}
              aria-expanded={!isRail}
              title={isRail ? undefined : translate('sidebar.collapseSidebarB')}
              {...tipAttr(translate('sidebar.expandSidebarB'))}
            >
              <PanelLeft size={16} strokeWidth={1.6} aria-hidden="true" />
              <PanelRight size={16} strokeWidth={1.6} aria-hidden="true" />
            </button>
            <span className="ic-sb-head-title ic-sb-label">{translate('sidebar.workspace')}</span>
          </>
        )}
      </div>

      <div className="ic-sb-top">
        <button
          ref={newBtnRef}
          type="button"
          className={`ic-sb-row ic-sb-row--primary ${newMenu ? 'is-open' : ''}`}
          onClick={toggleNewMenu}
          aria-label={translate('sidebar.new')}
          aria-haspopup="menu"
          aria-expanded={Boolean(newMenu)}
          title={isRail ? undefined : translate('sidebar.createATopicCardProjectAgent')}
          data-testid="sidebar-new-btn"
          {...tipAttr(translate('sidebar.new2'))}
        >
          <OrbitPlusIcon size={16} strokeWidth={1.8} />
          <span className="ic-sb-label">{translate('sidebar.new')}</span>
          <ChevronDown size={13} className="ic-sb-new-caret" aria-hidden="true" />
        </button>
      </div>

      <div className="ic-sb-mid">
        {lists}
        {!isMobile && railMid}
      </div>

      <nav className="ic-sb-foot" aria-label={translate('sidebar.mainNavigation')}>
        {navItems.map(navRow)}
        <div className="ic-sb-foot-divider" />
        {update && (
          <UpdateTag className={`ic-sb-row ic-sb-update is-${update.tone}`} aria-label={update.label} {...tipAttr(update.label)} data-testid="sidebar-update"
            {...(update.href ? { href: update.href, target: '_blank', rel: 'noopener noreferrer' } : { type: 'button', onClick: () => onUpdate(update.action) })}>
            <UpdateIcon size={16} strokeWidth={1.6} className={update.tone === 'busy' ? 'ic-spin' : undefined} aria-hidden="true" />
            <span className="ic-sb-label">{update.label}</span>
          </UpdateTag>
        )}
        {navRow(settingsItem)}
      </nav>

      {newMenuPresence.mounted && shownNewMenu && createPortal(
        <div
          ref={newMenuRef}
          className={`ic-new-menu${newMenuPresence.closing ? ' is-closing' : ''}`}
          role="menu"
          aria-label={translate('sidebar.createMenu')}
          data-testid="sidebar-new-menu"
          data-presence={newMenuPresence.closing ? 'closing' : 'open'}
          inert={newMenuPresence.closing ? true : undefined}
          onAnimationEnd={newMenuPresence.onAnimationEnd}
          style={{ left: shownNewMenu.left, top: shownNewMenu.top, width: shownNewMenu.width }}
        >
          <button type="button" role="menuitem" className="ic-new-menu-item" onClick={runNewAction(onCreateTopic)} data-testid="new-menu-topic">
            <MessageSquarePlus size={14} />
            <span>{translate('sidebar.newTopic')}</span>
          </button>
          <button type="button" role="menuitem" className="ic-new-menu-item" onClick={runNewAction(onOpenCreateTodo)} data-testid="new-menu-todo">
            <OrbitBoardIcon size={14} />
            <span>{translate('board.newCard')}</span>
          </button>
          <button type="button" role="menuitem" className="ic-new-menu-item" onClick={runNewAction(onAddProject)} data-testid="new-menu-project">
            <FolderPlus size={14} />
            <span>{translate('project.create')}</span>
          </button>
          <div className="ic-new-menu-sep" aria-hidden="true" />
          {onCreateAgent && (
            <button type="button" role="menuitem" className="ic-new-menu-item" onClick={runNewAction(onCreateAgent)} data-testid="new-menu-agent">
              <OrbitAgentsIcon size={14} />
              <span>{translate('agents.newAgent')}</span>
            </button>
          )}
          <button type="button" role="menuitem" className="ic-new-menu-item" onClick={runNewAction(onCreateSchedule)} data-testid="new-menu-schedule">
            <OrbitScheduleIcon size={14} />
            <span>{translate('sidebar.newSchedule')}</span>
          </button>
        </div>,
        document.body,
      )}

      {tip && createPortal(
        <div className="ic-rail-tip" role="tooltip" style={{ left: tip.left, top: tip.top }}>
          {tip.label}
        </div>,
        document.body,
      )}

      {railMenuPresence.mounted && shownRailMenu && createPortal(
        <div
          ref={menuRef}
          className={`ic-rail-pop${railMenuPresence.closing ? ' is-closing' : ''}`}
          role="dialog"
          aria-label={shownRailMenu.kind === 'projects' ? translate('sidebar.projectList') : translate('sidebar.leadTopicList')}
          data-testid="sidebar-rail-pop"
          data-presence={railMenuPresence.closing ? 'closing' : 'open'}
          inert={railMenuPresence.closing ? true : undefined}
          onAnimationEnd={railMenuPresence.onAnimationEnd}
          style={{ left: shownRailMenu.left, top: shownRailMenu.top, maxHeight: `min(420px, calc(100vh - ${shownRailMenu.top + 12}px))` }}
        >
          <div className="ic-rail-pop-head">
            <span>{shownRailMenu.kind === 'projects' ? translate('sidebar.project2', { count: projects.length }) : translate('sidebar.leadTopics3', { count: topicRows.length, second: effectiveScope === 'project' ? translate('sidebar.thisProject') : '' })}</span>
          </div>
          <div className="ic-rail-pop-list">
            {shownRailMenu.kind === 'projects' ? (
              projects.length === 0 ? (
                <button type="button" className="ic-nav-item" onClick={closeAfter(onAddProject)}>
                  <span className="ic-nav-item-left">
                    <OrbitPlusIcon size={14} />
                    <span className="ic-nav-item-label">{translate('project.addFirst')}</span>
                  </span>
                </button>
              ) : projects.map(p => (
                <button
                  key={p.id}
                  type="button"
                  className={`ic-nav-item ${activeProjectId === p.id ? 'active' : ''}`}
                  onClick={closeAfter(() => onSelectProject(p.id))}
                >
                  <span className="ic-nav-item-left">
                    <ProjectAvatar project={p} size="sm" />
                    <span className="ic-nav-item-label">{p.displayName || p.name}</span>
                    {/* inside a menu button: tooltip-only badge, never a link */}
                    <ProjectGithubBadge project={p} interactive={false} />
                  </span>
                </button>
              ))
            ) : (
              topicRows.length === 0 ? (
                <div className="ic-sb-empty-hint">{translate('sidebar.noTopics')}</div>
              ) : topicRows.map(({ topic: tp }) => {
                const running = isTopicRunning(tp, statsByTopic.get(tp.id))
                const own = topicOwnership(tp, projects)
                const code = topicCode(tp)
                const errMark = showsTopicErrorMark(tp, { running })
                const errTitle = errMark ? errorMarkTitle(tp) : ''
                const unread = unreadOf(tp)
                return (
                  <button
                    key={tp.id}
                    type="button"
                    className={`ic-nav-item ic-rail-topic-item ${activeTopicId === tp.id && view === 'workbench' ? 'active' : ''} ${unread ? 'is-unread' : ''}`}
                    title={`${code ? `${code} ` : ''}${tp.title} · ${own.kind === 'project' ? own.label : translate('sidebar.unassigned')}${unread ? ` · ${translate('topicUnread.unreadReply')}` : ''}`}
                    data-testid={`rail-topic-${tp.id}`}
                    data-topic-number={code ? Number(tp.number) : undefined}
                    data-topic-unread={unread ? 'true' : 'false'}
                    onClick={closeAfter(() => onSelectTopic(tp))}
                  >
                    <span className="ic-nav-item-left">
                      {running ? <span className="ic-pulse-dot" /> : errMark
                        ? <span className="ic-topic-err-mark" role="img" aria-label={errTitle} title={errTitle} data-testid={`rail-topic-error-${tp.id}`}><AlertTriangle size={12} strokeWidth={2.4} aria-hidden="true" /></span>
                        : unread
                          ? <span className="ic-unread-dot is-pop" aria-hidden="true" data-testid={`rail-topic-unread-${tp.id}`} />
                          : <OrbitTopicIcon size={14} strokeWidth={1.65} />}
                      <span className="ic-nav-item-label">{tp.title}</span>
                      {unread && <span className="ic-sr-only">{translate('topicUnread.srSuffix')}</span>}
                    </span>
                    <span className="ic-rail-topic-tail">
                      {code && <span className="ic-topic-code">{code}</span>}
                      {tp.pinned && <OrbitPinIcon size={11} strokeWidth={1.9} filled className="ic-topic-pin-mark" label={translate('sidebar.pinned2')} />}
                      {waitingOf(tp) && <span className="ic-badge warn">{translate('sidebar.pending')}</span>}
                      {!waitingOf(tp) && running && <span className="ic-topic-run">{translate('common.running')}</span>}
                    </span>
                  </button>
                )
              })
            )}
          </div>
        </div>,
        document.body,
      )}
      {ctxMenuPresence.mounted && shownCtx && createPortal(
        <div
          ref={ctxRef}
          className={`ic-rail-pop ic-topic-ctx-pop${ctxMenuPresence.closing ? ' is-closing' : ''}`}
          role="menu"
          aria-label={translate('sidebar.actionsFor', { title: shownCtx.topic.title })}
          data-testid="topic-ctx-menu"
          data-presence={ctxMenuPresence.closing ? 'closing' : 'open'}
          inert={ctxMenuPresence.closing ? true : undefined}
          onAnimationEnd={ctxMenuPresence.onAnimationEnd}
          style={{ left: shownCtx.menu.left, top: shownCtx.menu.top, width: shownCtx.menu.width }}
          onContextMenu={e => e.preventDefault()}
        >
          <button
            type="button"
            role="menuitem"
            className="ic-nav-item"
            data-testid="topic-ctx-pin"
            onClick={() => {
              setCtxMenu(null)
              onPinTopic?.(shownCtx.topic, !shownCtx.topic.pinned)
            }}
          >
            <span className="ic-nav-item-left">
              <OrbitPinIcon size={13} filled={Boolean(shownCtx.topic.pinned)} />
              <span className="ic-nav-item-label">{shownCtx.topic.pinned ? translate('sidebar.unpin') : translate('sidebar.pinTopic')}</span>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ic-nav-item"
            data-testid="topic-ctx-copy-locator"
            onClick={() => {
              setCtxMenu(null)
              copyTopicShare(shownCtx.topic)
            }}
          >
            <span className="ic-nav-item-left">
              <Link2 size={13} />
              <span className="ic-nav-item-label">{translate('topicLocator.sidebarCopyShare')}</span>
            </span>
            {topicCode(shownCtx.topic) && <span className="ic-topic-ctx-hint ic-topic-code">{topicCode(shownCtx.topic)}</span>}
          </button>
          <button
            type="button"
            role="menuitem"
            className="ic-nav-item"
            data-testid="topic-ctx-assign"
            onClick={() => {
              const at = { left: shownCtx.menu.left, top: shownCtx.menu.top, bottom: shownCtx.menu.top }
              setCtxMenu(null)
              openAssignAt(shownCtx.topic, at)
            }}
          >
            <span className="ic-nav-item-left">
              <Folders size={13} />
              <span className="ic-nav-item-label">{translate('sidebar.assign2')}</span>
            </span>
            <span className="ic-topic-ctx-hint">{topicOwnership(shownCtx.topic, projects).label}</span>
          </button>
          {/* Autopilot is a state marker here, not a switch (the sidebar has no toggle callback). */}
          <div
            role="menuitem"
            aria-disabled="true"
            className="ic-nav-item ic-topic-ctx-state"
            data-testid="topic-ctx-autopilot"
          >
            <span className="ic-nav-item-left">
              <Zap size={13} />
              <span className="ic-nav-item-label">{translate('sidebar.autopilot', { value: shownCtx.topic.autopilot ? translate('sidebar.on') : translate('sidebar.off') })}</span>
            </span>
          </div>
          <button
            type="button"
            role="menuitem"
            className="ic-nav-item"
            data-testid="topic-ctx-archive"
            onClick={() => {
              setCtxMenu(null)
              onArchiveTopic?.(shownCtx.topic, !shownCtx.topic.archived)
            }}
          >
            <span className="ic-nav-item-left">
              {shownCtx.topic.archived ? <RotateCcw size={13} /> : <Archive size={13} />}
              <span className="ic-nav-item-label">{shownCtx.topic.archived ? translate('sidebar.restoreTopic2') : translate('sidebar.archiveTopic')}</span>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ic-nav-item ic-topic-ctx-danger"
            data-testid="topic-ctx-delete"
            onClick={e => {
              setCtxMenu(null)
              onDeleteTopic(e, shownCtx.topic.id)
            }}
          >
            <span className="ic-nav-item-left">
              <Trash2 size={13} />
              <span className="ic-nav-item-label">{translate('topic.delete')}</span>
            </span>
          </button>
        </div>,
        document.body,
      )}
      {assignMenuPresence.mounted && shownAssign && createPortal(
        <div
          ref={assignRef}
          className={`ic-rail-pop ic-topic-assign-pop${assignMenuPresence.closing ? ' is-closing' : ''}`}
          role="menu"
          aria-label={translate('sidebar.assignToAProject', { title: shownAssign.topic.title })}
          data-testid="topic-assign-pop"
          data-presence={assignMenuPresence.closing ? 'closing' : 'open'}
          inert={assignMenuPresence.closing ? true : undefined}
          onAnimationEnd={assignMenuPresence.onAnimationEnd}
          style={{ left: shownAssign.menu.left, top: shownAssign.menu.top, width: shownAssign.menu.width }}
        >
          <div className="ic-rail-pop-head">
            <span>{translate('sidebar.assignToProject')}</span>
          </div>
          <div className="ic-rail-pop-list">
            {projects.length === 0 ? (
              <div className="ic-sb-empty-hint">{translate('sidebar.noProjectsYet')}</div>
            ) : projects.map(p => {
              const cur = String(shownAssign.topic.projectId || '') === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={cur}
                  className={`ic-nav-item ${cur ? 'active' : ''}`}
                  data-testid={`topic-assign-${p.id}`}
                  onClick={() => pickAssign(p.id)}
                >
                  <span className="ic-nav-item-left">
                    <ProjectAvatar project={p} size="sm" />
                    <span className="ic-nav-item-label">{p.displayName || p.name}</span>
                    {/* inside a menu button: tooltip-only badge, never a link */}
                    <ProjectGithubBadge project={p} interactive={false} />
                  </span>
                  {cur && <Check size={13} aria-label={translate('sidebar.currentProject')} />}
                </button>
              )
            })}
            {String(shownAssign.topic.projectId || '') && (
              <button
                type="button"
                role="menuitem"
                className="ic-nav-item ic-topic-assign-clear"
                data-testid="topic-assign-clear"
                onClick={() => pickAssign('')}
              >
                <span className="ic-nav-item-left">
                  <X size={13} />
                  <span className="ic-nav-item-label">{translate('sidebar.removeAssignment')}</span>
                </span>
              </button>
            )}
          </div>
        </div>,
        document.body,
      )}
    </aside>
  )
}
