# Harness FSM - operator guide

The Ultrathink plugin's phase loop (`src/workflow/phase-loop.ts`) is the harness state machine. A statechart (`src/continuum/kernel/phase-loop.machine.ts`) decides which state a loop is in and which moves it may make. The gates on a move, such as evidence, quorum and budgets, live in `applyAttempt` / `applyShipConfirmation`; side effects (store load/save, HTTP) run only after a valid transition.

The chart has three regions that are active together: how far the phases got, whether a person owes an answer, and whether the audits hold. The states below are the names of their combinations. `PHASE_STATE_MATRIX` is the table the [loop contract](../contracts/loop-contract/README.md) publishes. The chart accepts every row of it, and also moves the loop has always made beside it, such as attempting the next phase while an HTIL entry is open.

## States (`PhaseLifecycle`, derived via `deriveLifecycle`)

| State | Meaning | Next events |
|-------|---------|-------------|
| ready | loop created, no phase attempted | attempt(Discuss) |
| discussing / planning / executing / verifying | phase recorded, next in order pending | attempt(next) / (verifying: confirmShip, recordAudit, open) |
| awaiting-decision | HTIL entry open, blocks close | resolve(HTIL) |
| blocked | Verify recorded, fail audit and no pass audit | confirmShip, recordAudit, open(HTIL) |
| paused | checkpoint stored (pause/kill) | restore |
| failed | corrupt record quarantined (never derived from state) | - (operator repair) |
| completed | Ship recorded, loop closed | cleanup |
| cleaned-up | terminal; durable cleanup done | - (terminal) |

`phaseLoopStatus(state, checkpoint?)` returns current state, completed stages, active blocker `{id, owner}`, attempt counts (`execute` / `ship` / `operatorConfirmations`) and `nextEvents`. Terminal states accept no phase events.

## Status shape (Slice 1)

`phaseLoopStatus(row, checkpoint?, now?)` returns `PhaseLoopStatus`: `lifecycle`, `completedStages`, active blocker `{id, owner}`, attempt counts, `transitionMetrics`, `recentTransitions` (last 5), `signals`, `nextEvents`, and `closedBy` when set.

- `closedBy` echo - the record the accepted close was recorded against: `{kind: "audit" | "validation" | "override", recordId, recordedAt}`. `recordId` is the audit/validation id or the override's `decisionId`; `recordedAt` is the audit's `recordedAt` or the override's `decidedAt`. Absent until a close is accepted.
- `signals.decisions` - output-only per-decision liveness and quorum, derived from the recorded owner decisions. Present only when the loop records overrides (`row.overrides`); never persisted. One entry per recorded decision:
  - `decisionId` - the override's id.
  - `live` - whether the decision may still close or defer at the status clock (`now`). Revoked decisions are never live; expiry is enforced against `now`, so without a clock a decision reads as live unless revoked.
  - `quorumHave` / `quorumRequired` - distinct approver ids collected vs required (default 1). A decision recorded without `approvals` counts its owner as the single approval.
  - `expiresAt` - echo of the decision's `expiresAt`, when one was recorded.
  - `revoked` - whether a revocation marker (`revokedAt`/`revokedBy`/`revokeReason`, any one) is present.
  - `refusals` - every reason the decision cannot close or defer at the status clock (invalid `expiresAt`/`quorumRequired`, revocation, expiry, quorum shortfall). Empty means the decision is live and holds quorum.
- Refused transitions are durable when recorded with `recordRefusals` - a transition records only when the caller supplies `opts.at`; accepted transitions always record, refused ones record only when `recordRefusals: true`. A recorded refusal is persisted like any transition (bounded ring, `transitionMetrics`, `recentTransitions`) and carries `refusalCodes`; a refused transition without `recordRefusals` still saves nothing.

## Orchestration-state vocabulary

The status object names the loop the same way everywhere (ship CLI `status`, Omp restore transcript, `phase verify`):

| Term | Meaning |
|------|---------|
| `lifecycle` | one of `ready`, `discussing`, `planning`, `executing`, `verifying`, `awaiting-decision`, `blocked`, `paused`, `completed`, `cleaned-up`; `failed` is never derived from state - it names the quarantined/corrupt path only |
| `completedStages` | recorded phase prefix (`Discuss` … `Ship`), in order |
| `blocker` | the open HTIL entry `{id, owner}` blocking close, when one is open |
| `attempts` | `{execute, ship, operatorConfirmations}` counters |
| `transitionMetrics` | cumulative `{attempts, accepted, refused}` over the whole loop, including attempts evicted from the ring |
| `recentTransitions` | last 5 transition records (bounded window into the 50-entry ring) |
| `signals` | derived, never persisted: `duplicateAccepted`, `stuck`, `overdue`, `decisions` |
| `nextEvents` | legal events for the current lifecycle; terminal states accept none |
| `closedBy` | `{kind: "audit" | "validation" | "override", recordId, recordedAt}` echo of the accepted close |

## Plain-text status contract

- Status is plain text and JSON only: no attachments, no rich formatting, no embedded objects beyond the shapes above.
- Bounded: `transitions` ring holds the last 50 attempts; `recentTransitions` exposes the last 5; `overdue` lists open entries past their SLA; `decisions` lists one entry per recorded override. Nothing grows without bound.
- Secret-free: status carries ids, counts, timestamps, refusal reasons and quorum tallies only. It never carries keys, tokens, credentials, judge prompts, model outputs, diffs, file contents or config secrets. The Omp restore transcript redacts through the same rule before it reaches the model.
- Derived signals are output-only: `phaseLoopStatus` computes them from the persisted record at read time; they are never written back.

## HITL payload shape

An HTIL entry (`HtilEntry`, LIFE-05) is one human-verification or owner-gated item:

- `id` - `verification:<phase directory>` for phase verifications; merge-gate reconcile entries carry `afterShip: true`.
- `owner` - who must act; `state` - `open`, `done` or `deferred`.
- `done` resolutions record `evidenceId` plus `resolvedBy`/`resolvedAt`; `deferred` resolutions record the `decisionId` of a recorded owner decision.
- Timing is SLA-derived: `createdAt` (from the caller's `at`) plus severity (`critical` 4h, `high` 24h, `normal` 72h) yields `dueAt`. Entries past `dueAt` surface as `signals.overdue` (`{entryId, owner, severity, dueAt}`); the Omp restore transcript reports only the overdue count.
- Quorum (`quorumRequired`, distinct `approvals`, revocation via `revokedAt`/`revokedBy`/`revokeReason`) surfaces per decision as `signals.decisions` (`{decisionId, live, quorumHave, quorumRequired, expiresAt?, revoked, refusals}`); the Omp restore transcript names only the decision ids short of quorum.

## `phase verify` command

`ultrathink-ship phase verify --session <sessionId> [--cwd <dir>]` is the read-only record check. It loads the session's phase record via `fileStore(phaseLoopDir)` + `restorePhaseLoop`, runs the named checks below, prints one JSON object `{ok, verified, checks[]}` (quarantined reports add `quarantined: true` and `quarantinedAs`), and never writes. Exit is always 0; only usage errors (missing `--session`, extra phase flags) exit 2.

| Check | Meaning |
|-------|---------|
| `record-present` / `record-readable` | found vs absent vs quarantined (quarantined names the copy path; `ok: false`) |
| `transition-seq-contiguous` | `seq`s run without gaps or duplicates over the bounded ring; with eviction, the ring holds `(N - len + 1)..N` where `N` is `transitionStats.attempts` (else `transitionSeq`) |
| `transition-stats-consistent` | `attempts == accepted + refused`; when `transitionSeq` is present, `stats.attempts == transitionSeq` |
| `log-rebuilds-record` | reported only when the log does not fold to a record |

A hand-edited record with a skipped `seq` fails `transition-seq-contiguous` (`missing seq …`) with `ok: false, verified: false`.

## Events, guards, errors

- `attemptPhase` - order-only growth; Ship refused; Execute needs 1 complete uplift + 0 unanswered blocking clarifications.
- `confirmShip` - needs Verify last + passing recorded audit cited by id (or complete owner override) + no open HTIL.
- `open` / `resolve` - HTIL lifecycle (LIFE-05); Ship-closed only via merge-gate reconcile (`afterShip`).
- `recordAudit` (LIFE-02) - ledger close cites by id.
- `checkpointPhaseLoop` / `restorePhaseLoop` (LIFE-04) - pause/kill resume; corrupt → `PhaseLoopCorruptError` / `quarantined`, bytes preserved.
- `cleanupPhaseLoop` - requires completed + `closedBy`; throws `FsmError` (`guard`/`rejection`) otherwise.

Illegal transitions return `GateOutcome { accepted:false, refusals }` naming current state, event and legal events, and leave persisted state byte-identical. `FsmError` (new throwing APIs) carries `{ kind: rejection|guard|transient|unrecoverable, state, event, legalEvents }`.

## Persistence and recovery

Each loop has two files in the phase-loop directory (0700), both readable only by their owner:

| File | What it holds |
|------|---------------|
| `<id>.log` | The truth: every change since the log began, in the [run log format](continuum-runs.md#the-log). No cap. Each entry has the event, the chart's moves, the state before and after, and what changed in the record |
| `<id>.json` | The record the log leads to, for readers. Its `transitions` are the last 50. Written with temp+fsync+rename and a directory fsync. Carries `schemaVersion` (current `3`) |

The log entry is durable before the record is replaced. A refused attempt is logged only when the caller records refusals; otherwise it changes nothing. A call without a store keeps its state in memory and logs nothing.

| The record file is | What a load returns |
|--------------------|---------------------|
| The one the log's last entry names | The record |
| The one before it, because the commit was cut off | The state from the log. The next commit writes the file |
| Missing, with no quarantined copy | The state from the log |
| Any other valid record: a loop from before the log, one an older release wrote, or one an operator restored | The record. The next commit adopts it into the log |
| Not valid | `quarantined`, as before |

When entries are folded, each move goes through the chart again. An entry the chart refuses, or whose record gives another state than the chart, does not fold. Every load checks the log's checksums, and folds it when the record has to come from it. A log that fails stops the loop as `quarantined`, with the log's path. `phase verify` folds the whole log.

Restart mid-phase resumes from the last durably persisted stage; completed steps are not re-run. Corrupt/missing/legacy state is never silently reinterpreted - it quarantines or reads with defaults, and requires an explicit recovery event.

## Recovery cheat sheet

| Situation | Action |
|-----------|--------|
| `PhaseLoopCorruptError` / quarantined record | move the `.json.corrupt-` copy elsewhere: the next load rebuilds the record from the log. Without a log, put a good record in its place |
| Quarantined log | restore a good copy at its name, or move it elsewhere: the record is then adopted into a new log |
| Start a loop again from nothing | move both files elsewhere |
| Close refused | read `refusals`; record audit / resolve HTIL / supply override, retry `confirmShip` |
| HTIL open | `resolve(done)` with evidenceId, or `resolve(deferred)` with decisionId |
| Kill/crash | `restorePhaseLoop` returns paused state + checkpoint; continue from there |
| Missing/corrupt ROADMAP | degraded diagnostic; do not fabricate phases |

## Multi-worktree coordination (SPE-40315)

One owner per worktree directory, enforced by `src/workflow/worktree-lock.ts`. Standalone module: no imports from phase-loop modules; callers compose it with the harness. Refs SPE-40315.

Across worktrees, `src/workflow/worktree-fsm-coord.ts` (SPE-42726) elects one owner per `runtimeId` in the home-level registry (`~/.ultrathink/worktree-sessions.json`). The coordinator holds the per-worktree lock while it owns a session and heartbeats that lock - it keeps no registry heartbeat of its own.

### Rendezvous: guard file in the worktree directory

- Guard file: `<worktreeDir>/.ultrathink-fsm.lock` (`WORKTREE_LOCK_FILENAME`, resolved by `worktreeLockPath`), holding JSON `{ owner, pid, startedAt, lastBeat, token?, pidStart? }` (`WorktreeLockHolder`; ADR-0017). Guards written before `lastBeat` existed parse with `lastBeat` fallen back to `startedAt` - never corrupt.
- Why the worktree directory, not `stateDir` and not a home-level registry: contenders rendezvous on the checkout itself, which every process operating on that worktree can see. `stateDir` is per-machine/per-config (`ULTRATHINK_STATE_DIR`) and is not guaranteed shared across contenders; the guard file is fate-shared with the checkout (removed with the worktree, no orphan cleanup) - the lock itself needs no daemon and no cross-worktree coordinator. The coordinator's home-level registry sits above the lock (one record per `runtimeId`, no liveness data of its own; see Coordinator wiring below).
- Substrate Ledger stays read-only and unproven here: `worktree-lock.ts` performs no Ledger reads or writes and claims none. Coordination evidence is the guard file only.

### Lifecycle: acquire / elect / release / beat

- Register: `acquireWorktreeLock(worktreeDir, ownerId, opts?)` - first contender wins via atomic `O_EXCL` create (`wx` flag). Returns `AcquireVerdict`: `acquired` (caller is owner) vs `parked` (a live rival holds the guard). Never throws on contention; non-`EEXIST` I/O errors still throw. Empty `ownerId` throws. New guards stamp `lastBeat = startedAt ?? now()`; an explicit `startedAt` in the past also backdates `lastBeat` unless `lastBeat` is given outright.
- Read-only check: `electOwner(worktreeDir, ownerId, opts?)` - writes nothing. Returns `ElectionVerdict`: `owner` when no live rival holds the guard (absent, dead, recycled, stale-beat, or corrupt guard; self-hold counts as owner with `incumbent`), `parked` with the live `holder` otherwise.
- Unregister: `releaseWorktreeLock(worktreeDir, ownerId, opts?)` - deletes the guard only when `ownerId` holds it (token-guarded when both sides carry one). Missing guard, foreign owner, and corrupt guard are idempotent no-ops (`noop` with `absent` / `not-owner` / `corrupt`), never errors. Safe to call twice (second call reports `noop`/`absent`).
- Heartbeat: `beatWorktreeLock(worktreeDir, holder, opts?)` refreshes `lastBeat` via atomic rename, but only while the guard still carries our token and owner - a stale owner's late beat returns `false` and never overwrites a successor. `startWorktreeHeartbeat(worktreeDir, holder, opts?)` ticks it on an interval << staleMs (default `floor(staleMs / 5)`, min 250ms; production 30s stale -> ~5s beat), self-stops on refusal, unref'd. `withWorktreeLock` beats automatically while `fn` runs, so long builds hold the guard. `WorktreeLockOptions` (`pid`, `startedAt`, `lastBeat`, `staleMs`, `heartbeatMs`, `now`, `isAlive`, `identityOf`) are test seams; defaults are `process.pid` / `Date.now()` / 30s / derived beat / `process.kill(pid, 0)` probe.

### Coordinator wiring: registry ownership holds the lock (SPE-42726)

- Register: `registerSession(input, opts?)` / `withFsmOwnership(input, fn, opts?)` acquire the worktree lock for the claimant's own `worktreeDir` (via `acquireWorktreeLock`) before writing the registry, then start `startWorktreeHeartbeat` on the acquired holder. Same-claimant re-entry is idempotent at the lock (same token) and refreshes one beat. A live rival at the lock parks the claimant before any registry write; a live rival in the registry (another worktree, same `runtimeId`) parks it after, and any lock taken on the way is released again.
- No registry heartbeat: `FsmSessionRecord` is `{ worktreeDir, stateDir, runtimeId, owner, pid, startedAt }` - there is no `heartbeatAt`. Records written by older builds that carry one have it ignored on read and dropped on the next write. Coordinator liveness (`isSessionLive`) is the lock's verdict on the holder's guard, probed read-only with `electOwner`: fresh `lastBeat` plus live pid is live; a stale or dead guard is reclaimable; with no guard at all, pid liveness alone decides (fail-closed when the probe throws). `FsmCoordOptions.staleMs` (alias `heartbeatStaleMs`, default 60s) is shared with the lock, and `heartbeatMs` overrides its tick.
- Release: `unregisterSession` on a real release stops the heartbeat first, then releases the lock with the acquired token (`releaseWorktreeLock`), so no beat can land after release and a successor's guard is never unlinked. No-op unregisters (`absent` / `not-owner`) touch no lock. `withFsmOwnership` unregisters in a `finally`, so the heartbeat stops and the guard frees even when `fn` throws.
- Busy holds stay single-owner at the coordinator level: while `fn` runs, the heartbeat keeps the guard fresh, so same-worktree rivals park at the lock and cross-worktree rivals park at the registry for the whole hold - coordinator tests hold >5x `staleMs` (2.6s at `staleMs=400`) under repeated rival pressure with zero rival acquisitions. A dead owner reclaims immediately (fresh beat, dead pid); a stopped (SIGSTOP-style) owner reclaims once its beat passes the stale bound. Release is observable: the guard is gone, the stopped heartbeat does not revive it, and a successor's guard keeps its token and `lastBeat` untouched.

### Owner vs parked, and plain-text reporting guidance

- Owner runs; parked never runs: on a `parked` verdict the caller must not execute the phase body (`withWorktreeLock` enforces this - `fn` never runs on the parked path). A parked rival reports the live holder only.
- Report ids, not internals: verdicts carry the holder `{ owner, pid, startedAt, lastBeat }` - an owner id plus liveness facts. Like the status contract above, surface ids and counts only; never keys, tokens, prompts, model outputs, diffs, or file contents.
- Existing caps apply: coordination state is one small guard file per worktree - no rings, no lists, nothing that grows. Status rings (`transitions` last 50, `recentTransitions` last 5) are unchanged.

### Fresh / stale / dead reclaim policy (ADR-0017)

- A holder is live only while its process answers the liveness probe AND its `lastBeat` is within `staleMs` (default 30s). Either signal failing makes the guard reclaimable by the next acquirer (overwrite), and `electOwner` reports `owner` with the stale/dead holder as `incumbent`.
- Reclaim bound: a dead pid reclaims immediately (no staleness wait); a wedged owner (pid alive, beats stopped) reclaims at ~= staleMs + poll - measured mean 508ms at staleMs=500 (trials 507-510), so production ~= 30s + beat interval (~5s).
- Busy owners that keep beating are never reclaimed: measured 60 rival parks / 0 acquires over 3000ms (>5x staleMs=500); a rival gap under staleMs parks, past it acquires; 20 concurrent rivals elect exactly one owner.
- Dead process: default probe is `process.kill(pid, 0)` - `ESRCH` means dead (reclaimable); `EPERM` means a process exists but is unsignallable (treated live). Non-integer or non-positive pids are dead. A recorded `pidStart` that no longer matches means the pid was recycled: dead.
- Fail-closed on doubt: when the injected `isAlive` probe (or `identityOf`) itself throws, the holder is treated as live (no reclaim) - measured: stale beat + throwing probe parks. Same-owner re-acquire is idempotent (`acquired` with the current holder, no overwrite).
- Lost-ownership race: a stale owner's late beat is refused (`false`) and never overwrites the successor guard. If `EEXIST` is followed by an absent guard (rival released between create and read), acquire retries once before falling back to reclaim logic.

### Corrupt-guard handling (unchanged)

- A guard that is not valid JSON, or not `{ owner: non-empty string, pid: number, startedAt: number }` (with `lastBeat`/`token`/`pidStart` optional and type-checked when present), parses as corrupt (`parseHolder` → `null`; `readHolder` → `null` distinct from absent `undefined`). A missing `lastBeat` falls back to `startedAt` and is NOT corrupt.
- Corrupt guard blocks nobody: `electOwner` reports `owner` (no live rival can be established), and `acquireWorktreeLock` reclaims it via overwrite. The guard is a liveness marker, not audit evidence - reclaiming it does not touch phase-loop records, whose corrupt path still quarantines via `PhaseLoopCorruptError`.
- `releaseWorktreeLock` never deletes a corrupt guard: it reports `noop`/`corrupt` and leaves the bytes in place for the operator, matching the never-overwrite-evidence rule for anything that might need inspection.
