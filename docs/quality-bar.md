# Quality bar — pstack–Omp program (touched code only)

Scope: quality-gate checklist for code touched by this program
(FSM graph-state loop, pstack–Omp adapter, Swarm pool/teams poteto path,
Graph State XML contract). Source truth: `package.json` scripts
(`check`/`lint`/`deadcode`), `docs/fsm-decomposition.md` §6 (flagged-strict),
`docs/pstack-omp-adapter.md` §E (round-trip verification).
Locked program constraints: vendored pstack tree, guarded XML, flagged-strict
(default on), bounded pool, `scope=all`. This doc creates no code.

## n6 substep → checklist section map

| n6 substep (graph `ut-ec3e5bca0e-ff153144`, node n6) | Checklist section |
|---|---|
| Step 1 (SPE-40679): n2 decomposition as quality boundary — FSM states + transition table + guards in one module | §1 |
| Step 2 (SPE-40680): n3 isolation — sole pstack Omp adapter + single onSpawn hook | §2 |
| Step 3 (SPE-40681): n4 Graph State contract — versioned guarded XML, strict validation, deterministic idempotent expansion | §3 |
| Step 4 (SPE-40685): cross-cutting patterns — typed, explicit errors, boundary validation, atomic writes, redaction | §4 |
| Step 5 (SPE-40682): resilience — idempotent retry, timeout/isolate, correlated logs, sandbox verification | §5 |
| Step 6 (SPE-40683): test + degraded-mode gates — unit/integration/smoke, labeled degraded modes | §6 |
| Gate commands to run (all steps) | §7 |

## §1 — FSM module boundary (Step 1)

- [ ] FSM states, transition table, and guards live in one explicit module
  (single audit surface for lint, types, unit tests).
- [ ] Flagged-strict is default-on: illegal `[state, event]` throws and
  changes nothing. Non-strict mode records a `GateOutcome` refusal only
  (no throw); both paths tested.
- [ ] Explicit error shape only — no swallowed exceptions, no stringly errors:
  ```ts
  { name: "InvalidTransitionError", fromState, event, allowedEvents: nextEvents(state) }
  ```
  `InvalidTransitionError` is a `FsmError` with `kind="rejection"`.
  Corrupt records throw `PhaseLoopCorruptError`, never `InvalidTransitionError`.
  Terminal states expose `allowedEvents: []`.
- [ ] Advance-only-on-persisted-verified-State: `READY→EXECUTING`,
  `EXECUTING→VERIFYING`, `VERIFYING→MERGED` require the latest
  `fsm-snapshot.json` + `STATE.md` snapshot durably written for the current
  `graphVersion/nodeId/cursor`; guard failure → stay, record refusal.

## §2 — Adapter isolation boundary (Step 2)

- [ ] Single touchpoint: `src/swarm/omp-adapter.ts` is the only caller of
  GSD-Core native Omp calls on the pstack path; lanes/pool never call Omp
  directly. Replicates the native call shape `{ skillPath, prompt, timeoutMs }`,
  surfaces failures as `AdapterResult` data, never thrown host state.
- [ ] `validate` first: absolute `skillPath` under the resolved skills dir,
  `SKILL.md` present, prompt non-empty with the poteto kickoff first line
  applied. Invalid → `ok: false`, never invoked.
- [ ] One-skill-per-subagent routing, fail-closed (`selectSkillForStage`):
  exact-match-first wins; no exact match → `verification-failed` (the legacy
  `available[0]` / poteto-dir fallbacks are removed); empty skill tree →
  pool `blocked`, lanes refuse with reason.
- [ ] Bounded pool surface: pool size clamped to `[POOL_MIN_SIZE, POOL_MAX_SIZE]`
  = `[1, 8]` (default 4); lanes per command capped at `TEAMS_MAX_LANES` = 6.
  Queue waits, never drops (FIFO round-robin); `run → false` retries to
  `maxAttempts` (default 2), then `degraded` — a task is never skipped.
- [ ] Per-worker isolation: one skill dir per worker fixed at `createPool`,
  scrubbed env (`dropJevKeys`) per lane.

## §3 — Graph State contract (Step 3)

- [ ] Versioned guarded XML: schema version pinned, strict validation enforced
  by a schema validator (not convention); invalid XML rejected before traversal.
- [ ] Deterministic idempotent expansion: XML → `.planning/` markdowns is
  byte-stable; re-validated for expansion idempotence before re-executing the
  cursor node. Checksum manifest covers inputs + outputs.
- [ ] Round-trip verification (§E, definition): a stage is verified iff the
  adapter invoked the routed skill's worker on a probe prompt and the returned
  text names the expected skill path and worker contract, within timeout,
  through the single touchpoint — recorded with traceability fields
  (`phaseId`, `linearId`, `graphId` + `laneId`, `workerId`/`stage`/`skill`,
  `attempt`). Any `ok: false`, wrong-skill echo, or missing trace field =
  `verification-failed`. Tree/env presence proves nothing.

## §4 — Cross-cutting production patterns (Step 4)

- [ ] Lint-clean + typed: `bun run check` (tsc `--noEmit`) and
  `bun run lint` (`biome check --error-on-warnings .`) green; no new
  dead exports (`bun run deadcode`).
- [ ] Typed interfaces on all touched boundaries; explicit error results
  (`AdapterResult`, `InvalidTransitionError` shape above) — no swallowed
  exceptions, no silent fallbacks.
- [ ] Boundary input validation for every untrusted input: XML graphs (schema),
  skill names/paths (absolute, under skills dir, `SKILL.md` present), payloads
  (prompt non-empty, kickoff applied), FSM events (guard-checked per §1).
- [ ] Atomic versioned writes: `fsm-snapshot.json` tmp + fsync + rename, then
  `STATE.md` snapshot; digest-checked CAS on commit (lost race → reload,
  refuse duplicate); resume re-derives lifecycle and continues from `cursor`
  only on digest match, else `BLOCKED` (stale pointer).
- [ ] Secret redaction in logs: follow `errorText` (redacted, ≤300 chars);
  entry/exit audit strip redacts secrets before persisting `TransitionRecord`.

## §5 — Resilience patterns (Step 5)

- [ ] Idempotent retry with Linear-ID keys: retry keys derive from the Linear
  issue id (e.g. `SPE-40679`) + `graphId`/`nodeId`/`attempt` so replays are
  deduplicated, not duplicated. Bounded backoff: max 3, 2s→8s with jitter,
  `Retry-After` honored; non-retryable verdicts (auth, content-blocked,
  context-overflow) fail immediately; exhaustion returns the last reason.
- [ ] Per-task timeout on every invoke (default from `SWARM_AUTONOMOUS_RUN_CAP_S`;
  hard ceiling, no opt-out); expiry aborts the signal → `ok: false` (`timeout`).
  Per-worker cancel-and-isolate: a hung/poisoned worker is cancelled and
  isolated without touching sibling workers or host state.
- [ ] Structured logs with correlation: every adapter/FSM log line carries
  `phaseId` + `linearId` + `graphId`/`laneId` + `workerId`/`stage`/`skill` +
  `attempt`; metrics per drain (`queued / running / succeeded / failed` with
  `degraded`+`blocked` counted as failed, plus `attempts` histogram).
- [ ] Sandbox verification: probe/smoke runs execute in a sandbox that cannot
  mutate Main or CI config; verified by asserting no writes outside the
  sandbox paths before claiming green.

## §6 — Test + degraded-mode gates (Step 6)

- [ ] Unit tests per transition: valid + invalid FSM transitions, strict-throw
  vs non-strict-refusal, terminal `allowedEvents: []`, corrupt-record path.
- [ ] Unit tests per route: exact-match-first, no-match → `verification-failed`
  (fail-closed, no `available[0]` fallback), empty tree → `blocked`.
- [ ] Unit tests per retry path: bounded backoff, `Retry-After`, non-retryable
  immediate fail, timeout abort, Linear-ID idempotency (replay → single effect).
- [ ] Integration smoke: Ultrathink + Omp + pstack + poteto-mode round trip per
  §E through the single touchpoint with full traceability fields.
- [ ] Degraded-mode labels (exact strings): `degraded-swarm`,
  `degraded-omp`, `degraded-pstack`, `degraded-substrate`. When Swarm / Omp /
  pstack / Substrate is unavailable the system labels the mode, records the
  reason, retries to `maxAttempts`, then `degraded` — never silently skipped.

## §7 — Gate commands (run for every touched-code change)

```bash
bun run check        # tsc --noEmit (typed)
bun run lint         # biome check --error-on-warnings . (lint-clean)
bun run deadcode     # knip --include exports,types (no new dead exports)
bun test src/workflow/phase-loop.test.ts src/workflow/phase-loop-store.test.ts \
  src/workflow/guarded-write.test.ts \
  src/swarm/pool.test.ts src/swarm/teams.test.ts src/swarm/lane.test.ts \
  src/host/omp.test.ts src/host/omp-phase.test.ts
xmllint --noout --schema <guarded-graph.xsd> <graph>.xml   # strict XML validation
diff <(expand-graph <graph>.xml --run-1) <(expand-graph <graph>.xml --run-2)  # idempotency: empty diff required
bun run scripts/grep-gate.ts                                 # repo grep gate
# smoke spawn (sandboxed, read-only on Main/CI config):
# invoke the routed skill's worker on the §E probe prompt through
# src/swarm/omp-adapter.ts with timeoutMs set; expect ok:true + skill-identity
# echo + full traceability fields, else verification-failed
```

Skip gates/formatters only with explicit owner approval; record the skip with
reason in the change log.
