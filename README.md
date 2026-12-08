# agy-ember

**Keep an Antigravity conversation's KV cache warm on a time budget, compact while the cache is
still hot, and hand off a lossless file/command index before going quiet.**

One Node sidecar, one 20-line lifecycle hook. No CDP, no DOM, no injected CSS, no MCP server, no
web UI, and **zero bytes added to the system prompt on a normal turn**.

```
ember status        # what is warm, what is hibernating, what tripped
ember warm 45       # time budget in minutes (this is the only knob you need)
```

---

## Why this exists

Every turn of a long conversation re-sends the whole prefix to the model. Providers cache that
prefix, so a conversation you touched 30 seconds ago costs a fraction of a conversation you
touched an hour ago. Two things break that:

1. the cache expires while you are away, and the next message pays a full cold read;
2. compaction happens *after* the cache died, so the compaction itself pays a full cold read.

agy-ember fixes both by staying on a clock instead of a ping count: it appends one tiny message
inside the cache window, reads the real token usage, and reverts the message. When the budget
window is about to close it compacts **while the cache is still hot**, then writes a handoff index
and goes to sleep.

## What it does not do

| Not this | Why |
| :-- | :-- |
| DOM / CSS / renderer injection | needs CDP, collides with other plugins, breaks on every UI release |
| MCP server | would add tool definitions to every request — the exact cost this project removes |
| `has_web_ui: true` / iframe | steals an aux-pane slot from other plugins; `ember status` is enough |
| editing `~/.gemini/config/config.json` | enabling a plugin is a user action in the UI |
| pinging while you are typing | the conversation is `RUNNING`; a ping would fight the model |
| compacting after the window closed | cold cache → the compaction costs more than it saves |
| multi-account, SSH, proxy, i18n, memory, subagents | nothing to do with cache economics |

## How it works

```
        ┌─────────────────────────── one conversation at a time ───────────────────────────┐
        │                                                                                  │
  ACTIVE ──you went quiet, ctx ≥ 120k──▶ WARM ──every ttl×0.85──▶ ping ─▶ revert ──▶ WARM
        │                                  │                                             │
        │                                  └── last 15% of the window ──▶ PREHEAT_COMPACT ──▶ HIBERNATING
        │                                        (ctx ≥ 180k, cache still hot)                 │
        └── guard trips ──▶ TRIPPED   (no more paid calls until you clear it)                 │
                                                                                              ▼
                                                                      handoff/<cid>.json + .md
                                                                      one-shot systemMessage
```

1. **Cheap observation.** `GetAllCascadeTrajectories` costs ~5 KB for the whole account and
   carries `stepCount`, `status` and `lastUserInputTime`. Full trajectories (1.6 MB for 132 steps)
   are read once, when a conversation is attached, never in the loop.
2. **The ping.** One appended user message (`Reply OK only. Do not call any tools.`) with the
   conversation's own `cascadeConfig`. Appending at the tail cannot invalidate the prefix.
3. **The revert.** `RevertToCascadeStep` back to the step index captured before the ping, then a
   `stepCount` check. A failed revert is a hygiene problem, not a cache problem, so it retries
   twice and then records `dirtyTail` instead of escalating.
4. **The usage read.** `GetCascadeTrajectorySteps` on the tail (~6 KB) returns
   `metadata.modelUsage` with `inputTokens` and `cacheReadTokens` — the real cost of the ping.
5. **The guard.** Three tiers, hard to soft: monthly quota floor (25%), marginal cost per ping
   (0.2% of what was left), cache hit rate (<50%). Quota deltas are only trusted when two reads
   25 s apart agree.
6. **The compaction.** There is no `CompactConversation` RPC in this build; the only path is the
   system slash command, sent the way the composer sends it. Success requires a `CHECKPOINT` step —
   otherwise it is reported as a failure and never retried blind.
7. **The handoff.** `VIEW_FILE` / `RUN_COMMAND` / edit steps carry paths, line ranges, cwd and exit
   codes. It is written **before** the compaction runs (a future server may prune old steps once a
   checkpoint exists), rendered into a ≤300-character `systemMessage`, injected **once** through the
   `PreInvocation` hook, plus a `metadata.user_markdown` line that only you can see.
8. **The idle clock.** A user message does not start the window: a long tool chain keeps refreshing
   the cache by itself, so the clock starts when the agent actually settles to idle. At that point
   the context size, model and cascade config are re-read from the tail (~6 KB + one generator
   entry), because the conversation may have grown past the warming threshold or the user may have
   switched models mid-flight.
9. **Per-model TTL.** Each model gets its own learner bucket (`state.learners[model]`), so warming a
   Carbon conversation cannot drag a Neon estimate down. Before the first observation a model starts
   from its own plateau — Carbon 120 s, Neon 204 s, anything else 300 s — and the tiers reach up to
   1 h for explicit-cache models.

## Install

```bash
node bin/ember.mjs install          # copies into ~/.gemini/config/plugins/agy-ember
```

Then enable **agy-ember** in Antigravity → Plugins, and arm it once:

```bash
node bin/ember.mjs warm 45          # arms ember and sets the time budget
```

**Installing is not arming.** Antigravity starts a plugin's sidecar as soon as the directory
exists, so an unarmed ember does no language-server work at all — it idles and logs one line telling
you to arm it. Nothing spends quota until you say so. `ember off` disarms again.

`config.json` is never touched by this project.

Requirements: Node ≥ 22, Antigravity 2.38.0 (the version every contract in `docs/PROTOCOL.md` was
measured against). Zero runtime dependencies.

## CLI

```
ember status [--json]                 warm / hibernating / tripped conversations
ember warm [minutes] [--conversation] set the time budget and re-arm the window
ember hibernate [--conversation]      stop now and write the handoff index
ember handoff [id] [--refresh]        print or regenerate the handoff index
ember daemon [--once]                 run the scheduler in this terminal
ember on | off                        enable / disable all paid activity
ember config [key=value ...]          show or change config
ember clear-trip                      forget a tripped guard
ember audit [-n 20]                   recent paid actions (ids and numbers only)
ember install [--dry-run]             deploy the plugin
```

The sidecar and `ember daemon` share one file lock, so running both never double-spends.

## Configuration

| Key | Default | Meaning |
| :-- | :-- | :-- |
| `targetWarmMinutes` | `45` | quota budget for warming — a ceiling, not a promise |
| `warmMinTokens` | `120000` | do not warm conversations smaller than this |
| `hotCompactEnabled` | `true` | compact during the last stretch of the window |
| `hotCompactMinTokens` | `180000` | and only once the context is this big |
| `maxConcurrentSessions` | `1` | one conversation at a time |
| `minQuotaPercent` | `25` | monthly floor; below it, no paid pings at all |

> The floor is judged on **the conversation's own model**
> (`clientModelConfigs[].quotaInfo.remainingFraction`). The legacy
> `planStatus.availablePromptCredits` pair is a static placeholder on Antigravity 2.0 and is only used
> when no model reports a fraction at all. Model names come from `clientModelConfigs[].label`, because
> the trajectory only carries enums like `MODEL_PLACEHOLDER_M532`.
| `costPerPingThreshold` | `0.002` | a ping costing more than 0.2% of what was left is a full-price read |
| `hitRateThreshold` | `0.5` | below this cache-hit share the ping warmed nothing |
| `quotaSettleMs` | `25000` | settlement delay before a quota delta is trusted |
| `ttlFallbackMs` | `300000` | starting TTL for a model with no observations (Carbon 120 s, Neon 204 s are built in) |

`EMBER_LOG_LEVEL=silent|error|warn|info|debug` controls stderr. All logs go to stderr; stdout
belongs to the hook and the CLI.

## Verify it yourself

```bash
node --test "tests/*.test.mjs"     # 141 offline tests, no network, no quota
node bin/probe-ls.mjs              # live contract check against your language server
node bin/ember.mjs status          # what the scheduler believes right now
node scripts/check-upstream.mjs    # did the peer project learn something new?
```

`bin/probe-ls.mjs` is the first thing to run after an Antigravity upgrade. It reads only, and
reports one line per contract that ember depends on. `--write <conversationId>` additionally
exercises the ping/revert path, but it spends real quota, so it never runs by default.

## Privacy

No content ever leaves your machine. The plugin talks to `localhost` only, sends one fixed
sentence per ping, and writes audit lines containing ids, token counts and decisions — never
prompts, file bodies or command output. See `docs/SAFETY.md`.

## License

MIT. Ideas and thresholds borrowed from peers are credited file-by-file in `NOTICE`.
