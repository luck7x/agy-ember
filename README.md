# agy-ember

English | [简体中文](README.zh-CN.md)

Time-budgeted KV-cache keep-warm, hot compaction, and breakpoint handoff plugin for Antigravity.

Every turn in a long session re-sends the full conversation prefix. While the prefix stays inside the provider's cache window, reads cost a fraction of full price; once you step away for a few minutes and let it cool down, the next message pays a full cold read—and running `/compact` on a cold cache pays full price all over again.

`agy-ember` puts keep-warm on a **clock** instead of a blind ping counter. Once you stop typing, it keeps the cache warm within your configured time budget using tiny reverted messages, triggers compaction **while the cache is still hot** near the end of the budget, and writes a compact file/command index before sleeping so the next turn picks up cleanly.

- Zero runtime dependencies: pure Node.js (>= 22) ESM, no npm packages, no MCP server
- Zero prefix overhead on normal turns: no extra rules or tool schemas; handoff is injected once per sleep cycle
- Explicit user control: never edits `~/.gemini/config/config.json`, and stays idle until armed

---

## Contents

- [Quick Start](#quick-start)
- [Automatic Updates](#automatic-updates)
- [How It Works](#how-it-works)
- [Live UI: Capsule & Aux Pane](#live-ui-capsule--aux-pane)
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
2. Arm the scheduler with your time budget (in minutes):

```bash
node bin/ember.mjs warm 45
```

> **Note**: Antigravity starts a plugin sidecar as soon as its directory exists under `~/.gemini/config/plugins/agy-ember`. Fresh installs default to `armed: false`—nothing talks to the language server or spends quota until you run `warm`, `on`, or toggle it on in the UI.

---

## Automatic Updates

`agy-ember` includes built-in GitHub version checks and in-place updates:

- **Background check**: The sidecar checks `luck7x/agy-ember` GitHub Releases / Tags every 6 hours (disable anytime via `autoUpdateCheck=false`).
- **In-app prompt & one-click update**: When a newer version is published, the capsule pill displays an update badge and the expanded card shows an update bar. Clicking **「立即更新」** pulls and deploys the new files into the plugin directory and restarts the sidecar (the in-page capsule hot-swaps automatically).
- **CLI update**:

```bash
node bin/ember.mjs update --check   # Check GitHub without modifying files
node bin/ember.mjs update           # Pull / download and deploy the latest version
node bin/ember.mjs update --force   # Force update from the GitHub archive
```

When `.ember-install.json` points to a clean Git checkout, `ember update` runs `git pull --ff-only` and re-installs. For standalone archive installs without `.git`, it downloads and unpacks the official `.tar.gz` directly in Node, validates core entrypoints, and updates the plugin directory while keeping `plugin_data/agy-ember/` untouched.

---

## How It Works

```text
  ACTIVE ──(idle & ctx >= 120K)──▶ WARM ──(every ttl * 0.85)──▶ ping ─▶ revert
    │                               │
    │                               └──(window end & ctx >= 180K, hot)──▶ PREHEAT_COMPACT ──▶ HIBERNATING
    └──(breaker trips)──▶ TRIPPED                                                                   │
                                                                                                    ▼
                                                                                    handoff/<cid>.json + .md
                                                                                   (one-shot systemMessage)
```

1. **Idle-anchored time budget**: The clock starts only when the agent settles back to `IDLE` (anchored on `finishedGeneratingAt`), defaulting to **45 minutes**, with optional per-window overrides right inside the card.
2. **Per-model TTL learning & template replay**: Each model maintains its own learner bucket (`state.learners[model]`) with calibrated floors and ceilings so transient replica misses do not collapse long-cache models. Real `SendUserCascadeMessage` request templates captured from the renderer are replayed byte-for-byte on keep-alive pings to preserve prefix identity.
3. **Three-tier circuit breakers**:
   - **Quota floor** (`minQuotaPercent`, default 25%): Evaluates the lowest available fraction across the model, 5-hour window, and 7-day window. Workspace / Team admin-managed accounts without numeric quota fractions skip legacy placeholder percentages and guard on real upstream `429` limits instead.
   - **Marginal cost** (`costPerPingThreshold`, default 0.2%): Waits for two settled quota samples before tripping, and never blames high-hit, minimal-input pings for concurrent quota drops from other sessions.
   - **Cache hit rate** (`hitRateThreshold`, default 50%): Trips immediately if a ping stops hitting the cache.
4. **Hot compaction & lossless handoff**: Near the end of the budget window (or early after 6 idle minutes when context exceeds `320K`), `/compact` runs while the cache is still hot and verifies a `CHECKPOINT` step. File paths, line ranges, and commands are indexed beforehand and injected once via the `PreInvocation` hook.

---

## Live UI: Capsule & Aux Pane

Both surfaces read the exact same view model (`src/ui-state.mjs`):

- **Floating Capsule (Shadow DOM)**: Passively attaches to Antigravity chat pages via DevTools (`DevToolsActivePort`), tracks split-pane focus in real time, supports drag-to-corner persistence across restarts, and keeps host CSS completely isolated.
- **Native Aux Pane**: Served directly by the sidecar over local HTTP (`ember ui --serve` for standalone preview), acting as the fallback when CDP is unavailable.

| Pill readout | Meaning |
| :--- | :--- |
| `保温 38分 · 235K · 99%` | Actively keeping the session warm with latest cache hit rate |
| `27K · 余温 03:40` | Below warming threshold, natural cache warmth remaining |
| `27K · 🔥后台1` | Current pane needs no warming; 1 background session is active |
| `已暂停 · 额度 11%` | Circuit breaker tripped; waiting for reset or next turn |
| `可更新` badge | Newer GitHub release available; open card to update |

---

## CLI Reference

The sidecar and CLI share `ember.lock`, preventing concurrent writes or duplicate pings.

```text
ember status [--json]                  Show pool, breakpoints, and update state
ember warm [minutes] [--conversation]  Set budget and arm the scheduler
ember hibernate [--conversation]       Save handoff breakpoint and sleep now
ember handoff [id] [--refresh]         Print or rebuild handoff index
ember daemon [--once]                  Run scheduler loop in foreground
ember on | off                         Arm/enable or disarm/disable paid activity
ember config [key=value ...]           Inspect or update persisted config
ember clear-trip                       Clear tripped circuit breakers
ember audit [-n 20]                    Show recent paid/protection audit log
ember install [--dry-run]              Deploy plugin into Antigravity directory
ember update [--check] [--force]       Check GitHub and install updates
ember ui [--json]                      Probe live capsule health via CDP
ember ui --serve [--port 17381]        Serve panel locally over HTTP
```

---

## Configuration

Adjustable via **⚙ Settings** in the UI or `ember config key=value`:

### Warming & Compaction

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `targetWarmMinutes` | `45` | Global default warming budget in minutes |
| `warmMinTokens` | `120000` | Minimum context size before auto-warming starts |
| `maxConcurrentSessions` | `0` | Concurrent warm session limit (`0` = unlimited) |
| `hotCompactEnabled` | `true` | Compact while hot at the end of the budget window |
| `hotCompactMinTokens` | `180000` | Minimum context size for hot compaction |
| `heavyCompactMinTokens` | `320000` | Early heavy-context compaction threshold |
| `heavyCompactIdleMinutes` | `6` | Idle minutes before heavy-context compaction runs |

### Quotas & Breakers

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `minQuotaPercent` | `25` | Remaining quota floor percentage |
| `costPerPingThreshold` | `0.002` | Max allowed remaining-quota fraction spent per ping |
| `hitRateThreshold` | `0.5` | Minimum cache-hit ratio before tripping |
| `quotaSettleMs` | `25000` | Settlement delay before trusting a quota delta |

### UI & Updates

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `showCapsule` | `true` | Show the floating capsule in chat pages |
| `autoUpdateCheck` | `true` | Automatically check GitHub every 6 hours |

Set `EMBER_LOG_LEVEL=silent|error|warn|info|debug` to control `stderr` logging.

---

## Verification & Privacy

```bash
node --test "tests/*.test.mjs"   # Offline test suite (no network, no quota)
node bin/probe-ls.mjs            # Verify language-server RPC contract after upgrades
```

- **Local conversation privacy**: All scheduler calls hit `localhost` only. Pings send one fixed sentence (`Reply OK only. Do not call any tools.`) and revert immediately. `state.json` and `audit.jsonl` never record prompts, file contents, command outputs, or credentials.
- **Outbound network scope**: The only outbound requests are read-only `GET` checks to public GitHub endpoints (`src/update.mjs`) for version tags and release archives, containing zero conversation IDs, machine metadata, or account state. Set `autoUpdateCheck=false` to stay strictly offline.

---

## Repository Index

```text
agy-ember/
├── assets/          # Floating capsule UI (capsule.js) and logo
├── bin/             # CLI entrypoint (ember.mjs) and contract probe (probe-ls.mjs)
├── docs/            # Architecture, RPC protocol notes, and safety matrix
│   ├── ARCHITECTURE.md
│   ├── PROTOCOL.md
│   └── SAFETY.md
├── hooks/           # One-shot PreInvocation handoff injector
├── scripts/         # Upstream baseline diffing helper
├── sidecars/        # Antigravity sidecar entry and manifest
├── src/             # Scheduler, TTL learner, quota, update checker, and view model
├── tests/           # Offline unit test suite
└── CHANGELOG.md     # Release notes
```

---

## Maintainers & License

- **Author & Maintainer**: [luck7x](https://github.com/luck7x)
- **License**: [MIT](LICENSE)
- **Acknowledgements**: Cache-TTL estimation and breaker ideas derived from peer open-source work are credited file-by-file in [NOTICE](NOTICE). Issues and pull requests are welcome.
