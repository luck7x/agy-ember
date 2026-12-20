# Safety — money, privacy, and the failure matrix

This plugin spends real quota. Every design choice below exists because of that sentence.

## 0. Installing is not arming

Antigravity launches a plugin's sidecar as soon as the plugin directory exists — before you have
enabled or configured anything. So `ember` separates the two:

| Action | Effect |
| :-- | :-- |
| `ember install` | copies files; **no process, no LS call, no spend** |
| plugin enabled in the UI | the sidecar starts, but `state.armed` is `false` → `tick()` returns `not_armed` **before touching the language server** |
| `ember warm <minutes>` | sets the budget **and** arms (`state.armed = true`) |
| `ember on` | arms and enables |
| `ember off` | disarms and disables — paid activity stops at the next tick |

A fresh `state.json` has `armed: false`. That is the only place the flag lives, so deleting the data
directory is also a full disarm.

## 0.1 v1.0.1 — the budget floor reads the model, not the plan

Antigravity 2.0's `planStatus.availablePromptCredits / monthlyPromptCredits` is a legacy Codeium
placeholder: this machine reports 500 / 50 000 (1%) while `clientModelConfigs[].quotaInfo.
remainingFraction` says 63–98%. v1.0.0 trusted the placeholder and tripped `budget_floor` on a
perfectly healthy account. v1.0.1 judges the floor on the conversation's own model, and maps the
trajectory enum (`MODEL_PLACEHOLDER_M532`) to the readable label (`Gemini 4 Neon (High)`) so the
Carbon 120 s / Neon 204 s TTL defaults actually apply.

## 1. What costs money

| Action | Cost | Frequency | Guarded by |
| :-- | :-- | :-- | :-- |
| ping (`SendUserCascadeMessage` + `PLANNER_RESPONSE`) | one cached-context turn (~2.4 k new tokens + cached prefix) | every `ttl × 0.85` inside the window | quota floor, marginal cost, hit rate |
| compaction (slash command `compact`) | one full-context turn | at most once per window, only while hot | `hotCompactEnabled`, `hotCompactMinTokens` |
| every read (`GetUserStatus`, `GetAllCascadeTrajectories`, `…Steps`) | free | loop | — |

`ember off` stops all paid activity immediately. `ember status` shows what is armed.

## 2. The three breakers

1. **Budget floor** — `availablePromptCredits / monthlyPromptCredits < minQuotaPercent` (25%) →
   `TRIPPED`, no further pings at all. Compaction is also blocked, because it is the more expensive
   of the two.
   *Correction (v1.0.1):* on Antigravity 2.0 that pair is a legacy Codeium placeholder (500 / 50 000,
   i.e. 1%, on an account that is really at ~63%). The tier now reads the conversation model's
   `quotaInfo.remainingFraction`, then the most pessimistic model, and only then the plan pair.
2. **Marginal cost** — `(before − after) / before > costPerPingThreshold` (0.2%) means this ping was
   billed at full price instead of as a cache read → `TRIPPED`.
   *Sign convention, once:* a **large** positive ratio is **bad**.
3. **Cache hit rate** — `cacheReadTokens / (inputTokens + cacheReadTokens) < hitRateThreshold` (50%)
   means the ping warmed nothing → `TRIPPED`.

`TRIPPED` is sticky on purpose: a breaker that resets itself is not a breaker. Clear it with
`ember clear-trip` after you have decided you want to spend again.

### Settlement delay

`remainingFraction` does not update instantly. A naive breaker reads a spiked value, trips, and the
value drops back five minutes later — or worse, reads a stale value and does not trip at all. So:

- the marginal-cost tier only evaluates **settled** samples: two reads `quotaSettleMs` (25 s) apart
  that agree within 1e-9;
- if the two reads never agree, the tier is **skipped** rather than guessed;
- the hit-rate tier needs no quota at all — it reads the usage the model reported, so it works even
  when quota is unreadable.

## 3. Cache safety

The rule is one sentence: **append at the tail, never touch a byte before it.**

| Change | Breaks the prefix? | ember |
| :-- | :-- | :-- |
| appended user message | no | this is the ping |
| `maxOutputTokens` | no (output side) | never sent |
| model / thinking tier | yes (different cache pool) | never changed; the conversation's own model is reused |
| tools / promptSections / system | yes | never modified; only `plannerConfig.planModel` is echoed back |
| injected `systemMessage` | yes, if repeated | injected once per handoff cycle, ledgered in `state.json` |
| reverted tail | no (it is behind the prefix) | reverted anyway, for hygiene |

A failed revert is therefore a hygiene issue, not a cache killer: the leftover steps sit after the
cached prefix. ember retries twice, then records `dirtyTail` and keeps going.

## 4. Compaction is the one irreversible operation

Compaction rewrites the conversation's working context. It is semantic loss, and it is paid. So:

- it happens **only** in the last `ttl × 0.15` of the window, while the cache is still warm;
- it requires `hotCompactEnabled` (on by default) **and** `contextTokens ≥ hotCompactMinTokens`
  (180 k);
- success requires a `CHECKPOINT` step in the trajectory. No checkpoint → reported as a failure and
  **never retried**, because a retry is another full-price turn;
- the handoff index is written **before** the compaction is sent (`reason: pre-compact`), so even a
  future language server that prunes old steps after a checkpoint cannot cost you the file anchors.

## 5. Privacy

| Leaves the machine? | Never |
| :-- | :-- |
| Network destinations | Scheduler: `localhost` only (the local language server). Optional updater (`src/update.mjs`, controlled by `autoUpdateCheck`): read-only GET requests to public GitHub release/tag endpoints with zero user, conversation, or quota data |
| Content sent | one fixed sentence per ping: `Reply OK only. Do not call any tools.` |
| Content written to disk | `state.json` (ids, counters, per-model TTL learners, the rendered ≤300-char index), `audit.jsonl` (ids, token counts, decisions), `handoff/*.json|.md` (file paths, line ranges, commands, cwd, exit codes) |
| Content in the audit log | no prompts, no file bodies, no command output, no tokens, no email |

The handoff index *does* contain file paths and command lines — that is its purpose, it is what
prevents amnesia after a compaction. It stays in `plugin-data` on your machine, and `systemMessage`
sends it to the model only inside your own conversation. Delete `plugin_data/agy-ember/` to remove
all of it.

`state.json` and `audit.jsonl` are written atomically (temp file + rename) so a crash cannot leave a
truncated file that would poison the next start.

## 6. What ember refuses to touch

- `~/.gemini/config/config.json` — never read for writing, never modified. Enabling the plugin is a
  UI action.
- Any conversation other than the one it is currently scheduled for. It never creates, deletes or
  forks conversations.
- `app.asar`, the renderer, CDP, the DevTools port.
- Cookie, storage, credential or account state of any kind.

## 7. Failure matrix

| Situation | What happens | What you see |
| :-- | :-- | :-- |
| Antigravity closed | nothing runs | `ember status` shows the last window; the sidecar is not started |
| LS restarted (port changed) | rediscovery on the next start | new `hub_<port>.json` is picked up automatically |
| 401 after a token rotation | request fails, classified `auth` | one log line; the next tick re-discovers |
| conversation running | skipped | `conversation_busy` |
| send rejected | tail reverted, error surfaced | `ping_failed:send_error` + the server's `shortError` |
| revert ineffective | retried ×2, then `dirtyTail` | `dirtyTail: n` in `ember status` |
| compaction without checkpoint | reported, not retried | `compact_failed:no_checkpoint` |
| quota unreadable | budget and marginal tiers skipped, hit-rate tier still active | `quota: unavailable` |
| two writers | lock, loser stands down | `lock held by …` in `ember status` |
| corrupt state | defaults, no crash | the conversation is simply re-attached |

## 9. The UI surface

Both surfaces are read-mostly and both are contained:

| | Capsule (in page) | Panel (Aux Pane) |
| :-- | :-- | :-- |
| Delivery | CDP `Runtime.evaluate` + `Runtime.addBinding` | served by the sidecar's own port |
| Containment | one `<div>` + one open shadow root | its own `plugin://` iframe |
| Global CSS | none — every rule is inside the shadow root | none — its own document |
| Host DOM | never touched beyond appending the host `<div>` | never touched |
| Writes | config patch / action over the binding | `POST /api/config`, `POST /api/action`, token-gated |
| Off switch | `showCapsule: false` (panel stays) | not loaded when the sidecar is not running |

- The capsule is **passive**: no port scan, no DOM discovery, nothing at all unless
  `DevToolsActivePort` exists and a loopback https chat page is present. It re-mounts after a reload
  via `Page.addScriptToEvaluateOnNewDocument`.
- Config writes from the UI go through the same `validatePatch` whitelist as everything else, then
  the same clamping in `config.mjs`. The UI cannot write a key the plugin does not know.
- The panel's own CSP is `default-src 'none'; connect-src 'self'`, so it cannot reach anything but
  its own routes even if someone injects markup into it.
- The UI never spends quota by itself: the only paid actions are behind the four buttons, and
  "Hibernate" is a read + local write.

## 10. The honest limitations

1. **`targetWarmMinutes` is a ceiling, not a promise.** The real constraint is quota, not the TTL: as
   long as each ping lands inside the window the conversation could in principle stay warm forever.
   The budget exists so that "forever" is never the answer.
2. **Revert is best-effort.** Six revert attempts without `overrideConfig` left a trajectory's step
   count unchanged in testing, so the plugin verifies and tolerates a dirty tail instead of assuming
   success. See `docs/PROTOCOL.md` §3.8.
3. **Compaction could not be proven end-to-end on the throwaway conversation** used for the RPC
   probes: the slash command was accepted and appended a step, but no `CHECKPOINT` appeared within
   the observation window. The plugin therefore treats a checkpoint as the only proof of success and
   reports the absence honestly.
4. **`sidecar.json` is a de-facto convention.** The thin-shell design and the standalone
   `ember daemon` are the insurance policy.
