# Changelog

All notable changes to this project are documented here. The format loosely follows
Keep a Changelog; versions follow SemVer.

## [5.2.1] — 2027-01-02

Root-cause elimination of keep-warm ping races when a user sends, retries, or edits a message right around a scheduled keep-warm boundary:

- **Turn-scoped `inspectTurnTail` usage isolation & monotonic `lastTouchAt` (`src/trajectory.mjs`, `src/scheduler.mjs`)**:
  - Previously `inspectTurnTail()` scanned the last 8 steps backward without stopping at the latest `USER_INPUT` / `CHECKPOINT` turn boundary. When a newly submitted user turn was briefly exposed as `IDLE` before `PLANNER_RESPONSE` attached `modelUsage`, `settle` inherited the *previous* turn's timestamp (~minutes old), rewound `lastTouchAt` backward, and computed `nextPingAt` in the past—firing an immediate keep-warm ping into the user's fresh turn.
  - `inspectTurnTail()` now bounds `turnUsage` and `turnUsageTimestamp` strictly after the latest non-ping turn boundary, tracks `unansweredUserTurn`, and enforces monotonic `lastTouchAt = Math.max(prevTouch, ...)` so `lastTouchAt` never rewinds and `nextPingAt` is suppressed while a user turn awaits an assistant response.
- **Pre-queue synchronous `lastClientSendAt` & `lastUserRevertAt` barriers (`sidecars/ember/main.mjs`, `src/actions.mjs`, `src/state.mjs`, `src/scheduler.mjs`)**:
  - Renderer `SendUserCascadeMessage` template capture (`template`), `manual-compact`, and `pause-conversation` events now stamp `record.lastClientSendAt` (and `manualCompactInflight` / `paused`) synchronously in memory *before* entering the `serialize` queue, allowing an already-running `tick` awaiting RPC I/O to abort before sending a ping.
  - Added `CLIENT_SEND_BARRIER_MS` (25 s) and `USER_REVERT_GRACE_MS` (20 s) across `tickConversation()`, `decide()`, `computeNextWakeMs()`, `verifyLiveIdleBeforeMutation()`, and pre-send `runPing()`.
- **Same-index Retry / Edit causality detection (`src/scheduler.mjs`)**:
  - `hasUserTurnAdvanced()` now detects both `lastUserInputStepIndex` changes and same-index message retries where `summary.lastUserInputTime` advances beyond `Math.max(prevInputAt, settledAt, compactAt) + 500ms`.

## [5.2.0] — 2027-01-01

Zero-idle-I/O CQRS architecture, Mode B active long-task hot-compact relay, high-signal semantic memory anchors (`anchor.md` + Named Tracks), and Per-Target dual-mode floating console:

- **Zero-idle-I/O event-driven core & Named Pipe IPC (`src/scheduler.mjs`, `src/ipc.mjs`, `src/audit.mjs`, `src/state.mjs`)**:
  - Disarmed, hibernating, and `< 120K` conversations sleep at `Infinity` with zero 1 Hz timers and zero background disk writes.
  - `Stop` hook wakes the sidecar directly over an authenticated Named Pipe / Unix domain socket (`src/ipc.mjs`), and CLI commands talk IPC-first with lock-guarded offline fallback.
  - Replaced synchronous audit tail reads and repeated `cascadeConfig` blobs with an in-memory async audit ring (`createAuditRing`) and deduplicated `state.json` config packing.
- **Mode B active long-task hot-compact & auto-resume relay (`src/scheduler.mjs`, `src/mailbox.mjs`, `hooks/pre-invocation.mjs`, `hooks/stop.mjs`)**:
  - Added non-inverting context watermark awareness (`160K` soft / `180K` voluntary stage boundary / `230K` strong reminder / `260K` cache-cliff warning; `>= 300K` degrades safely to silent flush).
  - When an active main-scope task writes `next_action: relay` into `scratch/anchor.md` at a clean stage boundary (`fullyIdle: true`, verified `anchorSig` signature, hot cache), Ember runs `/compact` while the prefix is still cached, restores the semantic anchor + mechanical file index via atomic mailbox, and resumes execution automatically (capped by `maxAutoResumesPerUserTurn`).
  - Removed the legacy 6-minute idle heavy-compaction steal (`heavyCompactIdleMinutes`); idle sessions inside their budget window keep warming peacefully under Mode A until `last_hot_slot`.
- **High-signal semantic memory anchor & Named Tracks (`src/memory.mjs`, `src/fingerprints.mjs`, `src/anchor-view.mjs`, `rules/AGENTS.md`, `skills/`)**:
  - Per-conversation `scratch/anchor.md` (`<= 2.5 KB`) with Epoch generation tracking, physical Tombstone section (`[superseded:E<N>]` filtering), and automatic stale-anchor demotion when `anchor.md` predates the latest human turn before compaction.
  - Explicit island isolation by default (`tracks: []`, `borrow_sessions: []`), optional Named Tracks (`inbox.md` draft pool -> `anchor-review` quality gate -> `memory.md <= 6 KB` with `[STALE-CHECK]` SHA-1 line-fingerprint verification), and `anchor-pivot` workflow pivot protocol.
  - Strict three-tier scope boundary: `main` read/write, `/btw` (`side_question`) read-only parent anchor inheritance, and `subagent` full exemption.
- **Per-Target Browser-WS dual-mode Shadow DOM console (`src/cdp.mjs`, `src/inject.mjs`, `src/ui-state.mjs`, `assets/capsule.js`)**:
  - Attaches independently to every open Antigravity chat window, switches seamlessly between a compact pill/popover and a wide dual-column console (Keep-Warm + Anchor/Tracks), and pushes time-invariant snapshots with zero anchor disk reads while collapsed.
  - Removed the legacy HTTP Aux Pane server (`src/panel.mjs`, `src/api.mjs`, `src/sidecar-ui.mjs`) and 6-hour background GitHub polling (`src/update.mjs`) in favor of zero-outbound operation and on-demand `ember update`.

## [3.6.6] — 2026-12-29

Root-cause upstream connectivity gate, stateful offline flag recovery, transient retry cancellation, and orphaned keep-warm self-healing:

- **Pre-mutation read-only `GetLoadCodeAssist({ forceRefresh: true })` connectivity gate + `state.network.offline` (`0 / 1`) Flag (`src/ls.mjs`, `src/state.mjs`, `src/scheduler.mjs`, `src/ui-state.mjs`)**:
  - Previously `probeQuota()` relied on `GetUserStatus({})` and `RetrieveUserQuotaSummary({})` without `forceRefresh`, both of which return the Language Server's in-memory cache (`HTTP 200`) even during a total network/proxy drop (`loadCodeAssist: EOF`).
  - Idle 5-second ticks perform zero upstream network probes; right before an actual trajectory mutation (`runPing` or `runCompact`) while hot cache headroom still exists, Ember executes a zero-token, zero-quota `GetLoadCodeAssist({ forceRefresh: true })` check through the Language Server's own Go HTTP/TLS/proxy client (shared 15 s healthy cache across sibling panes).
  - Any pre-send probe failure, `GetUserStatus` / `RetrieveUserQuotaSummary` transport error, mid-ping network error, or user turn ending in a terminal network error immediately latches `state.network.offline = true` (`Flag = 1`), blocking all trajectory mutations across all panes and polling read-only inside the remaining hot window until connectivity recovers (`Flag -> 0`) or the cache expires cleanly into `network_offline` hibernation.
- **Cancel 7-minute transient retry loops (`ERROR_EFFECT_RETRY_TRANSIENT`) & always revert failed pings (`src/ls.mjs`, `src/ping.mjs`)**:
  - When connectivity drops mid-ping, Antigravity's Language Server appends Attempt 1 `ERROR_EFFECT_RETRY_TRANSIENT` within ~1 s and stays `CASCADE_RUN_STATUS_RUNNING` for ~7 minutes across Attempts 2–8; previously `awaitExecutorIdleBeforeRevert()` timed out after 3 s and misclassified the still-retrying ping as `user_interrupted`, skipping `RevertToCascadeStep`.
  - Failed or timed-out pings now invoke `CancelCascadeInvocation({ cascadeId })` (`killBackgroundTasks: false`, preserving all background tasks and subagents) to stop the retry loop immediately and execute `RevertToCascadeStep` so zero `"Reply OK only..."` bubbles remain in the conversation.
- **Eliminate orphaned-ping `user_return` infinite window-reset loop & terminal-error false cache touches (`src/trajectory.mjs`, `src/ping.mjs`, `src/scheduler.mjs`)**:
  - `tickConversation()` and `verifyLiveIdleBeforeMutation()` now detect and self-heal orphaned Ember ping steps (`absorbOrphanedEmberPing`) rather than mistaking an un-reverted ping for a real human `user_return` that resets the 45-minute keep-warm window.
  - `inspectTurnTail()` prevents turns ending in a trailing `ERROR_MESSAGE` without fresh `modelUsage` from stamping a phantom `lastTouchAt = now`.

## [3.6.5] — 2026-12-28

Root-cause fix preventing keep-warm pings (and background compactions) from yanking the user's conversation scroll position to the bottom while reading earlier messages:

- **Pre-flight & synchronous `AutoScroll` viewport lock (`src/scheduler.mjs`, `src/inject.mjs`, `src/ui-state.mjs`, `sidecars/ember/main.mjs`, `assets/capsule.js`)**:
  - Antigravity's `AutoScroll` (`[data-testid="autoscroll-viewport"]`) treats every `CORTEX_STEP_SOURCE_USER_EXPLICIT` `USER_INPUT` step as an interactive send and invokes `forceScrollToBottom()` inside `useLayoutEffect` (flipping internal `isFollowing = true` and calling `viewport.scrollTo({ top: scrollHeight })`), which dragged users away from earlier messages whenever a scheduled keep-warm ping fired.
  - The sidecar now broadcasts pre-flight `{ type: 'mutation', kind: 'ping' | 'compact', phase: 'start' | 'end' }` lifecycle signals over CDP before `SendUserCascadeMessage` and after `RevertToCascadeStep` (mirrored via `state.mutations` for mid-ping reloads), while `assets/capsule.js` also provides an autonomous `commitLayoutEffects` DOM-commit fallback for standalone CLI `ember ping` runs.
  - `scrollGuard` instruments every visible `[data-testid="autoscroll-viewport"]` across main tiling panes, split panes, and `/btw` side-question panels: when the user is scrolled up, programmatic scroll-to-bottom jumps are suppressed before first paint and `AutoScroll.stopAutoScroll()` immediately restores `isFollowing = false` (preventing delayed `ResizeObserver` snaps or Redux `scrollPositions` pollution); when already at the bottom during an ephemeral ping, scroll offset is clamped to the pre-ping floor so the viewport never bounces into the reverted `"Reply OK only..."` turn; real user wheel/trackpad/scrollbar/keyboard scrolling, navigation buttons, and local `SendUserCascadeMessage` turns remain 100% unrestricted.

## [3.6.4] — 2026-12-28

First-class `/btw` side-question (`CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION`) pane recognition, focus tracking, and title resolution:

- **Detect `/btw` side-question panes alongside main tiling panes (`assets/capsule.js`, `src/ui-state.mjs`, `sidecars/ember/main.mjs`, `src/api.mjs`)**:
  - Antigravity mounts `/btw` side-branch conversations inside the right Aux Side Panel (`[data-side-panel-focus-scope]` / `[data-testid="side-question-tab-content"]` -> `[data-testid="side-question-tab-conversation"][data-cascade-id]`) rather than `[data-tiling-pane]`.
  - `detectPanes()`, `paneIdAt()`, and `focusedPaneOf()` now discover visible `/btw` side-question panes alongside main tiling panes, render the `主窗 · XXK | 支线 · XXK` (or `左窗 / 右窗 / 支线`) switcher bar automatically, follow focus/clicks into the `/btw` panel or tab strip immediately, and keep manual `[data-pane]` selections pinned until the user interacts with another pane.
- **Resolve real `/btw` titles from parent `annotations.sideQuestionTitles` (`src/trajectory.mjs`, `src/scheduler.mjs`, `src/state.mjs`)**:
  - Side-question summaries in `GetAllCascadeTrajectories` carry the parent conversation's raw initial prompt in `summary` while storing their real generated title on the parent trajectory's `annotations.sideQuestionTitles[sideCascadeId]`.
  - `listSummaries()` now parses `annotations` across all summaries, resolves `支线 · <title>` for `CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION` trajectories (plus custom `annotations.title` renames on regular conversations), and automatically heals any previously stored raw-prompt title on the next tick.

## [3.6.3] — 2026-12-27

Root-cause protection for conversations parked waiting on asynchronous background processes, timers, and subagents:

- **First-class background-wait protocol awareness (`src/trajectory.mjs`, `src/state.mjs`, `src/scheduler.mjs`)**:
  - When an agent delegates work to a background `run_command`, `schedule` timer, or `invoke_subagent`, Antigravity sets `status: CASCADE_RUN_STATUS_IDLE` while marking `notFullyIdle: true` / `backgroundTaskCount > 0` on `GetAllCascadeTrajectories` (and `CORTEX_STEP_STATUS_RUNNING` on the background step). During that wait, zero LLM requests reach Gemini, so the upstream KV cache still cools on its normal TTL.
  - `agy-ember` now tracks `waitingOnBackground`, `backgroundTaskCount`, and `lastBackgroundActiveAt`: keep-warm pings continue refreshing the KV cache on schedule during the warm budget window, while **automatic `/compact` (`heavy_hot_compaction` and `last_hot_slot`) is strictly suppressed** until all background work finishes and the post-wakeup turn has genuinely been idle for `heavyCompactIdleMinutes`.
  - Added a `POST_BACKGROUND_GRACE_MS` (12 s) quiet settle window when `waitingOnBackground` transitions `true -> false` (plus pre-flight live verification before `runPing` / `runCompact`) so incoming reactive wakeup executors never race a keep-warm ping or compaction.
- **Eliminate post-ping `RevertToCascadeStep` race with `postInvocationHooks` (`message_continue_check`) (`src/ping.mjs`)**:
  - Previously `pingConversation()` fired `RevertToCascadeStep` within ~10 ms of `PLANNER_RESPONSE` attaching `modelUsage` — while the Language Server executor was still `CASCADE_RUN_STATUS_RUNNING` inside `postInvocationHooks` (`message_continue_check`), aborting chained background-task wakeups that completed mid-ping and stranding their notifications in the inbox.
  - `pingConversation()` now waits for the executor to leave `CASCADE_RUN_STATUS_RUNNING` (and holds a brief settle grace when `backgroundTaskCount` drops mid-ping) while checking `isExternalInterruption()` before reverting, preserving mid-ping wakeups seamlessly.
- **Transparent UI state & manual compact guard (`src/ui-state.mjs`, `sidecars/ember/main.mjs`)**:
  - Blocks `canHotCompact` / `compact-now` while `waitingOnBackground` is active and surfaces `后台等待中 · 仅保活` + explanatory notice on heavy conversations waiting for background tasks.

## [3.6.2] — 2026-12-22

Root-cause architectural fixes for multi-replica cold-ping thrash, concurrent `PreInvocation` handoff races, compaction pool starvation, background-task wakeup protection, and running-state capsule display:

- **Stop 2-replica alternating cold-ping thrash & keep `marginal_cost` active (`src/scheduler.mjs`, `src/state.mjs`)**:
  - Previously `consecutiveCacheMisses` reset to `0` on every single warm hit, so an alternating `98% -> 15% -> 98% -> 15%` 2-replica routing pattern kept `evictionRewarmed` forgiving full-price cold reads indefinitely while explicitly skipping `pendingQuotaCheck`.
  - Added window-scoped `coldPingsInWindow` accounting: at most ONE isolated eviction miss is forgiven per warm window on a proven-warm session; any second cold ping in the same window immediately trips `cache_miss`.
  - Kept `pendingQuotaCheck` enabled on `evictionRewarmed` pings (settling `budget_floor` and `marginal_cost` without re-tripping the already-accounted single `cache_miss`), ensuring an expensive cold read still trips `marginal_cost`.
- **Race-free `PreInvocation` ledger & post-checkpoint-only handoff arming (`hooks/pre-invocation.mjs`, `src/state.mjs`, `src/scheduler.mjs`)**:
  - `saveState()` now merges concurrent `injectedAtStepIndex` markers from disk for the same `handoffAt` cycle, and `PreInvocation` records consumption in the per-conversation `handoff/<cid>.json` ledger as well as `state.json`, eliminating duplicate injections across multi-step tool loops.
  - Added `mutationInFlightUntil` guards around `pingConversation` / `compactConversation` so Ember's own pings or `/compact` calls never trigger `PreInvocation`.
  - `runCompact()` captures pre-compaction file anchors in memory before `/compact` (including >1000-step tail pages) and only persists/arms injection after a real `CHECKPOINT` succeeds; automatic hibernation writes disk breakpoints with `armed: false` on uncompacted trajectories so raw uncompacted chats never receive spurious `[ember] restored ...` banners.
- **Interruptible `/compact` & anti-starvation pool scheduling (`src/compact.mjs`, `src/scheduler.mjs`)**:
  - `compactConversation()` now detects user messages and async `CORTEX_STEP_SOURCE_SYSTEM` wakeups immediately (`user_interrupted`) and fails fast when a session sits `IDLE` without producing a checkpoint instead of blocking for 180 s.
  - `runCompact()` transitions cleanly to `ACTIVE` on `user_interrupted`, records `compactFailedAtStepIndex` on `no_checkpoint` / `compact_error` to prevent infinite 5-minute retry loops, and keeps still-hot `heavy_hot_compaction` sessions `WARM` instead of hibernating early.
  - `tick()` now executes fast non-compaction pool work (`ping` / `settle` / `hibernate`) before slow 40–60 s `compact` operations so sibling conversations are never starved past their TTL.
- **Protect async background-task / subagent wakeups in `pingConversation` (`src/ping.mjs`)**:
  - `isExternalInterruption()` now treats asynchronous `CORTEX_STEP_SOURCE_SYSTEM` steps (background command completions, subagent callbacks, timers) as live interruptions and re-checks before revert retries, preventing `RevertToCascadeStep` from deleting task wakeup notifications.
- **Honest running-state capsule pill (`src/ui-state.mjs`)**:
  - Fixed `capsuleOf()` showing `333K · 余温 00:00` while a long turn was actively running (`CASCADE_RUN_STATUS_RUNNING`); running sessions now display `对话中 · 333K · 99%` and `warmthWarm` requires `warmth.warm` so `余温 00:00` can never render.

## [3.6.1] — 2026-12-22

Harden Team mixed-pool quota handling alongside the new Team 5h + weekly quota windows:

- **Mixed-pool isolation (`src/quota.mjs`, `src/ui-state.mjs`)**:
  - When a Team account exposes numeric `5h` and `weekly` buckets for `Gemini Models` while keeping `Third-Party Models` as pay-as-you-go (no buckets), Third-Party models remain marked `adminManaged` (`Team 托管配额`) instead of borrowing Gemini's 5h quota or tripping `budget_floor` when Gemini's 5h runs low.
  - Recognized `Third-Party Models` / `third-party` identifiers in `sanitizeQuotaGroups()` and `mergeQuotaGroups()`.
- **Proto3 exhausted-zero & single-window resilience (`src/quota.mjs`, `assets/capsule.js`, `src/ui-state.mjs`)**:
  - Handled active `5h` / `weekly` quota buckets where `remainingFraction` is `0` omitted by proto3 JSON serialization (while `resetTime` is present), and formatted single-window `(5h XX%)` / `(7天 XX%)` details cleanly when only one bucket is present.

## [3.6.0] — 2026-12-20

Added built-in GitHub update notifications, one-click / CLI self-update, and reorganized bilingual docs:

- **GitHub Update Checker & Dual-Mode Self-Updater (`src/update.mjs`, `bin/ember.mjs`, `sidecars/ember/main.mjs`)**:
  - Added `autoUpdateCheck` (default `true`, configurable via UI or `ember config`) to check public `luck7x/agy-ember` Releases / Tags / `plugin.json` every 6 hours with zero conversation, machine, or quota data sent.
  - Added `ember update [--check] [--force]` CLI command and sidecar actions (`check-update`, `apply-update`, `dismiss-update`), supporting both clean `git pull --ff-only` checkouts and standalone `.tar.gz` archive updates in pure Node (`node:zlib` + POSIX ustar parser).
- **Live UI Update Prompt (`src/ui-state.mjs`, `assets/capsule.js`, `src/panel.mjs`)**:
  - Surfaced `可更新` pill badge, dismissible main-view update banner (`立即更新` / `×`), and Settings version status + `检查更新` button across both the floating capsule and native Aux Pane.
- **Documentation Archive Overhaul (`README.md`, `README.zh-CN.md`, `docs/SAFETY.md`)**:
  - Rewrote both READMEs with clean repository indexing, current v3.6 architecture details, CLI/config reference tables, and updated privacy scope.

## [3.5.3] — 2026-12-20

Root-cause fix for Google Workspace / Gemini Teams accounts (`ws-gemini-teams-standard-tier`) falsely reading `1%` quota and tripping `budget_floor`:

- **Do not fall back to legacy Codeium `1%` placeholder on Team or schema-aware accounts (`src/quota.mjs`)**:
  - Team/Workspace accounts omit numeric per-model fractions (`clientModelConfigs[].quotaInfo: {}`) and return `buckets: []` with admin-managed notices in `RetrieveUserQuotaSummary`, while `planStatus` still carries the static Codeium stub (`500 / 50000 = 1%`).
  - Added `quotaMode` (`per_model` | `buckets` | `admin_managed` | `unavailable` | `legacy`) in `parseUserStatus()` and `mergeQuotaGroups()`; `budgetPercent()` now returns `null` for `admin_managed` and `unavailable` accounts instead of reporting the bogus `1%` placeholder.
- **Automatic recovery from false `1%` trips and unmetered Team 429s (`src/scheduler.mjs`)**:
  - `tickConversation()` now automatically recovers stale `budget_floor` trips on unmetered accounts when no `429 quota_exhausted` error occurred (`lastPingErrorKind !== 'quota_exhausted'`), and clears Team `429` `budget_floor` trips once a user's own turn completes normally with usage.
- **Clear Team quota labeling & quiet renderer polling (`src/ui-state.mjs`, `assets/capsule.js`)**:
  - `buildUiState()` ignores stale `record.budgetPercent` when live `quota` reports `admin_managed`, showing `Team 托管配额` on the model subline instead of `额度 1%`, and `reportQuotaGroups()` skips empty-bucket Team summaries.

## [3.5.2] — 2026-12-17

Root-cause fix for capsule always starting minimized after Antigravity restarts and click/drag interaction resilience:

- **Cross-restart capsule UI persistence (`src/state.mjs`, `src/ui-state.mjs`, `src/api.mjs`, `sidecars/ember/main.mjs`, `assets/capsule.js`)**:
  - Antigravity binds its webview to a new ephemeral localhost port on every restart (`http://127.0.0.1:<port>`), wiping origin-scoped `localStorage` and resetting `open`, `pos`, and `view` back to collapsed defaults.
  - Added `state.ui` (`{ open, pos, view }`) persisted atomically in `state.json` via the new `ui` bridge action, with seamless cross-window/cross-restart hydration (`syncRemoteUi`).
- **Threshold-gated drag & window-level pointer completion (`assets/capsule.js`)**:
  - Deferred `setPointerCapture` until movement actually crosses `8 px` so plain clicks never invoke pointer capture or get swallowed by capture-loss quirks.
  - Attached active-gesture `pointermove`/`pointerup`/`pointercancel` listeners at window capture phase (cleaned up on release/cancel/`dispose()`), so edge clicks with slight release drift still expand cleanly alongside native `click`.

## [3.5.1] — 2026-12-17

Reliability hardening for capsule click-to-expand interaction (`assets/capsule.js`):

- Wrapped `setPointerCapture` / `releasePointerCapture` in `try/catch` so pointer-capture loss in Electron/touchpad/focus transitions can never throw and abort `toggle()`.
- Raised drag threshold from 4 px Manhattan (~2.8 px) to 6 px Euclidean (`Math.hypot(dx, dy) > 6`) and removed `pointerdown` `preventDefault()` so natural clicks never get swallowed as micro-drags.
- Added a deduplicated native `click` fallback listener on `.cap` so the card expands reliably even if `pointercancel` interrupts `pointerup`.

## [3.5.0] — 2026-12-17

Root-cause architectural fixes for stale `cascadeConfig` prefix drift, multi-conversation ping races, and multi-replica TTL collapse:

- **Live `FULL` `userConfig` synchronization (`src/trajectory.mjs`, `src/scheduler.mjs`)**:
  - `PROD_UI` step tails strip `userInput.userConfig`, which previously froze `record.cascadeConfig` forever at the first rich config ever captured — causing 0% cache hits whenever plugins, prompt sections (`promptSectionCustomizationConfig`), client updates, or account switches changed the user's real request config.
  - `refreshConversation()`, `attachConversation()`, and `runPing()` now pull the latest real user's `userInput.userConfig` via a cheap tail-only `FULL` RPC (`GetCascadeTrajectorySteps(..., { verbosity: 3 })`, ~5 KB), explicitly ignoring Ember's own ping messages and refreshing automatically on every new user turn or account switch.
- **Zero-race pre-mutation live guard (`verifyLiveIdleBeforeMutation` in `src/scheduler.mjs`)**:
  - Before `runPing()` or `runCompact()` calls `SendUserCascadeMessage`, Ember now re-checks live LS `status`, `stepCount`, and `lastUserInputStepIndex`. If an earlier conversation in the pool took 10–30 s to ping while the user started typing in the next conversation, Ember aborts before mutating the trajectory — eliminating stray `"Reply OK only."` injections into actively running conversations.
- **Multi-replica stochastic TTL floor & recovery (`src/ttl.mjs`, `src/state.mjs` v9)**:
  - Empirical traces proved Google Gemini's implicit cache is a multi-replica stochastic pool where short-gap (10–87 s) cold-replica misses occur even while the warm replica stays hot for 3–5+ min.
  - Added physically grounded per-family TTL floors (`minTtlForModel`: Neon `120 s` / Carbon `90 s` / Claude `180 s`), gentle damping for sub-floor routing misses instead of `gapMs * 0.78` collapse, faster recovery (`+15 s`) back to the model baseline after 2 consecutive clean hits, and State v9 migration to rescue trapped `60 s` buckets and refresh stale `cascadeConfig`s.

## [3.4.2] — 2026-12-16

Root-cause fix for `state.json` being silently wiped to unarmed defaults (`armed: false`, default thresholds, empty TTL learners) on Windows client updates/restarts:

- **Windows-resilient atomic JSON I/O + verified `.bak` snapshots (`src/paths.mjs`)**:
  - `writeJsonAtomic()` now uses unique per-write temp filenames, retries `fs.renameSync` with bounded backoff on transient Windows sharing locks (`EPERM`, `EBUSY`, `EACCES`), cleans up temp files on failure so orphaned `.tmp` files never accumulate, and maintains a verified last-known-good `${file}.bak` snapshot before overwriting an existing valid file.
  - Added discriminated `readJsonFile()` with brief retry across Windows mid-replace and lock windows, separating genuine `ENOENT` from transient I/O locks and corrupt bytes.
- **Fail-safe state loading & automatic `.bak` self-healing (`src/state.mjs`, `src/scheduler.mjs`, `sidecars/ember/main.mjs`, `hooks/pre-invocation.mjs`, `bin/ember.mjs`)**:
  - `loadState()` automatically recovers from `${file}.bak` whenever `state.json` is missing, transiently locked, or corrupted.
  - All write paths (`tick()`, sidecar handlers, `PreInvocation` hook, CLI mutators) now load with `{ strict: true }`, throwing `StateReadError` instead of fabricating a blank `armed: false` `defaultState()` and overwriting the user's real state on disk.
  - Sidecar `readStateSafe()` caches the last known-good state snapshot for read-only UI polls (`getUiState`, `refreshQuota`), reducing concurrent disk reads and preventing UI flicker during writes.

## [3.4.1] — 2026-12-15

Root-cause fix for the floating capsule & popover vanishing off-screen when dragged near the bottom-right corner and clicked:

- **Decoupled pill anchor and popover surface (`assets/capsule.js`)**:
  - `.panel` is now an out-of-flow `position: fixed` popover layered independently from `:host` (with `contain: style` on `:host`), so opening/closing the panel or switching between main and settings views never shifts the pill anchor or pushes the widget outside the viewport.
- **Nearest-edge anchor persistence & true pill-dimension clamping (`normalizeAnchor`)**:
  - Dragging now clamps against the pill's real rendered width/height (instead of hardcoded `60×40`), ignores sub-threshold pointer micro-jitter on clicks (`!drag.moved`), persists nearest-edge anchors (`{ h, x, v, y }`) so text width changes grow inward and window resizes keep corners pinned, and transparently migrates/clamps legacy `{ left, top }` coordinates already saved in `localStorage`.
- **Viewport-clamped popover solver (`solvePopoverLayout`) + live resize tracking**:
  - Automatically places the panel above the pill (flipping below near the top edge), aligns horizontally with the pill's side of the viewport, caps `maxHeight` on short viewports so it never covers the pill, and re-solves on `window.resize` and `ResizeObserver` changes (cleaned up on `dispose()`).
- **Live geometry diagnostics (`src/capsule.mjs`, `bin/ember.mjs`)**:
  - `ember ui --probe` now reports `panelRect` and `viewport` alongside the pill `rect`.

## [3.4.0] — 2026-12-15

Root-cause resilience against transient network/upstream outages and truthful failure classification:

- **Zero-mutation upstream connectivity gate (`probeQuota` in `src/scheduler.mjs`)**:
  - When `GetUserStatus` rejects (e.g. brief local network drop, proxy restart, or `loadCodeAssist: EOF`), Ember now detects `upstreamOffline` before touching any conversation trajectory — deferring both `ping` and `compact` with zero `SendUserCascadeMessage` / `RevertToCascadeStep` mutations while polling read-only until connectivity returns inside the hot cache window.
- **Error-taxonomy-driven retry budget (`classifyPingFailure` in `src/scheduler.mjs`)**:
  - Replaced the arbitrary 2-retry cap that previously fell back to a 161.5 s sleep while hot headroom still remained (causing a 30-second outage to kill the cache into `cache_expired_idle`).
  - Transient `network` / `timeout` errors now retry with bounded 3–10 s backoff across the entire remaining hot cache window (`remainingHotMs > 4 s`), and transition promptly when the hot window actually expires instead of pretending to stay `WARM` for minutes.
  - `RESOURCE_EXHAUSTED` / HTTP `429` errors now trip `budget_floor` immediately instead of retrying or misreporting as idle expiration.
- **Truthful root-cause hibernation & live offline notice (`src/scheduler.mjs`, `src/ui-state.mjs`)**:
  - Separated `network_offline` (`断网冷却休眠`), `ping_timeout` (`续命超时休眠`), `ping_error` (`续命异常休眠`), and genuine `cache_expired_idle` (`缓存冷却休眠`) in scheduler hibernation, audit summaries, and UI notices.
  - Shows a live notice (`网络/上游暂时不可达，正在等待恢复并自动续命`) while waiting out a brief outage, and prevents failed pings from advancing `warmthOf()`.

## [3.3.0] — 2026-12-15

Root-cause fix for high-TTFT server congestion aborts, post-I/O clock skew, and misleading UI labels:

- **Execution-state-aware ping lifecycle (`src/ping.mjs`, `src/config.mjs`)**:
  - Raised default `pingSettleTimeoutMs` from `60 s` to `120 s` (with state v8 migration for existing installs) after empirical traces showed Neon High TTFT spiking to `55–96 s` under peak server load.
  - While the Language Server reports `CASCADE_RUN_STATUS_RUNNING`, `pingConversation()` no longer aborts and reverts an active in-flight generation at the base timeout (extends up to a `180 s` hard ceiling).
  - Conversely, if the Language Server reports `CASCADE_RUN_STATUS_IDLE` twice consecutively after startup grace with no response, `pingConversation()` fails fast (~15 s) while hot headroom remains for fast retry.
  - Added user-interruption detection (`user_interrupted`): if the user sends a message while a ping is in flight, Ember yields immediately without calling `RevertToCascadeStep`.
  - Extracts `completedAt` (`finishedGeneratingAt ?? completedAt ?? createdAt`) directly from the ping's `PLANNER_RESPONSE` step.
- **True post-I/O wall clock & server completion anchor (`src/scheduler.mjs`)**:
  - `tick()` and `tickConversation()` now preserve a live clock function across long async I/O and across conversations in the pool instead of freezing one pre-ping `now`.
  - `runPing()` anchors `lastValidPingAt`, `lastTouchAt`, and `nextPingAt` on the server's actual completion timestamp (`outcome.completedAt ?? doneNow`), and computes `remainingHotMs` and `pendingQuotaCheck.dueAt` against true post-ping `doneNow` (fixing the bug where a 50–65 s ping under-reported cache heat by ~1 minute and triggered false `cache_expired_idle` hibernation on the next tick).
- **Truthful UI state for hibernated/paused/running conversations (`src/ui-state.mjs`, `assets/capsule.js`, `src/panel.mjs`)**:
  - Replaced hardcoded `'免保'` / `'无需保活'` fallbacks on non-warming conversations with explicit `remainingValue` and reason text (`已休眠 / 续命超时休眠 / 缓存冷却休眠 / 保温到期休眠 / 已暂停 / 对话中`), aligned `warmthOf()` with `lastTouchOf()`, added an actionable `notice` banner on abnormal hibernation, and improved `summarizeAudit()` for failed pings and hibernate reasons.

## [3.2.0] — 2026-12-14

Root-cause reliability & state-machine unification across four architectural failure modes measured in production traces:

- **Decouple first-attach from `user_return`**: unattached conversations now always run `attachConversation()` (both in `tickConversation` and on `view` selection) anchored to their true trajectory timestamps before comparing `lastUserInputStepIndex`. Opening weeks-old historical chats can no longer trigger a fake `user_return`, open a fresh 45-min window, or fire cold pings.
- **Unified `RUNNING` active-transition state machine (`applyConversationRunning`)**: any execution wakeup — including background-task / subagent callbacks where `lastUserInputStepIndex` does not change — immediately clears stale session-level soft trips (`cache_miss`, `marginal_cost`) and stale ping hit rates, eliminating split-brain UI where an actively running conversation displayed `已熔断 / 10% 命中`.
- **True server completion clock anchor**: `settle` and `attachConversation` now read `metadata.finishedGeneratingAt ?? completedAt ?? createdAt` from trajectory steps instead of delayed client poll time (`Date.now()`), and `lastTouchOf()` prefers direct server-touch timestamps over `settledAt`.
- **Stochastic implicit-cache model & eviction-resilient guard**:
  - Sliding-window TTL learner requires ≥ 2 consecutive clean hits (with no recent miss) before nudging TTL upward (`+10 s`, Neon ceiling lowered to `190 s` / `161.5 s` max interval for safety margin below the ~180 s cliff), and steps down conservatively (`-12%`) on an isolated single cluster eviction instead of panic-collapsing the entire model family to `78%` of one noisy gap.
  - On a proven-warm session, an isolated 1st `cache_miss` (which itself re-populates the server KV prefix) keeps warming once at the tightened interval; a 2nd consecutive miss — or a 1st miss on an unproven session — trips immediately.
  - State v7 migration clamps oversized Neon buckets and recovers learners previously collapsed by a single eviction.

## [3.1.0] — 2026-12-13

- **Per-window warm duration + global default**: each conversation can now override the global default warm duration (`record.customWarmMinutes`) directly from a compact one-row selector on the main card (`默认 / 15分 / 30分 / 45分 / 60分 / 90分`) or via an arbitrary minute input in Settings (`本窗独立时长`), without affecting other windows.
- **Immediate window recalculation**: changing a conversation's duration via `set-warm-minutes` updates its `windowEndsAt` and `expiringAt` right away; changing the global default (`默认保活时长`) updates all open default-following windows while preserving conversations with custom overrides.

## [3.0.3] — 2026-12-13

- **Wait for `metadata.modelUsage` before reverting a ping step**: `pingConversation()` previously broke out of polling the instant a streaming `PLANNER_RESPONSE` appeared, reverting the step before `modelUsage` attached and returning `{ ok: true, usage: null }`.
- **Never treat missing usage telemetry as a cache miss**: `observePing()` and `runPing()` now ignore `usage: null` instead of slashing the learned TTL by `0.78×` and freezing `lastTouchAt` (which falsely tripped the Zero Cold-Ping Gate before the hot-compaction slot could fire).

## [3.0.2] — 2026-12-13

- **Fast retry on transient upstream ping errors (`send_error` / `no_response`)**: previously a single transient SSE `EOF` slept a full ping interval (~100 s), letting a hot 98%-hit session cross the Zero Cold-Ping Gate and prematurely hibernate into `已冷却 / 免保`. Ember now retries up to twice in 3–8 s while the cache still has hot headroom, and preserves `lastHitRate` and `pings` across failed sends.

## [3.0.1] — 2026-12-13

- **Compatibility fix for newer Antigravity desktop builds**: allow loopback `http://127.0.0.1:<port>/` and `http://localhost:<port>/` chat page targets in `isChatPage()` (in addition to `https://`), restoring floating capsule injection after the client switched its local UI origin from HTTPS to HTTP.

## [3.0.0] — 2026-12-11

A cache-hit and compaction-timing rewrite, driven by five measured failures.

### Cache hits: replay the renderer's own request

- The capsule passively captures the render request's `cascadeConfig`, static `metadata` and
  `clientType`. Ping and compaction replay these fields with new `items`, excluding per-request
  metadata. If the model changes, the old template is discarded. A FULL trajectory is a fallback.
- **The implicit-cache cliff is real**: audit lines 469/483 show Neon High missing at gaps of 153 s and
  216 s. Defaults are now Carbon **110 s**, Neon **165 s**, other Gemini **240 s**, with hard ceilings
  of 150 / 210 / 300 s (only explicit-cache Claude may reach 1 h).
- `observePing` is now a conservative envelope learner: a miss immediately pulls the effective TTL to
  `gap × 0.78` (floor 60 s); a real hit nudges it up by at most 15 s.
- The v5 migration resets the aggressive 360 s cache TTL estimates on load.
- **Zero Cold-Ping Gate**: before sending a ping, `sinceTouch = now − max(lastValidPingAt, settledAt,
  lastResponseAt)` is compared with `ttl × 1.1`. If the cache is physically dead (sleep, restart, a long
  pause) the ping is *not sent*; the conversation hibernates with `reason: cache_expired_idle` and a
  breakpoint. Late cold pings are now zero.

### Compaction: last hot slot, heavy fast lane, no blocking

- The old "last 60 seconds" needle is gone. `decide()` compacts when `remaining ≤ pingInterval × 1.15`
  **and** the cache is still physically warm (`sinceTouch < ttl × 0.95`) — a 2.5-3.5 minute window.
- Heavy conversations (`contextTokens ≥ 320 k`) compact after `heavyCompactIdleMinutes` (6) of *user*
  idleness while the cache is still warm, instead of burning a dozen 390K pings for 45 minutes.
- Quota settlement runs on later ticks. A concurrent turn, growing trajectory, or account change
  invalidates attribution. High-hit pings with at most 15K fresh input do not trip marginal cost.
- Attach and first-view reads measure the paginated tail. After a successful compaction, Ember
  immediately refreshes context from the checkpoint and hibernates. Both views distinguish manual
  hot compaction from saving a breakpoint and expose the heavy-compaction settings.

### Correctness and honesty

- Sidecar polls the live account's 5h and weekly buckets about every five seconds, with passive
  renderer capture as a fallback. The lowest observed fraction drives the floor and the UI shows both windows.
  A quota jump alone is never an account switch.
- An expired window is settled first in `decide()`, before the account-warm wait and the cache-limit
  notice, and the v5 migration turns existing expired-WARM zombies into `HIBERNATING`. An already
  hibernating conversation is no longer re-hibernated every tick (four identical breakpoints were
  written in twelve seconds); the breakpoint is written once per window.
- Switching accounts clears stored quota buckets and quota/cache trips without warming old history.
  State v6 clears legacy marginal-cost trips; the UI and audit name the actual trip reason.
- `warming` now requires an open window, a WARM/PREHEAT_COMPACT state and no pending account warm-up,
  so `保温 0分 / 00:00 / 00:00 后续命` cannot be rendered.
- The cache card is physically honest: it only lights up when the server was touched within the TTL (or
  the agent is running). A four-hour-old 99% becomes `已冷却` with `上次命中 99%` as a footnote.

- **310 offline tests** (was 270).

## [2.1.1] — 2026-12-10

Four chained bugs behind a screenshot that said `0%命中...` or `—`.

### Fixed

- **A 13-hour "idle gap".** `lastPingAt` from yesterday was used even though the conversation had been
  talking all morning, so the next ping measured 47,262,210 ms. The anchor is now the newest of
  `lastPingAt`, `settledAt` and `lastResponseAt` — the last moment the server's cache was touched.
- **A 4.7% hit was learned as a warm sample.** A 307,596-token cold request can still show 15,322 tokens
  of shared system prompt; `observePing` only counts a warm gap when the cache share is at least
  `hitRateThreshold` (50%), and both bounds are clamped to the model's real ceiling:
  **Gemini 360 s (6 min)**, only explicit-cache Claude models may reach 3,600 s. Neon (High) can no
  longer be given a 51-minute interval that never fires inside a 45-minute window.
- **The stale learner is cleaned up on load.** `STATE_VERSION = 4` clamps every bucket to the model
  ceiling and immediately recomputes `ttlMs` / `pingIntervalMs` / `nextPingAt` for every WARM
  conversation, so a machine that already inherited the damage heals on the next start.
- **The cache card tells the truth.** `turnHitRate` is measured from the newest turn's `modelUsage` on
  attach/refresh/settle/running, a new window clears the previous window's `lastHitRate`, and the card
  shows the *current window's ping* rate if there is one, otherwise the user's own latest turn.
- **No more `0%命中...` truncation.** The big number is short (`99% 命中` / `余温 3:40` / `实时刷热` /
  `已冷却`), and the countdown moved to the sub-line (`02:18 后续命`).

- **270 offline tests** (was 263).

## [2.1.0] — 2026-12-09

### Added

- **Split-view awareness.** The capsule now follows the *focused pane*, not the pathname. Measured on
  the live window: a split view is `div[data-tiling-pane]` per pane, each containing exactly one
  `[data-testid="conversation-view"][data-cascade-id]`, the unfocused pane marked with
  `data-pane-unfocused` on its inner `group/pane`, and the URL is `/c/<left>+<right>` with a
  `focused=<id>` query that does *not* change when you move between panes — reading the pathname was
  the bug.
- Focus is tracked with `focusin` + `pointerdown` (capture, passive, host clicks ignored), history
  hooks, `popstate` and a 350 ms poll, so switching panes updates the pill in well under 50 ms.
- **Split bar** above the card: `[左窗 · 210K] [右窗 · 93K ●]`, the focused pane highlighted, and
  clicking the other tab previews that pane's cache state.

### Fixed

- **The warming list is now strictly real.** It only shows conversations that are WARM /
  PREHEAT_COMPACT with a window still open and above the gate (or force-warmed), or RUNNING above the
  gate. The 17K / 18K / 67K rows and every `00:00` corpse are gone; `N` is honest again.
- **A running conversation shows its live K.** While status is RUNNING the tail is re-read (cheaply,
  and without touching the idle window) whenever the step count grows or the context is unknown, so
  the card reads `210K · 对话运行中（缓存实时热）` instead of `—`.

- **270 offline tests** (was 259).

## [2.0.1] — 2026-12-09

### Changed

- **No pool cap by default.** `maxConcurrentSessions` is now `0`, meaning *unlimited*: every
  conversation that is genuinely in play is warmed at the same time. "In play" means running right
  now, already warming, spoken in within `targetWarmMinutes`, or the conversation this window is
  looking at — so opening several chats keeps them all warm, and a chat from yesterday is still
  never woken up to burn quota. A positive value (1–10) still caps the pool.
- A v1 state file (stored `1`) and a v2 one (stored `3`) both migrate to `0`; an explicit positive
  choice made on v3 is kept.
- The pool header reads `正在保活的会话 (N)` when there is no cap, and the settings field explains
  `0 = 不限，默认全部守护`.

### Fixed

- **Attaching an old conversation no longer starts a fresh 45-minute window.** The window is now
  anchored on the conversation's real last activity (newest step `createdAt` or
  `summary.lastUserInputTime`); if that window is already over, the record goes straight to
  `HIBERNATING` with no `nextPingAt` — measured size still recorded, nothing spent.
- **The tick no longer oversleeps.** It used to wait on the first non-idle conversation's
  `waitMs`; with several in the pool that could sleep past a ping that was due sooner. It now takes
  the minimum over every result (and the poll interval).

- **270 offline tests** (was 250).

## [2.0.0] — 2026-12-09

A rewrite of the kernel and the UI, driven by a day of real use.

### Context is measured, not guessed

- **`/compact` is now respected.** The old code read the newest `estimatedTokensUsed` from the generator
  metadata, which after a compaction still reports the *pre*-compaction size (measured: 458,184 for a
  conversation that had just been squashed). The context is now measured from the newest step after
  the last `CORTEX_STEP_TYPE_CHECKPOINT`: `inputTokens + cacheReadTokens` of that request. Measured on
  a real conversation: checkpoint read 433,763 tokens, the next turn measured 23,490 — the drop is
  visible immediately.
- **Right after a compaction** (no turn yet) the size is estimated from the checkpoint's own summary
  (`outputTokens + 12k` prompt base, ~18K), the conversation is marked `compactedRecently`, and it
  leaves the warming pool instead of being "kept warm" at a stale 472K.
- A failed or stale `GetCascadeTrajectoryGeneratorMetadata` can no longer pin an old `contextTokens`:
  every step-count advance or new checkpoint forces a fresh measurement.

### The pool replaces the single-session bridge

- `maxConcurrentSessions` is now **3** by default (1–5): every recently active conversation above
  `warmMinTokens` is warmed independently, on its own model TTL, its own window and its own hot
  compaction. Switching to a 27K chat no longer kills the 235K conversation behind you.
- Per conversation: **暂停此会话** / **恢复此会话** / **强制保活此会话** (bypasses the 120K gate).
- The window you are looking at is always the one described: the capsule hooks
  `history.pushState`/`replaceState`, listens to `popstate` and polls the pathname every 350 ms, then
  sends `{method:'view', cascadeId}` — the sidecar refreshes that conversation's tail on the spot and
  answers with its real K number and cache warmth.
- **Cache warmth is now first-class**: every conversation shows `热 · 3:42后过期` (last response +
  model TTL) even when it is far below the warming threshold.

### The UI is two screens, not a form

- 主视图: the conversation in this window — title, model + budget, and three big numbers
  (当前上下文 / 缓存状态 / 保活剩余), one or two contextual actions, then the background pool
  (`正在保活的会话 (N/3)`) with a per-row stop button. Zero inputs on the first screen.
- ⚙ 设置: every input (保活时长 + presets, 自动起跳门槛, 同时保活上限, 到期趁热压缩, 最低额度底线,
  advanced thresholds, the capsule switch) and the last five *spending* events.
- The audit feed drops `settle` / `user_return` / `attach` noise and keeps only 续命 / 压缩 / 冬眠 / 熔断.
- The pill says one thing: `保温 38分 · 235K · 99%`, `27K · 余温 3:40`, `27K · 免保`,
  `27K · 🔥后台1`, `已暂停 · 额度 11%` or `保活已关`, with a `+N` badge when other conversations are
  being kept warm behind it.

### Fixed

- Ping polling used the frozen tick clock, so a ping that never settled could never time out.
- `selectPool` never lets a tripped conversation take a slot from a healthy one.

### Tests

- **270 offline tests** (was 229), including the 472K→27K checkpoint drop, the multi-session pool and
  the URL-routing contract.

## [1.1.2] — 2026-12-08

Four fixes, all of them observable in `audit.jsonl` + `state.json` after an account switch.

### Fixed

- **The ping config was silently downgraded.** `refreshConversation()` read only the last step
  (`stepCount - 1`), which is a `PLANNER_RESPONSE` with no `userInput` — so `cascadeConfigFor()` fell
  back to a bare `{plannerConfig:{planModel}}` and dropped the thinking tier with it. It now reaches
  back far enough to include the newest `USER_INPUT` (`lastUserInputStepIndex`, at least 8 steps),
  deep-copies the whole `userConfig`, and — when a build exposes no `userConfig` at all (this one
  does not: UI turns carry `userAgentSpec` instead) — keeps the full config it already had instead of
  degrading. The config is only rebuilt when the model actually changed.
- **Account switches are detected and handled.** `parseUserStatus()` now derives a 12-hex
  `accountHash` (SHA-256 of email/userId, never the email itself) stored as `state.accountHash`; when
  it changes (or, for builds with no account field, when every model's `remainingFraction` jumps up
  by more than 10 points) the plugin clears the `budget_floor` / `cache_miss` trips that the switch
  invalidates and marks idle conversations `awaitingAccountWarm` — no guaranteed-cold 300K ping
  before the user's own first message. That message clears the flag at settle.
- **Trip recovery is differentiated.** `budget_floor` releases itself as soon as the conversation
  model's real budget is back above the floor (new account or lowered slider); `cache_miss` releases
  itself when the user speaks again; only `marginal_cost` stays sticky. If the user's *own* continuous
  turn (over 300K context, gap under 2 minutes, same account) also came back with
  `cacheReadTokens: 0`, the context is above the server's cache limit: the plugin says so
  (`上下文已超后端缓存上限（~330K），建议 /compact`) and stops pinging instead of buying cold reads.
- **The first ping no longer invents a 300 s gap.** `lastPingAt` is null on the first ping, and the
  old code passed `ttlFallbackMs` into the learner — which is how a 2-minute Carbon model was
  observed at 4.3 minutes. The gap is now measured from `settledAt` (or `lastSeenAt`), and a cold
  miss can only ever *lower* the estimate below the model default.

### Added

- `accountHash` / `awaitingAccountWarm` / `contextOverCacheLimit` / `settledAt` / `turnGapMs` state
  fields, and the two gentle notices in both surfaces.
- **228 offline tests** (was 215).

## [1.1.1] — 2026-12-08

Three fixes that came straight from a screenshot of the live window.

### Fixed

- **The guarded conversation was frozen on the first one ever seen.** `pickActive()` treated
  `activeCascadeId` as an input, so once bound it never followed the user to another chat. It now
  follows the newest real user message unless `pinnedCascadeId` is explicitly set, and a pin that
  points at a deleted conversation falls back to the newest. New `focus-conversation` action (with
  `pin: true|false`) plus a 【切到本窗】 button in both surfaces, which appears only when the page's
  `/c/<uuid>` differs from the guarded conversation.
- **The title was the conversation, not the plugin.** Both surfaces now lead with
  【🔥 Ember 缓存保温】 and a Chinese status chip (保温中 / 对话中 / 趁热压缩 / 已冬眠 / 已熔断 /
  待命中 / 已关闭), with the guarded conversation in its own card below, including a friendly
  `当前 45K，满 120K 自动启动保温` hint when the context is still below the threshold.
- **Internal enums leaked into the UI.** `modelText` is now the readable label only
  (`Gemini 4 Neon (Low) · 周期 6.0分`); a missing label renders 未知模型 instead of
  `MODEL_PLACEHOLDER_M534`.
- **The quota number box was blank.** `paint()` only wrote `[data-cfg]` inputs and the mirror was
  `[data-mirror]`; both quota controls are now `[data-cfg="minQuotaPercent"]` and stay in sync.

### Changed

- **The whole UI is Chinese**: 剩余保温 / 上下文 / 缓存命中 / 剩余额度, 已开启保温 / 重置计时 /
  立即冬眠, 保温时长预算 (15分…90分), 起跳上下文门槛, 到期前趁热压缩, 最低额度保护线,
  高级阈值设置, 断点与最近动态 — and the audit log reads like
  `[续命] 命中 99% · 缓存 240K / 新增 2.4K`.
- **Layout redone to kill horizontal scrolling**: the popup is 360 px, `overflow-x: hidden`,
  `min-width: 0` on every flex/grid child, a thin dark-gold scrollbar, the warm budget on two rows
  (label + 分钟 input, then a 5-column `repeat(5, minmax(0,1fr))` preset grid), and the native
  checkbox replaced by an amber toggle switch.
- **215 offline tests** (was 201).

## [1.1.0] — 2026-12-08

Two visual surfaces, one view model.

### Added

- **Shadow-DOM capsule** (`assets/capsule.js`): amber/black-gold glass pill inside the chat page with
  a status dot (WARM breathing / ACTIVE / PREHEAT_COMPACT / HIBERNATING / TRIPPED / OFF), the four
  numbers that matter (window countdown, context size, cache hit rate, real model budget), drag to
  move (persisted in `localStorage`), click to open, collapse to a mini flame dot, and a 1 s local
  ticker so the countdown never stutters between pushes. Everything lives in one
  `attachShadow({mode:'open'})` root — no global CSS, no host classes, no React mutation, no `.lnk`.
- **Config popup** in the same shadow root: telemetry, four quick actions (Armed / Reset window /
  Hibernate / Clear trip), the full warm-budget form with presets and K inputs, a quota slider, an
  advanced section, the last handoff anchor count and the last five audit lines. Every change is
  written to `state.json` and applies on the next scheduler tick.
- **Native Aux Pane panel** (`src/panel.mjs` + `src/sidecar-ui.mjs`): `has_web_ui: true` with
  `SIDECAR_UI_ENTRYPOINT_AUX_PANE`, served by the official `sidecar_sdk` server, with a plain
  `node:http` fallback for `ember ui --serve`. Same routes, same view model.
- **Zero-dependency CDP client** (`src/cdp.mjs`) built on Node 22's global `WebSocket`: port-file
  parsing, `/json/list` target discovery, per-page socket, `Runtime.addBinding`, `Runtime.evaluate`,
  and `Page.addScriptToEvaluateOnNewDocument` so the capsule survives a reload.
- **HTTP API** (`src/api.mjs`): `GET /api/state|health|audit|conversations`, `POST /api/config`,
  `POST /api/action`, whitelisted config keys, token-gated writes, 405/404 that mean something.
- **`ember ui`** — live capsule health per chat page (`--json`), plus `--serve` for the panel.
- `showCapsule` config key.
- **201 offline tests** (was 141): the view model, the HTTP routes, the CDP client (against a fake
  socket), the injector state machine, the capsule asset's contracts and the panel's contents.

### Measured, then chosen

The renderer's CSP is `frame-ancestors 'self' …` only, so a loopback HTTP call would have been
allowed. The binding bridge is still used: one WebSocket, no polling from the page, no CSP surface.
Default dock (`right:16px; bottom:104px`) avoids obsidian-prism's bottom-centre toast and
agy-powertools' top-right aux pane.

## [1.0.1] — 2026-12-08

Real-machine correction: the budget floor was reading a dead field.

### Fixed

- **`budget_floor` no longer misfires.** `planStatus.availablePromptCredits` /
  `monthlyPromptCredits` is a legacy Codeium placeholder on Antigravity 2.0 (500 / 50 000 = 1% on
  an account that is really at ~63%), so a fully healthy account was tripping the 25% floor and
  doing nothing. `budgetPercent(parsed, model)` now prefers the conversation model's
  `quotaInfo.remainingFraction`, then the most pessimistic model that reports one, and only falls
  back to the legacy plan pair when no model reports a fraction at all.
- **The enum is mapped to the real model name.** Trajectories carry `MODEL_PLACEHOLDER_M532`, which
  says nothing about Carbon or Neon; the readable name lives in
  `GetUserStatus.clientModelConfigs[].label`. `record.modelLabel` is now resolved every tick,
  `defaultTtlForModel()` matches the model *and* the label, so the Carbon 120 s / Neon 204 s
  defaults actually hit on a real machine, and `ember status` shows `Gemini 4 Neon (High)` instead
  of an enum.
- `ember status` also shows the live budget percentage per conversation, and the TTL line labels
  each learner bucket with its model name.

## [1.0.0] — 2026-12-08

First release. Everything here was built against contracts measured on Antigravity 2.38.0
(LS 2.38.0); see `docs/PROTOCOL.md` for the evidence behind each one.

### Added

- **Time-first scheduler.** `targetWarmMinutes` (default 45) replaces any fixed ping count. The
  cadence is derived from the measured prompt-cache TTL (`ttl × 0.85`), and the window is planned
  with `planWarm()` — 45 minutes at a 300 s TTL works out to 11 pings, not a hardcoded 10.
- **TTL learner.** Warm/cold gap bucketing with safe-tier snapping (`src/ttl.mjs`); the estimate
  only ever moves down to a tier, never up past a measured hit.
- **Three-tier QuotaVelocityGuard.** Monthly budget floor (`minQuotaPercent` 25), marginal cost per
  ping (`costPerPingThreshold` 0.2%), cache hit rate (`hitRateThreshold` 50%). Quota deltas are
  taken from settled samples — two reads 25 s apart that agree.
- **Hot compaction.** Compaction runs in the last 15% of the window, only while the cache is alive,
  only above `hotCompactMinTokens` (180 k). Success requires a `CHECKPOINT` step; a missing
  checkpoint is reported, never retried blind. A closed window hibernates without compacting.
- **Traceless ping.** Append one fixed sentence with the conversation's own `cascadeConfig`, read
  the tail for real usage, revert to the pre-ping step index, verify `stepCount`, retry twice, then
  record `dirtyTail`.
- **Lossless handoff index.** `trajectory.steps` → file anchors (paths, line ranges), commands
  (line, cwd, exit code), rendered into a ≤300-character `systemMessage` plus a `metadata.user_markdown`
  line. Zero token cost to build.
- **One-shot injection.** `hooks/pre-invocation.mjs` injects the handoff exactly once per cycle,
  ledgered in `state.json`; re-armed only when a new handoff is written.
- **Single-instance lock** shared by the sidecar and `ember daemon`, with pid + heartbeat staleness
  detection.
- **Installing is not arming.** Antigravity starts a plugin's sidecar as soon as the directory exists,
  so `state.armed` gates every tick: an unarmed ember makes no language-server calls and spends
  nothing. `ember warm <minutes>` arms it, `ember off` disarms it.
- **CLI**: `status`, `warm`, `hibernate`, `handoff`, `daemon`, `on/off`, `config`, `clear-trip`,
  `audit`, `install`.
- **`bin/probe-ls.mjs`** contract self-check — the first thing to run after an Antigravity upgrade.
- **`scripts/check-upstream.mjs`** with a hash/signature baseline of the peer project, so peer drift
  is visible without being trusted.
- **Idle clock starts at settle, not at the user's message.** A message only marks
  `activityPending`; `startWindow()` runs once the conversation leaves `RUNNING`, and
  `refreshConversation()` re-reads model, `cascadeConfig` and context size from the tail so a grown
  conversation or a mid-flight model switch is picked up.
- **129 offline tests** across config, TTL, quota, guard, trajectory, handoff, scheduler, state,
  lock, client, ping, compaction, install and the hook itself.
### Notes

- `SendUserCascadeMessage` without `cascadeConfig.plannerConfig.planModel` fails with
  *"plan model not specified"*; every write therefore carries the conversation's own model.
- `CompactConversation`, `RevertConversation` and `DeleteConversation` do not exist in this build;
  compaction goes through the `compact` system slash command.
- Reverting without `overrideConfig` did not truncate the trajectory in testing, so revert is
  verified and tolerated rather than assumed.
