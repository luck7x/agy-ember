# Changelog

All notable changes to this project are documented here. The format loosely follows
Keep a Changelog; versions follow SemVer.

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
- **128 offline tests** across config, TTL, quota, guard, trajectory, handoff, scheduler, state,
  lock, client, ping, compaction, install and the hook itself.
### Notes

- `SendUserCascadeMessage` without `cascadeConfig.plannerConfig.planModel` fails with
  *"plan model not specified"*; every write therefore carries the conversation's own model.
- `CompactConversation`, `RevertConversation` and `DeleteConversation` do not exist in this build;
  compaction goes through the `compact` system slash command.
- Reverting without `overrideConfig` did not truncate the trajectory in testing, so revert is
  verified and tolerated rather than assumed.
