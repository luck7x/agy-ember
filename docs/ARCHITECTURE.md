# Architecture

## Shape

```
plugin.json                    no skills, no rules, no mcp_config
hooks.json                     exactly one PreInvocation handler
sidecars/ember/sidecar.json    has_web_ui: false, restart_policy: always
sidecars/ember/main.mjs        ~130 lines: handshake → connect → runDaemon, never throws
hooks/pre-invocation.mjs       ~100 lines: read state → inject once → print
bin/ember.mjs                  CLI
bin/probe-ls.mjs               live contract self-check
src/*.mjs                      19 modules, pure logic separated from I/O
tests/*.test.mjs               301 offline tests
```

Zero runtime dependencies. Every module is ESM and uses only `node:` builtins, so the plugin works
from a checkout, from `~/.gemini/config/plugins/agy-ember`, or from a sidecar launched by
Antigravity's own binary.

## Why the logic lives in `src/`, not in the sidecar

`sidecars/<name>/sidecar.json` is a de-facto convention, not a documented one. Keeping the sidecar
a thin shell means the plugin keeps working if that convention changes: `node bin/ember.mjs daemon`
runs the identical scheduler from a terminal or a scheduled task.

## Data flow of one tick

```
tick()
 ├─ armed?                              → no: idle `not_armed`, no LS call at all
 ├─ GetUserStatus                        → budgetPercent, per-model remainingFraction
 ├─ GetAllCascadeTrajectories            → summaries (stepCount, status, lastUserInputTime)
 ├─ pickActive()                         → explicit choice, else newest user input
 ├─ user returned?                       → reset window, ACTIVE, return (no spend)
 ├─ not attached yet?                    → GetCascadeTrajectory (once) → model, cascadeConfig, ctx
 ├─ decide()                             → pure function, the whole policy in one place
 └─ act:
     ├─ trip    → TRIPPED, audit
     ├─ ping    → SendUserCascadeMessage → poll tail → RevertToCascadeStep → verify stepCount
     │            → settled quota sample → evaluateGuard → learner update
     ├─ compact → slashCommand('compact') → require CHECKPOINT → writeHandoff → HIBERNATING
     └─ hibernate → writeHandoff → HIBERNATING
```

`decide()` is pure: `(record, config, now, quotaPercent) → {action, reason, waitMs}`. That is why
the whole state machine is testable without a server, a clock, or quota.

## The five design decisions that matter

**1. Time is the budget, not a ping count.** `targetWarmMinutes` × 60 000 is divided by the
*measured* TTL × 0.85 to get a cadence and a ping count (45 min / 255 s ≈ 11 pings). Nothing is
hardcoded to `maxPings: 10`. The budget is a ceiling: if the guard trips or the user comes back, the
window ends early, and that is not a failure.

**1b. The idle clock starts when the agent settles.** A user message is not the start of the
window: during a long tool chain the agent keeps refreshing the cache itself. So a message only
marks `activityPending`, and `startWindow()` runs on the first tick where the conversation is no
longer `RUNNING`. At that point `refreshConversation()` re-reads model, `cascadeConfig` and context
size from the tail (6 KB of steps + one generator entry) instead of trusting numbers that may be
stale because the conversation grew or the model changed.

**1c. One learner per model.** `state.learners[modelKey]`; the pre-v1.1 global `state.learner` is
still read as a fallback bucket. `defaultTtlForModel()` seeds Carbon at 120 s and Neon at 204 s, and
the tier ladder reaches 1 h, so an explicit-cache model can be learned upwards without letting a
short-lived model drag a long-lived one down. The match runs against the model **and its label**
(`Gemini 4 Neon (High)`), because the trajectory enum `MODEL_PLACEHOLDER_M532` carries neither word.

**1d. The floor reads the model, not the plan.** `planStatus.availablePromptCredits` is a legacy
Codeium placeholder on 2.0 (1% on an account at 63%), so the budget comes from the conversation
model's `remainingFraction`, then the worst model, then the plan pair.

**1e. The guarded conversation follows you.** `pickActive()` treats `pinnedCascadeId` as the only
override and otherwise picks the newest `lastUserInputTime`; `activeCascadeId` is an output, never an
input. (v1.1.1 — before that, binding once froze the choice forever.) `focus-conversation`
(`{cascadeId, pin}`) is the explicit switch the capsule's 【切到本窗】 button calls.

**2. Compact while hot, never after.** Compaction is a full-context model call. While the cache is
alive it is almost all `cacheReadTokens`; after the window closes it is a full cold read, which
costs more than not compacting. So compaction happens in the last `ttl × 0.15` of the window, and a
closed window goes straight to `HIBERNATING`. The handoff index is written **before** the compaction
runs, because a future server may prune old steps once a checkpoint exists and the pre-compaction
line numbers are the whole point of the index.

**3. Cheap observation.** A 1.6 MB trajectory read per tick would be absurd. The loop uses the 5 KB
account listing; the tail read (6 KB) only happens after a ping; the full read happens once per
conversation, at attach time.

**4. Injection is a one-shot resource.** `systemMessage` persists in the trajectory, so a hook that
injects every turn would rewrite the prefix every turn — the exact damage this plugin prevents. The
ledger is `state.conversations[cid].injectedAtStepIndex`; it is re-armed only when a *new* handoff is
written, which happens at most once per window cycle.

**5. One writer.** Sidecar and CLI share `plugin-data/ember.lock` (JSON + pid + heartbeat). A dead
holder is reclaimed by pid liveness or a stale heartbeat; a live holder is respected and the loser
stands down instead of double-spending. The stale threshold is generous (10 min) because a single
tick can legitimately block for minutes — pid liveness is the primary check, the heartbeat is the
safety net for a recycled pid.

**6. Installing is not arming.** Antigravity starts a sidecar as soon as the plugin directory
exists, which would otherwise mean "install → immediately spend quota on whatever conversation is
newest". `state.armed` gates the whole tick: unarmed, the scheduler makes zero language-server
calls and idles slowly. `ember warm <minutes>` arms it; `ember off` disarms it.

## Two surfaces, one view model

```
state.json ─┐
config ─────┼─▶ ui-state.mjs (pure) ─┬─▶ assets/capsule.js  (Shadow DOM, in the chat page)
quota/audit─┘                          └─▶ src/panel.mjs      (Aux Pane, in its own iframe)
                    ▲                                    │
                    └──── api.mjs / CDP binding ◀────────┘
```

Both surfaces render the same serialized payload, so a number can never disagree between them. The
capsule is pushed state over a CDP binding; the panel pulls the same payload over HTTP from the
sidecar's own port. `src/inject.mjs` owns the CDP lifecycle (discover → attach → install → push),
`src/cdp.mjs` owns the protocol, `assets/capsule.js` owns the UI.

Rules the UI layer follows:

- one shadow root per page, appended to `<html>`; nothing else is created or mutated
- no global CSS, no host class names, no React tree access, no `.lnk` changes
- passive: only when `DevToolsActivePort` exists and a chat page is present
- survives reloads through `Page.addScriptToEvaluateOnNewDocument`
- writes are token-gated on the HTTP side and whitelisted by key on both sides

## The warming pool

`selectPool()` warms **every conversation that is genuinely in play** by default
(`maxConcurrentSessions: 0` = no limit). "In play" is one of: running right now; already in a
warming state (WARM / PREHEAT_COMPACT / pending settle / force-warmed); really spoken in within
`targetWarmMinutes`; or the conversation the window is looking at. A chat from yesterday satisfies
none of those, so it is never woken up to burn quota. A positive `maxConcurrentSessions` (1–10) caps
the pool, and a paused conversation is never scheduled. A tripped one always ranks behind a healthy
one — it is cheap to tick (`decide()` returns idle) but it must never take a slot.

`attachConversation()` anchors the budget window on the conversation's **real last activity**, not on
"now": a history conversation whose window is already over goes straight to `HIBERNATING` with no
`nextPingAt`, so attaching it measures the size without spending anything.

Each pool member gets its own `tickConversation()`: its own settle/refresh, its own model TTL, its own
window, its own hot compaction. The tick then sleeps until the **soonest** conversation needs
attention (`Math.min` over every result and the poll interval), never past it.

## Cache identity: replay the renderer's own request

A ping is only cheap when the request is *the same request* the renderer would have sent. The capsule
wraps `window.fetch` (one URL, passive, 0 ms timer) and captures `{cascadeConfig, metadata,
clientType}` from a real `SendUserCascadeMessage`; pings and compactions replay it and replace only
`items`. `sanitizeTemplate()` keeps exactly those three keys, and `GetCascadeTrajectory(FULL)` is the
secondary fallback for the planner config.

## The implicit-cache cliff and the envelope learner

Measured 2026-12-11: Neon High missed at gaps of 153 s and 216 s. Defaults are Carbon 110 s, Neon
165 s, other Gemini 240 s; ceilings are 150 / 210 / 300 s and only explicit-cache Claude may reach
1 h. `observePing` keeps an *effective* `ttlMs`: a miss pulls it to `gap × 0.78` (floor 60 s), a hit
nudges it by at most 15 s.

Before any ping, `sinceTouch = now − max(lastValidPingAt, settledAt, lastResponseAt)` is compared with
`ttl × 1.1`. Physically dead cache → no ping, straight to `HIBERNATING` with `reason:
cache_expired_idle`. Late cold pings are zero by construction.

## Compaction timing

```
remaining ≤ pingInterval × 1.15  &&  sinceTouch < ttl × 0.95  →  compact (last_hot_slot)
ctx ≥ heavyCompactMinTokens (320k) && user idle ≥ 6 min   &&  physically hot  →  compact (heavy_hot_compaction)
```

The old 60-second needle is gone, and a heavy 390K conversation no longer waits 45 minutes: it is
squashed after six idle minutes while the cache is still warm, then hibernates with a breakpoint.

## Context is measured, not guessed

```
steps: [ … dead … ][ CHECKPOINT ][ USER_INPUT ][ PLANNER_RESPONSE in=23,490 ]
                    ↑ everything before this is invisible to the model
context = inputTokens + cacheReadTokens of the newest step AFTER the checkpoint
```

`measureContext()` returns `usage` when a post-checkpoint request exists, `checkpoint` (summary +
12K prompt base) when the conversation was just compacted, and only falls back to generator metadata
when there is no checkpoint at all. A stale `estimatedTokensUsed` (measured: 458K for a conversation
that had just been compacted to ~18K) can no longer pin the context.

## Module map

| Module | Responsibility | Tested offline |
| :-- | :-- | :-- |
| `config.mjs` | defaults, clamping, `parseMinutes` | yes |
| `paths.mjs` | plugin / data / daemon roots, atomic JSON writes | indirectly |
| `discovery.mjs` | env → hub file endpoint resolution | yes (in-memory fs) |
| `ls.mjs` | Connect client, error classification | yes (fake fetch) |
| `quota.mjs` | `GetUserStatus` parsing, settled sampling | yes |
| `ttl.mjs` | per-model TTL learner, model defaults, cadence, window plan | yes |
| `guard.mjs` | three breakers | yes |
| `trajectory.mjs` | step/usage/model/config extraction | yes (fixtures) |
| `handoff.mjs` | index extraction + budgeted rendering | yes (fixtures) |
| `state.mjs` | state file, per-model learner buckets, injection ledger, arming, pruning | yes |
| `audit.mjs` | append-only paid-action log | yes (via state tests) |
| `lock.mjs` | single-writer lock | yes |
| `ping.mjs` | send → read usage → revert → verify | yes (fake LS) |
| `compact.mjs` | slash-command compaction + checkpoint proof | yes (fake LS) |
| `scheduler.mjs` | `decide()` + `startWindow()` + `refreshConversation()` + tick + daemon loop | yes |
| `ui-state.mjs` | the view model both surfaces render | yes |
| `api.mjs` | HTTP routes, config validation, actions | yes |
| `panel.mjs` | Aux Pane HTML (self-contained, CSP-restricted) | yes |
| `sidecar-ui.mjs` | SDK panel server + plain `node:http` fallback | indirectly |
| `cdp.mjs` | DevToolsActivePort, `/json/list`, WebSocket CDP client | yes (fake socket) |
| `capsule.mjs` | injection payloads + health probe | yes |
| `inject.mjs` | attach / install / push state machine | yes (fake client) |
| `assets/capsule.js` | the in-page UI (shadow DOM) | yes (contracts) |
| `install.mjs` | deploy + hash manifest | yes |
| `util.mjs` / `log.mjs` | clock, polling, logging | indirectly |

## Failure behaviour

| Failure | Behaviour |
| :-- | :-- |
| LS not reachable | `ember` exits 3 with a hint; the sidecar retries with backoff, never throws |
| 401 | reported as an auth error; no retry storm |
| conversation running | no ping, next tick |
| send rejected | error surfaced from `ERROR_MESSAGE.shortError`, tail still reverted, audit written |
| revert does not truncate | retry ×2, then `dirtyTail` recorded; the ping still counts |
| compaction without `CHECKPOINT` | reported as a failure, never retried (it is paid) |
| corrupt `state.json` | defaults are used, nothing crashes |
| another writer holds the lock | the loser stands down |

## Size discipline

Target is < 3000 lines of source including docs. The thing being replaced (a renderer-injecting
plugin) is ~200 files and 3 MB, and 95% of that is unrelated to cache economics. When in doubt the
answer here is "do not add it".
