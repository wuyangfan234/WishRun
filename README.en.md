# WishRun

English | [简体中文](README.md)

**Wish it. Run it.**<br>
<sub>念起，即行。</sub>

WishRun sets up **a one-person AI engineering team** on your machine: several Agents break down requirements, split the coding, run the tests and review each other independently, while you sign off on delivery. From idea to project, one WishRun does it.

`No third-party backend dependencies`　`Harness-agnostic`　`Isolated worktrees in repo mode`　`Cross-engine independent review`

> The detailed documentation under `docs/` is currently written mainly in Chinese. The links below point to those documents.

![Light-mode workbench: starred Star Atlas topics on the left, six task cards spread across four lanes on the right](docs/assets/readme/board-light.png)

<sub>Demo data is fictional. Discuss requirements with the Lead on the left and track tasks from To do to Done on the right.</sub>

[Quick start](#quick-start) · [Feature overview](#feature-overview) · [Task acceptance](#task-acceptance) · [Brand and visuals](#brand-and-visuals) · [Documentation index](#documentation-index)

## What it is / what it isn't

WishRun is a **multi-Agent autonomous coding workbench that runs on your own machine**. You state the goal in a topic, add constraints and check progress, while the Lead splits the work into cards and dispatches them. When a trade-off needs your judgment, a task can pause and wait for your answer. When you add a project, you first choose how it works.

- In **Git repository (`repo`) mode**, the Developer implements each code card in its own worktree, and the Reviewer can give a verdict on a specific commit.
- In **folder (`workspace`) mode**, Agents work directly in the chosen directory and never create a worktree, even if the directory contains `.git`. Code cards are accepted by their list of changed files, without worktree isolation or the safety of Git merge and rollback.

Who it is for:

- **AI founders**: just wish for what you want, no tech jargon. The chief asks to fill in the edges, then runs the whole project.
- **Solo developers**: drop wish cards, let DeepSeek, Qoder, Claude and Codex work in parallel, and wake up to review.
- **Maintainers**: a wish is not a blind run. Isolated branches, deterministic test gates and SHA-bound independent review keep main safe at speed.

Take the Star Atlas in the screenshot as an example. "Remember the last viewed sky region" can move forward alongside the gesture research. "Add an empty state to the favorites list" depends on the favorites filter, so it waits for the upstream card to finish. Open the filter card to check which files changed, whether the tests passed and which commit the review covers.

The workbench is not a SaaS. It offers no cloud multi-user collaboration and bundles no model subscription. Orchestration, session records and the task database stay on your machine, and the actual inference comes from external engines you configure and sign in to. When you use remote models, decide which code you can hand over according to the data policies of the engine and the provider.

## Feature overview

| Feature | Usage | UI or implementation |
| --- | --- | --- |
| Four-lane board | Track cards across "To do", "In progress", "Attention" and "Done". The board shows one lane at a time on phones and when the desktop board is narrower than 420px. Use the buttons at the top to switch lanes. Phones open on "Attention" when it has cards. Cards fly between columns or fade in with reduced motion. Hover over the "Board" tab or tap it on a phone for a summary. | [Light board](docs/assets/readme/board-light.png) |
| Task cards | New cards can be code `code`, Q&A `question`, writing `content` or deploy `deploy`. The kernel also accepts research `research` and ops `ops`. | [New card](frontend/src/components/CreateTodoModal.jsx) · [Kind definitions](src/core/text-deliverable.mjs) |
| Wish Desk | Click "Pending" in the top bar or press `⌘⇧D` to open it directly. If you open it over a task drawer, you can still answer with keyboard shortcuts and press Esc to return to the drawer. Pick a card from the list on the left, then answer questions, review plans, accept deliveries, add notes or put cards aside on the right. On desktop, drag the title bar to move the window. | [Wish Desk](frontend/src/components/CardDeckStage.jsx) · [Image comparison](frontend/src/components/CardDeckMedia.jsx) |
| Dependencies and concurrency | Name prerequisite cards with `dependsOn` in RPC or `depends_on` in MCP. A build is dispatched only after its prerequisites finish and a slot is free. | [Orchestrator](src/core/orchestrator.mjs) |
| Isolated Git worktree | In `repo` mode every code card has its own branch and working directory, and changes can be inspected file by file. | [Diff tab](docs/assets/readme/card-diff.png) |
| Deterministic test gate | A code card runs the project's configured test command in its own worktree or the chosen folder, and records the exit code, duration and an output summary. | [Gate runner](src/core/gate-runner.mjs) |
| Cross-engine independent review | The Reviewer can use a different engine from the Developer. For `repo` code cards the verdict is bound to a commit, and a regular merge checks HEAD and uncommitted changes. | [Card overview](docs/assets/readme/card-detail.png) |
| Auto-merge | `repo` projects can merge automatically after approval. Merges into the same repository queue in order, and cards waiting together share one full test run. Deployments that require human approval still need confirmation. | [Merge logic](src/core/orchestrator.mjs) |
| Multiple engines | Harness manifests connect three families of command-line engines: ACP, stream-json and Pi RPC. Check for CLI updates under "Settings → Agents & engines". Supported installations offer a one-click update followed by an automatic preflight check. Other installations show manual update instructions. | [Engine list](harnesses/README.md) · [Update options](src/harness/update-specs.mjs) |
| Agent team and models | Configure preferred and fallback models for the Lead, Developer and Reviewer. A slider sets the reasoning level, and the available levels depend on the model. Each Codex route offers "Follow default", Fast, Ultrafast or "Standard speed". | [Model picker](frontend/src/components/ModelSelectModal.jsx) · [Speed](frontend/src/components/AgentsView.jsx) |
| Topics and the Lead | Each topic keeps its conversation, brief and linked tasks. With AUTO on, phase changes, questions and failures on linked cards can wake the Lead. The Lead can draw bar charts, line charts and step flows in its replies. Click a task number in a reply to open that card from the current topic. Numbers that could be color values, such as three-digit ones, need a prefix as in "task #123". | [Lead workspace](frontend/src/components/WorkbenchView.jsx) · [Visual blocks](frontend/src/components/VisualBlock.jsx) |
| Shared knowledge base | With memory enabled, a new session loads the active global, current-project and current-Agent memories within a budget. You can read the source text. When you clean up memories, you check the reason and evidence for each suggestion, nothing is archived until you confirm, and you can undo the whole batch. The overview and "All" both count only unarchived memories. | [Knowledge base](frontend/src/components/DocsMemoriesView.jsx) · [Memory home](src/core/memory-home.mjs) |
| External notifications | Under "Settings → Notifications", enable the Feishu custom bot or ServerChan (enter a SendKey to push to WeChat). Both channels share event switches. Cards that need action use "Decision needed" or "Deployment approval". You can also subscribe to build, gate and merge failures and successful merges. | [Notifications and dedup](docs/ARCHITECTURE.md#外部通知) · [ServerChan channel](docs/notifications-serverchan.md) |
| Schedules | Under "Schedules", set one-off, hourly, daily or weekly triggers in Beijing time. A trigger can start a task card or send a wake-up message to a topic. When a topic has AUTO off, the message is only recorded. | [Schedule form](frontend/src/components/SchedulesView.jsx) · [Schedule engine](src/core/schedule-engine.mjs) |
| Quota monitoring and diagnostics | Detects quota sources that can be added on this machine and refreshes usage per source. Quota cards omit the default `native` authentication label. See why dispatching paused under "Quota & usage → Quota pauses → Pause history", and check the runtime environment under "Settings → Advanced & diagnostics". | [Quota & usage](frontend/src/components/QuotaView.jsx) · [Advanced & diagnostics](frontend/src/components/SettingsView.jsx) |
| Optional login and security boundary | Listens on the local machine only by default. Login can be enabled, with accounts for others who share the computer, and the MCP bridge always stays on the loopback address. | [Security policy](SECURITY.md) |

## Task acceptance

Select "Building" or "Reviewing" in the desktop top bar or the topic list on your phone to see background tasks and open a card. On the board, titles and progress updates adapt to the lane width. Open task details for the full update and its timestamp.

When the Agent lists its plan, each step gets a marker on the progress bar. The marker for the current step pulses gently. The card names that step and shows how many steps are complete out of the total. If the test command reports progress, the card shows how many tests have passed and how many files have finished running.

When a decision needs your input, open **Wish Desk** to compare options, trade-offs and evidence. The pending decision summary in chat starts expanded. Collapsing it keeps the link to Wish Desk and the pending count. If a deployment still needs approval and has a question for you, **submitting your answer in Wish Desk also approves the deployment**. The task drawer flags this before you answer.

You can request an independent, read-only critique on a plan card. For paired screenshots, view both side by side, drag the divider to compare the same area or toggle between before and after.

When creating or editing a project, you can enable "Require approval for UI changes" (`requireUiConfirm`, off by default). With this setting on, detected UI source changes pause auto-merge until you confirm. Attaching an image alone never triggers this check. In Git projects, you can confirm the before-and-after screenshots during the build. If the worktree stays clean and the commit, UI diff and screenshots are unchanged, the card can proceed to independent review once the gate runs and passes, without a second UI confirmation. After a successful auto-merge, Wish Desk keeps a read-only summary card.

In **Git repository (`repo`) mode**, open a code card's "Overview & checks". The SHA next to the independent review verdict identifies the commit the review covers. If the worktree has uncommitted changes or HEAD has moved, a regular merge cannot reuse the earlier approval.

When checking the gate, read the summary, the output and the exit code together. Both modes can run the project tests. Without a test command, the summary shows `Skipped`, and `exit=0` then means the gate was skipped. In folder mode, accept the work by its list of changed files.

![Star Atlas favorites task detail showing the Developer, the Reviewer, a commit-bound review verdict and the test gate](docs/assets/readme/card-detail.png)

<sub>Demo data is fictional. The review verdict is an example; the gate output comes from tests actually run in a temporary repository.</sub>

Switch to "Diff" to compare the implementation and tests for the same card. When parallel tasks advance the base branch, the task timeline flags the change. Files added by other tasks no longer appear as deletions on this card. The example adds a favorites filter with checks for an empty list, favorites only and restoring the full list.

![Diff tab of the same task card, expanding the filter function and its test file](docs/assets/readme/card-diff.png)

<sub>Demo data is fictional. The diff of both files comes from a temporary Git worktree.</sub>

## Switching models in a topic

Click the model name in the Lead's input box to open the model picker shared with the "Agent team" page. It sits in the center on larger screens and near the bottom on narrow phones. Search for a model, select a provider to filter the list or use "Visibility" to hide catalog models in bulk. The setting stays in this browser and applies across tabs and in the command palette. Presets, the current model and the model queued for the next turn stay visible.

If the results include the current model, it and its engine group appear first. The Agent's fallback order stays the same. Switching models takes effect on the next turn without interrupting the current session. Adjust the reasoning level with the slider in the composer. It switches when you release, or you can click a level name below the slider. Both the slider and the buttons show the engine's own values, such as `high` and `xhigh`. Switching back to `default` returns control to the engine when the session supports a reset.

For a Codex route on the "Agent team" page, "Follow default" keeps the speed from your Codex configuration or the current session. "Standard speed" turns off acceleration. Fast and Ultrafast require model support and use more quota. The board shows Fast or Ultra only after the session confirms the tier.

![Model picker in a Lead session: the current fallback model sky-pro is pinned to the top, with reasoning levels high, medium, low and xhigh](docs/assets/readme/composer-model.png)

<sub>Demo data is fictional. This screenshot shows the earlier picker. After a search for sky, the current model labeled "Fallback #2" still ranks first.</sub>

## Quick start

You need **Node.js ≥ 22.13**, npm and Git. Merging code cards requires Git 2.38 or later. The backend uses only Node.js built-in modules and the Git CLI. Frontend dependencies are installed separately in `frontend/`; the repository root needs no `npm install`.

macOS is the primary development platform. The `launchd` service guide applies only to macOS. CI runs only on Linux (`ubuntu-26.04`).

**Windows support is best-effort.** WishRun retains its Windows compatibility code. CI no longer tests Windows.

On Windows, after installing frontend dependencies, run `npm run init` in PowerShell and start WishRun with `node main.mjs` or `npm start`. The engine CLI must itself support Windows. Use Git Bash or WSL for `scripts/*.sh` and the temporary directory example below. There is no Windows service setup guide.

```bash
npm ci --prefix frontend
npm run init
npm start
```

Open `http://127.0.0.1:47100` in a browser. `web/dist/` is built on demand at startup.

WishRun checks GitHub Releases after startup and every 24 hours thereafter. When a new version is available, the sidebar says so. Go to "Settings → General → Version updates" to check now or turn checks off. WishRun never starts an update by itself and never rewrites the source directory.

When a macOS LaunchAgent starts the kernel from a release directory, click "Update to v…" to download, verify, build and restart. If the new version does not start, WishRun goes back to the previous one. See section 8 of the [operations guide](docs/local-launchd-ops.md). When you start WishRun from the source directory, run `git pull` and `npm ci --prefix frontend`, then restart it.

To just try the UI, install the frontend dependencies and start with a temporary directory, so your existing tasks and topics stay untouched.

```bash
demo_home=$(mktemp -d) && INFINITE_CODE_HOME="$demo_home" node main.mjs --no-engine --data-dir "$demo_home/data"
```

### Run your first code card

1. Install and sign in to the CLI of your choice by following the [engine guide](harnesses/README.md). Under "Agent team", choose an engine and a model for the Lead, the Developer and the Reviewer. The default engine is `hermes-acp`.
2. For a first try, use a temporary Git repository. In the sidebar choose "New → New project → Local repo", and confirm the default main branch, the dedicated Developer, the Reviewer and the project test command. Leaving the test command empty at creation may let it be detected automatically.
3. Choose "New → New topic" and give the Lead a small change with checkable acceptance criteria. If you want to accept it yourself, tell the Lead explicitly: "after the review passes, wait for my confirmation before merging".

Projects have the kernel's "Merge automatically after approval" off by default. **Turning this switch off does not enforce manual approval.** New topics have AUTO on by default, and the Lead can still call `merge_build` to merge after the review passes.

### Initialization and diagnostics

`npm run init` is safe to repeat and creates `~/.infinite-code/{data,logs,workspace}` by default. `npm run doctor` checks the environment read-only. To self-check before the first start, run `npm run build:web` to produce the frontend build first.

**`--no-engine` and `--rpc` still run startup recovery.** Even a single `get-diagnostics` call may make the kernel mark interrupted tasks as failed, reset topic run states, or restore queue entries. A one-off RPC also takes the data directory lock, so stop any service that uses the same directory first.

```bash
node main.mjs --init --json
node main.mjs --doctor --json
node main.mjs --no-engine --rpc get-diagnostics
```

## Core architecture

The WishRun kernel is a single Node.js process: the HTTP server, task orchestration, the session runtime, the MCP bridge and the engine adapters run in the same process, and state is kept in two local SQLite databases. Inference and code changes are done by external coding engine CLIs, which call kernel tools back through a separate MCP identity per session. The module list and the full set of runtime constraints are in the [architecture document](docs/ARCHITECTURE.md).

### Layers

```text
Browser          frontend/ → web/dist/       React 19 + esbuild single-page workbench
   ↕ HTTP / SSE
Server           src/server.mjs              static assets, RPC, message and session streams, file browsing
                 src/http.mjs                Host / Origin guards and LAN detection
   ↕
Orchestration    src/core/                   state machine, dependency and build queues, worktrees, gates, review, merge,
                                             failover, schedules, quota, native MCP tools
   ↕                                         infinite-code.sqlite: projects, topics, task cards and settings
Sessions         src/session-runtime.mjs     per-session serial queue and final-state dispatch; kernel.sqlite: sessions and run history
   ↕             src/mcp-bridge.mjs          loopback Streamable HTTP MCP bridge that identifies the caller by session token
Adapters         src/harness/registry.mjs    picks the adapter family from the protocol in harnesses/*/harness.json
   ↕             src/harness/{acp,stream-json,pi-rpc}/adapter.mjs
External procs   coding engine CLIs          12 ACP + 4 stream-json + 1 Pi RPC
```

The 17 manifests in the registry describe the engines that can be plugged in; actual availability depends on local installation and sign-in. See the [multi-engine audit](docs/engine-audit.md).

### Data and state

| Store | Contents | Role |
| --- | --- | --- |
| `infinite-code.sqlite` | Projects, Agents, topics and messages, task cards, dependencies and queues, schedules, memories, knowledge base documents, quota and settings | The single source of truth for orchestration; board snapshots and MCP tools read and write it |
| `todo_run_log` | Run logs in order within each card | Deleted with the card. For completed or closed cards, cleanup removes logs older than 14 days by default. If a card exceeds 80 entries or 64 KiB, the oldest entries go first |
| `kernel.sqlite` | Sessions, messages and run records | Stores serial queues, final run states and unconfirmed stops. In finished or archived sessions, daily maintenance keeps only the start of long messages older than 7 days by default. It also trims lengthy reasoning and tool details in those messages |
| `settlement_outbox` and `applied_settlements` | Pending results in the runtime database and a record of processed results in the orchestration database | At startup the kernel verifies ownership and uses run IDs to apply outstanding results for topic turns, builds, reviews and merges. [Check Git manually](docs/known-limitations.md) if the process stopped after a merge but before the runtime recorded it |
| `<data-dir>/worktrees/` | Isolated worktrees of `repo` code cards | One per task branch; discarding or deleting a card reclaims only worktrees inside this directory |

`infinite-code.sqlite` runs in WAL mode and its connection uses `synchronous=NORMAL`. A process crash or kill loses no committed data; after a power cut or an operating-system crash the last few commits not yet synced can be missing, and the database reopens at a slightly earlier consistent state. Each data directory is limited to a single instance by `kernel.lock`. The kernel backs up both databases with compression every day, and daily, deploy and manual backups share one local retention quota (default 5 latest sets, always retaining the current and previous versions). To move to another machine, export an encrypted backup in "Settings → Advanced & diagnostics", then check and restore it on the new one. Repositories, worktrees and external engine logins must be set up separately. For upgrade migration, backup and restore, see [LaunchAgent operations](docs/local-launchd-ops.md).

### Task card pipeline

1. **Dispatch**: a card leaves the queue once all its prerequisites are done and a build slot is free, and goes to its executing Agent; project tasks default to the project's dedicated Developer. A `repo` code card gets its own branch and worktree, while `workspace` mode works directly in the project directory.
2. **Build**: the Developer implements the change in that working directory. When it lacks the information to decide, it can call `ask_user` to pause until the Lead or the user answers.
3. **Test gate**: the project test command runs in the same working directory, recording the exit code, duration, an output summary and the HEAD it ran on. In a Git project that provides a `test:affected` script, only the affected tests run before the review, and passing them does not count as a full pass. For a project with a test command, merging requires a full test run on the merged result that exited with 0; the kernel runs it first if there is no such result yet. Without a test command the gate is recorded as `Skipped`, which means skipped, not passed.
4. **Independent review** — Git projects have separate switches to request review after the gate passes and to send required fixes back to the original Developer when the Reviewer requests changes. Both require a gate that ran and passed, with no pending decisions or approvals. Automatic rework pauses on the third consecutive request for changes. Beyond the rework limit (3 by default), the card waits for a decision. The Reviewer checks the changes in a separate read-only session. The verdict is bound to a commit SHA. A regular merge cannot reuse it if the worktree has uncommitted changes or HEAD moves.
5. **Merge**: after approval, the kernel merges automatically (a project switch, off by default), the Lead calls `merge_build`, or the user approves. Merges into the same repository queue in order. Cards waiting together travel as one group that shares a full test run and merges at once. If the run fails, the group is split and tested again until only the faulty card is held back; it can be sent back for review with `retry_merge` and merged again. When a project turns on `require_human_for_deploy`, deploy cards can only be released by the user; the Lead cannot merge them or mark them done.

| Invariant | Constraint |
| --- | --- |
| Serial sessions | At most one prompt in flight per session; new requests are queued |
| Single final state | Every run emits exactly one completed, failed or stopped final state, so orchestration settlement never re-enters |
| Tool call budget | MCP tool calls and run handles are capped at **120 seconds** |
| Gate semantics | Judged by the exit code of a gate that actually ran; `Skipped` is not a pass |
| Review binding | A review verdict is valid only for the commit SHA it is bound to |
| Stop confirmation | When the original turn cannot be confirmed finished, the stop stays "unconfirmed": the slot and worktree are kept, and the card is neither resumed nor re-dispatched |

The project test gate is timed separately: 300 seconds by default, configurable per project from 30 to 3600 seconds, or 0 to inherit. See the [runtime invariants](docs/ARCHITECTURE.md#关键运行期不变量).

### Global scheduling

- **Dependencies and concurrency** — `depends_on` forms the task dependency graph. Cards with unfinished prerequisites wait in the build queue and unlock automatically once the prerequisites are done. The global build concurrency limit defaults to 2, and slots are reserved synchronously before dispatch. One dedicated Developer can work on several cards at once. Test gates queue according to system load. They wait while the CPU stays busy and continue once it settles.
- **Isolation**: every `repo` code card has its own branch and worktree, and cards never share a working directory. A project's dedicated Developer cannot be dispatched to another project.
- **Auto wake-up**: with AUTO on in a topic, phase changes, questions and failures of its cards wake the Lead to keep going, and each wake-up is recorded in the wake log.
- **Watchdog and stall recovery** — If a conversation goes quiet but a tool is still computing or producing output, the watchdog issues a warning and waits up to 4 hours by default. A build stopped for stalling returns to To do with its worktree and branch intact. A stalled review returns to awaiting review. A model route that produced no output also enters a cooldown.
- **Model selection and repeat reviews** — If a recent quota snapshot shows the preferred model is out of quota, the scheduler favors an available fallback before starting. It honors explicitly pinned configurations. By default, the scheduler prefers a review model from a different family than the build model. You can turn off "Cross-family review" in the Reviewer's settings. After rework, the Reviewer receives the last verdict and a summary of changes and still checks the full diff.
- **Failover and cooldown**: model failures are classified to decide whether switching helps. If so, the Agent moves to the next configuration in its fallback chain (up to 8 per Agent). A failed route cools down for 60 minutes by default, or 360 minutes when quota is spent.
- **Quota gate**: quota probes refresh usage periodically. A quota pause stops dispatching and is recorded in the pause history; the queue resumes after recovery.
- **Schedules**: one-off, hourly, daily or weekly rules fire in Beijing time, and both the web form and the `create_schedule` / `update_schedule` MCP tools target task cards or topics. Quota or rate-limit failures can be retried later according to `retry_after`. The collapsible "Scheduled" section at the top of "To do" shows topic numbers before titles. Search the board for `T-05` to find topic 5 or `#5` to find task card 5.
- **Startup recovery and hygiene**: at startup the kernel settles runs interrupted last time and restores queue entries. At startup and in the daily maintenance tick it sweeps regenerable temporary artifacts; see [software hygiene](docs/hygiene.md).

### Sessions and tools

- **Session identity**: the kernel issues a separate MCP token to each session, resolves the caller's session and role from the token, and revokes it when the session is removed.
- **Tool boundaries**: the 56 native MCP tools are defined by a single list in `src/core/mcp-tools.mjs`, in nine groups: projects and Agents, task cards, topics, system, memory, schedules, documents, declarative cards and interactive artifacts. Write operations are open to the Lead by default (including `delete_todo`, which reuses the safe stop, unconfirmed-stop guard and cascade cleanup path, `create_card`, which creates declarative cards with host-authoritative facts, and `wait_for_external`, which has the kernel wait for the GitHub CI of a given commit and wake the topic once when it is settled); task card sessions can call only the write tools explicitly allowed to them, within their card and project scope (including `update_todo_progress`, which lets an active build session report concise progress on its own card only, `write_todos`, which keeps that card's to-do list, and backward-compatible multi-question/tradeoff/evidence `ask_user`, while denying reviewers and read-only roles), and read-only tools (including `get_topic_messages`, which paginates full topic transcripts within caller scope, plus `list_cards` / `get_card` / `get_delivery_snapshot`) also return only what the caller may see.
- **Only the Lead** can use `resume_topic_queue` to resume a paused topic queue or `reopen_todo` to reopen a completed, closed or failed task card. The Lead can use `close_todo` only for cards in `todo`, `queued` or `failed` with no work still running. Only the user can verify and confirm that a session has stopped.
- **Read-only review**: review sessions on ACP engines answer permission requests with a read-only policy, refuse write operations, and parse engine-specific read-only tool and command shapes by manifest (including `antigravity-cli` read-only commands and the kernel read-only MCP tool allowlist).
- **Topic identity, ownership and context**: each topic gets a permanent sequential number `T-xx` (never reused on delete, kept quiet in the sidebar until hovered, focused or opened in the context menu, searchable in the command palette with exact-number lookup, fault location and one-click diagnostic copy, omitted from the chat header so the topic title leads, and included in fault events, kernel logs and external notifications) together with a snapshot `lastError` of its latest unresolved run fault. New topics start independent, can be assigned from the sidebar topic context menu with the board following the change, and receive three-state Lead triage guidance when projects exist. When `INFINITE_CODE_AUTO_COMPACT=1` is enabled (off by default), automatic compaction runs in the background after a settled Lead turn if the queue is empty and context reaches the warning threshold, queueing incoming messages and wake-ups while compacting.
- **Visual blocks in chat**: for trends, comparisons of a single metric or multi-step progress, the Lead can draw a bar chart (`bar`), a line chart (`line`) or a step flow (`steps`) in its reply, and you can expand the data. Comparisons of several options still use Markdown tables. The reply length limit counts prose only, not visual blocks. Turn off "Visual blocks in Lead chats" (on by default) under "Settings → General → Chat defaults" and the Lead stops drawing from its next reply. Existing charts still show.
- **Engine version following and connection sync**: all 12 ACP engines follow the locally installed CLI version in real time (checked before each call plus a 20-second background poll; local updates take effect without restarting the kernel, replaced processes exit after draining in-flight turns, startup or auth failures surface without falling back to the old version, and `INFINITE_CODE_FOLLOW_LOCAL=0` disables following). `dsh-acp` additionally checks its resident connection's model options and auth fingerprint against refreshed catalogs, restarts the connection safely when idle, and re-probes, reconnects and retries once on stale model-option rejections.
- **Memory and knowledge base** — With memory enabled, a new session prioritizes active global, project and Agent conventions and key constraints, then uses the remaining budget for memories relevant to the task or topic. Workers can propose new memories. Project-level ones take effect directly, while global ones need approval. Long content is saved as knowledge base documents, indexed by project, topic and card. Under "Settings → Security & data", you can see how many documents the last daily cleanup deleted or skipped and why it kept them.
- **Interactive artifacts**: Agents can publish a finished static web directory to "Artifacts" in the knowledge base, and each publish creates a new version that never changes. You can preview it in the workbench, switch versions, download a ZIP or copy a preview link that works for 1 hour. Pages must be self-contained with no CDN links, and projects such as React apps have to be built first. Previews run in an isolated sandbox; see [known limitations](docs/known-limitations.md).
- **Skills and scripts**: team skills `.agents/skills/<name>/SKILL.md` and scripts `.agents/tools/<name>` are committed and reviewed with a task card, and after merging into the base branch they appear in the prompt index of later cards.
- **Repository browser**: the directory tree lists only files tracked at HEAD. Non-Git directories, nested repositories and empty repositories fall back to a file-system walk. Commit diffs show old and new line numbers and share the line wrapping setting with task card diffs.

### Security and deployment

- **Network**: HTTP listens only on `127.0.0.1` by default. LAN access must be turned on explicitly and still validates Host and Origin. The MCP bridge always listens on the loopback address only, and login can be enabled.
- **Cross-project isolation**: a dedicated Developer serves only its own project, and memory writes and document reads are narrowed to the project.
- **Public surface**: the [privacy scan](scripts/privacy-scan.mjs) checks committed files. The public tree includes only committed content and leaves out evidence, internal audits and the project's own tests.
- **Residency and self-check**: on macOS a LaunchAgent can keep the kernel resident. `scripts/deploy-release.mjs` builds a chosen commit into its own release directory before switching, and goes back to the previous version when the new one does not keep answering. `--doctor` checks Node.js, the build output, the data directory, the registry and the engine CLIs read-only; see [LaunchAgent operations](docs/local-launchd-ops.md).

### Workbench frontend

The workbench is a React 19 single-page app that receives kernel events over SSE and requests incremental board and topic updates through `get-state` using digests of the snapshot it holds, falling back to full snapshots on initial load, reconnect, view changes, errors and periodic reconciliation. On desktop, the sidebar width, composer height and task-card drawer width can be resized with pointer drag or the keyboard (clamped to the viewport and persisted locally); dragging the sidebar past its minimum and releasing collapses it to an icon rail, with the animation chosen in "Settings → General"; press `/` in Settings to search, and dots mark sections with unsaved changes; the sidebar keeps topic numbers `T-xx` quiet until hovered, focused or opened in the context menu alongside warning icons for errors, unread-reply dots and a "Needs a look" filter, while the chat header leads with the topic title (with ownership assignment consolidated in the sidebar context menu) and offers one-click diagnostic copy. Task details include overview and checks, a diff tab and the conversation; the diff tab offers line numbers, an added/removed column and a wrap toggle. The quota page warns when consumption runs ahead of pace, projects bound to a GitHub repository show a GitHub badge with an external link, and the role picker in Agent settings can show custom roles. Dialogs such as new card, new project, the folder picker and Wish Desk share one focus manager, and all pages share the same Markdown renderer. Screens up to 860px wide use a phone layout. The buttons at the bottom are Topics, Board, Team, Quota and More, and More holds Schedules, Knowledge, Settings, search and Wish Desk. A topic chat keeps the bottom buttons, so you can switch straight to another page. Each press of the back key closes the top layer, and in a chat it returns to the topic list. The number on Topics counts topics with unread replies, and the number on Board counts decisions waiting for you.

### Version history

| Common tasks | 0.2.16 (2026-12-30) | 0.2.17 (2026-12-31) |
| --- | --- | --- |
| Open a task from a reply | Note the number, then find it on the board | Click a task number in a reply to open that card from the current topic |
| Check the Lead's tool calls | The task panel stays open if a call fails or a result is missing | The panel collapses when the turn ends. The header still flags failed calls or missing results |
| Clear unread markers | Open each topic | Select "Mark all read" in the desktop sidebar or the topic list on your phone. Pending decisions and errors stay visible |
| Archive a topic with active schedules | Archive immediately | Confirm first. Topic schedules turn off and must be re-enabled after restoring the topic. Card schedules still run, but their results won't wake the archived topic |
| Inspect a tall screenshot | Preview up to 980px wide and zoom with the plus and minus buttons | The desktop viewer fills the window. Press `1` for actual size or `0` to fit. Hold Ctrl or ⌘ and scroll to zoom, then drag to pan |
| Resize the desktop interface | Browser zoom also resizes pictures | Choose 75%–125% under "Settings → General → Display scale". Pictures and the phone layout keep their size |
| Find a setting | Look through each section | Press `/` in Settings to search, then jump to the result |
| Switch sections while editing settings | Unsaved input in forms such as projects and accounts is lost | A dot marks sections with unsaved changes, and you are asked before a form is discarded |
| Use Wish Desk | Fixed in the center on desktop, full screen on phones | Drag it on desktop. On phones it keeps a margin on every side |
| Choose who to chat with | A system drop-down with only names and engines | A list with avatars, roles, engines and models, with search for more than 6 entries |
| Change reasoning effort in the composer | Drag the slider or use the keyboard | You can also click a level by name |
| Pick a project and Agent for a new card | System drop-downs. Changing the project keeps the previous Agent | Options show avatars, with search for more than 6 entries. Changing the project fills in its default Agent |
| Set a project avatar | Upload an image, or see the first letter | You can also pick one of 8 built-in icons. Without an upload, one is shown automatically |
| Change the palette | Moon, Iris, Clay, Graphite, Tide | Celadon, Wisteria, Apricot Tea, Monochrome, Tide. Your current choice carries over |
| Narrow the sidebar | Dragging below 160px opens a gap beside the workspace | The workspace stays against the sidebar |

See [CHANGELOG.md](CHANGELOG.md) for the full list of changes.

## Brand and visuals

**Wish it. Run it.** (念起，即行。)

Wish-first entry with 30 years of big-tech engineering delivery. Not sure how to write a spec? The AI chief interviews your wild idea, sharpens it, and ships launchable code. WishRun gives a single developer an "AI engineering team". In **Git repository (`repo`) mode**, code cards are isolated per task, you can verify the test output and the commit a review covers, and you can roll back with Git yourself after a merge.

The [star-ring logo](web/logo.svg) comes with its own light backing plate. Use it as is on light backgrounds; on dark backgrounds keep the plate and outer rim so the outline stands out. When it should follow the text color, inline the [monochrome version](web/logo-mono.svg), whose color is controlled by `currentColor`. The [planet icon](frontend/src/components/BrandIllustrations.jsx) inside the workbench follows the theme colors.

| Brand design reference | Usage |
| --- | --- |
| Celadon (default) · porcelain `#F6FAF7` × pine `#176349` | Porcelain covers large backgrounds. User messages and the selected circle in the phone tab bar use pine with light text or icons in `#F4FFF8`. Primary buttons have their own color pair. |
| Text | In Celadon light mode, body text uses `#172A21`. Secondary text and input placeholders use `#485E52`. |
| Dark mode | In Celadon dark mode, the background is `#121B18`, card surfaces are `#1B2722` and body text is `#E3F0E8`. The accent becomes light jade `#91DBB7`, with dark text `#082D20` on top. |
| Four other palettes | Wisteria uses mauve and purple `#8145B5`. Apricot Tea pairs oat with soft brown `#815E46`. Monochrome pairs paper white with ink black `#171717`. Tide keeps its sky and charcoal blue `#00668C`. Values are from each palette's light mode. |
| [Typography and space](docs/design-system.md) | Page titles and the new topic greeting use a serif face. Navigation, forms and chat use a sans-serif face. Desktop and phone share six sizes starting at 12px. Record cards have a 12px radius and groups use 16px. Spacing and thin rules separate list items. Overlays use shadows. |

The brand name exists only in English, `WishRun`, and all UI copy comes from the i18n `brand.*` keys. The package name, repository directory, MCP server name, the `INFINITE_CODE_*` environment variable prefix and the `~/.infinite-code` data directory keep the original identifier `infinite-code`, so the rename does not affect existing data or scripts.

The UI uses the [Celadon palette](frontend/src/lib/theme.js) by default. All five palettes have light and dark modes, and you can switch between them under "Appearance" in Settings. The screenshots illustrate the two modes. See the current colors in the [theme styles](frontend/src/styles/tokens.css).

![Dark board with the Star Atlas favorites conversation and four-lane task progress on one screen](docs/assets/readme/board-dark.png)

<sub>Demo data is fictional. The dark board uses the same tasks as the light one at the top.</sub>

## Command-line flags and environment variables

| Flag or environment variable | Default | Description |
| --- | --- | --- |
| `INFINITE_CODE_HOME` | `~/.infinite-code` | Root directory for data, logs and the workspace |
| `--host` / `INFINITE_CODE_HOST` | `127.0.0.1` | HTTP listen address; setting `0.0.0.0` explicitly listens on all IPv4 interfaces |
| `--allowed-hosts` / `INFINITE_CODE_ALLOWED_HOSTS` | empty | Comma-separated hosts, combined with manual entries and verified addresses. Changes in Settings take effect immediately |
| `INFINITE_CODE_CLOUDFLARED_MIRROR` | official release site | Optional HTTPS mirror root with the same version and filename layout. Pinned checksums always apply |
| `--port` / `INFINITE_CODE_PORT` | `47100` | HTTP workbench port |
| `--mcp-port` / `INFINITE_CODE_MCP_PORT` | `port + 1` | The MCP bridge listens on `127.0.0.1` only. If the HTTP port is 0, MCP also defaults to 0 and the OS assigns a port |
| `--data-dir` / `INFINITE_CODE_DATA_DIR` | `~/.infinite-code/data` | Directory for the two SQLite databases and the worktrees |
| `--workspace` / `INFINITE_CODE_WORKSPACE` | `~/.infinite-code/workspace` | Default working directory for sessions |
| `--harness` / `INFINITE_CODE_HARNESS` | `hermes-acp` | Registered Harness ID or engine name, see the [engine list](harnesses/README.md) |
| `--no-build-web` / `INFINITE_CODE_SKIP_WEB_BUILD=1` | off | Skip the automatic build before startup; only warn if the build is missing or stale |
| `--no-engine` | off | Mount no external engine adapter and do not listen on the MCP bridge. [Startup recovery](#initialization-and-diagnostics) still runs, so use a temporary data directory to try the UI |
| `--rpc <name> [--input '<json>']` | none | Run [startup recovery](#initialization-and-diagnostics), call one workbench RPC, print JSON and exit, without listening on the MCP bridge |
| `--init [--json]` | off | Idempotently initialize the directories |
| `--doctor [--json]` | off | Read-only self-check of Node.js, the build output, the data directory, the registry and the CLIs |
| `--check-update [--json]` | off | Check once for a stable release if checks are enabled. Skips the frontend build and service startup. Exits with 1 if the check fails |
| `--set-password [--username <name>] [--enable-auth]` | off | Set the administrator password and invalidate the administrator's old sessions. The password is read only from stdin or `IC_PASSWORD`; in a terminal it is entered twice without echo. Passing a password on the command line is refused with exit code 2 |
| `--disable-auth` | off | If you forget the password, turn off login locally; the username and password hash are kept. With login off, only the administrator's workbench is shown |
| `--trust-proxy` / `INFINITE_CODE_TRUST_PROXY=1` | legacy | Only loopback peers with an active managed or verified external Host can supply `X-Forwarded-Proto` and `X-Forwarded-For`. The flag no longer enables global trust |
| `INFINITE_CODE_FOLLOW_LOCAL=0` | follow | Turn off [following the locally installed engine version](harnesses/README.md#本机版本跟随): npx manifest engines launch their pinned version, and a running engine process does not switch when the local install is updated. A rollback switch only; takes effect after a restart |
| `INFINITE_CODE_AUTO_COMPACT=1` | off | When enabled, runs background automatic compaction after a settled Lead turn if the queue is empty and context reaches the warning threshold; off by default |
| `INFINITE_CODE_MERGE_TRAIN_MAX` | `4` | How many queued cards of one repository may share a full test run and merge together, 16 at most. With 1, cards are tested and merged one at a time; takes effect after a restart |
| `INFINITE_CODE_ACP_IDLE_CLOSE_MS` | `900000` | Milliseconds an engine session may sit unused before it is closed to free memory; the next message restores the same session. Sessions of finished tasks close right away. 0 turns both off. Applies to Claude ACP only by default, takes effect after a restart, see [known limitations](docs/known-limitations.md) (Chinese) |
| `INFINITE_CODE_ACP_IDLE_CLOSE_ENGINES` | empty | Comma-separated Harness IDs or engine names whose idle ACP sessions are closed as well. The engine must advertise both closing and restoring sessions; does not apply to Hermes |
| `INFINITE_CODE_HOST_PRESSURE_GUARD=0` | on | Turn off memory protection. By default, when macOS runs short of memory, idle sessions close earlier (after 1 minute unused); when it is critically short, new builds, independent reviews and test gates wait and continue on their own once memory recovers. Running work is not affected. Inactive on other systems; takes effect after a restart |

## Development and builds

```bash
node --check main.mjs
npm ci --prefix frontend
npm run build:web
```

Public CI uses Node.js 22 to check the entry point syntax and build the frontend. `web/dist/` is not committed. The [build check](scripts/ensure-web-dist.mjs) runs before the kernel starts listening. When `index.html`, `app.js` or `app.css` is missing, empty, or older than the frontend sources, the build config, the lockfile or `src/shared/`, the check rebuilds synchronously with the current Node.js and exits on failure. One-off CLI commands do not trigger a build.

The existing [general rendering check](scripts/a3-screenshot.py) uses Python Playwright and can be run on its own with `python3 scripts/a3-screenshot.py --spawn --themes light,dark --out-dir /tmp/ic-ui`.

## Security boundaries and known limitations

- **Network and login**　By default the workbench listens on the local machine only and login is off. On first use, set a username and password, then turn on "Settings → Security & data → Login protection → Require login". The same area lets you change the password, adjust the session lifetime or sign out all sessions, and saving takes effect immediately. Login is no substitute for a network boundary. LAN mode still validates Host and Origin and is meant for trusted networks only; do not expose it directly to the public internet. See the [security policy](SECURITY.md).
- **Sharing the computer**　With login on, the administrator can add accounts for others who use this computer under "Settings → Security & data → Other accounts". Each account sees only its own projects, topics, tasks, memories, documents and notifications, and has its own Agent team, which the administrator configures. System settings, engines, subscription quota and concurrency slots are shared, and external notifications cover only the administrator's work. To switch accounts, sign out and enter the other account's password. Accounts separate what each person sees; they are not access control, and a link or ID still opens someone else's content. See [known limitations](docs/known-limitations.md).
- **Remote access**　Use Settings → Remote access to enable LAN access or set up a stable public address. Managed tunnels are off by default. Enable login, delegate the domain to Cloudflare, wait for activation, then provide an API token with `Zone:Read`, `Cloudflare Tunnel:Edit` and `DNS:Edit`. Choose a domain and prefix to configure the tunnel, DNS and `cloudflared`. Connected status requires a public `/up` check. Unexpected exits trigger retries. Reconnect manually after disconnecting or restarting the kernel. Disconnecting retains the cloud configuration for reuse.
- **External forwarding**　Run your own client, forward only to the local HTTP port, preserve Host, overwrite forwarding headers and disable stream buffering. Add an address such as `https://desk.example.org` in the panel. Only verified HTTPS addresses join the automatic allowlist and notification choices. Smart links at `/go` prefer LAN by default. Go back to choose the public link if blocked. Notifications prefer the managed tunnel, then the first healthy external address, then the local address. Existing nonempty addresses stay in manual mode.
- **Sessions**　With login on, every `/api/*` route except `POST /api/login`, `POST /api/logout` and `GET /api/auth/state` requires a valid signed cookie, while static pages stay publicly reachable. Passwords are stored as salted scrypt hashes, and 5 consecutive failures for the same IP and username lock it for 60 seconds. See the [login implementation](src/auth.mjs). Login adds no transport encryption to plain HTTP.
- **Engines and tools**　By default `hermes-acp` inherits the model configuration and global `mcp_servers` of the current Hermes profile (`HERMES_HOME`, default `~/.hermes`); when an Agent sets a non-empty `profile`, `hermes-acp` launches an isolated child process for that Hermes profile so skills, memory, and global MCP stay separated. The kernel additionally injects a separate tool token into each session and revokes it when the session is removed. Check an engine's existing permissions before starting a task; a Git worktree only isolates code changes.
- **Local data**　Each data directory is limited to a single instance by `kernel.lock`. `--data-dir` and `--init` refuse to write into `~/.hermes-web-ui/plugins/**`. Protect the local databases and backups, especially the channel credentials stored after enabling external notifications.

## Documentation index

| Document | What to look up |
| --- | --- |
| [CHANGELOG.md](CHANGELOG.md) | Recent changes and past versions |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development environment, build and commit requirements |
| [CONTRIBUTORS.md](CONTRIBUTORS.md) | Public repository contributors and acknowledgments |
| [SECURITY.md](SECURITY.md) | Network boundary, credential handling and private reporting channel |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Runtime invariants, kernel modules, tools, knowledge base and notifications |
| [README fact-check list](docs/readme-fact-check.md) | Item-by-item check of UI entry points, scope, commands and screenshot sources |
| [harnesses/README.md](harnesses/README.md) | How engines plug in, sign-in, capabilities and timeouts |
| [docs/engine-audit.md](docs/engine-audit.md) | Multi-engine tests, failure recovery and retest steps |
| [docs/errors.md](docs/errors.md) | Registry of JSON-RPC and internal error codes |
| [docs/local-launchd-ops.md](docs/local-launchd-ops.md) | macOS LaunchAgent residency, logs, self-check and shutdown |

### Historical archive

[docs/archive/](docs/archive/) holds phase documents from before 2026-12 and may contain abandoned designs. For how things run today, the architecture document and the engine list are authoritative.

| Document | Content |
| --- | --- |
| [01-feasibility.md](docs/archive/01-feasibility.md) | Feasibility study for running standalone |
| [02-kernel-minimal.md](docs/archive/02-kernel-minimal.md) | Minimal kernel and per-session MCP injection tests |
| [03-a4-spec.md](docs/archive/03-a4-spec.md) | Unbuilt A4 phase specification |
| [04-mcp-isolation.md](docs/archive/04-mcp-isolation.md) | Abandoned Hermes profile isolation approach |
| [04-oss-alignment.md](docs/archive/04-oss-alignment.md) | Open-source benchmarking, the harness.json field table (§4.2) and the K6 build spec |
| [05-k5-contracts.md](docs/archive/05-k5-contracts.md) | K5 contract tests and fixes |

## License

[Apache-2.0](LICENSE), except for frontend files that start with an affectUI Pro notice. Those are covered by the [affectUI license](https://www.affectui.com/license). For the sources and redaction scope of historical evidence, see the [security policy](SECURITY.md).
