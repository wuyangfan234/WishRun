// #367 Which subsystem a change belongs to, for scripts/test-affected.mjs.
//
// Almost every kernel test starts the whole kernel, and almost every render test loads the whole page. Seen as an
// import graph, a change to any module behind orchestrator.mjs or App.jsx therefore reaches every one of them. The
// files where these paths meet are the HUBS below: the selector does not walk through them. A test behind a hub is
// chosen when it declares an area (`@area` on its first line, see scripts/test-tiers.mjs) that the change touches.
//
// A change gets its areas from its path (FILE_AREAS). Hubs hold code of every area, so there each changed line counts
// by the function, tool, style class or text key it belongs to. A file that has no area here touches all of them, and so
// does a hub change most of whose lines cannot be placed: a gap in these tables makes the selection larger.
import { posix } from 'node:path'

export const AREAS = Object.freeze([
  'engine', 'runtime', 'topics', 'todos', 'merge', 'cards', 'knowledge', 'schedules', 'quota', 'notify',
  'board', 'projects', 'files', 'server', 'ops', 'settings', 'shell',
])

export const HUBS = new Set([
  'main.mjs', 'src/server.mjs', 'src/session-runtime.mjs',
  'src/core/index.mjs', 'src/core/orchestrator.mjs', 'src/core/db.mjs', 'src/core/mcp-tools.mjs', 'src/core/prompts.mjs',
  'src/shared/errors.mjs',
  'frontend/build.mjs', 'frontend/src/main.jsx', 'frontend/src/App.jsx', 'frontend/src/lib/api.js',
  'frontend/src/lib/i18n/index.js', 'frontend/src/lib/i18n/zh.js', 'frontend/src/lib/i18n/en.js', 'frontend/src/lib/i18n/kernel.js',
  'frontend/src/styles/app.css', 'frontend/src/styles/tokens.css',
])

// Tests that check a hub as a contract. They run on every change of it, whatever area the change belongs to.
export const HUB_CONTRACTS = Object.freeze({
  'src/core/orchestrator.mjs': ['test/core-orchestrator-mcp.test.mjs', 'test/k301-orchestrator-views.test.mjs', 'test/errors-registry.test.mjs'],
  'src/core/db.mjs': ['test/core-state-db-budget.test.mjs', 'test/k357-database-startup.test.mjs', 'test/errors-registry.test.mjs'],
  'src/core/mcp-tools.mjs': ['test/core-orchestrator-mcp.test.mjs', 'test/k347-tools-listed.test.mjs', 'test/errors-registry.test.mjs'],
  'src/core/prompts.mjs': ['test/worker-prompts.test.mjs', 'test/chief-prompt-dispatch.test.mjs'],
  'src/core/index.mjs': ['test/core-orchestrator-mcp.test.mjs', 'test/kernel.test.mjs'],
  'src/session-runtime.mjs': ['test/runtime.test.mjs', 'test/contracts/run.test.mjs', 'test/contracts/stop.test.mjs'],
  'src/server.mjs': ['test/http-web.test.mjs', 'test/server-frontend.test.mjs', 'test/k72-auth.test.mjs'],
  'main.mjs': ['test/init-lock-state.test.mjs', 'test/http-web.test.mjs'],
  'src/shared/errors.mjs': ['test/errors-registry.test.mjs'],
  'frontend/src/lib/i18n/zh.js': ['test/k36-i18n.test.mjs', 'test/k365-i18n-audit.test.mjs'],
  'frontend/src/lib/i18n/en.js': ['test/k36-i18n.test.mjs', 'test/k365-i18n-audit.test.mjs'],
  'frontend/src/lib/i18n/kernel.js': ['test/k36-i18n.test.mjs', 'test/k365-i18n-audit.test.mjs'],
  'frontend/src/lib/i18n/index.js': ['test/k36-i18n.test.mjs'],
  'frontend/src/styles/app.css': ['test/k42-polish.test.mjs', 'test/k82-brand-ink-polarity.test.mjs'],
  'frontend/src/styles/tokens.css': ['test/k49-palettes.test.mjs', 'test/k82-brand-ink-polarity.test.mjs', 'test/k83-fresh-palettes.test.mjs'],
})

// Path → areas. Every rule that matches adds its areas.
const core = names => new RegExp(`^src/core/(?:${names})\\.mjs$`)
const shared = names => new RegExp(`^src/shared/(?:${names})\\.mjs$`)
const view = names => new RegExp(`^frontend/src/components/(?:${names})\\.jsx?$`)
const lib = names => new RegExp(`^frontend/src/lib/(?:${names})\\.js$`)
export const FILE_AREAS = Object.freeze([
  ['engine', /^(?:src\/(?:harness|adapters|acp)|harnesses)\//],
  ['engine', shared('reasoning-effort')],
  ['engine', view('EngineLogo|HarnessMatrix|ModelCombobox|ModelPicker|ModelProviderSelect|AgentsView')],
  ['engine', lib('engine-logos|harness-matrix|model-picker|model-providers')],
  ['runtime', core('run-log-store|run-log-tap|runtime-events|idle-sessions')],
  ['runtime', shared('run-log|conversation-budget|runtime-faults')],
  ['runtime', /^frontend\/src\/components\/RunLogPanel\.jsx$/],
  ['topics', core('topic-queue|title-generator')],
  ['topics', shared('topic-code|reply-length|visual-block|context-window')],
  ['topics', view('ChatStream|WorkbenchView|RichContent|VisualBlock|MessageAttachments|OlderMessagesLoader|useTopicHistory|useTopicStream|useLocalSends|Sidebar|MaintenanceStopNotice')],
  ['topics', lib('chat-[\\w]+|composer-draft|local-sends|context-ring|markdown|markdown-export|topic-[\\w]+|visual-chart|workbench-[\\w]+|ime|sidebar|stop-reasons|state-sync')],
  ['todos', core('build-settlement|context-overflow|review-settlement|startup-recovery|state-machine|text-deliverable|diff-budget|entry-loops|outbox-helpers')],
  ['todos', view('TodoDetailDrawer|CreateTodoModal|DiffLines')],
  ['todos', lib('diff-view|drawer-dependencies|review-routing|todo-delete')],
  ['merge', core('two-stage-gate|merge-queue|merge-train|merge-settlement|changelog-merge|gate-runner|git-engine')],
  ['cards', core('cards|card-views|card-writers')],
  ['cards', view('CardDeck\\w+|DecisionNotice|DocRefCard|TodoDetailDrawer')],
  ['cards', lib('card-deck|card-motion|doc-ref')],
  ['knowledge', core('memory-[\\w]+|knowledge-[\\w]+|document-index|injection-diagnostics|skill-[\\w]+')],
  ['knowledge', shared('memory-budget')],
  ['knowledge', view('DocsMemoriesView|KbPager|MemorySettings|DocRefCard')],
  ['knowledge', lib('kb-governance|knowledge-view')],
  ['schedules', core('schedule-[\\w]+')],
  ['schedules', view('SchedulesView')],
  ['schedules', lib('schedule-[\\w]+|board-scheduled')],
  ['quota', core('quota-engine|failover')],
  ['quota', shared('usage-accounting|failure-classifier')],
  ['quota', view('Quota\\w+|TokenUsageDashboard')],
  ['quota', lib('quota-[\\w]+|usage-labels')],
  ['notify', core('webhook-notify')],
  ['notify', view('NotificationSettings')],
  ['notify', lib('notifications')],
  ['board', core('state-views|system-views')],
  ['board', shared('state-delta')],
  ['board', /^frontend\/src\/components\/(?:KanbanBoard\.jsx$|BoardSummary\/)/],
  ['board', lib('board-[\\w-]+|state-[\\w]+|achievements|fireworks|confetti')],
  ['board', view('AchievementCelebration')],
  ['projects', core('project-setup|github-cli')],
  ['projects', /^src\/project-avatars\.mjs$/],
  ['projects', view('Project\\w+|OnboardingModal|DirectoryPickerModal|RepoBrowser|WelcomeTransition')],
  ['projects', lib('project-[\\w]+|onboarding|welcome-gate')],
  ['files', /^src\/(?:local-files|attachments|artifact-routes)\.mjs$/],
  ['files', core('artifacts|artifact-store')],
  ['files', shared('local-file-kinds|attachment-types|preview-token|zip')],
  ['files', view('FilePreviewDrawer|MessageAttachments|RepoBrowser|Artifact\\w+')],
  ['files', lib('attachments')],
  ['server', /^src\/(?:http|auth|auth-cli|mcp-bridge|events)\.mjs$/],
  ['server', view('LoginView')],
  ['server', lib('auth-settings')],
  ['ops', /^src\/(?:doctor|init|lock|config|release-meta|cli\/exit)\.mjs$/],
  ['ops', core('backup|backup-[\\w]+|database-[\\w]+|hygiene|log-retention|update-check|restore-marker|credential-paths')],
  ['ops', shared('temp-registry|safe-remove|logger|demo-seed|redact')],
  ['ops', view('DiagnosticsView')],
  ['ops', lib('diagnostics-view|storage-view')],
  ['settings', view('SettingsView|MemorySettings|NotificationSettings|LanguageSwitch|AgentsView')],
  ['settings', lib('settings-view|auth-settings')],
  ['shell', view('CommandPalette|ShortcutsDialog|Sidebar|PaneResizeHandle|BrandIllustrations|AgentAvatar|LanguageSwitch|LoginView|WelcomeTransition')],
  ['shell', lib('command-palette|shortcuts|theme|theme-transition|pane-resize|motion|expand-motion|brand|agent-avatar')],
  ['shell', /^frontend\/src\/(?:App|main)\.jsx$/],
])

/** Areas of a file by its path, each with the full weight, or null when the table does not know it. */
export function fileAreas(file) {
  const found = new Map(FILE_AREAS.filter(([, path]) => path.test(file)).map(([area]) => [area, 1]))
  return found.size ? found : null
}

// Names in a hub (functions, MCP tools, columns, text keys) → areas, tried on the words of the name.
export const NAME_AREAS = Object.freeze([
  ['engine', /harness|adapter|engine|model|effort|manifest|hermes|dsh|install|catalog|acp|agent(?!s?Id)/i],
  ['runtime', /session|liveActivity|heartbeat|stall|watchdog|runLog|\brun_?log|pump|appendMessage|settlementMeta|transcript|prepar|dispatchId|toolCall|\brun\b|onUpdate|stopTarget|stopStatus|stopIntent/i],
  ['topics', /topic|chat|followUp|compact|lastTurn|carryPack|title|executor|reply|locator|brief|visualBlock|soul|wakeManaging|chiefInstructions|instructionsKey|rulesUpdate/i],
  ['todos', /todo|build|review|slot|phase|resume|journal|wake|outbox|settle|deliverable|depend|worker|workTree|queueItem|cancel|critique|diff|instruct|progress/i],
  ['merge', /merge|gate|candidate|landsBranch|repoKey|drift|redline|deploy|worktreeDeps|testCommand/i],
  ['cards', /card|decision|askUser|ask_user|\bask|answer|question|confirmPlan|confirm_plan|approv|declin/i],
  ['knowledge', /memor|document|artifact|recall|fts|knowledge|skill|tidy|convention|searchScopes|kb\b/i],
  ['schedules', /schedule|cron/i],
  ['quota', /quota|cooldown|usage|failover|failure|probe|windows/i],
  ['notify', /notif|webhook|push/i],
  ['board', /snapshot|views?\b|counts?\b|board|lane|page\b|state(?:Delta|Views?|Frame)|workbenchFrame|broadcast/i],
  ['projects', /project|github|onboarding|avatar|adhoc|charter|ownedProjects/i],
  ['files', /attachment|materialize|localFile|local_file|upload|preview|localDirectory|quickRoots|fileKind/i],
  ['server', /rpc|http|auth|allowedHost|sse|stream|sendJson|sendFile|readBody|mcpServersFor|mcp_?bridge/i],
  ['ops', /hygiene|backup|retention|cleanup|maintenance|migrat|schema|storage|trim|updateCheck|diagnos|doctor|database|openKernel|openCore|shutdown|archive|lock/i],
  ['settings', /settings?|configure|language|locale/i],
  ['shell', /palette|theme|sidebar|topbar|shortcut|motion|resize|brand|mobile|login|nav\b/i],
])

const nameAreas = text => {
  const words = String(text).replace(/([a-z0-9])([A-Z])/g, '$1$2 ').replace(/\s+/g, ' ')
  return new Set(NAME_AREAS.filter(([, name]) => name.test(text) || name.test(words)).map(([area]) => area))
}

const DECLARATION = [
  /^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/,
  /^(\s*)(?:export\s+)?(?:const|let|class)\s+([\w$]+)\s*(?:=|extends|\{|$)/,
  /^(\s*)name:\s*'([\w$]+)'/, // an MCP tool: its name is the first line of its object
  /^(\s*)(?:async\s+)?([\w$]+)\s*(?:\([^)]*\)\s*\{|:\s*(?:async\s+)?(?:function|\())/, // a method or a function-valued property
]
const NOT_A_NAME = /^(?:if|for|while|switch|catch|return|function|do|else|try)$/

/** Names of the declarations around a line, innermost first. Reads indentation, not syntax. */
function enclosingNames(lines, index) {
  const names = []
  let limit = Infinity
  for (let i = index; i >= 0 && limit > 0; i--) {
    const line = lines[i]
    if (!line?.trim()) continue
    const indent = line.length - line.trimStart().length
    if (indent > limit || (i !== index && indent === limit && !/^\s*name:/.test(line))) continue
    const found = DECLARATION.map(rule => rule.exec(line)).find(match => match && !NOT_A_NAME.test(match[2]))
    if (found) names.push(found[2])
    if (indent < limit) limit = indent
  }
  return names
}

// Comments, blank lines, and lines that only open or close something.
const NOTHING_SAID = /^\s*(?:\/\/|\/\*|\*(?:\s|\/|$)|$)|^\s*(?:(?:\} )?(?:try|else|finally) \{|[\])}]+[;,]?|const \{|import \{|@(?:media|container|supports)\b.*)\s*$/
const PATH_IN_TEXT = /(?:from\s+|import\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]|['"`]((?:src|frontend|harnesses)\/[\w./-]+)/g

const DISPATCHERS = /^(?:dispatchRpc|initSchema|openCoreDb|createOrchestrator|createCoreEngine|createSessionRuntime|createStandaloneServer|registerNativeMcpTools)$/

function codeAreas(file, lines, index) {
  const line = lines[index] ?? ''
  const paths = [...line.matchAll(PATH_IN_TEXT)].flatMap(([, relative, absolute]) =>
    [...(fileAreas(relative ? posix.join(posix.dirname(file), relative) : absolute) || new Map()).keys()])
  if (paths.length) return new Set(paths)
  const names = enclosingNames(lines, index)
  // Inside a function that only hands out work the line itself says whose it is.
  for (const text of DISPATCHERS.test(names[0]) ? [line, ...names] : [...names, line]) {
    const areas = nameAreas(text)
    if (areas.size) return areas
  }
  return null
}

// Too common to say which function is meant.
const VAGUE_NAME = /^(?:.{1,5}|options?|result|finish|cleanup|dispose|handle|render|update|remove|create|connect|resolve|release|collect)$/

const functionAt = (lines, index) => {
  const name = enclosingNames(lines, index).find(name => !DISPATCHERS.test(name))
  return name && !VAGUE_NAME.test(name) ? name : ''
}

/** Functions the changed lines are in. `changed` lists { lines, index }. */
export function changedNames(changed) {
  return new Set(changed.filter(({ lines, index }) => !NOTHING_SAID.test(lines[index] ?? '')).map(({ lines, index }) => functionAt(lines, index)).filter(Boolean))
}

/** Functions in `sources` (texts) that use one of these names. */
export function callersOf(names, sources) {
  const callers = new Set()
  if (!names.size) return callers
  const use = wordOf(names)
  for (const source of sources) {
    if (!use.test(source)) continue
    const lines = source.split('\n')
    lines.forEach((line, i) => { if (use.test(line) && !NOTHING_SAID.test(line)) callers.add(functionAt(lines, i)) })
  }
  callers.delete('')
  for (const name of names) callers.delete(name)
  return callers
}

/** Matches any of the names as a whole word. */
export const wordOf = names => new RegExp(`(?<![\\w$])(?:${[...names].map(name => name.replaceAll('$', '\\$')).join('|')})(?![\\w$])`)

/** Areas of functions by their names. */
export const namesAreas = names => new Set([...names].flatMap(name => [...nameAreas(name)]))

// Classes of the rule a stylesheet line belongs to, with the ones on the line itself.
function styleTokens(lines, index) {
  const classes = text => Array.from(text.matchAll(/\.(-?[A-Za-z_][\w-]*)/g), match => match[1])
  const own = classes(lines[index] ?? '')
  if (own.length) return own
  for (let i = index; i >= 0; i--) {
    if (i !== index && /\}\s*$/.test(lines[i]) && !lines[i].includes('{')) break
    if (!lines[i].includes('{') || /^\s*@/.test(lines[i])) continue
    const selector = [lines[i]]
    for (let j = i - 1; j >= 0 && /,\s*$/.test(lines[j]); j--) selector.push(lines[j])
    return classes(selector.join(' '))
  }
  return []
}

// In a large change an area with fewer lines than this share is a passing mention, not what the change is about.
const MIN_LINE_SHARE = 0.05
const TEXT_KEY = /^\s*['"]([\w.-]+)['"]\s*:/

/**
 * Areas of the changed lines of one hub file with the share of lines in each, or null for all of them. `changed` lists { lines, index } for both sides
 * of the diff; `usersOf(token)` gives the frontend files that contain a style class or text key.
 */
export function hubAreas(file, changed, usersOf) {
  const css = file.endsWith('.css')
  const texts = /\/i18n\/(?:zh|en)\.js$/.test(file)
  const placed = new Map()
  let lines = 0
  let unplaced = 0
  for (const { lines: all, index } of changed) {
    const line = all[index] ?? ''
    if (NOTHING_SAID.test(line)) continue
    lines += 1
    let areas
    if (css || texts) {
      const tokens = css ? styleTokens(all, index) : [TEXT_KEY.exec(line)?.[1]].filter(Boolean)
      areas = new Set(tokens.flatMap(token => usersOf(token)).flatMap(user => [...(fileAreas(user) || new Map()).keys()]))
      // Built from pieces at run time, or gone together with the code that used it.
      if (!areas.size) areas = new Set(tokens.flatMap(token => [...nameAreas(token)]))
    } else areas = codeAreas(file, all, index)
    if (!areas?.size) unplaced += 1
    for (const area of areas || []) placed.set(area, (placed.get(area) || 0) + 1)
  }
  // A line that names nothing belongs with the ones around it, as long as those are the majority.
  if (unplaced * 2 > lines) return null
  return new Map([...placed].filter(([, count]) => count >= lines * MIN_LINE_SHARE).map(([area, count]) => [area, count / lines]))
}
