# agy-ember

English | [简体中文](README.zh-CN.md)

Zero-idle-I/O KV-cache keep-warm, Mode B active hot-compact relay, and semantic memory anchor plugin for Antigravity.

Every turn in a long conversation re-sends the full prefix. As long as that prefix stays inside the model's cache TTL, reads cost a fraction of full price; once you pause for a few minutes and let the cache cool down, the next turn—or a cold `/compact`—pays for a full uncached read. Meanwhile, very long tasks crossing `200K–300K` tokens suffer compounding context bloat and post-compaction amnesia.

`agy-ember` addresses both idle gaps and active long runs without background bloat:

- **Mode A (Idle Keep-Warm)**: Anchors a configurable time budget (default **45 minutes**) to the moment the agent actually finishes generating. Replays captured request templates byte-for-byte with short reverted pings inside the learned per-model TTL, and compacts once while the cache is still hot near the end of the window.
- **Mode B (Active Hot-Compact Relay)**: Tracks active context watermarks (`180K+` stage boundary / `230K+` strong reminder). Once the agent flushes a clean stage checkpoint to `scratch/anchor.md` (`next_action: relay`) with no background tasks in flight, Ember compacts while the cache is hot, restores the anchor and file index, and resumes automatically.
- **Semantic Anchor & Named Tracks**: Combines a per-session `scratch/anchor.md` (`<= 2.5 KB`, epoch & tombstones, stale-anchor demotion) with optional cross-session Named Tracks (`memory.md <= 6 KB`, file-fingerprint staleness checks) and mechanical file/command handoff anchors.
- **Pure Node.js (>= 22) ESM**: Zero runtime npm dependencies, zero MCP servers, zero idle disk I/O, zero background outbound network polling, and zero edits to `~/.gemini/config/config.json`.

---

## Contents

- [Quick Start](#quick-start)
- [Updating](#updating)
- [How It Works](#how-it-works)
- [Floating Console & Scope Isolation](#floating-console--scope-isolation)
- [CLI Reference](#cli-reference)
- [Configuration](#configuration)
- [Verification & Privacy](#verification--privacy)
- [Repository Index](#repository-index)
- [Maintainers & License](#maintainers--license)

---

## Quick Start

Requirements: **Node.js >= 22** and Antigravity installed locally.

```bash
git clone https://github.com/luck7x/agy-ember.git
cd agy-ember
node bin/ember.mjs install
```

Then finish setup in two steps:

1. Open **Antigravity → Plugins** and enable **agy-ember**.
2. Arm the scheduler with your default keep-warm budget (in minutes):

```bash
node bin/ember.mjs warm 45
```

> **Note**: Antigravity starts a plugin sidecar as soon as its directory exists under `~/.gemini/config/plugins/agy-ember`. Fresh state defaults to `armed: false`—nothing queries the language server or spends quota until you run `warm`, `on`, or enable warming from the floating console.

---

## Updating

`agy-ember` performs zero background update polling. Update on demand from your local Git checkout whenever you want:

```bash
node bin/ember.mjs update              # git pull --ff-only and sync to plugin directory
node bin/ember.mjs update --no-pull    # Redeploy current local checkout without pulling
node bin/ember.mjs update --dry-run    # Preview file changes without writing
```

Restart the sidecar (or toggle the plugin in Antigravity) after updating; the in-page Shadow DOM console hot-swaps automatically when the new build connects. Your settings, audit log, and Named Tracks under `plugin_data/agy-ember/` remain untouched.

---

## How It Works

```text
  Mode A (Idle):
  ACTIVE ──(settled & ctx >= 120K)──▶ WARM ──(every ttl * 0.85)──▶ ping ─▶ revert
    │                                   └──(last hot slot & ctx >= 180K)──▶ HOT COMPACT ──▶ HIBERNATING
    └──(breaker trips)──▶ TRIPPED

  Mode B (Active Long Task, main scope only):
  RUNNING (180K+ / 230K+) ──▶ watermark notice ──▶ stage boundary anchor.md (next_action: relay)
                                                        │
        auto-resume ◀── PreInvocation recovery ◀── HOT COMPACT (verified idle & hot cache)
```

1. **Event-driven settle & send-race barriers**: The `Stop` hook notifies the sidecar immediately over a local Named Pipe (`0` polling disk writes). Pre-queue client-send barriers (`lastClientSendAt`), revert grace guards, and turn-scoped usage boundaries ensure scheduled pings never collide with freshly submitted or retried user messages.
2. **Per-model TTL learner & template replay**: Each model family maintains an independent TTL bucket (`state.learners[model]`) with calibrated floors and ceilings. Real `SendUserCascadeMessage` envelopes captured from the renderer are replayed on pings and compactions (refreshing automatically when `thinkingLevel` changes) so prefix cache identity stays intact.
3. **Connectivity gate & three-tier circuit breakers**:
   - **Pre-mutation connectivity gate**: Runs a zero-token `GetLoadCodeAssist({ forceRefresh: true })` check right before a trajectory mutation; transient drops latch an offline flag, cancel stuck retry loops (`CancelCascadeInvocation` with background tasks preserved), and revert cleanly.
   - **Quota floor** (`minQuotaPercent`, default `25%`): Evaluates the lowest available fraction across the model, 5-hour window, and 7-day window (with mixed-pool isolation for Workspace / Team admin-managed pools).
   - **Marginal cost** (`costPerPingThreshold`, default `0.2%`): Waits for two settled quota confirmations so concurrent turns in other panes never trigger false trips.
   - **Cache hit rate** (`hitRateThreshold`, default `50%`): Forgives at most one isolated replica eviction per warm window on a proven-warm session and trips immediately on repeated misses.
4. **High-signal compaction recovery**: Every compaction (Mode A, Mode B, or manual `/compact`) publishes an atomic mailbox envelope consumed once by `PreInvocation`. It restores `scratch/anchor.md` (automatically demoting stale anchors if the user changed direction without updating the file), mounted Named Tracks (with SHA-1 line-fingerprint `[STALE-CHECK]` alerts), and recent file/line anchors.

---

## Floating Console & Scope Isolation

The floating console attaches to every open Antigravity chat window via `DevToolsActivePort` inside an isolated Shadow DOM (`has_web_ui: false`, zero HTTP ports):

- **Dual-mode layout**: Collapses to a draggable, corner-snapping status pill (`0` anchor disk reads while collapsed); expands into either a compact status popover or a dual-column master console (Keep-Warm controls + Semantic Anchor / Named Tracks inspector).
- **Split-pane & `/btw` tracking**: Automatically detects left/right tiling panes and `/btw` side-question panels, follows focus in real time, and guards `AutoScroll` so background pings never yank your scroll position while reading earlier messages.
- **Three-tier scope boundary**:
  - `main`: Full Mode A keep-warm, Mode B auto-relay, and `anchor.md` / Named Track read-write support.
  - `side_question` (`/btw`): Keep-warm awareness and read-only parent `anchor.md` inheritance; never overwrites parent memory or triggers Mode B relay.
  - `subagent`: Permanently exempted from idle keep-warm pings, watermark notices, and semantic memory writes.

| Pill readout | Meaning |
| :--- | :--- |
| `保温 38分 · 235K · 99%` | Actively keeping the session warm with latest cache hit rate |
| `对话中 · 192K · 98%` | Turn actively running |
| `27K · 余温 03:40` | Below warming threshold; natural cache warmth remaining |
| `27K · 后台1` | Current pane needs no warming; 1 background session is active |
| `已暂停 · 额度 11%` | Circuit breaker tripped; waiting for reset or manual clear |

---

## CLI Reference

CLI commands communicate with the live sidecar over Named Pipe IPC first, falling back to `ember.lock`-guarded local state when Antigravity is closed.

```text
ember status [--json]                       Show warm pool, learners, and session states
ember warm [minutes] [--conversation id]    Set default warm budget and arm scheduler
ember on | off                              Arm/enable or disarm/disable paid activity
ember check [--conversation id] [--json]    Verify rules/AGENTS.md, anchor.md, and track sizes
ember config [key=value ...]                Inspect or update persisted configuration
ember hibernate [--conversation id]         Save handoff index and hibernate immediately
ember handoff [id] [--refresh]              Print or rebuild mechanical handoff index
ember clear-trip                            Clear tripped circuit breakers
ember audit [-n 20] [--json]                Show recent paid and breaker audit entries
ember ui [--json]                           Probe live Shadow DOM console across chat windows
ember install [--dry-run] [--json]          Deploy plugin files into Antigravity directory
ember update [--no-pull] [--force]          Pull latest git commits and redeploy plugin
ember daemon [--once]                       Run scheduler loop in foreground
```

---

## Configuration

Adjustable from **⚙ Settings** in the floating console or via `ember config key=value`:

### Warming, Compaction & Mode B Relay

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `targetWarmMinutes` | `45` | Global default idle keep-warm budget in minutes |
| `warmMinTokens` | `120000` | Minimum context tokens before auto-warming starts |
| `maxConcurrentSessions` | `0` | Concurrent warm session cap (`0` = unlimited) |
| `hotCompactEnabled` | `true` | Compact while cache is still hot at the end of the warm budget |
| `hotCompactMinTokens` | `180000` | Minimum context tokens for end-of-window hot compaction & voluntary relay |
| `heavyCompactMinTokens` | `230000` | Strong Mode B relay watermark threshold (`140000–275000`) |
| `autoRelayEnabled` | `true` | Enable Mode B active long-task hot-compact & auto-resume relay |
| `maxAutoResumesPerUserTurn` | `3` | Maximum autonomous Mode B relay cycles per human turn |

### Quotas, Breakers & UI

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `minQuotaPercent` | `25` | Remaining quota floor percentage |
| `costPerPingThreshold` | `0.002` | Max allowed remaining-quota fraction spent per ping |
| `hitRateThreshold` | `0.5` | Minimum cache-hit ratio before tripping |
| `quotaSettleMs` | `25000` | Settlement delay before attributing a quota delta (`ms`) |
| `showCapsule` | `true` | Mount the Shadow DOM floating console in chat windows |

Set `EMBER_LOG_LEVEL=silent|error|warn|info|debug` to control `stderr` verbosity.

---

## Verification & Privacy

```bash
npm test                     # Run 350 offline unit & performance-gate tests
node bin/ember.mjs check     # Validate rule line budget and anchor/track byte caps
```

- **Strictly local runtime**: The sidecar and hooks communicate exclusively over `127.0.0.1` (local language server and local `DevToolsActivePort`) plus a local authenticated Named Pipe / Unix socket. Zero telemetry or background external HTTP requests are ever made.
- **Minimal persistence**: Keep-warm pings append one fixed sentence (`Reply OK only. Do not call any tools.`) and revert immediately. `state.json` and `audit.jsonl` store token counts, timestamps, and deduplicated planner configs—never raw prompts, file bodies, command outputs, or account credentials.

---

## Repository Index

```text
agy-ember/
├── assets/          # Dual-mode Shadow DOM floating console (capsule.js) & logo
├── bin/             # IPC-first CLI entrypoint (ember.mjs)
├── docs/            # Architecture, observed RPC protocol, and safety matrix
├── hooks/           # PreInvocation mailbox injector & Stop IPC notifier
├── rules/           # Compact memory anchor & Mode B relay charter (AGENTS.md <= 50 lines)
├── scripts/         # Manifest baseline fixture
├── sidecars/        # Antigravity headless sidecar entry and manifest
├── skills/          # On-demand skills (anchor-pivot, anchor-review)
├── src/             # Scheduler, TTL learner, quota, mailbox, memory, IPC, CDP, UI state
├── tests/           # Offline unit, integration, and 8-gate performance test suite
└── CHANGELOG.md     # Release history
```

---

## Maintainers & License

- **Author & Maintainer**: [luck7x](https://github.com/luck7x)
- **License**: [MIT](LICENSE)
- **Acknowledgements**: Cache-TTL estimation and settled-quota breaker concepts inspired by peer open-source work are documented in [NOTICE](NOTICE). Issues and pull requests are welcome.
