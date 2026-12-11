# Protocol — the contracts agy-ember depends on

Everything below was measured on **Antigravity 2.38.0 (LS 2.38.0)** on this machine, on
2026-12-08, against a throwaway conversation. `bin/probe-ls.mjs` re-checks each item; if a check
fails after an upgrade, this file is what needs updating first.

The language server is the authority. Peer projects are intelligence, not truth.

---

## 1. Transport

```
POST http://localhost:<httpPort>/exa.language_server_pb.LanguageServerService/<Method>
content-type: application/json
connect-protocol-version: 1
x-codeium-csrf-token: <csrfToken>          # x-antigravity-csrf-token is accepted too
```

- Connect (HTTP/JSON), not gRPC. Body and response are plain JSON.
- No token or a wrong token → `401`. Both header spellings work.
- Errors come back as `{code, message}` with a 4xx/5xx status, e.g.
  `404 {"code":"not_found","message":"not_found: trajectory not found: ..."}`.
- Unknown method → `404 page not found` (plain text, not JSON). This is how a removed RPC looks.

## 2. Discovery

Two independent sources, both verified to return 200:

| Source | Shape |
| :-- | :-- |
| sidecar env | `ANTIGRAVITY_LS_ADDRESS=localhost:57315`, `ANTIGRAVITY_CSRF_TOKEN=<uuid>` |
| daemon file | `~/.gemini/antigravity/daemon/hub_<httpPort>.json` → `{pid, httpsPort, httpPort, lsVersion, csrfToken}` |

The daemon directory accumulates one file per LS instance. A candidate only counts when its `pid`
is alive; ties are broken by mtime. The hub token and the env token are different strings and both
authenticate — ember does not care which one it has.

## 3. Methods used

### 3.1 `GetUserStatus` — read, ~38 KB

```
userStatus.planStatus.planInfo.{planName, monthlyPromptCredits, monthlyFlowCredits}
userStatus.planStatus.{availablePromptCredits, availableFlowCredits}
userStatus.cascadeModelConfigData.clientModelConfigs[]{
  label, modelOrAlias.model, modelId,
  quotaInfo.{remainingFraction, resetTime} }
```

`GetUserStatus` on LS 2.39.0 returns only one `quotaInfo.remainingFraction` per model; `resetTime`
is not sufficient to identify both quota windows. `availablePromptCredits` is a legacy placeholder and
is only a last resort when no model or quota group reports a fraction.

On LS 2.39.0, the read-only `RetrieveUserQuotaSummary({})` RPC returns both windows at
`response.groups`. The capsule can also passively read the renderer's
`store.getState().modelQuotaApi.queries.all.data.groups` or clone matching fetch responses; the
Redux query can be empty in a live window, so the sidecar prefers the direct LS result.
Groups contain `displayName` and `buckets[]` with `bucketId`, `remainingFraction`, `window`, and
optional `resetTime` (LS ISO string) or `resetTimeMs` (renderer milliseconds). Bucket IDs such as `gemini-weekly` and `3p-weekly` identify the weekly window;
other enabled buckets such as `gemini-5h` and `3p-5h` are short-window quota. The capsule reads
this data without mutating the host; the sidecar merges Gemini, third-party and Argon pools with
the matching model and uses the minimum of the available fractions, including raw LS quota.
Only sanitized fields are stored locally. A verified account change invalidates old groups.

`clientModelConfigs[].label` is also the only place the human model name lives: the trajectory's
`plannerConfig.planModel` is an enum such as `MODEL_PLACEHOLDER_M532`, with no "Carbon"/"Neon" in it.

**Settlement delay.** Two later readings must agree before an LS quota delta can be attributed to a
ping. Any account change, running conversation, or growing trajectory invalidates the sample.
Request usage showing high cache reuse with at most 15K fresh input suppresses marginal-cost
attribution; it does not bypass the live quota floor.

### 3.2 `GetAllCascadeTrajectories` — read, ~5 KB for the whole account

```
trajectorySummaries[<cascadeId>]{
  summary, stepCount, status, lastUserInputStepIndex, lastUserInputTime, workspaceUri }
```

`status` is `CASCADE_RUN_STATUS_IDLE` / `_RUNNING` / `_CANCELLED`. This is the only call in the
scheduler loop.

### 3.3 `GetCascadeTrajectory` — read, 1.6 MB for 132 steps

```
{ numTotalSteps, numTotalGeneratorMetadata,
  trajectory: { steps: [...], generatorMetadata: [...] } }
```

Paginated: `steps.length` can be smaller than `numTotalSteps` (the renderer pages the rest with
3.4/3.5). The response embeds the full system prompt in `generatorMetadata[].chatModel.systemPrompt`,
which is why it is read once per conversation, at attach time, and never in the loop.

### 3.4 `GetCascadeTrajectorySteps` — read, ~6 KB for 2 steps

```
request:  { cascadeId, trajectoryVerbosity: 2, stepOffset: <index> }
response: { steps: [...] }
```

`trajectoryVerbosity`: `0 UNSPECIFIED`, `1 DEBUG`, `2 PROD_UI`, `3 FULL`; the integer form works.
An offset past the end returns `{}` (200), not an error. This is the post-ping usage read: step
`metadata.modelUsage` carries `{model, inputTokens, outputTokens, thinkingOutputTokens,
responseOutputTokens, cacheReadTokens?}`.

`cacheReadTokens` is **absent when it is zero** — a missing field means a cache miss, not a
missing measurement.

### 3.5 `GetCascadeTrajectoryGeneratorMetadata` — read, ~126 KB per entry

```
request:  { cascadeId, generatorMetadataOffset: <index> }
response: { generatorMetadata: [...] }
```

An offset equal to the entry count returns `{}`. One entry is large because it includes
`chatModel.systemPrompt`, so ember prefers 3.4 and keeps this only as a contract probe.

### 3.6 `GetSlashCommands` — read, ~31 KB

```
request:  { cascadeId }        # no cascadeConfig needed (verified 200)
response: { commands: [ { info: { name, type, icon, modelFacingText? } } ] }
```

`compact` is present as `{name: "compact", type: "SLASH_COMMAND_TYPE_SYSTEM", icon: "collapse_all"}`.
27 commands were advertised on this build, mostly skills.

### 3.7 `SendUserCascadeMessage` — write

**This is the one contract that must not be guessed.** Measured:

| Body | Result |
| :-- | :-- |
| `{cascadeId, items: [{text}]}` | appends `USER_INPUT`, then `ERROR_MESSAGE`: *"failed to construct executor: plan model not specified; you must specify a valid model"* |
| `{cascadeId, items: [{text}], cascadeConfig: {plannerConfig: {planModel: "MODEL_PLACEHOLDER_M532"}}}` | appends `USER_INPUT` + `PLANNER_RESPONSE`, and `generatorMetadata` gains an entry with `usage` |

So every write carries `cascadeConfig.plannerConfig.planModel`. ember recovers it from, in order:

1. the newest step's `userInput.userConfig.plannerConfig` (persisted when a step was sent over RPC),
2. `generatorMetadata[].chatModel.model`,
3. the newest step's `metadata.modelUsage.model`.

A slash command is sent as a scope item instead of text:

```json
{ "cascadeId": "...",
  "items": [{ "item": { "slashCommand": {
      "info": { "name": "compact", "type": "SLASH_COMMAND_TYPE_SYSTEM" },
      "argumentValues": {} } } }],
  "cascadeConfig": { "plannerConfig": { "planModel": "MODEL_PLACEHOLDER_M532" } } }
```

### 3.8 `RevertToCascadeStep` — write

The renderer calls it as
`revertToCascadeStep({cascadeId, stepIndex, overrideConfig, conversationOnly})`, where
`overrideConfig` is the conversation's **current** cascade config (read out of the renderer bundle,
13.8 MB `main.js`).

ember sends `{cascadeId, stepIndex, conversationOnly: true, overrideConfig: {plannerConfig:{planModel}}}`.

**Measured caveat, stated plainly:** six revert calls without `overrideConfig` left the trajectory
step count unchanged, so a revert is treated as *best effort*. Every ping verifies `stepCount`
afterwards, retries twice, and otherwise records `dirtyTail`. This is safe because a leftover tail
sits *after* the cached prefix: it costs a few dozen context tokens, it does not invalidate the
cache.

### 3.9 Methods that do not exist in this build

| Method | Result |
| :-- | :-- |
| `CompactConversation` | `404 page not found`; the string is absent from the renderer bundle |
| `RevertConversation` | `404 page not found` |
| `DeleteConversation` | `404 page not found` |

The renderer deletes conversations through a different service
(`deleteCascadeTrajectory` / `deleteSummary`), which ember does not call: this plugin never creates
conversations, so it never has one to clean up.

## 4. Step types observed

Measured on a real 344-step Carbon (High) conversation (`f55fac60…`):

| Step | Payload |
| :-- | :-- |
| `USER_INPUT` (UI turn) | `items`, `userResponse`, `userAgentSpec`, `media`, `clientMessageId` — **no `userConfig`** |
| `USER_INPUT` (sent over RPC by ember) | the same, plus `userConfig` echoing what we sent |
| `PLANNER_RESPONSE` | `metadata.modelUsage` with `inputTokens` and `cacheReadTokens` (absent when 0) |

Two consequences that matter:

1. **The real UI never persists `userConfig`**, so a ping cannot reconstruct the user's thinking tier
   from the trajectory. ember keeps the last full config it saw and only rebuilds it when the model
   changes; it never invents a config.
2. **A 333K context is still cacheable for the user's own continuous turns**: step 316 (the user's
   first message after an account switch) came back `300699 in / 0 cached`, and step 318 (their next
   message, two minutes later) came back `3154 in / 300494 cached`. The singular miss was the account
   switch wiping the prefix, not the context size.

| Type | Payload ember reads |
| :-- | :-- |
| `USER_INPUT` | `userInput.items[].text`, `userInput.userConfig` |
| `PLANNER_RESPONSE` | `metadata.modelUsage`, `plannerResponse.response` |
| `VIEW_FILE` | `viewFile.{absolutePathUri, endLine, numLines}` |
| `RUN_COMMAND` | `runCommand.{commandLine, cwd, exitCode, shellName}` |
| `GENERIC` | `metadata.toolCall.{name, argumentsJson}` |
| `SYSTEM_MESSAGE` | presence only (an injected message looks like this) |
| `ERROR_MESSAGE` | `errorMessage.error.{shortError, userErrorMessage}` |
| `CHECKPOINT` | presence only — the proof that a compaction happened |

Every step also carries `metadata.{createdAt, source, sourceTrajectoryStepInfo, internalMetadata}`.

## 4b. Compaction: what a `/compact` actually does

Measured on 2026-12-09 on two real conversations, because this is the number the whole warming
decision hangs on.

| Conversation | Checkpoint step | Compaction request | First turn after | Generator metadata |
| :-- | :-- | :-- | :-- | :-- |
| `f57b9bb1…` | 291 | `in 433,763 / out 4,906` | `in 23,490` | correct (~237K later) |
| `8e49b9d5…` | 356 (last step) | `in 451,302 / out 6,073` | — (no turn yet) | **stale: 458,184** |

The `CHECKPOINT` step is `{type, status, metadata, checkpoint:{}}` — an empty payload, no summary
text. Its `metadata.modelUsage.inputTokens` is the size *before* compaction and `outputTokens` is the
summary that replaced it. So:

- **the true context is `inputTokens + cacheReadTokens` of the newest step after the checkpoint**
  (23,490 right after, 49,864 two turns later);
- **`generatorMetadata[].chatStartMetadata.contextWindowMetadata.estimatedTokensUsed` is stale right
  after a compaction** — it kept reporting 458,184 for a conversation that had just been squashed.
  Never use it as the authority when a checkpoint exists;
- right after a compaction, with no turn yet, the size can only be estimated: `outputTokens + 12,000`
  (the fixed prompt base), which lands at ~18K — inside the observed 15–30K band.

## 5. Lifecycle hooks (`hooks.json`)

From `builtin/skills/agy-customizations/docs/hooks.md`, §4:

```
stdin  → { conversationId, initialNumSteps, invocationNum, workspacePaths, modelName, cwd, ... }
stdout → { injectSteps: [ { systemMessage: { systemMessage, metadata } } ], terminationBehavior }
```

- `PreInvocation` handlers are a **flat list** (no `matcher` wrapper — that is only for
  `PreToolUse` / `PostToolUse`).
- `systemMessage` must be a nested object, and it **persists in the trajectory across turns**. That
  is why ember injects it exactly once per handoff cycle and records `injectedAtStepIndex`.
- `metadata.user_markdown` renders inline for the human; the model sees only `systemMessage`.
- Hooks are synchronous and block the model call: ember's hook reads one small JSON file, prints,
  and exits. Any error → `{}`.
- Hook commands run in the plugin directory with `PLUGIN_ROOT` and `PLUGIN_DATA` available.

## 6. Sidecar contract

`sidecars/ember/sidecar.json` uses the de-facto fields (`command`, `args`, `env`,
`restart_policy`, `display_name`, `description`, `has_web_ui`). Antigravity starts it as
`Antigravity.exe --import=.../sidecar_sdk/register_loader.js main.mjs`.

`sidecar_sdk`'s constructor hard-requires `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN` and
`ANTIGRAVITY_SIDECAR_WEB_PORT`. ember's sidecar tries the handshake, logs the result, and works
either way: under `restart_policy: always` a throwing entry point becomes a crash loop, so nothing
in `sidecars/ember/main.mjs` is allowed to throw.

## 5b. Split view: how a window shows two conversations at once

Measured on 2026-12-09 with a live left/right split:

```
URL      https://127.0.0.1:<port>/c/<left-id>%2B<right-id>?project=…&focused=<id>&tab=…
DOM      div[data-tiling-pane]            ×2   (data-pane-id="pane-2" left, "pane-1" right;
                                                  data-edge-left / data-edge-right; absolute x/width)
  └── div.group\/pane …                 the focused one has no attribute, the other one has
                                        `data-pane-unfocused`
      └── div[data-testid="conversation-view"][data-cascade-id="<uuid>"]
```

So the precise extraction is: for each `div[data-tiling-pane]`, read the single
`[data-testid="conversation-view"][data-cascade-id]` inside it; order panes by
`getBoundingClientRect().x`; decide focus by `data-pane-unfocused` (falling back to
`pane.contains(document.activeElement)`).

The pathname contains **both** ids and does not change when the user moves between panes — the
`focused=` query is written by the app but lags, so `focusin`/`pointerdown` on the document is the
only sub-50 ms signal. Three attributes carry the same id on that view node
(`data-cascade-id`, `data-chat-drop-id`, `data-quotable-pane-cascade-id`); the first is the stable one.

## 6. Renderer CDP (used only by the capsule)

Measured on this machine:

```
%APPDATA%/Antigravity/DevToolsActivePort   →  "50709\n/devtools/browser/<uuid>"
GET http://127.0.0.1:50709/json/list      →  [ {type:'page',
                                               url:'https://127.0.0.1:50812/c/<cid>?project=<id>',
                                               webSocketDebuggerUrl:'ws://127.0.0.1:50709/devtools/page/<id>' },
                                             {type:'iframe', url:'plugin://agy-powertools--inspector-<port>/…'} ]
```

Each page target exposes its own `webSocketDebuggerUrl`, so a client can connect straight to the page
— no `Target.attachToTarget` and no session juggling. The capsule uses exactly four methods:

```
Runtime.enable
Page.enable
Runtime.addBinding            { name: '__emberHost' }          # page → node
Runtime.evaluate              { expression }                   # node → page
Page.addScriptToEvaluateOnNewDocument { source }               # survive a reload
```

The binding callback arrives as `Runtime.bindingCalled { name, payload }`; replies are just another
`Runtime.evaluate` of `__emberCapsule.apply({...})`. Node 22's global `WebSocket` is enough — the
plugin has no `ws` dependency.

### CSP, measured rather than assumed

`GET https://127.0.0.1:<httpsPort>/` returns:

```
Content-Security-Policy: frame-ancestors 'self' http://localhost:* https://localhost:* …
```

There is no `connect-src` and no `default-src`, and the HTML carries no CSP `<meta>`; loopback is
also exempt from mixed-content blocking. An HTTP call from the page to a sidecar port would therefore
have worked. The binding bridge is still the chosen path because it needs no HTTP at all, adds no
polling in the renderer, and is the same channel the injection already uses.

## 6b. Cache identity and the implicit-cache cliff

Measured 2026-12-11 on this machine:

| Observation | Evidence |
| :-- | :-- |
| A ping carrying only `{plannerConfig:{planModel}}` missed the cache at 216 s and at 153 s | audit lines 469 / 483, `cacheReadTokens: null` |
| The renderer's own body carries more than `items` | captured `SendUserCascadeMessage` body: `cascadeConfig`, `metadata`, `clientType` |
| Replaying that body keeps the prefix identical | `pingRequest()` spreads the template and replaces `items` only |
| The generator metadata can carry a fuller planner config | `GetCascadeTrajectory(verbosity: FULL)` → `generatorMetadata[].chatModel.plannerConfig` when present |

So: Carbon 110 s / Neon 165 s / other Gemini 240 s defaults, ceilings 150 / 210 / 300 s, and a hard
rule that a ping is never sent once `now − lastTouch > ttl × 1.1` (the cache is physically dead by
then — a 300K cold read is a waste of money).

## 7. Sidecar UI contract

`sidecars/ember/sidecar.json` declares the panel the same way agy-powertools does:

```json
{ "has_web_ui": true,
  "agent_permissions": { "allows_user_interactions": false },
  "ui_config": { "display_name": "Ember",
    "views": [ { "path": "/", "entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE", "title": "Ember" } ] } }
```

`sidecar_sdk`'s `SidecarApp` requires `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN` and
`ANTIGRAVITY_SIDECAR_WEB_PORT`; GET pages are open, non-GET requests must carry the UI token
(`x-sidecar-token` header or `?token=`). The panel reads the token out of `location.search`.

## 8. What is *not* used, and why

- CDP (`DevToolsActivePort` → 57312): not needed; the LS HTTP API covers observation, pinging,
  reverting and compaction.
- The renderer's `installRequestOverrides` / `configureRequest` / prefix-lock tail injection: those
  are in-page hacks; pure HTTP cannot reach them, and appending at the tail is enough.
- `brain/<cid>/.system_generated/logs/transcript.jsonl`: its `GENERIC` rows keep tool *results*
  without tool names or arguments, so it cannot yield file paths. The trajectory can.
