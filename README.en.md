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

WishRun is a **local, single-user, multi-Agent autonomous coding workbench**. You state the goal in a topic, add constraints and check progress, while the Lead splits the work into cards and dispatches them. When a trade-off needs your judgment, a task can pause and wait for your answer. When you add a project, you first choose how it works.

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
| Four-lane board | Track cards across "To do", "In progress", "Attention" and "Done". A desktop board narrower than 420px shows one lane at a time. Use the buttons at the top to switch lanes. Cards fly between columns, and fade in when reduced motion is on. Hover the "Board" label with a mouse, or tap it on a phone, to see a summary. | [Light board](docs/assets/readme/board-light.png) |
| Task cards | New cards can be code `code`, Q&A `question`, writing `content` or deploy `deploy`. The kernel also accepts research `research` and ops `ops`. | [New card](frontend/src/components/CreateTodoModal.jsx) · [Kind definitions](src/core/text-deliverable.mjs) |
| Wish Desk | Click "Pending" in the top bar or press `⌘⇧D` to open it directly. Pick a card from the list on the left, then answer questions, review plans, accept deliveries, add notes or put cards aside on the right. | [Wish Desk](frontend/src/components/CardDeckStage.jsx) · [Image comparison](frontend/src/components/CardDeckMedia.jsx) |
| Dependencies and concurrency | Name prerequisite cards with `dependsOn` in RPC or `depends_on` in MCP. A build is dispatched only after its prerequisites finish and a slot is free. | [Orchestrator](src/core/orchestrator.mjs) |
| Isolated Git worktree | In `repo` mode every code card has its own branch and working directory, and changes can be inspected file by file. | [Diff tab](docs/assets/readme/card-diff.png) |
| Deterministic test gate | A code card runs the project's configured test command in its own worktree or the chosen folder, and records the exit code, duration and an output summary. | [Gate runner](src/core/gate-runner.mjs) |
| Cross-engine independent review | The Reviewer can use a different engine from the Developer. For `repo` code cards the verdict is bound to a commit, and a regular merge checks HEAD and uncommitted changes. | [Card overview](docs/assets/readme/card-detail.png) |
| Auto-merge | `repo` projects can merge automatically after approval. Merges into the same repository queue in order, and cards waiting together share one full test run. Deployments that require human approval still need confirmation. | [Merge logic](src/core/orchestrator.mjs) |
| Multiple engines | Harness manifests connect three families of command-line engines: ACP, stream-json and Pi RPC. Check for CLI updates under "Settings → Agents & engines". Supported installations offer a one-click update followed by an automatic preflight check. Other installations show manual update instructions. | [Engine list](harnesses/README.md) · [Update options](src/harness/update-specs.mjs) |
| Agent team and models | Configure preferred and fallback models for the Lead, Developer and Reviewer. Reasoning levels follow the capabilities each model reports. | [Model picker](docs/assets/readme/composer-model.png) |
| Topics and the Lead | Each topic keeps its conversation, brief and linked tasks. With AUTO on, phase changes, questions and failures on linked cards can wake the Lead. The Lead can draw bar charts, line charts and step flows in its replies. | [Lead workspace](frontend/src/components/WorkbenchView.jsx) · [Visual blocks](frontend/src/components/VisualBlock.jsx) |
| Shared knowledge base | With memory enabled, a new session loads the active global, current-project and current-Agent memories within a budget. You can read the source text and merge duplicate entries. | [Knowledge base](frontend/src/components/DocsMemoriesView.jsx) · [Memory home](src/core/memory-home.mjs) |
| External notifications | Under "Settings → Notifications", enable the Feishu custom bot or ServerChan (enter a SendKey to push to WeChat). Both channels share event switches. Cards that need action use "Decision needed" or "Deployment approval". You can also subscribe to build, gate and merge failures and successful merges. | [Notifications and dedup](docs/ARCHITECTURE.md#外部通知) · [ServerChan channel](docs/notifications-serverchan.md) |
| Schedules | Under "Schedules", set one-off, hourly, daily or weekly triggers in Beijing time. A trigger can start a task card or send a wake-up message to a topic. When a topic has AUTO off, the message is only recorded. | [Schedule form](frontend/src/components/SchedulesView.jsx) · [Schedule engine](src/core/schedule-engine.mjs) |
| Quota monitoring and diagnostics | Detects quota sources that can be added on this machine and refreshes usage per source. See why dispatching paused under "Quota & usage → Quota pauses → Pause history", and check the runtime environment under "Settings → Advanced & diagnostics". | [Quota & usage](frontend/src/components/QuotaView.jsx) · [Advanced & diagnostics](frontend/src/components/SettingsView.jsx) |
| Optional login and security boundary | Listens on the local machine only by default. Single-user login can be enabled, and the MCP bridge always stays on the loopback address. | [Security policy](SECURITY.md) |

## Task acceptance

During a build, the board shows a short progress update from the Agent. Open task details for the full update and its timestamp. When a decision needs your input, open **Wish Desk** to compare options, trade-offs and evidence. You can request an independent, read-only critique on a plan card. For paired screenshots, view both side by side, drag the divider to compare the same area or toggle between before and after.

When creating or editing a project, you can enable "Require confirmation for frontend UI changes" (`requireUiConfirm`, off by default). With this setting on, detected UI source changes pause auto-merge until you confirm. Attaching an image alone never triggers this check. In Git projects, you can confirm the before-and-after screenshots during the build. If the worktree stays clean and the commit, UI diff and screenshots are unchanged, the card can proceed to independent review once the gate runs and passes, without a second UI confirmation. After a successful auto-merge, Wish Desk keeps a read-only summary card.

In **Git repository (`repo`) mode**, open a code card's "Overview & checks". The SHA next to the independent review verdict identifies the commit the review covers. If the worktree has uncommitted changes or HEAD has moved, a regular merge cannot reuse the earlier approval.

When checking the gate, read the summary, the output and the exit code together. Both modes can run the project tests. Without a test command, the summary shows `Skipped`, and `exit=0` then means the gate was skipped. In folder mode, accept the work by its list of changed files.

![Star Atlas favorites task detail showing the Developer, the Reviewer, a commit-bound review verdict and the test gate](docs/assets/readme/card-detail.png)

<sub>Demo data is fictional. The review verdict is an example; the gate output comes from tests actually run in a temporary repository.</sub>

Switch to "Diff" to compare the implementation and tests for the same card. When parallel tasks advance the base branch, the task timeline flags the change. Files added by other tasks no longer appear as deletions on this card. The example adds a favorites filter with checks for an empty list, favorites only and restoring the full list.

![Diff tab of the same task card, expanding the filter function and its test file](docs/assets/readme/card-diff.png)

<sub>Demo data is fictional. The diff of both files comes from a temporary Git worktree.</sub>

## Switching models in a topic

Click the model name in the Lead's input box to search models or filter by provider. If the results include the current model, it and its engine group are pinned to the top, while the Agent's fallback order stays unchanged. The switch takes effect on the next turn and does not interrupt a running session. Reasoning levels keep the upstream English values, and `default` is available when a model reports none.

![Model picker in a Lead session: the current fallback model sky-pro is pinned to the top, with reasoning levels high, medium, low and xhigh](docs/assets/readme/composer-model.png)

<sub>Demo data is fictional. After searching for sky, the current model labeled "Fallback #2" still ranks first.</sub>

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
| `todo_run_log` | Run-log rows of each task card, append-only in card order | Stored apart from the card rows and deleted with the card. Older databases are migrated automatically at startup, and reads return the same content as before |
| `kernel.sqlite` | Sessions, messages and run records | Owned by the session runtime; holds runtime state such as serial queues, final run states and unconfirmed stops |
| `settlement_outbox` and `applied_settlements` | Pending results in the runtime database and a record of processed results in the orchestration database | At startup the kernel verifies ownership and uses run IDs to apply outstanding results for topic turns, builds, reviews and merges. [Check Git manually](docs/known-limitations.md) if the process stopped after a merge but before the runtime recorded it |
| `<data-dir>/worktrees/` | Isolated worktrees of `repo` code cards | One per task branch; discarding or deleting a card reclaims only worktrees inside this directory |

`infinite-code.sqlite` runs in WAL mode and its connection uses `synchronous=NORMAL`. A process crash or kill loses no committed data; after a power cut or an operating-system crash the last few commits not yet synced can be missing, and the database reopens at a slightly earlier consistent state. Each data directory is limited to a single instance by `kernel.lock`. The kernel backs up both databases every day and keeps the latest 3 sets on this machine. For upgrade migration, backup and restore, see [LaunchAgent operations](docs/local-launchd-ops.md).

### Task card pipeline

1. **Dispatch**: a card leaves the queue once all its prerequisites are done and a build slot is free, and goes to its executing Agent; project tasks default to the project's dedicated Developer. A `repo` code card gets its own branch and worktree, while `workspace` mode works directly in the project directory.
2. **Build**: the Developer implements the change in that working directory. When it lacks the information to decide, it can call `ask_user` to pause until the Lead or the user answers.
3. **Test gate**: the project test command runs in the same working directory, recording the exit code, duration, an output summary and the HEAD it ran on. In a Git project that provides a `test:affected` script, only the affected tests run before the review, and passing them does not count as a full pass. For a project with a test command, merging requires a full test run on the merged result that exited with 0; the kernel runs it first if there is no such result yet. Without a test command the gate is recorded as `Skipped`, which means skipped, not passed.
4. **Independent review**: the Reviewer checks the change read-only in a separate session, and the verdict is bound to a commit SHA. Once the worktree has uncommitted changes or HEAD moves, a regular merge cannot reuse that verdict. When the review asks for changes, the card goes back to the Developer automatically; after more consecutive reworks than the limit (3 by default) it waits for a decision.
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

- **Dependencies and concurrency**: `depends_on` forms the task dependency graph. Cards with unfinished prerequisites wait in the build queue and unlock automatically once the prerequisites are done. The global build concurrency limit defaults to 2, and slots are reserved synchronously before dispatch; one dedicated Developer can work on several cards at once.
- **Isolation**: every `repo` code card has its own branch and worktree, and cards never share a working directory. A project's dedicated Developer cannot be dispatched to another project.
- **Auto wake-up**: with AUTO on in a topic, phase changes, questions and failures of its cards wake the Lead to keep going, and each wake-up is recorded in the wake log.
- **Watchdog and stall self-healing**: stalls are detected from session heartbeats and tool activity. A silent build session is stopped and the card returns to To do with its worktree and branch kept; a silent review returns to awaiting review; a model route that produced no output is also put on cooldown.
- **Model selection and repeat reviews** — If a recent quota snapshot shows the preferred model is out of quota, the scheduler favors an available fallback before starting. It honors explicitly pinned configurations. By default, the scheduler prefers a review model from a different family than the build model. You can turn off "Cross-family review" in the Reviewer's settings. After rework, the Reviewer receives the last verdict and a summary of changes and still checks the full diff.
- **Failover and cooldown**: model failures are classified to decide whether switching helps. If so, the Agent moves to the next configuration in its fallback chain (up to 8 per Agent). A failed route cools down for 60 minutes by default, or 360 minutes when quota is spent.
- **Quota gate**: quota probes refresh usage periodically. A quota pause stops dispatching and is recorded in the pause history; the queue resumes after recovery.
- **Schedules**: one-off, hourly, daily or weekly rules fire in Beijing time, and both the web form and the `create_schedule` / `update_schedule` MCP tools target task cards or topics. Quota or rate-limit failures can be retried later according to `retry_after`. The collapsible "Scheduled" section at the top of "To do" shows topic numbers before titles. Search the board for `T-05` to find topic 5 or `#5` to find task card 5.
- **Startup recovery and hygiene**: at startup the kernel settles runs interrupted last time and restores queue entries. At startup and in the daily maintenance tick it sweeps regenerable temporary artifacts; see [software hygiene](docs/hygiene.md).

### Sessions and tools

- **Session identity**: the kernel issues a separate MCP token to each session, resolves the caller's session and role from the token, and revokes it when the session is removed.
- **Tool boundaries**: the 53 native MCP tools are defined by a single list in `src/core/mcp-tools.mjs`, in nine groups: projects and Agents, task cards, topics, system, memory, schedules, documents, declarative cards and interactive artifacts. Write operations are open to the Lead by default (including `delete_todo`, which reuses the safe stop, unconfirmed-stop guard and cascade cleanup path, `create_card`, which creates declarative cards with host-authoritative facts, and `wait_for_external`, which has the kernel wait for the GitHub CI of a given commit and wake the topic once when it is settled); task card sessions can call only the write tools explicitly allowed to them, within their card and project scope (including `update_todo_progress`, which lets an active build session report concise progress on its own card only, `write_todos`, which keeps that card's to-do list, and backward-compatible multi-question/tradeoff/evidence `ask_user`, while denying reviewers and read-only roles), and read-only tools (including `get_topic_messages`, which paginates full topic transcripts within caller scope, plus `list_cards` / `get_card` / `get_delivery_snapshot`) also return only what the caller may see.
- **Read-only review**: review sessions on ACP engines answer permission requests with a read-only policy, refuse write operations, and parse engine-specific read-only tool and command shapes by manifest (including `antigravity-cli` read-only commands and the kernel read-only MCP tool allowlist).
- **Topic identity, ownership and context**: each topic gets a permanent sequential number `T-xx` (never reused on delete, kept quiet in the sidebar until hovered, focused or opened in the context menu, searchable in the command palette with exact-number lookup, fault location and one-click diagnostic copy, omitted from the chat header so the topic title leads, and included in fault events, kernel logs and external notifications) together with a snapshot `lastError` of its latest unresolved run fault. New topics start independent, can be assigned from the sidebar topic context menu with the board following the change, and receive three-state Lead triage guidance when projects exist. When `INFINITE_CODE_AUTO_COMPACT=1` is enabled (off by default), automatic compaction runs in the background after a settled Lead turn if the queue is empty and context reaches the warning threshold, queueing incoming messages and wake-ups while compacting.
- **Visual blocks in chat**: for trends, comparisons of a single metric or multi-step progress, the Lead can draw a bar chart (`bar`), a line chart (`line`) or a step flow (`steps`) in its reply, and you can expand the data. Comparisons of several options still use Markdown tables. The reply length limit counts prose only, not visual blocks. Turn off "Visual blocks in Lead chats" (on by default) under "Settings → General → Chat defaults" and the Lead stops drawing from its next reply. Existing charts still show.
- **Engine version following and connection sync**: all 12 ACP engines follow the locally installed CLI version in real time (checked before each call plus a 20-second background poll; local updates take effect without restarting the kernel, replaced processes exit after draining in-flight turns, startup or auth failures surface without falling back to the old version, and `INFINITE_CODE_FOLLOW_LOCAL=0` disables following). `dsh-acp` additionally checks its resident connection's model options and auth fingerprint against refreshed catalogs, restarts the connection safely when idle, and re-probes, reconnects and retries once on stale model-option rejections.
- **Memory and knowledge base** — With memory enabled, a new session prioritizes active global, project and Agent conventions and key constraints, then uses the remaining budget for memories relevant to the task or topic. Workers can propose new memories. Project-level ones take effect directly, while global ones need approval. Long content is saved as knowledge base documents, indexed by project, topic and card. Under "Settings → Security & data", you can see how many documents the last daily cleanup deleted or skipped and why it kept them.
- **Interactive artifacts**: Agents can publish a finished static web directory to "Artifacts" in the knowledge base, and each publish creates a new version that never changes. You can preview it in the workbench, switch versions, download a ZIP or copy a preview link that works for 1 hour. Pages must be self-contained with no CDN links, and projects such as React apps have to be built first. Previews run in an isolated sandbox; see [known limitations](docs/known-limitations.md).
- **Skills and scripts**: team skills `.agents/skills/<name>/SKILL.md` and scripts `.agents/tools/<name>` are committed and reviewed with a task card, and after merging into the base branch they appear in the prompt index of later cards.
- **Repository browser**: the directory tree lists only files tracked at HEAD. Non-Git directories, nested repositories and empty repositories fall back to a file-system walk. Commit diffs show old and new line numbers and share the line wrapping setting with task card diffs.

### Security and deployment

- **Network**: HTTP listens only on `127.0.0.1` by default. LAN access must be turned on explicitly and still validates Host and Origin. The MCP bridge always listens on the loopback address only, and single-user login can be enabled.
- **Cross-project isolation**: a dedicated Developer serves only its own project, and memory writes and document reads are narrowed to the project.
- **Public surface**: the [privacy scan](scripts/privacy-scan.mjs) guards the public surface of committed files; the public export tree reads only committed content and leaves out evidence and internal audit files.
- **Residency and self-check**: on macOS a LaunchAgent can keep the kernel resident. `scripts/deploy-release.mjs` builds a chosen commit into its own release directory before switching, and goes back to the previous version when the new one does not keep answering. `--doctor` checks Node.js, the build output, the data directory, the registry and the engine CLIs read-only; see [LaunchAgent operations](docs/local-launchd-ops.md).

### Workbench frontend

The workbench is a React 19 single-page app that receives kernel events over SSE and requests incremental board and topic updates through `get-state` using digests of the snapshot it holds, falling back to full snapshots on initial load, reconnect, view changes, errors and periodic reconciliation. On desktop, the sidebar width, composer height and task-card drawer width can be resized with pointer drag or the keyboard (clamped to the viewport and persisted locally); the sidebar keeps topic numbers `T-xx` quiet until hovered, focused or opened in the context menu alongside fault dots, unread-reply dots and a "Needs a look" filter, while the chat header leads with the topic title (with ownership assignment consolidated in the sidebar context menu) and offers one-click diagnostic copy. Task details include overview and checks, a diff tab and the conversation; the diff tab offers line numbers, an added/removed column and a wrap toggle. The quota page warns when consumption runs ahead of pace, projects bound to a GitHub repository show a GitHub badge with an external link, and the role picker in Agent settings can show custom roles. Dialogs such as new card, new project, the folder picker and Wish Desk share one focus manager, and all pages share the same Markdown renderer. Screens up to 860px wide use a phone layout. The buttons at the bottom are Topics, Board, Team, Quota and More, and More holds Schedules, Knowledge, Settings, search and Wish Desk. A topic chat keeps the bottom buttons, so you can switch straight to another page. Each press of the back key closes the top layer, and in a chat it returns to the topic list. The number on Topics counts topics with unread replies, and the number on Board counts decisions waiting for you.

### Version history

| Common tasks | 0.2.13 (2026-12-25) | 0.2.14 (2026-12-26) |
| --- | --- | --- |
| Switch pages on a phone | The bottom buttons are Workbench, Agent, Schedule, Knowledge and Quota, and a topic chat has none | The bottom buttons are Topics, Board, Team, Quota and More, and they stay available in a chat |
| Read a long reply from the Lead | Key points look like the rest of the text | Decisions for you and the most important conclusions get a soft tint that follows the theme |
| Wait for GitHub CI | The Lead has to keep checking | The Lead hands the wait to the kernel, which wakes the topic once when CI is settled |
| Run short of memory on macOS | New builds, reviews and tests start as usual | Idle sessions close earlier. When memory is critically short, new builds, reviews and tests wait, then continue on their own once it recovers |
| Let an Agent look up a task through MCP tools | Tools return the details of the whole card and use up more context | Tools return a summary by default, and the full text on request |
| Compare a task branch with its base branch | Recalculated every time, one git command after another | Reused for 3 seconds while the commits stay the same, and independent read-only git commands run at the same time |

See [CHANGELOG.md](CHANGELOG.md) for the full list of changes.

## Brand and visuals

**Wish it. Run it.** (念起，即行。)

Wish-first entry with 30 years of big-tech engineering delivery. Not sure how to write a spec? The AI chief interviews your wild idea, sharpens it, and ships launchable code. WishRun gives a single developer an "AI engineering team". In **Git repository (`repo`) mode**, code cards are isolated per task, you can verify the test output and the commit a review covers, and you can roll back with Git yourself after a merge.

The [star-ring logo](web/logo.svg) comes with its own light backing plate. Use it as is on light backgrounds; on dark backgrounds keep the plate and outer rim so the outline stands out. When it should follow the text color, inline the [monochrome version](web/logo-mono.svg), whose color is controlled by `currentColor`. The [planet icon](frontend/src/components/BrandIllustrations.jsx) inside the workbench follows the theme colors.

| Brand design reference | Usage |
| --- | --- |
| Cream `#FCFFE7` × leaf green `#67B970` | Cream is kept for large background areas; leaf green is for buttons, selected states and accent blocks. Text on a green fill must be dark. |
| Text | Body text uses ink green `#16261A`, secondary text uses `#4E6B55`. Avoid setting body text in leaf green on cream. |
| Dark mode | Background `#10190F`, card surface `#17231A`, text `#F3F8E0`. Neutrals keep a warm or green tint; pure white and pure black are not used. |
| Typography and space | Headings use a serif face, body text a sans-serif face. Large containers have a 16px radius, controls 8–12px, and layers are separated by soft warm shadows and generous whitespace. |

The brand name exists only in English, `WishRun`, and all UI copy comes from the i18n `brand.*` keys. The package name, repository directory, MCP server name, the `INFINITE_CODE_*` environment variable prefix and the `~/.infinite-code` data directory keep the original identifier `infinite-code`, so the rename does not affect existing data or scripts.

The UI uses the [Moon palette](frontend/src/lib/theme.js) by default. The first screenshot and the one below show its light and dark themes; the actual colors are defined in the [theme styles](frontend/src/styles/tokens.css).

![Dark board with the Star Atlas favorites conversation and four-lane task progress on one screen](docs/assets/readme/board-dark.png)

<sub>Demo data is fictional. The dark board uses the same tasks as the light one at the top.</sub>

## Command-line flags and environment variables

| Flag or environment variable | Default | Description |
| --- | --- | --- |
| `INFINITE_CODE_HOME` | `~/.infinite-code` | Root directory for data, logs and the workspace |
| `--host` / `INFINITE_CODE_HOST` | `127.0.0.1` | HTTP listen address; setting `0.0.0.0` explicitly listens on all IPv4 interfaces |
| `--allowed-hosts` / `INFINITE_CODE_ALLOWED_HOSTS` | empty | Comma-separated extra host names, merged with the Host allowlist in Settings. Add a custom domain here to access through it; allowlist changes in Settings take effect after a restart |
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
| `--set-password [--username <name>] [--enable-auth]` | off | Set the password and invalidate old sessions. The password is read only from stdin or `IC_PASSWORD`; in a terminal it is entered twice without echo. Passing a password on the command line is refused with exit code 2 |
| `--disable-auth` | off | If you forget the password, turn off login locally; the username and password hash are kept |
| `--trust-proxy` / `INFINITE_CODE_TRUST_PROXY=1` | off | Trust the proxy's `X-Forwarded-Proto` and `X-Forwarded-For`; enable only behind a trusted proxy |
| `INFINITE_CODE_FOLLOW_LOCAL=0` | follow | Turn off [following the locally installed engine version](harnesses/README.md#本机版本跟随): npx manifest engines launch their pinned version, and a running engine process does not switch when the local install is updated. A rollback switch only; takes effect after a restart |
| `INFINITE_CODE_AUTO_COMPACT=1` | off | When enabled, runs background automatic compaction after a settled Lead turn if the queue is empty and context reaches the warning threshold; off by default |
| `INFINITE_CODE_MERGE_TRAIN_MAX` | `4` | How many queued cards of one repository may share a full test run and merge together, 16 at most. With 1, cards are tested and merged one at a time; takes effect after a restart |
| `INFINITE_CODE_ACP_IDLE_CLOSE_MS` | `900000` | Milliseconds an engine session may sit unused before it is closed to free memory; the next message restores the same session. Sessions of finished tasks close right away. 0 turns both off. Applies to Claude ACP only by default, takes effect after a restart, see [known limitations](docs/known-limitations.md) (Chinese) |
| `INFINITE_CODE_ACP_IDLE_CLOSE_ENGINES` | empty | Comma-separated Harness IDs or engine names whose idle ACP sessions are closed as well. The engine must advertise both closing and restoring sessions; does not apply to Hermes |
| `INFINITE_CODE_HOST_PRESSURE_GUARD=0` | on | Turn off memory protection. By default, when macOS runs short of memory, idle sessions close earlier (after 1 minute unused); when it is critically short, new builds, independent reviews and test gates wait and continue on their own once memory recovers. Running work is not affected. Inactive on other systems; takes effect after a restart |

## Development and testing

```bash
npm ci --prefix frontend
npm run build:web
node --check main.mjs
npm test
node scripts/redact-evidence.mjs
```

`web/dist/` is not committed. The [build check](scripts/ensure-web-dist.mjs) runs before the kernel starts listening and in the `pretest` step of `npm test`. When `index.html`, `app.js` or `app.css` is missing, empty, or older than the frontend sources, the build config, the lockfile or `src/shared/`, the check rebuilds synchronously with the current Node.js and exits on failure. One-off CLI commands do not trigger a build.

`npm test` runs the full suite. The first line of each test file, `// @tier unit`, `// @tier integration` or `// @tier render`, says whether it is a unit, integration or render test. The three tracks run at the same time and cover every file exactly once. To run a single track, use `npm run test:unit`, `npm run test:integration` or `npm run test:render`. If the line is missing or wrong, the [track check](scripts/test-tiers.mjs) fails and says what to write.

`npm run test:smoke` covers a small set of core paths in about 20 seconds, handy while you are still changing code. Passing the smoke tests is not a full pass and cannot replace the full run before a merge.

`npm run test:cached` is a full run as well, but unit and integration tests whose inputs have not changed keep their last passing result. Render tests always run. The [result cache](scripts/test-cache.mjs) is off by default, and the last line of the output says how many files ran and how many kept a result.

Use `npm run test:affected -- --list` to preview the test files affected by your Git changes and `npm run test:affected` to run them. By default, the comparison starts at the common ancestor of the current commit and `main` and includes untracked files in the worktree. Code changes always bring the smoke tests along. When a change reaches too many tests, only the closest render tests run, and `strategy` in the `--json` report says which range was chosen. If the impact is unclear, the full suite runs. An empty selection exits with code 2 in execution mode.

Run `npm run test:profile` for a [timing profile](scripts/test-profile.mjs). It lists the 20 slowest files with pass, fail and skip counts and saves the full JSON report in the system temp directory by default. File times include the wait for a render slot and overlap when files run concurrently. Use `npm run test:profile -- --suite render --top 10 --out render.json` to profile just the render suite and choose the report path. You can also specify test files, as in `npm run test:profile -- test/readme.test.mjs`.

### Reproducing the README screenshots

After installing the frontend dependencies, you need a local Chromium or Chrome, Chinese fonts, and Python 3 with Pillow. Pillow is used only for PNG palette compression. If no browser is detected, set `INFINITE_CODE_CHROMIUM` to the absolute path of the executable.

```bash
node scripts/readme-shots.mjs
```

The [screenshot script](scripts/readme-shots.mjs) uses a random loopback port, a fresh browser profile, a temporary `--data-dir` and `--no-engine`. It first checks the database path the kernel reports, then configures 3 sample Agents over HTTP RPC and creates 1 project, 2 topics and 6 task cards. The card phases, conversations and review examples needed for the offline demo are written only to the temporary database, and no model is called. The Git diffs and test output come from the temporary project.

The script drives the real UI at 1440×900 with 2× scaling and checks page text, dimensions and file sizes. The 5 PNGs are first written to a temporary directory on the same file system, and only after all pass do they replace [docs/assets/readme/](docs/assets/readme/) in one step. Updating an existing gallery requires a macOS or Linux file system that supports atomic directory exchange. The target directory is re-checked before the exchange, and if the old directory turns out to contain unexpected files afterwards, the script first tries to roll back. If the new images are published but cleaning up the old ones fails, the script reports the path of the full backup.

Times, commit hashes and font rendering may vary with the environment. By default the redaction script scans only text in `evidence/`; check every image by hand before committing.

The existing [general rendering check](scripts/a3-screenshot.py) uses Python Playwright and can be run on its own with `python3 scripts/a3-screenshot.py --spawn --themes light,dark --out-dir /tmp/ic-ui`.

## Security boundaries and known limitations

- **Network and login**　By default the workbench listens on the local machine only and login is off. On first use, set a username and password, then turn on "Settings → Security & data → Login protection → Require login". The same area lets you change the password, adjust the session lifetime or sign out all sessions, and saving takes effect immediately. Login is no substitute for a network boundary. LAN mode still validates Host and Origin and is meant for trusted networks only; do not expose it directly to the public internet. See the [security policy](SECURITY.md).
- **Sessions**　With login on, every `/api/*` route except `POST /api/login`, `POST /api/logout` and `GET /api/auth/state` requires a valid signed cookie, while static pages stay publicly reachable. Passwords are stored as salted scrypt hashes, and 5 consecutive failures for the same IP and username lock it for 60 seconds. See the [login implementation](src/auth.mjs). Login adds no transport encryption to plain HTTP.
- **Engines and tools**　By default `hermes-acp` inherits the model configuration and global `mcp_servers` of the current Hermes profile (`HERMES_HOME`, default `~/.hermes`); when an Agent sets a non-empty `profile`, `hermes-acp` launches an isolated child process for that Hermes profile so skills, memory, and global MCP stay separated. The kernel additionally injects a separate tool token into each session and revokes it when the session is removed. Check an engine's existing permissions before starting a task; a Git worktree only isolates code changes.
- **Local data**　Each data directory is limited to a single instance by `kernel.lock`. `--data-dir` and `--init` refuse to write into `~/.hermes-web-ui/plugins/**`. Protect the local databases and backups, especially the channel credentials stored after enabling external notifications.

## Documentation index

| Document | What to look up |
| --- | --- |
| [CHANGELOG.md](CHANGELOG.md) | Recent changes and past versions |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development environment, build, tests and commit requirements |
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

[Apache-2.0](LICENSE). For the sources and redaction scope of historical evidence, see the [security policy](SECURITY.md).
