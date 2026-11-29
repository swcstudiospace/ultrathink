# ADR-0017. Worktree lock heartbeat wins over lease adoption

- **Status:** accepted
- **Date:** 2026-11-29
- **Deciders:** Phase 122 (GSD worktree-lock hardening)
- **Task:** Phase 122 lane D

## Context and Problem Statement

Phase 122 hardens the single-owner worktree guard (`src/workflow/worktree-lock.ts`, SPE-40315) so long builds are never reclaimed mid-run while wedged owners still release promptly. The locked discuss inputs (Phase 122 PLAN) fix the guarantees no winner may break — atomic `O_EXCL` first-acquire, same-owner re-acquire idempotent, parked callers never run the phase body, release deletes only the caller's own guard, corrupt guards never deleted by release and never blocking reclaim, verdicts `{owner, pid, startedAt}` (+ `lastBeat` for heartbeat), probe-throws treated as live — and fix the decision rule: pick by measured dead-owner reclaim latency (bound documented), false-reclaim risk for builds >5x staleMs, code owned vs borrowed, and behavior when Substrate/Swarm is down. Lease wins ONLY with fail-closed-on-unreachable.

Two throwaway spikes under `/tmp/` (never committed; only numbers survive here) measured the same matrix: reclaim latency, busy-owner retention over >5x stale, rival-acquire-during-gap, and down/throw behavior.

## Decision Drivers

Locked Phase 122 inputs: reclaim bound for a wedged owner, retention of a busy owner past 5x staleMs, single-owner under 20 concurrent rivals, fail-closed on any transport/probe doubt, and no new runtime dependency unless it is already fail-closed in landed code.

## Considered Options

- Heartbeat: `lastBeat` freshness renewed by the owner on an interval << staleMs, plus the existing pid probe (probe throw = live, fail-closed).
- Lease: delegate to the agent-swarm lease contract (`~/src/repos/agent-swarm/docs/substrate-leases.md`), claim/heartbeat/release shapes with TTL/3 keeper beats.

## Measurements

Heartbeat (`/tmp/spike-heartbeat/measure.ts`, staleMs=500, heartbeatMs=100 = staleMs/5; prod default staleMs=30000):

- 1a pid-dead reclaim: `acquired`, latency 0ms (immediate, no staleness wait).
- 1b wedged owner (pid alive, beats stopped): reclaim trials `[507,507,508,509,510]`, mean 508ms, min 507, max 510 — bound ~= staleMs + poll (~25ms).
- 2 busy retention over 3000ms (>5x staleMs): rival parked 60, rival acquired 0, same-owner re-acquire `acquired`.
- 3a gap 250ms < staleMs: rival `parked` (one owner throughout).
- 3b gap 750ms > staleMs: rival `acquired`.
- 3c 20 concurrent rivals vs dead+stale guard: acquired 1, parked 19, single guard owner.
- 4a stale beat + probe throws: rival `parked` (fail-closed, reclaim blocked until probe recovers).
- 4b stale beat + probe reports dead: rival `acquired`.
- 4c `identityOf` throws: `isLive` true (fail-closed).
- 4d stale-owner beat after reclaim: refused (`false`), guard owner still the successor (never overwritten).

Lease (`/tmp/spike-lease/lease-spike.mjs`, TTL=2s, beats at TTL/3; production TTL=900s so bounds scale linearly):

- Reclaim latency 2022ms at TTL=2s (41 polls @50ms) — bound ~= 1xTTL + poll/retry; production TTL=900s implies a bound of ~900s + keeper retry.
- Busy retention over 11s (>5x TTL): rival parked 22, acquired 0 (live beater never false-reclaimed; lapse needs >2 missed beats).
- Rival gap: 20 concurrent claims on a free node yield exactly 1 owner, 1 lease_id (single-holder invariant held server-side).
- Down behavior in prototype: claim on HELD node parks in 0ms; claim on FREE node parks (no unleased dispatch); post-recovery claim acquires — fail-closed, mirroring the worktree probe-throw rule.

Down-behavior verdict against landed code: fail-closed acquire is NOT landed in agent-swarm — `swarm/substrate_lease.py` still dispatches `unleased` (fail-open) on no-answer/server-error/unbound graph, with no reversal flag and no `lease.would-refuse` warn event; the doc's N4-D2 "fail-closed acquire" clause + N6 section-2 gates (A01 ack, migration note, Nightly+30d reaper cycle of warn data) are plan, not code; the Rust arithmetic form `lease_contract.rs` (`crates/gsd-sched-core`) is absent from the local agent-substrate checkout. The spike re-derived TTL/3 + clamp [30,86400] + 10s beat floor from the `.md`.

## Decision Outcome

Chosen option: heartbeat. Reclaim bound: pid-dead reclaims immediately; a wedged (beat-stopped) owner reclaims at ~= staleMs + poll (measured mean 508ms at staleMs=500; production ~= 30s + beat interval ~= 5s). Busy owners that keep beating are never reclaimed (measured 60-0 over >5x staleMs); `withWorktreeLock` now beats automatically while `fn` runs, so long builds hold the guard. A rival gap under staleMs parks; 20 concurrent rivals elect exactly one owner. Probe or identity transport failure stays fail-closed (parked). A stale owner's late beat is refused and never overwrites the successor. Corrupt-guard handling is unchanged (quarantine aside, release reports `noop`/`corrupt`, reclaim proceeds).

Lease is rejected: it needs the unlanded fail-closed reversal before it can satisfy the decision rule, it borrows a runtime dependency (agent-swarm keeper/service) for the hottest path, and its production reclaim bound (~900s) is ~30x slower than heartbeat for a wedged owner.

## Consequences

- `WorktreeLockHolder` gains `lastBeat`; liveness is pid probe AND `lastBeat` freshness (`holder.lastBeat ?? startedAt` for legacy guards, which parse as live-not-corrupt). New APIs `beatWorktreeLock` (token-guarded, refuses after loss) and `startWorktreeHeartbeat` (default `floor(staleMs/5)`, min 250ms, unref'd, self-stopping); new `WorktreeLockOptions` seams `lastBeat`, `heartbeatMs`, `now`.
- Chaos proof (test): a real child owner beating every 100ms is SIGSTOPped 2.5s (> staleMs 1000), a rival reclaims, SIGCONT resumes the child — the child's next beat reports loss, the guard stays the rival's with its token intact: continued ownership OR clean parked/failed, never two owners.
- Rollback: delete the `lastBeat` write path and the two new exports; legacy guards without `lastBeat` already parse (fallback to `startedAt`), so old and new guards interoperate in both directions.
