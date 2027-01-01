import { t as translate, useI18n } from './lib/i18n/index.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createQuotaAutoRefresh, mergeQuotaRows } from './lib/quota-auto-refresh.js'
import {
  ChevronLeft,
  FolderPlus,
  GitBranch,
  Keyboard,
  LogOut,
  Menu,
  UserRound,
} from 'lucide-react'
import {
  LampMoonIcon,
  LampSunIcon,
  OrbitAgentsIcon,
  OrbitBoardIcon,
  OrbitKnowledgeIcon,
  OrbitMoreIcon,
  OrbitPlusIcon,
  OrbitQuotaIcon,
  OrbitScheduleIcon,
  OrbitSearchIcon,
  OrbitSettingsIcon,
  OrbitTopicIcon,
  OrbitInboxIcon,
} from './components/Icons.jsx'
import {
  AUTH_REQUIRED_EVENT,
  applyThemePref,
  fetchAuthState,
  fetchSystemInfo,
  fetchUpdateCheck,
  logout,
  openWorkbenchStream,
  readStoredThemePref,
  rpc,
  setRpcView,
  subscribeWorkbenchRefresh,
} from './lib/api.js'
import { followWebBuild, holdPage, takeResume, watchEdits } from './lib/page-build.js'
import { createStateSync, patchLiveActivity } from './lib/state-sync.js'
import {
  TODO_PAGE_STEP,
  TOPIC_PAGE_STEP,
  buildStateView,
  listedTopics,
  mergeTopicWindows,
  nextActiveTopicId,
  readShowArchived,
  topicTotals,
  writeShowArchived,
} from './lib/state-view.js'
import { boardProjectIdFor, readBoardScope, writeBoardScope } from './lib/board-view.js'
import { readSidebarRail, writeSidebarRail } from './lib/sidebar.js'
import { sidebarWidthCss } from './lib/pane-resize.js'
import useSidebarMotion from './components/useSidebarMotion.js'

// #57 Human-readable live-stream state for the top-bar dot (status values come from openWorkbenchStream).
const SSE_STATUS_LABELS = { connected: 'stream.connected', reconnecting: 'stream.reconnecting', disconnected: 'stream.disconnected' }
function sseStatusLabel(status) {
  return SSE_STATUS_LABELS[status] && translate(SSE_STATUS_LABELS[status]) || String(status || translate('common.unknown'))
}
import { matchesSidebarToggleKey } from './lib/workbench-layout.js'
import { matchesShortcutsKey } from './lib/shortcuts.js'
import { changesDeckCards, countPendingCardsByTopic, fetchDeckCards, findPendingCardForTodo, listPendingCards, matchesDeckToggleKey } from './lib/card-deck.js'
import { withTopicParam } from './lib/topic-locator.js'
import { installGlobalImeGuard } from './lib/ime.js'
import { applyPalette, readStoredPalette } from './lib/theme.js'
import { applyUiScale, readUiScale, showUiScale } from './lib/ui-scale.js'
import { runThemeTransition } from './lib/theme-transition.js'
import { isReducedMotion } from './lib/motion.js'
import { LAYER, PHONE_TABS, countLabel, createPhoneHistory, initialPhoneState, phoneLayers, phoneTabOf, tapPhoneTab } from './lib/phone-nav.js'
import ProjectAvatar from './components/ProjectAvatar.jsx'
import {
  createAchievementCrossTabSync,
  createGlobalCompletionObserver,
  readDailyAchievementRecord,
  readDailyAchievementRecordAsync,
  recordDailyCompletionsAtomic,
  resetDailyAchievementRecord,
} from './lib/achievements.js'
import AchievementCelebration from './components/AchievementCelebration.jsx'
import WelcomeTransition from './components/WelcomeTransition.jsx'

import { assignTopicPayload, isTopicRunning, readTopicScope, topicStats, writeTopicScope } from './lib/topic-scope.js'
import {
  TOPIC_READ_CURSORS_KEY,
  latestTopicReply,
  markAllTopicsRead,
  markTopicRead,
  mergeTopicReadCursors,
  newerReply,
  readTopicReadCursors,
  rememberTopicReplies,
  seedTopicReadCursors,
  shouldMarkTopicRead,
  unreadTopicIds,
  writeTopicReadCursors,
} from './lib/topic-unread.js'
import { newTopicPayload, shouldFollowTopicProject, topicProject } from './lib/topic-ownership.js'
import { topicArchiveConfirm } from './lib/topic-archive-guard.js'
import { createNotificationCenter, executeNotificationPlan, installAudioUnlock } from './lib/notifications.js'
import {
  BrandHeroIllustration,
  BrandMark,
  ErrorWiltIllustration,
  LoadingSproutIllustration,
} from './components/BrandIllustrations.jsx'
import { UNKNOWN_COUNT } from './components/LoadState.jsx'
import AgentsView from './components/AgentsView.jsx'
import CardDeckStage, { hasNestedOverlay as hasDeckOverlay } from './components/CardDeckStage.jsx'
import CommandPalette from './components/CommandPalette.jsx'
import { describeModelSwitch } from './lib/model-picker.js'
import { useConfirm } from './components/ConfirmDialog.jsx'
import CreateTodoModal from './components/CreateTodoModal.jsx'
import DocsMemoriesView from './components/DocsMemoriesView.jsx'
import LanguageSwitch from './components/LanguageSwitch.jsx'
import LoginView from './components/LoginView.jsx'
import MobileHome from './components/MobileHome.jsx'
import MobileMoreSheet from './components/MobileMoreSheet.jsx'
import MobilePageHead from './components/MobilePageHead.jsx'
import MobileTabBar from './components/MobileTabBar.jsx'
import OnboardingModal from './components/OnboardingModal.jsx'
import ProjectModal from './components/ProjectModal.jsx'
import QuotaPauseBanner from './components/QuotaPauseBanner.jsx'
import QuotaStrip from './components/QuotaStrip.jsx'
import QuotaView from './components/QuotaView.jsx'
import { QUOTA_VIEW_ID } from './lib/quota-view.js'
import SchedulesView from './components/SchedulesView.jsx'
import SettingsView from './components/SettingsView.jsx'
import { ACCOUNT_STORAGE_KEY, accountSwitched, isForeignSnapshot, isMember } from './lib/account.js'
import { reloadAfterUpdate, sidebarUpdate, useSelfUpdate } from './lib/self-update.js'
import { normalizeSettingsTab, settingsTabLabel } from './lib/settings-view.js'
import ShortcutsDialog from './components/ShortcutsDialog.jsx'
import PaneResizeHandle from './components/PaneResizeHandle.jsx'
import RunningTasksPill from './components/RunningTasksPill.jsx'
import Sidebar from './components/Sidebar.jsx'
import ToastStack, { useToasts } from './components/ToastStack.jsx'
import TodoDetailDrawer from './components/TodoDetailDrawer.jsx'
import WorkbenchView from './components/WorkbenchView.jsx'
import useBackLayer from './components/useBackLayer.js'

const PRIMARY_NAV = [
  { id: 'workbench', get label() { return translate('nav.workbench') }, get shortLabel() { return translate('nav.workbench') }, icon: OrbitBoardIcon },
  { id: 'agents', get label() { return translate('nav.agents') }, shortLabel: 'Agent', icon: OrbitAgentsIcon },
  { id: 'schedules', get label() { return translate('nav.schedules') }, get shortLabel() { return translate('nav.scheduleShort') }, icon: OrbitScheduleIcon },
  { id: 'knowledge', get label() { return translate('nav.knowledge') }, get shortLabel() { return translate('nav.knowledge') }, icon: OrbitKnowledgeIcon },
  // #78: quota & usage is its own page (the workbench quota strip and pause banner open it, not Settings).
  { id: QUOTA_VIEW_ID, get label() { return translate('nav.quota') }, get shortLabel() { return translate('nav.quotaShort') }, icon: OrbitQuotaIcon },
]

const SETTINGS_NAV = { id: 'settings', get label() { return translate('nav.settings') }, get shortLabel() { return translate('nav.settings') }, icon: OrbitSettingsIcon }

const ALL_NAV = [...PRIMARY_NAV, SETTINGS_NAV]

// #423 The phone's own bottom tabs (<= 860px). What is used all day is one tap away; the desktop sidebar keeps
// PRIMARY_NAV. `label` is also the page title.
const MOBILE_PRIMARY_TABS = Object.freeze({
  topics: { icon: OrbitTopicIcon, get label() { return translate('mobile.topics') } },
  board: { icon: OrbitBoardIcon, get label() { return translate('mobile.board') } },
  agents: { icon: OrbitAgentsIcon, get label() { return translate('nav.agents') }, get shortLabel() { return translate('mobile.agentsShort') } },
  quota: { icon: OrbitQuotaIcon, get label() { return translate('nav.quota') }, get shortLabel() { return translate('nav.quotaShort') } },
  more: { icon: OrbitMoreIcon, get label() { return translate('mobile.more') } },
})
// The pages without a tab of their own: 更多 and the foot of the navigation drawer list them.
const MOBILE_MORE_PAGES = ALL_NAV.filter(item => item.id !== 'workbench' && phoneTabOf({ view: item.id }) === 'more')

// One entry per visit, including 更多 → settings → 更多 → schedules. The sheet itself has already closed.
function MorePageLayer({ onBack }) {
  useBackLayer(true, LAYER.page, onBack)
  return null
}

const MOBILE_QUERY = '(max-width: 860px)'

function useIsMobile() {
  const [isMobile, setIsMobile] = useState(() => (
    typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(MOBILE_QUERY).matches : false
  ))
  useEffect(() => {
    if (!window.matchMedia) return () => {}
    const mq = window.matchMedia(MOBILE_QUERY)
    const onChange = () => setIsMobile(mq.matches)
    onChange()
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])
  return isMobile
}

/**
 * #72 Auth gate. Nothing of the workbench mounts (no get-state, no SSE, no first paint of the board) until
 * /api/auth/state says the browser may see it; until then the shell stays `data-ic-ready="booting"`, the same
 * state the theme bootstrap already paints, so a logged-out visitor never sees the workbench flash.
 */
export default function App() {
  useI18n()
  const [auth, setAuth] = useState(null)
  const [authError, setAuthError] = useState('')

  const loadAuth = useCallback(async () => {
    try {
      const st = await fetchAuthState()
      // With SameSite=Strict, a cross-site visit can first land on the login shell.
      if (st.enabled && st.authenticated && window.location.pathname === '/go') {
        window.location.replace('/go')
        return
      }
      if (accountSwitched(st)) {
        window.location.replace('/')
        return
      }
      setAuth(st)
      setAuthError('')
    } catch (err) {
      setAuthError(String(err?.message || err))
    }
  }, [])

  useEffect(() => { loadAuth() }, [loadAuth])

  // #578 Someone else signed in on another tab. This one still shows the work of whoever was here before.
  useEffect(() => {
    const onStorage = e => { if (e.key === ACCOUNT_STORAGE_KEY) window.location.replace('/') }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  // #481 A page that was opened while the kernel restarted finds it by itself. The button stays for the impatient.
  const waitingForKernel = !auth && Boolean(authError)
  useEffect(() => {
    if (!waitingForKernel) return undefined
    const timer = setInterval(loadAuth, 1500)
    return () => clearInterval(timer)
  }, [waitingForKernel, loadAuth])

  // A 401 AUTH_REQUIRED anywhere (expired cookie, "登出所有会话" on another device) drops back to the login card.
  useEffect(() => {
    const onRequired = () => setAuth(prev => (prev ? { ...prev, authenticated: false } : prev))
    window.addEventListener(AUTH_REQUIRED_EVENT, onRequired)
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, onRequired)
  }, [])

  const handleLogout = useCallback(async () => {
    try { await logout() } catch {}
    await loadAuth()
  }, [loadAuth])

  if (!auth) {
    if (authError) {
      return (
        <div className="ic-empty ic-empty-stage" style={{ height: '100dvh' }} data-ic-ready="error">
          <ErrorWiltIllustration size={92} />
          <h2 className="ic-page-title">{translate('app.unavailable')}</h2>
          <p className="ic-dashed-desc">{translate('app.connectionHint')}</p>
          <div className="ic-badge danger">{authError}</div>
          <div className="ic-empty-actions">
            <button type="button" className="ic-btn primary" onClick={loadAuth}>{translate('app.retry')}</button>
          </div>
        </div>
      )
    }
    return <div className="ic-shell ic-auth-booting" data-ic-ready="booting" aria-busy="true" />
  }
  if (auth.enabled && !auth.authenticated) {
    return <LoginView onLoggedIn={loadAuth} />
  }
  return <Workbench auth={auth} onAuthChanged={setAuth} onLogout={handleLogout} />
}

function Workbench({ auth, onAuthChanged, onLogout }) {
  const WORKBENCH_NAME = translate('brand.name')
  const WORKBENCH_SLOGAN = translate('brand.slogan')
  const accountId = auth?.accountId
  const member = isMember(auth) // #578 does not manage what everybody shares
  const [state, setState] = useState(null)
  const updates = useUpdateCheck()
  const { confirmSettings, load: loadUpdateStatus } = updates
  const release = updates.enabled && !member ? updates.status : null
  const selfUpdate = useSelfUpdate(release, { allowed: !member })
  const { load: loadSelfUpdate } = selfUpdate
  const [systemInfo, setSystemInfo] = useState(null)
  const [bootError, setBootError] = useState('')
  const [autoQuotaRefreshError, setAutoQuotaRefreshError] = useState('')
  const autoQuotaLock = useRef({ busy: false, generation: 0 })
  const publishQuota = useCallback((result, automatic = false) => {
    setState(prev => {
      if (!prev) return prev
      // A first bulk check can materialize previously synthetic presets.
      const rows = prev.quotaProviders?.length ? prev.quotaProviders : (result.providers || []).filter(row => row.createdAt != null)
      return { ...prev, quotaProviders: mergeQuotaRows(rows, result) }
    })
    if (!result.errors?.length) setAutoQuotaRefreshError('')
    else if (automatic) setAutoQuotaRefreshError(result.errors.length)
  }, [])
  const [sseStatus, setSseStatus] = useState('connected')

  // #481 Where the user was when the page loaded a new frontend build by itself. It outranks the address, which may
  // still name a card that was closed since.
  const [resumed] = useState(() => takeResume())
  const [view, setView] = useState(resumed.view || 'workbench')
  const [boardRevealSeq, setBoardRevealSeq] = useState(0)
  const consumeBoardReveal = useCallback(() => setBoardRevealSeq(0), [])
  const [selectedAgentId, setSelectedAgentId] = useState('')
  const [createTarget, setCreateTarget] = useState('')
  const consumeCreate = useCallback(() => setCreateTarget(''), [])
  const [knowledgeTab, setKnowledgeTab] = useState('memories')
  const [tidyOwner, setTidyOwner] = useState(null)
  const [knowledgeFocus, setKnowledgeFocus] = useState(null) // { tab, id, seq }
  const [incomingCardRef, setIncomingCardRef] = useState(null) // { card, seq }
  const [settingsTab, setSettingsTab] = useState(() => normalizeSettingsTab(resumed.settingsTab, member))
  const [settingsFocus, setSettingsFocus] = useState(null) // { id } of the section to scroll to, new for every request
  const viewDirtyRef = useRef(false)
  const settingsEditorRef = useRef(false)
  const handleViewDirtyChange = useCallback((isDirty, editing = false) => {
    viewDirtyRef.current = Boolean(isDirty)
    settingsEditorRef.current = editing
    holdPage('view', isDirty, { settles: '.ic-view-panel' })
  }, [])
  const [refreshingQuotas, setRefreshingQuotas] = useState(false)
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [artifactRevision, setArtifactRevision] = useState(0)
  const [activeProjectId, setActiveProjectId] = useState(resumed.projectId || '')
  const [activeTopicId, setActiveTopicId] = useState(() => resumed.topicId || new URLSearchParams(window.location.search).get('topic') || '')
  const wantedTopicIdRef = useRef('')
  wantedTopicIdRef.current = activeTopicId
  // #456 The page opens on the project of the topic it opens on. Settled once that topic has been seen in a snapshot, or
  // once the user has picked a topic or a project: from then on a snapshot never changes the project.
  const projectSettledRef = useRef(Boolean(resumed.projectId))
  const [selectedTodoId, setSelectedTodoId] = useState(() => resumed.todoId ?? (new URLSearchParams(window.location.search).get('todo') || ''))
  const deckCardsRef = useRef([])
  const deckRefreshTimerRef = useRef(null)
  const latestDeckRefreshRef = useRef(null)
  const refreshDeckCards = useCallback(() => {
    const refresh = (async () => {
      try {
        const { cards, counts } = await fetchDeckCards(rpc)
        // A newer list request or an SSE update supersedes the snapshot read by this request.
        if (refresh !== latestDeckRefreshRef.current) return latestDeckRefreshRef.current
        deckCardsRef.current = cards
        setDeckCards(cards)
        setDeckCardCounts(counts)
        setDeckError('')
      } catch (err) {
        // The workbench keeps working with the cards it has; the top bar and the Wish Desk say that the read failed.
        if (refresh === latestDeckRefreshRef.current) setDeckError(String(err?.message || err))
      }
    })()
    latestDeckRefreshRef.current = refresh
    return refresh
  }, [])

  const scheduleDeckRefresh = useCallback(() => {
    if (deckRefreshTimerRef.current) clearTimeout(deckRefreshTimerRef.current)
    deckRefreshTimerRef.current = setTimeout(() => {
      deckRefreshTimerRef.current = null
      void refreshDeckCards()
    }, 120)
  }, [refreshDeckCards])

  const closeRemovedTodo = useCallback(id => {
    setSelectedTodoId(current => current === id ? '' : current)
    if (id) {
      latestDeckRefreshRef.current = null
      setDeckCards(prev => {
        const next = prev.filter(c => c.todoId !== id)
        deckCardsRef.current = next
        return next
      })
      scheduleDeckRefresh()
    }
  }, [scheduleDeckRefresh])
  // #80 Topic list scope is the user's explicit choice ('all' by default, persisted); picking a project
  // never switches it, so the topic list does not move under the user.
  const [topicScope, setTopicScopeState] = useState(() => readTopicScope())
  const setTopicScope = useCallback(next => setTopicScopeState(writeTopicScope(next)), [])
  const [boardScope, setBoardScopeState] = useState(() => readBoardScope())
  const setBoardScope = useCallback(next => setBoardScopeState(writeBoardScope(next)), [])
  const boardProjectId = boardProjectIdFor(boardScope, activeProjectId)
  // #59 paged get-state: page sizes grow with 「加载更多」, the archived toggle is persisted.
  const [topicLimit, setTopicLimit] = useState(TOPIC_PAGE_STEP)
  const [todoLimit, setTodoLimit] = useState(TODO_PAGE_STEP)
  const [showArchivedTopics, setShowArchivedState] = useState(() => readShowArchived())
  const setShowArchivedTopics = useCallback(on => setShowArchivedState(writeShowArchived(on)), [])
  const windowCacheRef = useRef(new Map())

  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarRail, setSidebarRail] = useState(() => readSidebarRail())
  const isMobile = useIsMobile()
  // #372 / #423 Where the phone is inside the workbench: { panel, chat }, see lib/phone-nav.js. It lives here because
  // the view panel remounts on every view switch. Desktop shows chat and board side by side and never reads it.
  const [phone, setPhone] = useState(() => resumed.phone || initialPhoneState())
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreSources, setMoreSources] = useState([])
  const isMoreView = MOBILE_MORE_PAGES.some(item => item.id === view)
  const morePage = isMobile && isMoreView
  // A page resumed without a source has the topic list underneath it.
  const sources = morePage && !moreSources.length ? [{ view: 'workbench' }] : moreSources
  const [drawerProjects, setDrawerProjects] = useState(false) // the drawer opens with its project list unfolded
  const topicListRef = useRef({}) // filter and scroll position of the phone's topic list, kept across tabs
  const isMobileRef = useRef(isMobile)
  isMobileRef.current = isMobile
  // Phones: leaving a page with unsaved edits asks first, whatever leads away from it. leaveFor is defined below.
  const leaveForRef = useRef(null)
  const leavePhonePage = useCallback(go => (isMobileRef.current ? leaveForRef.current('workbench', go) : go()), [])
  // Every way into a topic ends here: the topic lists, a card's topic badge, a notification, ⌘K, the Wish Desk, the phone's
  // forward key. The project goes along (#577), also when the topic is already open and another project was picked by hand.
  // A topic the snapshot does not hold yet brings its project once it is there, see `followed` below.
  const listedRef = useRef({ topics: [], projects: [] })
  const openChat = useCallback((topicId, { keepProject = false } = {}) => leavePhonePage(() => {
    projectSettledRef.current = true
    const { topics, projects } = listedRef.current
    const project = keepProject ? null : topicProject(topics.find(t => t.id === topicId), projects)
    if (project) setActiveProjectId(project.id)
    setView('workbench')
    setActiveTopicId(topicId)
    setPhone({ panel: 'topics', chat: topicId })
  }), [leavePhonePage])
  const closePhoneChat = useCallback(() => setPhone(prev => ({ ...prev, chat: '' })), [])
  // A card lies over whatever page is open. Desktop shows it next to the workbench.
  const openTodo = useCallback(id => {
    if (!isMobileRef.current) setView('workbench')
    setSelectedTodoId(id)
  }, [])
  // Keep the sidebar and its gesture outside the keyed panel across view switches.
  const bodyRef = useRef(null)
  const [uiScale, setUiScale] = useState(() => showUiScale(readUiScale()))
  const handleUiScaleChange = useCallback(next => setUiScale(applyUiScale(next)), [])
  const sidebar = useSidebarMotion(bodyRef, isMobile, sidebarRail, next => {
    setSidebarRail(next)
    writeSidebarRail(next)
  }, isMobile ? 1 : uiScale / 100)
  const sidebarWidth = sidebar.width
  const toggleRef = useRef(sidebar.toggle)
  toggleRef.current = sidebar.toggle
  const [manualGuideOpen, setManualGuideOpen] = useState(false)
  const [cmdOpen, setCmdOpen] = useState(false)
  const [deckOpen, setDeckOpen] = useState(() => resumed.deckOpen ?? Boolean(new URLSearchParams(window.location.search).get('card')))
  const [deckFocusCardId, setDeckFocusCardId] = useState(() => (resumed.at ? '' : new URLSearchParams(window.location.search).get('card') || ''))
  const [deckFocusRequest, setDeckFocusRequest] = useState(0)
  const [deckCards, setDeckCards] = useState([])
  // #350 Every number and badge outside the desk counts these cards, so putting one aside clears them all at once.
  const pendingCardCount = useMemo(() => listPendingCards(deckCards).length, [deckCards])
  const pendingCardsByTopic = useMemo(() => countPendingCardsByTopic(deckCards), [deckCards])
  const [deckCardCounts, setDeckCardCounts] = useState(null) // null until the cards have been read
  const [deckError, setDeckError] = useState('')
  const [projectModal, setProjectModal] = useState({ open: false, project: null })
  const [createTodoOpen, setCreateTodoOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const { confirm, dialog: confirmDialog } = useConfirm()
  const { toasts, notify, dismiss: dismissToast, drop: dropToast } = useToasts(isMobile)
  const [achievementEvent, setAchievementEvent] = useState(null)
  const achievementObserverRef = useRef(null)
  if (!achievementObserverRef.current) achievementObserverRef.current = createGlobalCompletionObserver()
  const achievementSyncRef = useRef(null)
  const achievementQueueRef = useRef(Promise.resolve())
  const globalDoneSyncRef = useRef(Promise.resolve())
  const lastGlobalDoneCountRef = useRef(null)
  const handleCloseAchievement = useCallback(() => setAchievementEvent(null), [])

  const recordAchievementCompletions = useCallback(cards => {
    if (!Array.isArray(cards) || !cards.length) return
    achievementQueueRef.current = achievementQueueRef.current
      .then(async () => {
        const sync = achievementSyncRef.current
        const res = await recordDailyCompletionsAtomic(cards, { sync })
        if (res.milestone && !sync?.hasPeerClaimed(res.day, res.milestone)) {
          setAchievementEvent({
            id: `${res.day}:${res.milestone}:${Date.now()}`,
            day: res.day,
            milestone: res.milestone,
            tier: res.tier,
            count: res.count,
            cardTitle: res.card?.title || '',
          })
        }
      })
      .catch(() => {})
  }, [])

  // Unscoped global done observer: independent of boardScope, activeProjectId, and todoLimit.
  const syncGlobalDoneAchievements = useCallback((baseline = false) => {
    globalDoneSyncRef.current = globalDoneSyncRef.current
      .then(async () => {
        const res = await rpc('list-todos-page', { projectId: '', phase: 'done', limit: 200 })
        const list = Array.isArray(res?.todos) ? res.todos : []
        const observer = achievementObserverRef.current
        if (baseline || !observer.isInitialized()) {
          observer.seedBaseline(list, { hasMore: Boolean(res?.hasMore) })
          return
        }
        const newlyDone = observer.reconcileGlobalDone(list, { hasMore: Boolean(res?.hasMore) })
        if (newlyDone.length > 0) recordAchievementCompletions(newlyDone)
      })
      .catch(() => {})
    return globalDoneSyncRef.current
  }, [recordAchievementCompletions])

  useEffect(() => {
    const sync = createAchievementCrossTabSync({
      onPeerClaim: msg => {
        if (!msg?.day || !msg?.milestone) return
        setAchievementEvent(prev => {
          if (!prev || prev.day !== msg.day || prev.milestone !== msg.milestone) return prev
          // Tie-break fallback races deterministically by tabId: lower tabId keeps the banner.
          if (msg.tabId && sync.tabId && msg.tabId < sync.tabId) return null
          return prev
        })
      },
    })
    achievementSyncRef.current = sync
    if (typeof window !== 'undefined') {
      window.__icAchievements = {
        tabId: sync.tabId,
        read: () => readDailyAchievementRecord(),
        readAsync: () => readDailyAchievementRecordAsync(),
        record: cards => recordDailyCompletionsAtomic(cards, { sync }),
        reset: () => resetDailyAchievementRecord(),
        dismiss: () => setAchievementEvent(null),
      }
    }
    return () => {
      sync.dispose()
      achievementSyncRef.current = null
    }
  }, [])

  // Pause CSS animations globally when the browser tab is hidden/backgrounded.
  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const syncVis = () => {
      if (document.hidden) document.documentElement.dataset.pageHidden = 'true'
      else delete document.documentElement.dataset.pageHidden
    }
    syncVis()
    document.addEventListener('visibilitychange', syncVis)
    return () => {
      document.removeEventListener('visibilitychange', syncVis)
      delete document.documentElement.dataset.pageHidden
    }
  }, [])

  const [themePref, setThemePref] = useState(() => readStoredThemePref())
  const [resolvedTheme, setResolvedTheme] = useState(() => applyThemePref(readStoredThemePref()).resolved)
  // #49 palette is independent of light/dark; index.html already set it before first paint, this keeps state in sync.
  const [palette, setPalette] = useState(() => applyPalette(readStoredPalette()))

  const handlePaletteChange = useCallback(nextId => {
    const applied = applyPalette(nextId)
    setPalette(applied)
    return applied
  }, [])

  const handleThemeChange = useCallback((nextPref, originEvent) => {
    const safePref = (nextPref === 'light' || nextPref === 'dark' || nextPref === 'system') ? nextPref : 'system'
    const prefersDark = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
    const nextResolved = safePref === 'system' ? (prefersDark ? 'dark' : 'light') : safePref
    const prevResolved = document.documentElement?.dataset?.theme || resolvedTheme
    runThemeTransition({
      prevResolved,
      nextResolved,
      origin: originEvent,
      applyAndCommit: () => {
        const res = applyThemePref(safePref)
        setThemePref(res.pref)
        setResolvedTheme(res.resolved)
        return res
      },
    })
  }, [resolvedTheme])

  // Sync system color scheme when pref is 'system'
  useEffect(() => {
    if (themePref !== 'system' || !window.matchMedia) return () => {}
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => {
      const prevResolved = document.documentElement?.dataset?.theme || resolvedTheme
      const nextResolved = mq.matches ? 'dark' : 'light'
      runThemeTransition({
        prevResolved,
        nextResolved,
        applyAndCommit: () => {
          const res = applyThemePref('system')
          setResolvedTheme(res.resolved)
          return res
        },
      })
    }
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [themePref, resolvedTheme])

  // IME guard for every input/textarea: the Enter that commits a Chinese candidate never submits.
  useEffect(() => installGlobalImeGuard(document), [])

  const openDeck = useCallback((cardId = '', { keepDrawer = false } = {}) => {
    // The desk finds the card itself, on whatever page or tab it is.
    setDeckFocusCardId(typeof cardId === 'string' ? cardId : '')
    setDeckFocusRequest(n => n + 1)
    if (!keepDrawer) setSelectedTodoId('') // Direct links replace the drawer. Keyboard shortcuts leave it underneath.
    setDeckOpen(true)
  }, [])

  // Global Cmd+K / Ctrl+K shortcut, Cmd+B sidebar toggle (non-Alt), Cmd+Shift+D card deck, Cmd+/ cheat sheet & Esc handler
  useEffect(() => {
    const onKeyDown = e => {
      if (matchesShortcutsKey(e)) {
        e.preventDefault()
        setShortcutsOpen(v => !v)
      } else if (matchesDeckToggleKey(e)) {
        e.preventDefault()
        if (hasDeckOverlay()) return
        setDeckFocusCardId('')
        setDeckOpen(v => !v)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (!cmdOpen && selectedTodoId && hasDeckOverlay()) return
        setCmdOpen(v => !v)
      } else if (matchesSidebarToggleKey(e) && !window.matchMedia?.(MOBILE_QUERY).matches) {
        e.preventDefault()
        toggleRef.current()
      } else if (e.key === 'Escape') {
        setCmdOpen(false)
        setSidebarOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [cmdOpen, selectedTodoId])

  // #67 Snapshot diff → popup (the toasts above) / chime / desktop notification. Every snapshot enters through
  // applySnapshot (SSE refreshes are already debounced to one get-state per burst), so the diff runs once per
  // snapshot, never per SSE frame. #188: a burst now fetches a delta; what enters here is that delta merged into
  // the snapshot held (lib/state-sync.js), i.e. the snapshot a full get-state would have returned.
  const notifyCenterRef = useRef(null)
  if (!notifyCenterRef.current) notifyCenterRef.current = createNotificationCenter()
  const openNotificationTarget = useCallback(async ev => {
    // The card decides where a notification leads. Without one that still waits: the task or the topic.
    if (ev?.cardId || ev?.gate || ev?.kind === 'failed') {
      const find = () => ev.cardId ? deckCardsRef.current.find(c => c.id === ev.cardId) : findPendingCardForTodo(deckCardsRef.current, ev.todoId)
      if (!find()) await refreshDeckCards()
      const card = find()
      if (card) {
        setSelectedTodoId('')
        openDeck(card.id)
        return
      }
    }
    if (ev?.todoId) openTodo(ev.todoId)
    else if (ev?.topicId) openChat(ev.topicId)
  }, [openDeck, refreshDeckCards, openTodo, openChat])
  useEffect(() => installAudioUnlock(document), [])

  const latestSnapshotAt = useRef(0)
  // #188 One sync controller per workbench: every get-state (delta or full) the SSE stream, a view change or a
  // handler asks for goes through it, one at a time.
  const applySnapshotRef = useRef(null)
  const stateSyncRef = useRef(null)
  if (!stateSyncRef.current) {
    stateSyncRef.current = createStateSync({
      fetchState: (input, options) => rpc('get-state', input, options),
      apply: snap => applySnapshotRef.current?.(snap),
      onOk: () => setBootError(''),
      onError: err => setBootError(String(err?.message || err)),
    })
    if (typeof window !== 'undefined') window.__icStateSync = { stats: stateSyncRef.current.stats }
  }
  useEffect(() => {
    const sync = stateSyncRef.current
    sync.start()
    return () => sync.stop()
  }, [])
  const applySnapshot = useCallback(snap => {
    if (!snap) return
    if (isForeignSnapshot(snap, accountId)) {
      window.location.replace('/')
      return
    }
    // Settings have their own committed revision, independent of the snapshot's wall time.
    confirmSettings(snap.settings)
    // Slow RPCs can arrive after the next SSE refresh. Ignore them before diffing notifications, too.
    if (snap.updatedAt && snap.updatedAt < latestSnapshotAt.current) return
    if (snap.updatedAt) latestSnapshotAt.current = snap.updatedAt
    stateSyncRef.current.accept(snap)
    // A decision can be resolved before the notification timer expires.
    if (snap.todos) dismissToast(toast => toast.questionId && !snap.todos.some(card =>
      card.id === toast.questionId && card.phase === 'confirm' && card.hasQuestion))
    executeNotificationPlan(notifyCenterRef.current.ingest(snap), { notify, onOpen: openNotificationTarget })
    if (snap?.todoCounts) {
      const globalDoneCount = Number(snap.todoCounts.byPhase?.done || 0)
      const prevGlobalDone = lastGlobalDoneCountRef.current
      lastGlobalDoneCountRef.current = globalDoneCount
      if (prevGlobalDone !== null && globalDoneCount > prevGlobalDone) {
        syncGlobalDoneAchievements(false)
      }
    }
    // #59: a topic that arrives with only its newest message keeps the chat window seen earlier.
    const next = mergeTopicWindows(snap, windowCacheRef.current)
    // Recover deck cards if a missed delete/update event removed a bound todo or topic from the live snapshot.
    if (Array.isArray(next.todos) && deckCardsRef.current.length > 0 && !next.page?.todos?.liveTruncated) {
      const liveTodoIds = new Set(next.todos.map(t => t.id))
      if (deckCardsRef.current.some(c => c.todoId && !liveTodoIds.has(c.todoId))) {
        scheduleDeckRefresh()
      }
    }
    setState(prev => ({
      ...next,
      quotaProviders: mergeQuotaRows(next.quotaProviders || [], { providers: prev?.quotaProviders }),
    }))
    const open = (snap.topics || []).find(t => t.id === nextActiveTopicId(wantedTopicIdRef.current, snap))
    const settles = open && !projectSettledRef.current
    if (settles) projectSettledRef.current = true
    // When the active project is gone, the open topic's project takes its place.
    setActiveProjectId(prev => (settles ? [open.projectId, prev] : [prev, open?.projectId])
      .find(id => id && (snap.projects || []).some(p => p.id === id)) || snap.projects?.[0]?.id || '')
    setActiveTopicId(prev => nextActiveTopicId(prev, snap))
  }, [accountId, notify, openNotificationTarget, confirmSettings, syncGlobalDoneAchievements, scheduleDeckRefresh])

  applySnapshotRef.current = applySnapshot

  // The full snapshot (a view change, after an action, on reconnect). Never rejects; a failure shows as bootError.
  const refreshState = useCallback(() => stateSyncRef.current.requestFull(), [])

  // Install the board view before the bootstrap effect so even the first get-state uses this scope.
  const viewKey = JSON.stringify(buildStateView({ activeTopicId, activeProjectId: boardProjectId, topicLimit, todoLimit, showArchivedTopics }))
  const viewBootRef = useRef(true)
  useEffect(() => {
    setRpcView(JSON.parse(viewKey))
    if (viewBootRef.current) {
      viewBootRef.current = false
      return
    }
    refreshState()
  }, [viewKey, refreshState])

  // Initial bootstrap + SSE live updates
  useEffect(() => {
    let active = true
    // #456 The workbench opens with the main state. What else it shows arrives on its own and holds nothing up.
    fetchSystemInfo().then(info => { if (active) setSystemInfo(info) }, () => {})
    syncGlobalDoneAchievements(true)
    refreshDeckCards()
    rpc('get-state', {}).then(snap => {
      if (!active) return
      applySnapshot(snap)
      setBootError('')
    }).catch(err => {
      if (!active) return
      setBootError(String(err?.message || err))
    })

    const sync = stateSyncRef.current
    // #481 The page may have missed something: it was away, or the stream was down and frames were lost.
    const stopRefresh = subscribeWorkbenchRefresh(({ reason, resync, covered }) => {
      if (reason === 'restarted') {
        // Another kernel, perhaps another version: what only changes with the kernel is read again, too.
        fetchSystemInfo().then(info => { if (active) setSystemInfo(info) }, () => {})
        setCatalogRevision(v => v + 1)
        return
      }
      // Only the full snapshot is known to be complete. A page that wakes up asks at once, before the stream is back, and
      // neither of the two queues behind a request from before. The delta after a wake closes the gap until the stream
      // was back; should the full one have failed, it is a full one again.
      if (!resync || covered) sync.requestDelta()
      else void sync.requestFull(reason, { overtaking: true })
      if (!resync) return
      syncGlobalDoneAchievements(false)
      void refreshDeckCards()
    })
    const closeSse = openWorkbenchStream(
      evt => {
        const type = String(evt?.type || '')
        if (type === 'core.todo.deleted') closeRemovedTodo(evt.data?.todoId)
        if (type === 'core.todo.completed' || type === 'core.todo.merged') {
          const completed = achievementObserverRef.current.observeLiveEvent(evt)
          if (completed.length > 0) recordAchievementCompletions(completed)
        }
        if (type === 'core.settings.updated') {
          confirmSettings(evt.data)
          return
        }
        if (type === 'core.artifact.published') {
          setArtifactRevision(v => v + 1)
          return // artifacts are not part of the state snapshot
        }
        if (type === 'core.harnesses.updated') setCatalogRevision(v => v + 1)
        // Patch live card execution telemetry in-memory (zero get-state round-trips).
        if (type === 'core.todo.activity') {
          const tid = evt?.data?.todoId
          if (tid) {
            const liveActivity = evt.data.liveActivity ?? evt.data.activity ?? null
            setState(prev => patchLiveActivity(prev, tid, liveActivity))
            // The snapshot deltas are merged into carries the same patch, or the next merge would undo it.
            sync.patchBase(base => patchLiveActivity(base, tid, liveActivity))
          }
          return
        }
        if (type.startsWith('core.card.')) {
          const incoming = evt?.data?.card
          if (incoming?.id) {
            // A list requested before this event may still be on the wire. It must not roll back the new status.
            latestDeckRefreshRef.current = null
            if (incoming.status !== 'open') {
              dismissToast(t => t.openEvent?.cardId === incoming.id ||
                (incoming.todoId && t.openEvent?.gate && t.openEvent.todoId === incoming.todoId))
            }
            setDeckCards(prev => {
              const filtered = prev.filter(c => c.id !== incoming.id)
              const next = incoming.kind !== 'note' && (incoming.status === 'open' || incoming.status === 'put_aside')
                ? [incoming, ...filtered]
                : filtered
              deckCardsRef.current = next
              return next
            })
          }
          scheduleDeckRefresh()
        } else if (changesDeckCards(type)) {
          scheduleDeckRefresh()
        }
        // RunLogPanel consumes `core.todo.runlog.appended` directly; skip redundant full get-state fetches.
        if (type === 'core.todo.runlog.appended') return
        // #188 Every other frame: what changed since the snapshot held is fetched as a delta once per 180 ms window
        // (the delay stays bounded while agents keep producing events); a frame the sync does not recognise takes the
        // full snapshot.
        sync.noteEvent(evt)
      },
      status => {
        if (!active) return
        setSseStatus(status)
        if (status === 'connected') {
          // The first settings frame can confirm the same switch value but miss a newer release.
          loadUpdateStatus()
          // #377 This may be the kernel after its update, or the one it went back to.
          loadSelfUpdate()
          // #188 The kernel behind a new connection may be another build: ask it for deltas again.
          sync.noteConnected()
        }
      },
    )

    return () => {
      active = false
      if (deckRefreshTimerRef.current) {
        clearTimeout(deckRefreshTimerRef.current)
        deckRefreshTimerRef.current = null
      }
      stopRefresh()
      closeSse()
    }
  }, [applySnapshot, confirmSettings, loadUpdateStatus, loadSelfUpdate, closeRemovedTodo, recordAchievementCompletions, syncGlobalDoneAchievements, refreshDeckCards, scheduleDeckRefresh])

  // #481 The kernel came back with another frontend: load it, unless something the user typed would be lost.
  const placeRef = useRef(null)
  placeRef.current = { view, settingsTab, projectId: activeProjectId, topicId: activeTopicId, todoId: selectedTodoId, phone, deckOpen }
  useEffect(() => watchEdits(), [])
  useEffect(() => followWebBuild({
    resume: () => placeRef.current,
    onWait: () => notify(translate('app.newBuildWaiting'), 'info'),
  }), [notify])

  const projects = state?.projects || []
  const topics = state?.topics || []
  const todos = state?.todos || []
  listedRef.current = { topics, projects }
  const selectedCard = selectedTodoId ? todos.find(card => card.id === selectedTodoId) : null
  const todoPage = state?.page?.todos
  const completeList = Array.isArray(state?.todos) && !todoPage?.hasMore && !todoPage?.liveTruncated
    && !todoPage?.phase && state.todoCounts?.total === todos.length

  const activeProject = useMemo(
    () => projects.find(p => p.id === activeProjectId) || null,
    [projects, activeProjectId],
  )
  // Only the explicit choice follows the user between Settings and Knowledge, never plans or sources.
  const tidyScope = {
    choice: tidyOwner?.projectId === activeProject?.id ? tidyOwner?.choice : null,
    select: choice => setTidyOwner({ projectId: activeProject?.id, choice }),
  }
  useEffect(() => { setTidyOwner(null) }, [activeProject?.id])

  // #80 The topic list is independent of the selected project.
  const activeTopic = useMemo(
    () => topics.find(t => t.id === activeTopicId) || topics[0] || null,
    [topics, activeTopicId],
  )

  // A phone shows a chat only while its own topic is the active one. When that topic goes away (deleted, archived, a
  // stale link) the topic list is there at once, never the chat of the topic that was selected instead.
  const phoneChat = isMobile && view === 'workbench' && phone.panel === 'topics'
    && Boolean(phone.chat) && (!state || activeTopic?.id === phone.chat)
  const seenTopicRef = useRef({ id: '', archived: false })
  useEffect(() => {
    const prev = seenTopicRef.current
    const next = { id: activeTopic?.id || '', archived: Boolean(activeTopic?.archived) }
    seenTopicRef.current = next
    const justArchived = prev.id === next.id && next.archived && !prev.archived
    if (state && phone.chat && (activeTopicId !== phone.chat || justArchived)) closePhoneChat()
  }, [state, activeTopicId, activeTopic?.id, activeTopic?.archived, phone.chat, closePhoneChat])

  // #423 What the back key closes on a phone, from the top down. The other dialogs and previews register themselves.
  const closeSidebar = () => setSidebarOpen(false)
  const openDrawer = (withProjects = false) => {
    setDrawerProjects(withProjects)
    setSidebarOpen(true)
  }
  useEffect(() => {
    if (!isMobile) setMoreOpen(false)
  }, [isMobile])
  useEffect(() => {
    if (!isMoreView && moreSources.length) setMoreSources([])
  }, [isMoreView, moreSources])
  // Keep the source detail's entry under 更多. The chat or team member may disappear while covered.
  const coveredChat = morePage && phone.chat && sources[0]?.chat === phone.chat
  const coveredMember = morePage && sources[0]?.view === 'agents' && state?.agents?.some(a => a.id === selectedAgentId)
  useBackLayer(phoneChat || coveredChat, LAYER.source, closePhoneChat)
  useBackLayer(coveredMember, LAYER.source, () => setSelectedAgentId(''))
  useBackLayer(isMobile && sidebarOpen, LAYER.sheet, closeSidebar)
  useBackLayer(cmdOpen, LAYER.dialog, () => setCmdOpen(false))
  useBackLayer(shortcutsOpen, LAYER.dialog, () => setShortcutsOpen(false))
  useBackLayer(manualGuideOpen, LAYER.dialog, () => setManualGuideOpen(false))
  const phoneHistoryRef = useRef(null)
  const forwardRef = useRef(null)
  forwardRef.current = topicId => { if (topics.some(t => t.id === topicId)) openChat(topicId) }
  useEffect(() => {
    phoneHistoryRef.current = createPhoneHistory({ window, layers: phoneLayers, onForward: id => forwardRef.current(id) })
    return phoneHistoryRef.current.dispose
  }, [])
  const stateReady = Boolean(state)
  useEffect(() => {
    phoneHistoryRef.current.update({ phone: isMobile && stateReady, topicId: phoneChat ? phone.chat : '' })
  }, [stateReady, isMobile, phoneChat, phone.chat])

  // Unread replies in the sidebar. Read cursors stay in this browser (localStorage). The first snapshot seeds a
  // baseline (everything current counts as read); after that only the workbench in a visible page marks its open
  // topic read, so a reply that lands while another view or another tab is in front keeps its dot until you return.
  // The decision lives here, not in WorkbenchView, which remounts on every view switch.
  const [topicReadCursors, setTopicReadCursors] = useState(() => readTopicReadCursors())
  const [pageHidden, setPageHidden] = useState(() => document.visibilityState === 'hidden')
  // Newest reply seen per topic: a snapshot only carries the last message of topics that are not open.
  const [topicReplies, setTopicReplies] = useState({})
  useEffect(() => {
    setTopicReplies(prev => rememberTopicReplies(prev, topics))
  }, [topics])
  useEffect(() => {
    const onVisibility = () => setPageHidden(document.visibilityState === 'hidden')
    // Another tab read something: keep the newer cursor per topic.
    const onStorage = e => {
      if (e.key === TOPIC_READ_CURSORS_KEY) setTopicReadCursors(prev => mergeTopicReadCursors(prev, readTopicReadCursors()))
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('storage', onStorage)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('storage', onStorage)
    }
  }, [])
  useEffect(() => {
    if (topicReadCursors || !Array.isArray(state?.topics)) return
    setTopicReadCursors(writeTopicReadCursors(seedTopicReadCursors(state.topics, { now: state.updatedAt })))
  }, [topicReadCursors, state])
  useEffect(() => {
    if (!topicReadCursors || !activeTopic || (isMobile && !phoneChat)) return
    if (!shouldMarkTopicRead({ view, topicId: activeTopic.id, pageHidden })) return
    const reply = newerReply(topicReplies[activeTopic.id], latestTopicReply(activeTopic))
    const next = markTopicRead(topicReadCursors, activeTopic.id, reply)
    if (next !== topicReadCursors) setTopicReadCursors(writeTopicReadCursors(next))
  }, [topicReadCursors, activeTopic, topicReplies, view, pageHidden, isMobile, phoneChat])
  // The dots of the phone's topic rows, and their number on the 话题 tab. The chat on screen is being read: a reply
  // there never flashes the badge.
  const readingTopicId = phoneChat ? phone.chat : ''
  const phoneUnreadTopics = useMemo(() => {
    if (!isMobile) return null
    const stats = topicStats(todos, state?.todoCounts?.byTopic)
    return unreadTopicIds(listedTopics(topics).filter(tp => tp.id !== readingTopicId), {
      cursors: topicReadCursors, replies: topicReplies, runningOf: tp => isTopicRunning(tp, stats.get(tp.id)),
    })
  }, [isMobile, topics, todos, state?.todoCounts, topicReadCursors, topicReplies, readingTopicId])
  const handleMarkAllTopicsRead = useCallback(() => {
    if (!topicReadCursors) return
    const stats = topicStats(todos, state?.todoCounts?.byTopic)
    const next = markAllTopicsRead(topicReadCursors, listedTopics(topics), {
      replies: topicReplies,
      runningOf: tp => isTopicRunning(tp, stats.get(tp.id)),
    })
    if (next !== topicReadCursors) setTopicReadCursors(writeTopicReadCursors(next))
  }, [topicReadCursors, topics, todos, state?.todoCounts, topicReplies])

  // #80 Ownership is written through the existing update-topic RPC (projectId '' = unassigned).
  const handleAssignTopic = useCallback(async (topic, projectId) => {
    try {
      const res = await rpc('update-topic', assignTopicPayload(topic.id, projectId))
      if (res?.state) applySnapshot(res.state)
      else await refreshState()
      const p = (res?.state?.projects || projects).find(x => x.id === projectId)
      notify(projectId
        ? translate('topic.assigned', { topic: topic.title, project: p ? (p.displayName || p.name) : projectId })
        : translate('topic.unassigned', { title: topic.title }), 'success')
    } catch (err) {
      notify(String(err?.message || err), 'error')
    }
  }, [applySnapshot, refreshState, notify, projects])

  // The active project is the open topic's project (#577): it goes along when the lead's set_topic_project or the sidebar
  // moves that topic, when the topic opened only now arrived in a snapshot, and when another topic took the place of a
  // deleted one. A project picked by hand holds as long as the same topic stays open. Only the topic asked for counts,
  // not the first row that stands in for it. Set while rendering, so no frame and no request mixes topic and project.
  const [followed, setFollowed] = useState({ topicId: '', projectId: '' })
  const openedTopic = topics.find(t => t.id === activeTopicId)
  const opened = openedTopic ? { topicId: openedTopic.id, projectId: String(openedTopic.projectId || '') } : followed
  if (opened.topicId !== followed.topicId || opened.projectId !== followed.projectId) {
    setFollowed(opened)
    if (shouldFollowTopicProject(followed, opened) && topicProject(openedTopic, projects)) setActiveProjectId(opened.projectId)
  }

  // #77 Pin / unpin from the sidebar (user preference, stored in topics.pinned).
  const handlePinTopic = useCallback(async (topic, pinned) => {
    try {
      const res = await rpc('set-topic-pinned', { topicId: topic.id, pinned: Boolean(pinned) })
      if (res?.state) applySnapshot(res.state)
      else await refreshState()
      notify(pinned ? translate('topic.pinned', { title: topic.title }) : translate('topic.unpinned', { title: topic.title }), 'success')
    } catch (err) {
      notify(String(err?.message || err), 'error')
    }
  }, [applySnapshot, refreshState, notify])

  // #59 Archive / restore (audited by the kernel; an archived topic is never woken). Restoring clears the idle clock.
  const stateRef = useRef(state)
  stateRef.current = state
  const archivingTopicsRef = useRef(new Set())
  const handleArchiveTopic = useCallback(async (topic, archived) => {
    if (archivingTopicsRef.current.has(topic.id)) return
    archivingTopicsRef.current.add(topic.id)
    try {
      if (archived) {
        // A rule may have changed in another tab. Read the latest snapshot only after the request settles.
        const live = await rpc('list-schedules', { enabled: true, withRuns: false }, { signal: AbortSignal.timeout(5000) }).catch(() => null)
        const snap = stateRef.current
        const ask = topicArchiveConfirm(topic, live?.schedules ?? snap?.schedules, snap?.todos)
        if (ask && !await confirm({ ...ask, detail: ask.lines.map((line, i) => <div key={i}>{line}</div>) })) return
      }
      const res = await rpc('archive-topic', { topicId: topic.id, archived: Boolean(archived) })
      if (res?.state) applySnapshot(res.state)
      else await refreshState()
      notify(archived
        ? translate('topic.archived', { title: topic.title })
        : translate('topic.restored', { title: topic.title }), 'success')
    } catch (err) {
      notify(String(err?.message || err), 'error')
    } finally {
      archivingTopicsRef.current.delete(topic.id)
    }
  }, [applySnapshot, confirm, refreshState, notify])

  // Address bar follows the active topic (?topic=<id>) through replaceState: no history entry, every other parameter
  // (?todo= …) and the hash kept, and the view is never touched. A reload lands on the same topic through the
  // ?topic= initial value of activeTopicId. Opened without ?topic=, the topic the kernel picked by default leaves the
  // address as given; syncing starts once the user switches to another topic. On a phone createPhoneHistory writes the
  // address instead: it names a topic only while its chat is on screen, so a reload of the topic list stays there.
  const urlTopicId = activeTopic?.id || ''
  const urlDefaultTopicRef = useRef(null)
  useEffect(() => {
    if (!urlTopicId || isMobile) return
    const hasParam = new URLSearchParams(window.location.search).has('topic')
    if (!hasParam) {
      if (urlDefaultTopicRef.current === null) urlDefaultTopicRef.current = urlTopicId
      if (urlTopicId === urlDefaultTopicRef.current) return
    }
    const next = withTopicParam(window.location.href, urlTopicId)
    const cur = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (!next || next === cur) return
    try { window.history.replaceState(window.history.state, '', next) } catch {}
  }, [urlTopicId, isMobile])

  // #80 Card → topic jump. The scope the user chose stays: 「全部项目」 keeps showing the same cards. A board on one project
  // goes to the topic's project (#577). That only changes something for a card whose project is not the topic's.
  // #349 Reads the topics through a ref: a new message must not hand the memoized board a new callback.
  const activeTopicIdRef = useRef('')
  activeTopicIdRef.current = activeTopic?.id || ''
  const handleJumpToTopic = useCallback(topicId => {
    if (!topicId || !listedRef.current.topics.some(t => t.id === topicId)) return
    openChat(topicId)
  }, [openChat])
  const openTopic = tp => openChat(tp.id)
  // The selected project filters the board, so a phone goes there and shows that project's cards.
  const openProjectBoard = id => leavePhonePage(() => {
    projectSettledRef.current = true
    setActiveProjectId(id)
    if (isMobile) setBoardScope('project')
    setView('workbench')
    setPhone(prev => ({ ...prev, panel: 'board' }))
  })
  const openCreateTodo = useCallback(() => setCreateTodoOpen(true), [])
  const loadMoreTopics = useCallback(() => setTopicLimit(n => n + TOPIC_PAGE_STEP), [])
  const loadMoreTodos = useCallback(() => setTodoLimit(n => n + TODO_PAGE_STEP), [])

  const handleCreateTopic = () => leavePhonePage(async () => {
    try {
      // A new topic starts independent, whatever project is selected; the lead triages it on the first turn.
      const res = await rpc('create-topic', { ...newTopicPayload() })
      if (res.state) applySnapshot(res.state)
      if (res.topic?.id) openChat(res.topic.id)
      notify(translate('app.topicCreated'), 'success')
    } catch (err) {
      notify(String(err?.message || err), 'error')
    }
  })

  const handleDeleteTopic = async (e, topicId) => {
    e.stopPropagation()
    const tp = topics.find(t => t.id === topicId)
    const ok = await confirm({
      title: translate('app.deleteTopic'),
      message: translate('app.permanentlyDeleteAndItsConversationHistory', { title: tp?.title || translate('app.untitledTopic') }),
      detail: translate('app.cardsCreatedHereWillStayOn'),
      confirmLabel: translate('topic.delete'),
      testId: 'confirm-delete-topic',
    })
    if (!ok) return
    try {
      const res = await rpc('delete-topic', { id: topicId })
      if (res.state) applySnapshot(res.state)
      notify(translate('app.topicDeleted'), 'success')
    } catch (err) {
      notify(String(err?.message || err), 'error')
    }
  }

  const confirmLeave = useCallback(() => confirm({
    title: translate('app.unsavedChanges'),
    message: translate('app.leavingThisPageWillDiscardYour'),
    confirmLabel: translate('app.discardAndLeave'),
    testId: 'confirm-leave-dirty-view',
  }), [confirm])

  const confirmSectionChange = useCallback(() => confirm({
    title: translate('app.unsavedChanges'),
    message: translate('settings.discardEditor'),
    confirmLabel: translate('app.discardAndLeave'),
    testId: 'confirm-leave-dirty-view',
  }), [confirm])

  // Runs `go` now, or after 「discard」 when the current page has unsaved edits and `targetView` is another page.
  const leaveFor = async (targetView, go) => {
    if (viewDirtyRef.current && targetView !== view) {
      if (!await confirmLeave()) return
      viewDirtyRef.current = false
    }
    await go()
  }
  leaveForRef.current = leaveFor

  const handleNavigate = (targetView, opts = {}) => leaveFor(targetView === 'diagnostics' ? 'settings' : targetView, async () => {
    // Replacing an Agent draft from the sidebar stays on the same page,
    // so leaveFor's cross-page guard would not run.
    if (opts.create && targetView === view && viewDirtyRef.current && !await confirmLeave()) return
    // Global search and deep links can also change the currently visible settings section.
    if (view === 'settings' && settingsEditorRef.current && (targetView === 'settings' || targetView === 'diagnostics')) {
      const nextTab = normalizeSettingsTab(targetView === 'diagnostics' ? 'diagnostics' : opts.tab, member)
      if (nextTab !== settingsTab && !await confirmSectionChange()) return
    }
    setCreateTarget(opts.create ? targetView : '')
    if (opts.fromMore && targetView !== view) {
      const source = view === 'workbench' ? { view, panel: phone.panel, chat: phoneChat ? phone.chat : '' } : { view }
      if (view === 'settings') source.tab = settingsTab
      if (view === 'knowledge') source.tab = knowledgeTab
      setMoreSources([...sources, source])
    }
    if (opts.backTo !== undefined) setMoreSources(sources.slice(0, opts.backTo))
    if (targetView === 'agents' && view !== 'agents' && opts.backTo === undefined) setSelectedAgentId('')
    setSelectedTodoId('')
    // On a phone 「workbench」 is the topic list, unless a tab names the page. Other pages keep the open chat for later.
    if (targetView === 'workbench') {
      setPhone(prev => (opts.panel ? { ...prev, panel: opts.panel } : { panel: 'topics', chat: '' }))
      if (opts.panel === 'board' && !isMobileRef.current) setBoardRevealSeq(n => n + 1)
    }
    if (targetView === 'diagnostics') {
      setView('settings')
      setSettingsTab(normalizeSettingsTab('diagnostics', member))
      setSidebarOpen(false)
      return
    }
    setView(targetView)
    if (targetView === 'knowledge') {
      if (opts.tab) setKnowledgeTab(opts.tab)
      if (opts.proposals) setKnowledgeFocus({ tab: 'memories', proposals: true })
      else if (opts.id) setKnowledgeFocus({ tab: opts.tab || 'memories', id: opts.id, seq: Date.now() })
      else if (knowledgeFocus?.proposals || opts.fromMore || opts.backTo !== undefined || opts.tab === 'memories' || opts.tab === 'skills') setKnowledgeFocus(null)
    }
    if (targetView === 'settings') {
      setSettingsTab(normalizeSettingsTab(opts.tab, member))
    }
    setSettingsFocus(opts.focus ? { id: opts.focus } : null)
    setSidebarOpen(false)
  })

  // #423 A tap on a bottom tab, see tapPhoneTab. On the current tab the top layer can only be its detail screen.
  const handlePhoneTab = tab => {
    const to = tapPhoneTab({ view: activeView, panel: phone.panel }, tab)
    if (to.sheet) setMoreOpen(true)
    else if (!to.root) void handleNavigate(to.view, { panel: to.panel })
    else if (phoneLayers.count()) phoneLayers.closeTop()
    else {
      for (const el of bodyRef.current.querySelectorAll('.ic-phone-home, .ic-board-pane, .ic-page-scroll')) {
        el.scrollTo({ top: 0, behavior: isReducedMotion() ? 'auto' : 'smooth' })
      }
    }
  }

  // #377 One click starts the update; the settings show how it goes, and ask when tasks are running.
  const handleUpdate = action => {
    if (action === 'reload') {
      reloadAfterUpdate(selfUpdate.status)
      return
    }
    if (action === 'start') void selfUpdate.start()
    void handleNavigate('settings', { tab: 'general', focus: 'settings-updates' })
  }

  const handleReferenceCardToChat = useCallback(card => {
    if (!card?.id) return
    leavePhonePage(() => {
      openChat(activeTopicIdRef.current, { keepProject: true })
      setIncomingCardRef({ card, seq: Date.now() })
    })
  }, [leavePhonePage, openChat])

  const quotaInterval = state?.settings?.quotaAutoRefreshMin
  useEffect(() => createQuotaAutoRefresh({
    intervalMin: quotaInterval,
    lock: autoQuotaLock.current,
    refresh: () => rpc('refresh-all-quotas', {}),
    onSuccess: result => publishQuota(result, true),
    onError: error => setAutoQuotaRefreshError(String(error?.message || error)),
  }), [quotaInterval, publishQuota])

  const handleRefreshQuotas = useCallback(async () => {
    setRefreshingQuotas(true)
    try {
      const res = await rpc('refresh-all-quotas', {})
      publishQuota(res)
      await refreshState()
      notify(translate('app.checkedCredentialsForEngines', { count: res?.probes?.length || 0 }), 'success')
    } catch (err) {
      notify(String(err?.message || err), 'error')
    } finally {
      setRefreshingQuotas(false)
    }
  }, [refreshState, notify, publishQuota])

  // #75: lift a quota pause by hand (clears the agent's quota cooldowns and dispatches the queue at once).
  const handleResumeQuotaPause = useCallback(async agentId => {
    try {
      const res = await rpc('resume-quota-pause', { agentId })
      if (res?.state) applySnapshot(res.state)
      else await refreshState()
      notify(translate('app.quotaPauseLiftedDispatchedCards', { started: res?.started || 0 }), 'success')
    } catch (err) {
      notify(String(err?.message || err), 'error')
    }
  }, [applySnapshot, refreshState, notify])

  const activeChiefAgent = useMemo(() => {
    const list = state?.agents || []
    return list.find(a => a.id === activeTopic?.chiefAgentId)
      || list.find(a => a.id === state?.settings?.chiefAgentId)
      || list.find(a => a.role === 'chief')
      || null
  }, [state?.agents, state?.settings?.chiefAgentId, activeTopic?.chiefAgentId])

  const handleRefreshHarnesses = useCallback(async () => {
    try {
      const res = await rpc('refresh-harnesses', { force: true })
      if (res?.state) applySnapshot(res.state)
      else await refreshState()
      setCatalogRevision(v => v + 1)
      notify(translate('app.refreshedLocalEnginesAndModelsModels', { value: Array.isArray(res?.models) ? res.models.length : 0 }), 'success')
    } catch (err) {
      notify(String(err?.message || err), 'error')
    }
  }, [applySnapshot, refreshState, notify])

  const handlePaletteSelectModel = useCallback(async item => {
    if (!activeTopic?.id || !item) return
    try {
      const payload = item.source === 'catalog'
        ? { topicId: activeTopic.id, source: 'catalog', harness: item.harness, model: item.model, provider: item.provider || '', effort: item.effort || '' }
        : { topicId: activeTopic.id, configId: item.configId }
      const res = await rpc('set-topic-model', payload)
      if (res?.state) applySnapshot(res.state)
      notify(describeModelSwitch(res, item), 'success')
    } catch (err) {
      notify(String(err?.message || err), 'error')
    }
  }, [activeTopic?.id, applySnapshot, notify])

  // #146 Once setup is complete the guide opens only by hand, from 设置 → 通用. Opening or closing it by hand does not
  // write onboardingCompleted; finishing the wizard still saves onboardingCompleted: true and closes it (onCompleted).
  const onboardingCompleted = state?.settings?.onboardingCompleted
  const autoShowOnboarding = Boolean(state && state.settings && onboardingCompleted === false)
  const showGuideCard = (autoShowOnboarding && !member) || manualGuideOpen
  const openOnboardingGuide = useCallback(() => setManualGuideOpen(true), [])

  const activeView = ['workbench', 'agents', 'schedules', 'knowledge', QUOTA_VIEW_ID].includes(view) ? view : 'settings'
  const initialViewRef = useRef(activeView)
  const hasSwitchedViewRef = useRef(false)
  if (activeView !== initialViewRef.current) hasSwitchedViewRef.current = true
  const isEmptyProjects = Boolean(state) && projects.length === 0
  const isEmptyWorkbench = isEmptyProjects && todos.length === 0 && topics.length === 0 && !activeTopic

  if (bootError && !state) {
    return (
      <div className="ic-empty ic-empty-stage" style={{ height: '100dvh' }}>
        <ErrorWiltIllustration size={92} />
        <h2 className="ic-page-title">{translate('app.unavailable')}</h2>
        <p className="ic-dashed-desc">{translate('app.connectionHint')}</p>
        <div className="ic-badge danger">{bootError}</div>
        <div className="ic-empty-actions">
          <button type="button" className="ic-btn primary" onClick={refreshState}>{translate('app.retry')}</button>
        </div>
      </div>
    )
  }

  const phoneTab = phoneTabOf({ view: activeView, panel: phone.panel })
  // #578 With one person here, the workbench says nothing about accounts.
  const several = typeof state?.accountId === 'string'
  const logoutLabel = !auth?.enabled || !auth.authenticated ? ''
    : translate(several ? 'account.switch' : 'app.signOut2', { username: auth.username })
  // Without a number to show, the button says whether that is because nothing waits, or because nobody knows yet.
  const pendingFailed = pendingCardCount === 0 && Boolean(deckError)
  const pendingLabel = pendingCardCount > 0 ? translate('approvalInbox.decisionsNeeded', { count: pendingCardCount })
    : deckError ? translate('approvalInbox.readFailed')
      : deckCardCounts ? translate('approvalInbox.noDecisionsPending') : translate('approvalInbox.reading')
  // #350 One click to the Wish Desk. The number is the desk's own pending count. The 看板 tab carries the same number,
  // so on that page the button says in words what it is for.
  const inboxButton = (
    <div className="ic-inbox-wrap">
      <button
        type="button"
        className={pendingCardCount > 0 || pendingFailed ? `ic-inbox-pill has-items${phoneTab === 'board' ? ' is-labelled' : ''}` : 'ic-btn icon ic-inbox-idle'}
        onClick={() => openDeck('')}
        aria-label={pendingLabel}
        title={translate('approvalInbox.openDeckTitle')}
        data-testid="approval-inbox-btn"
      >
        <OrbitInboxIcon size={pendingCardCount > 0 || pendingFailed ? 14 : 16} strokeWidth={1.7} />
        {(pendingCardCount > 0 || pendingFailed) && (
          <>
            <span className="ic-inbox-pill-text">{translate('approvalInbox.pending')}</span>
            <span className="ic-inbox-pill-count">{pendingFailed ? UNKNOWN_COUNT : countLabel(pendingCardCount)}</span>
          </>
        )}
      </button>
    </div>
  )

  return (
    <div className="ic-shell" data-ic-ready={state ? 'true' : 'booting'}>
      {morePage && sources.map((source, index) => (
        <MorePageLayer key={index} onBack={() => handleNavigate(source.view, { ...source, backTo: index })} />
      ))}
      {/* Top Window Chrome. A phone's topic chat has its own header with a back button instead (WorkbenchView). */}
      {!phoneChat && <header className="ic-topbar">
        <div className="ic-topbar-left">
          {morePage && (
            <button type="button" className="ic-btn icon ghost" onClick={() => phoneLayers.closeTop()}
              aria-label={translate('mobile.back')} title={translate('mobile.back')} data-testid="more-page-back">
              <ChevronLeft size={24} strokeWidth={1.9} />
            </button>
          )}
          {isMobile ? (
            <MobilePageHead
              title={(phoneTab === 'more' ? ALL_NAV.find(n => n.id === activeView) : MOBILE_PRIMARY_TABS[phoneTab]).label}
              context={phoneTab === 'topics' ? translate('mobile.topicCount', { count: topicTotals(state).live })
                : ['agents', QUOTA_VIEW_ID, 'settings', 'schedules'].includes(activeView) ? ''
                : phoneTab === 'board' && boardScope === 'all' ? translate('board.scope.all')
                  : activeProject ? (activeProject.displayName || activeProject.name) : translate('app.projectsWorkspace')}
              sseStatus={sseStatus}
              sseLabel={sseStatusLabel(sseStatus)}
              navOpen={sidebarOpen}
              onToggleNav={() => (sidebarOpen ? closeSidebar() : openDrawer())}
            />
          ) : <>
          <div className="ic-topbar-brand">
            <BrandMark size={28} />
            <span className="ic-brand-name">{WORKBENCH_NAME}</span>
            {/* #57 The version number no longer sits in the top bar (it lives in 设置 → 诊断与额度 → 工作台版本);
                only the live-stream dot stays, its state readable from title / aria-label. */}
            <span
              className="ic-brand-version ic-brand-live"
              role="status"
              title={translate('stream.status', { status: sseStatusLabel(sseStatus) })}
              aria-label={translate('stream.status', { status: sseStatusLabel(sseStatus) })}
              data-sse-status={sseStatus}
              data-testid="topbar-sse-status"
            >
              <span className={`ic-sse-dot ${sseStatus}`} />
              {sseStatus !== 'connected' && <span className="ic-brand-live-text">{sseStatusLabel(sseStatus)}</span>}
            </span>
          </div>

          <div className="ic-topbar-context">
            {view === 'workbench' && activeProject && (
              <ProjectAvatar
                project={activeProject}
                size={22}
                className="ic-topbar-project-avatar"
                testId="topbar-project-avatar"
              />
            )}
            <div className="ic-topbar-title">
              {view === 'workbench'
                ? (activeProject ? (activeProject.displayName || activeProject.name) : translate('app.projectsWorkspace'))
                : view === 'settings'
                  ? translate('settings.breadcrumb', { tab: settingsTabLabel(settingsTab, member) })
                  : (ALL_NAV.find(n => n.id === view)?.label || WORKBENCH_NAME)}
            </div>
            {view === 'workbench' && activeProject?.mode === 'workspace' ? (
              <span className="ic-badge info" title={translate('app.folderWorkspaceWithoutGitWorktreesBranches')} data-testid="topbar-workspace-badge">{translate('project.folderWorkspace')}</span>
            ) : view === 'workbench' && activeProject?.defaultBranch && (
              <span className="ic-badge ic-mono" title={activeProject.defaultBranch}>
                <GitBranch size={12} aria-hidden="true" />
                <span className="ic-badge-ellipsis">{activeProject.defaultBranch}</span>
              </span>
            )}
          </div>
          </>}
        </div>

        <div className="ic-topbar-right">
          {/* A phone shows running work on the team's and the board's cards, not as a number to deal with. */}
          {!isMobile && (
            <RunningTasksPill
              activeBuilds={state?.activeBuilds || []}
              activeReviews={state?.activeReviews || []}
              todos={todos}
              projects={projects}
              align="end"
              triggerTestId="topbar-running-now"
              panelTestId="topbar-running-now-panel"
              onOpenTodo={id => leaveFor('workbench', () => openTodo(id))}
              onOpenBoard={() => handleNavigate('workbench', { panel: 'board' })}
            />
          )}

          {/* A phone keeps the desk in 更多 and shows it here only while something waits. */}
          {(!isMobile || pendingCardCount > 0 || pendingFailed) && inboxButton}

          <button
            type="button"
            className="ic-search-pill"
            onClick={() => setCmdOpen(true)}
            aria-label={translate('app.searchTheCommandPalette')}
            title={translate('app.searchWorkspaceK')}
            data-testid="topbar-search-trigger"
          >
            <OrbitSearchIcon size={14} strokeWidth={1.65} />
            <span className="ic-search-pill-text">{translate('app.searchWorkspace')}</span>
            <span className="ic-kbd ic-search-pill-kbd">⌘K</span>
          </button>

          {/* Phones: shortcuts need a keyboard; language, theme and sign-out are in 更多. */}
          {isMobile ? phoneTab === 'topics' && (
            <button type="button" className="ic-btn icon ic-topbar-new" onClick={handleCreateTopic}
              aria-label={translate('sidebar.newTopic')} title={translate('sidebar.newTopic')} data-testid="mobile-new-topic">
              <OrbitPlusIcon size={17} strokeWidth={2} />
            </button>
          ) : <>
            <button
              type="button"
              className="ic-btn icon ic-topbar-shortcuts"
              onClick={() => setShortcutsOpen(true)}
              aria-label={translate('app.keyboardShortcuts')}
              title={translate('app.keyboardShortcuts2')}
              data-testid="topbar-shortcuts-trigger"
            >
              <Keyboard size={16} strokeWidth={1.6} />
            </button>

            <LanguageSwitch compact />

            {several && (
              <button type="button" className="ic-btn sm ghost ic-topbar-account" title={translate('account.current', { username: auth.username })}
                onClick={() => handleNavigate('settings', { tab: 'security', focus: 'settings-auth' })} data-testid="topbar-account">
                <UserRound size={14} strokeWidth={1.7} aria-hidden="true" />
                <span>{auth.username}</span>
              </button>
            )}
            {logoutLabel && (
              <button
                type="button"
                className="ic-btn icon"
                onClick={onLogout}
                aria-label={several ? logoutLabel : translate('app.signOut')}
                title={logoutLabel}
                data-testid="topbar-logout"
              >
                <LogOut size={16} strokeWidth={1.6} />
              </button>
            )}

            <button
              type="button"
              className="ic-btn icon ic-theme-toggle-btn"
              onClick={e => handleThemeChange(resolvedTheme === 'dark' ? 'light' : 'dark', e)}
              aria-label={translate('app.switchTheme')}
              title={resolvedTheme === 'dark' ? translate('app.useLightTheme') : translate('app.useDarkTheme')}
              data-testid="topbar-theme"
            >
              {resolvedTheme === 'dark' ? <LampSunIcon size={16} strokeWidth={1.65} /> : <LampMoonIcon size={16} strokeWidth={1.65} />}
            </button>
          </>}
        </div>
      </header>}

      {/* Main Workspace Body */}
      <div
        ref={bodyRef}
        className={`ic-body${sidebarWidth != null ? ' has-sidebar-width' : ''}`}
        style={sidebarWidth != null ? { '--sidebar-w': sidebarWidthCss(sidebarWidth) } : undefined}
      >
        {sidebarOpen && (
          <div className="ic-mobile-scrim" onClick={closeSidebar} aria-hidden="true" />
        )}

        {/* #38 Unified sidebar: 252px column / 68px icon rail (desktop), off-canvas drawer (mobile) */}
        <Sidebar
          update={sidebarUpdate(selfUpdate, release)}
          onUpdate={handleUpdate}
          navItems={isMobile ? MOBILE_MORE_PAGES.filter(item => item !== SETTINGS_NAV) : PRIMARY_NAV}
          settingsItem={SETTINGS_NAV}
          view={view}
          projects={projects}
          topics={topics}
          topicScope={topicScope}
          onChangeTopicScope={setTopicScope}
          onAssignTopic={handleAssignTopic}
          onPinTopic={handlePinTopic}
          onArchiveTopic={handleArchiveTopic}
          onNotify={notify}
          showArchived={showArchivedTopics}
          onToggleShowArchived={() => setShowArchivedTopics(!showArchivedTopics)}
          topicPage={state?.page?.topics || null}
          todoCounts={state?.todoCounts || null}
          onLoadMoreTopics={loadMoreTopics}
          todos={todos}
          pendingByTopic={pendingCardsByTopic}
          activeProjectId={activeProjectId}
          activeTopicId={isMobile && !phoneChat ? '' : activeTopic?.id || ''}
          readCursors={topicReadCursors}
          topicReplies={topicReplies}
          onMarkAllTopicsRead={handleMarkAllTopicsRead}
          rail={sidebarRail}
          isMobile={isMobile}
          mobileOpen={sidebarOpen}
          projectsFirst={drawerProjects}
          onToggleRail={sidebar.toggle}
          onCloseMobile={closeSidebar}
          onNavigate={id => handleNavigate(id)}
          onSelectProject={id => {
            openProjectBoard(id)
            setSidebarOpen(false)
          }}
          onSelectTopic={tp => {
            openTopic(tp)
            setSidebarOpen(false)
          }}
          onCreateTopic={handleCreateTopic}
          onOpenCreateTodo={() => setCreateTodoOpen(true)}
          onAddProject={() => setProjectModal({ open: true, project: null })}
          onEditProject={p => setProjectModal({ open: true, project: p })}
          onCreateAgent={member ? undefined : () => handleNavigate('agents', { create: true })}
          onCreateSchedule={() => handleNavigate('schedules', { create: true })}
          onDeleteTopic={handleDeleteTopic}
          onOpenSearch={() => {
            setSidebarOpen(false)
            setCmdOpen(true)
          }}
        />
        {!isMobile && (
          <PaneResizeHandle
            className="ic-sidebar-resize"
            testId="sidebar-resize-handle"
            label={translate('paneResize.sidebarLabel')}
            hint={translate('paneResize.sidebarTitle')}
            {...sidebar.handle}
          />
        )}

        {/* Main Content Canvas */}
        <main className="ic-main">
          <div className="ic-content">
            {!state ? (
              <div className="ic-waking-stage" role="status" aria-live="polite" data-testid="waking-splash">
                <div className="ic-waking-card">
                  <div className="ic-waking-emblem" aria-hidden="true">
                    <span className="ic-waking-glow" />
                    <LoadingSproutIllustration size={78} />
                  </div>
                  <div className="ic-waking-brand" aria-hidden="true">
                    <span className="ic-waking-brand-dot" />
                    <span>{WORKBENCH_NAME}</span>
                    <span className="ic-waking-brand-dot" />
                  </div>
                  <div className="ic-waking-copy">
                    <div className="ic-waking-title">{translate('app.starting')}{WORKBENCH_NAME}…</div>
                    <div className="ic-waking-slogan">{WORKBENCH_SLOGAN}</div>
                  </div>
                  <div className="ic-waking-status">
                    <span className="ic-waking-cadence" aria-hidden="true"><span /><span /><span /></span>
                    <span className="ic-waking-hint">{translate('app.connectingToTheLocalKernelEngines')}</span>
                  </div>
                </div>
              </div>
            ) : (
              <div
                key={activeView}
                className={`ic-view-panel${hasSwitchedViewRef.current ? ' ic-view-panel-anim' : ''}`}
                data-view-panel={activeView}
              >
                {view === 'workbench' ? (
                  <div className="ic-workbench-shell">
                    <QuotaPauseBanner
                      pauses={state?.quotaPauses || []}
                      onResume={handleResumeQuotaPause}
                      onOpenQuota={() => handleNavigate(QUOTA_VIEW_ID, isMobile ? { focus: 'quota-gate-card' } : {})}
                    />
                    {/* The topic list keeps its first screen for topics; a phone has a tab for quotas. */}
                    {!(isMobile && phoneTab === 'topics' && !phoneChat) && !(member && !state?.quotaProviders?.length) && <QuotaStrip
                      providers={state?.quotaProviders || []}
                      refreshing={refreshingQuotas}
                      onOpenQuota={() => handleNavigate(QUOTA_VIEW_ID)}
                      onRefreshAll={handleRefreshQuotas}
                    />}
                    {isEmptyWorkbench ? (
                      <div className="ic-canvas-empty">
                        <div className="ic-canvas-empty-inner">
                          <BrandHeroIllustration size={172} />
                          <h2 className="ic-canvas-empty-title">{WORKBENCH_SLOGAN}</h2>
                          <p className="ic-canvas-empty-desc">
                            {translate('app.tellTheLeadWhatYouWant')}
                          </p>
                          <div className="ic-row" style={{ justifyContent: 'center' }}>
                            <button
                              type="button"
                              className="ic-btn primary"
                              onClick={handleCreateTopic}
                            >
                              <OrbitTopicIcon size={15} strokeWidth={1.7} />
                              {translate('app.newLeadTopic')}
                            </button>
                            <button
                              type="button"
                              className="ic-btn"
                              onClick={() => setProjectModal({ open: true, project: null })}
                              data-testid="empty-add-project"
                            >
                              <FolderPlus size={15} strokeWidth={1.6} />
                              {translate('project.create')}
                            </button>
                            <button
                              type="button"
                              className="ic-btn"
                              onClick={() => handleNavigate('agents')}
                            >
                              <OrbitAgentsIcon size={15} strokeWidth={1.65} />
                              {translate('app.viewAgentTeam')}
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <WorkbenchView
                        state={state}
                        activeProject={activeProject}
                        boardProjectId={boardProjectId}
                        onChangeBoardScope={setBoardScope}
                        activeTopic={activeTopic}
                        catalogRevision={catalogRevision}
                        incomingCardRef={incomingCardRef}
                        onConsumeIncomingCard={() => setIncomingCardRef(null)}
                        boardRevealRequest={boardRevealSeq}
                        onConsumeBoardReveal={consumeBoardReveal}
                        onSelectTodo={openTodo}
                        onSelectTopic={handleJumpToTopic}
                        onOpenCreateTodo={openCreateTodo}
                        onCreateTopic={handleCreateTopic}
                        onStateUpdated={applySnapshot}
                        onRefreshState={refreshState}
                        onLoadMoreTodos={loadMoreTodos}
                        notify={notify}
                        onAssignTopic={handleAssignTopic}
                        deckCards={deckCards}
                        onOpenDeck={openDeck}
                        phonePanel={phoneChat ? 'chat' : phone.panel}
                        phoneHome={isMobile && (
                          <MobileHome
                            projects={projects}
                            topics={topics}
                            todos={todos}
                            activeBuilds={state?.activeBuilds || []}
                            activeReviews={state?.activeReviews || []}
                            topicPage={state?.page?.topics || null}
                            todoCounts={state?.todoCounts || null}
                            pendingByTopic={pendingCardsByTopic}
                            unreadTopics={phoneUnreadTopics}
                            onMarkAllTopicsRead={handleMarkAllTopicsRead}
                            shown={phoneTab === 'topics' && !phoneChat}
                            memory={topicListRef.current}
                            onSelectTopic={openTopic}
                            onSelectTodo={openTodo}
                            onOpenBoard={() => handleNavigate('workbench', { panel: 'board' })}
                            onLoadMoreTopics={loadMoreTopics}
                          />
                        )}
                        streamStatus={sseStatus}
                        streamLabel={sseStatusLabel(sseStatus)}
                        phoneBack={isMobile && (
                          <button type="button" className="ic-btn icon ghost ic-chat-back" onClick={closePhoneChat}
                            aria-label={translate('mobile.back')} title={translate('mobile.back')} data-testid="chat-back">
                            <ChevronLeft size={24} strokeWidth={1.9} />
                          </button>
                        )}
                        phoneActions={isMobile && (
                          <>
                            {(pendingCardCount > 0 || pendingFailed) && inboxButton}
                            <button type="button" className="ic-btn icon ghost ic-mobile-menu-btn"
                              onClick={() => (sidebarOpen ? closeSidebar() : openDrawer())} aria-expanded={sidebarOpen}
                              aria-label={sidebarOpen ? translate('app.closeNavigation') : translate('app.openNavigation')}>
                              <Menu size={18} strokeWidth={1.7} />
                            </button>
                          </>
                        )}
                      />
                    )}
                  </div>
                ) : view === 'agents' ? (
                  <AgentsView createRequested={createTarget === 'agents'} onCreateHandled={consumeCreate}
                    state={state} readOnly={member} several={several && !member} phone={isMobile} catalogRevision={catalogRevision} onStateUpdated={applySnapshot}
                    selectedId={selectedAgentId} setSelectedId={setSelectedAgentId} onDirtyChange={handleViewDirtyChange}
                    onConfirmLeave={confirmLeave} notify={notify} />
                ) : view === 'schedules' ? (
                  <SchedulesView phone={isMobile} state={state} notify={notify}
                    createRequested={createTarget === 'schedules'} onCreateHandled={consumeCreate} />
                ) : view === 'knowledge' ? (
                  <DocsMemoriesView phone={isMobile} state={state} activeProject={activeProject} tidyScope={tidyScope} initialTab={knowledgeTab} initialFocus={knowledgeFocus}
                    onChangeTab={isMobile ? setKnowledgeTab : undefined} artifactRevision={artifactRevision} notify={notify} onStateUpdated={applySnapshot} />
                ) : view === QUOTA_VIEW_ID ? (
                  <QuotaView state={state} readOnly={member} phone={isMobile} focus={settingsFocus} onStateUpdated={applySnapshot} notify={notify}
                    autoRefreshError={autoQuotaRefreshError} onQuotaResult={publishQuota} onResumePause={handleResumeQuotaPause} />
                ) : (
                  <SettingsView
                    state={state}
                    activeProject={activeProject}
                    tidyScope={tidyScope}
                    onOpenMemories={target => handleNavigate('knowledge', { tab: 'memories', proposals: target === 'proposals', fromMore: isMobile })}
                    phone={isMobile}
                    updates={updates}
                    selfUpdate={selfUpdate}
                    focus={settingsFocus}
                    themePref={themePref}
                    sidebarMotion={sidebar.settings}
                    activeTab={settingsTab}
                    onChangeTab={setSettingsTab}
                    onConfirmSectionChange={confirmSectionChange}
                    onChangeTheme={handleThemeChange}
                    palette={palette}
                    onChangePalette={handlePaletteChange}
                    uiScale={uiScale}
                    onChangeUiScale={handleUiScaleChange}
                    onStateUpdated={applySnapshot}
                    onAddProject={() => setProjectModal({ open: true, project: null })}
                    onEditProject={p => setProjectModal({ open: true, project: p })}
                    onNavigate={handleNavigate}
                    onOpenTopic={handleJumpToTopic}
                    onOpenOnboarding={openOnboardingGuide}
                    notify={notify}
                    auth={auth}
                    onAuthChanged={onAuthChanged}
                    onDirtyChange={handleViewDirtyChange}
                  />
                )}
              </div>
            )}

            {/* Floating Right Onboarding / Quickstart Card */}
            {state && (
              <OnboardingModal
                open={showGuideCard}
                state={state}
                isAutoOnboarding={autoShowOnboarding}
                onDismiss={() => setManualGuideOpen(false)}
                onCompleted={nextState => {
                  setManualGuideOpen(false)
                  if (nextState) applySnapshot(nextState)
                  else refreshState()
                }}
                notify={notify}
              />
            )}
          </div>
        </main>
      </div>

      {/* In the flow under every page, the chat included: no page is a dead end, and nothing can lie under the bar. */}
      {isMobile && (
        <MobileTabBar
          items={PHONE_TABS.map(id => ({ id, ...MOBILE_PRIMARY_TABS[id] }))}
          current={phoneTab}
          sheetOpen={moreOpen}
          onSelect={handlePhoneTab}
          badges={{
            // New replies are read on 话题, decisions are made from 看板 (its page head opens the Wish Desk).
            topics: { count: phoneUnreadTopics.size, tone: 'accent', title: translate('mobile.badgeUnread', { count: phoneUnreadTopics.size }) },
            board: { count: pendingCardCount, tone: 'warn', title: translate('approvalInbox.decisionsNeeded', { count: pendingCardCount }) },
          }}
        />
      )}
      {isMobile && (
        <MobileMoreSheet
          open={moreOpen}
          onClose={() => setMoreOpen(false)}
          pages={MOBILE_MORE_PAGES}
          view={activeView}
          pendingCount={pendingCardCount}
          onNavigate={id => handleNavigate(id, { fromMore: true })}
          onOpenProjects={() => openDrawer(true)}
          onOpenDeck={() => openDeck('')}
          onOpenSearch={() => setCmdOpen(true)}
          onCreateTopic={handleCreateTopic}
          onCreateTodo={openCreateTodo}
          dark={resolvedTheme === 'dark'}
          onToggleTheme={e => handleThemeChange(resolvedTheme === 'dark' ? 'light' : 'dark', e)}
          logoutLabel={logoutLabel}
          onLogout={onLogout}
        />
      )}

      {/* Modals & Drawers */}
      <ProjectModal
        open={projectModal.open}
        project={projectModal.project}
        agents={state?.agents || []}
        defaultCloneRoot={state?.settings?.defaultCloneRoot || ''}
        onSaved={res => {
          if (res?.state) applySnapshot(res.state)
          else refreshState()
          if (res?.project?.id) {
            projectSettledRef.current = true
            setActiveProjectId(res.project.id)
          }
        }}
        onClose={() => setProjectModal({ open: false, project: null })}
        notify={notify}
      />

      <CreateTodoModal
        phone={isMobile}
        open={createTodoOpen}
        projects={projects}
        agents={state?.agents || []}
        defaultProjectId={activeProjectId}
        defaultTopicId={activeTopic?.id || ''}
        onCreated={res => {
          if (res?.state) applySnapshot(res.state)
          else refreshState()
        }}
        onClose={() => setCreateTodoOpen(false)}
        notify={notify}
      />

      <TodoDetailDrawer
        todoId={selectedTodoId}
        todos={todos}
        onSelectTodo={setSelectedTodoId}
        snapshot={selectedCard}
        missingFromSnapshot={completeList && !selectedCard}
        onRemoved={closeRemovedTodo}
        agents={state?.agents || []}
        modelWindows={state?.modelWindows || {}}
        contextWarnPercent={state?.settings?.contextWarnPercent ?? 80}
        onReferenceCard={handleReferenceCardToChat}
        onClose={() => setSelectedTodoId('')}
        deckCards={deckCards}
        onOpenDeck={openDeck}
        onStateUpdated={applySnapshot}
        onRefreshState={refreshState}
        notify={notify}
        phone={isMobile}
      />

      <CommandPalette
        member={member}
        phone={isMobile}
        open={cmdOpen}
        projectId={activeProjectId}
        projects={projects}
        topics={topics}
        activeTopic={activeTopic}
        chiefAgent={activeChiefAgent}
        harnesses={state?.harnesses || []}
        resolvedTheme={resolvedTheme}
        palette={palette}
        uiScale={uiScale}
        onClose={() => setCmdOpen(false)}
        onSelectTodo={openTodo}
        onSelectTopic={openChat}
        onSelectProject={openProjectBoard}
        onCreateTopic={handleCreateTopic}
        onOpenDeck={() => openDeck('', { keepDrawer: true })}
        onOpenCreateTodo={() => setCreateTodoOpen(true)}
        onAddProject={() => setProjectModal({ open: true, project: null })}
        onSelectModel={handlePaletteSelectModel}
        onToggleTheme={() => handleThemeChange(resolvedTheme === 'dark' ? 'light' : 'dark')}
        onChangePalette={(id, label) => {
          handlePaletteChange(id)
          if (label) notify(translate('app.switchedPaletteTo', { label }), 'success')
        }}
        onChangeUiScale={handleUiScaleChange}
        onRefreshHarnesses={handleRefreshHarnesses}
        onNavigate={handleNavigate}
      />

      <CardDeckStage
        phone={isMobile}
        open={deckOpen}
        overDrawer={Boolean(selectedTodoId)}
        initialCardId={deckFocusCardId}
        focusRequest={deckFocusRequest}
        cards={deckCards}
        counts={deckCardCounts}
        cardsError={deckError}
        state={state}
        onCardsRefresh={refreshDeckCards}
        onStateUpdated={applySnapshot}
        onSelectTodo={openTodo}
        onSelectTopic={handleJumpToTopic}
        onClose={() => {
          setDeckOpen(false)
          setDeckFocusCardId('')
        }}
        notify={notify}
      />

      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      <AchievementCelebration event={achievementEvent} onClose={handleCloseAchievement} />

      <WelcomeTransition ready={Boolean(state)} suppressed={autoShowOnboarding} brandName={WORKBENCH_NAME} />

      {confirmDialog}

      <ToastStack toasts={toasts} phone={isMobile} deskOpen={deckOpen} onDismiss={dismissToast} onDrop={dropToast} onOpen={openNotificationTarget} />
    </div>
  )
}

// A snapshot confirms only the switch. The update endpoint also supplies release details.
function mergeUpdateStatus(prev, next) {
  if (prev?.settingsUpdatedAt > next.settingsUpdatedAt) {
    // A delayed manual result may still have changed the disk cache. Read the current copy.
    return next.ok ? { ...prev, readFailures: (prev.readFailures || 0) + 1 } : prev
  }
  if (next.ok) return next
  if (prev?.settingsUpdatedAt === next.settingsUpdatedAt) return prev
  // A newer snapshot can overtake both off/on events and hide a release change.
  if (prev?.enabled === next.enabled) return { ...prev, settingsUpdatedAt: next.settingsUpdatedAt, needsRead: true }
  return { ...next, needsRead: true }
}

function useUpdateCheck() {
  const [status, setStatus] = useState(null)
  const [checking, setChecking] = useState(false)
  const request = useRef(null)
  const revision = useRef(0)
  const apply = useCallback(next => {
    if (next.settingsUpdatedAt > revision.current) revision.current = next.settingsUpdatedAt
    setStatus(prev => mergeUpdateStatus(prev, next))
  }, [])
  const confirmSettings = useCallback(settings => {
    if (typeof settings?.updateCheckEnabled !== 'boolean') return
    apply({ enabled: settings.updateCheckEnabled, settingsUpdatedAt: settings.updatedAt })
  }, [apply])
  const load = useCallback(async ({ force = false, afterSave = false } = {}) => {
    // Focus reads must not interrupt a manual refresh. A completed setting save supersedes both.
    if (!force && !afterSave && request.current?.force) {
      request.current.readAgain = true
      return
    }
    request.current?.controller.abort()
    const controller = new AbortController()
    request.current = { controller, force }
    setChecking(force)
    const atStart = revision.current
    try {
      const result = await fetchUpdateCheck(force, controller.signal)
      // Older kernels omit the header. Never let such a reply supersede a later confirmation.
      if (!controller.signal.aborted) apply({ ...result, settingsUpdatedAt: result.settingsUpdatedAt ?? atStart })
    } catch {
      if (!controller.signal.aborted) setStatus(prev => ({
        ...prev, lastError: true, updateAvailable: false, readFailures: (prev?.readFailures || 0) + 1,
      }))
    } finally {
      if (request.current?.controller === controller) {
        const { readAgain } = request.current
        request.current = null
        setChecking(false)
        if (readAgain) load()
      }
    }
  }, [apply])

  useEffect(() => {
    const read = () => load()
    const onVisibility = () => { if (document.visibilityState === 'visible') read() }
    read()
    window.addEventListener('focus', read)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', read)
      document.removeEventListener('visibilitychange', onVisibility)
      request.current?.controller.abort()
      request.current = null
    }
  }, [load])

  useEffect(() => {
    if (!status) return
    // Local GET retries are safe even when external checks are disabled.
    let delay
    if (status.readFailures) delay = Math.min(30_000, 1000 * 2 ** status.readFailures)
    else if (status.needsRead) delay = 180
    else if (status.enabled) {
      const age = Date.now() - status.checkedAt
      const due = status.checkedAt != null && age >= 0 ? 24 * 60 * 60_000 - age : 0
      delay = Math.max(16_000, due + 6000)
    } else return
    const timer = setTimeout(() => load(), delay)
    return () => clearTimeout(timer)
  }, [status, load])
  return {
    status, enabled: status?.enabled, checking, confirmSettings, load,
    refresh: () => load({ force: true }),
    sync: () => load({ afterSave: true }),
  }
}
