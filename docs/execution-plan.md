# Execution plan — pstack–Omp build (Wave 5, n7)

Source: `docs/n5-unknowns.md` gaps #2 (graphId) + #5 (fail-closed routing); contracts `docs/pstack-omp-adapter.md`, `docs/graph-schema-decision.md`, `docs/fsm-decomposition.md`, `docs/graph-state-spike.md`, `docs/quality-bar.md`.
Already built — excluded from waves, referenced as done: `adapters/pstack/` vendored tree; `src/swarm/pool.ts` + `pool.test.ts` (bounded pool, allowlist); `src/swarm/teams.ts` poteto path + tests; all Wave 1–4 docs above. This plan creates code only for the two deferred gaps + the three new modules the contracts specify.

Locked inputs: `vendor`, `guarded`, `flagged-strict`, `all`, `bounded`. No code edits outside listed owner files. Skip gates/formatters per wave instruction; Main verifies on merge.

## Wave A (parallel, file-disjoint)

### A1 — Fail-closed routing fix — owner: `src/swarm/pool.ts`, `src/swarm/teams.ts`, `src/swarm/pool.test.ts`
Remove `available[0]` fallback (`pool.ts:131-136`) + poteto-dir fallback (`teams.ts`): exact-match-first wins; no match → `verification-failed`; empty tree → `blocked` + lane refusal (adapter §C, quality-bar §2). Keep `STAGE_SKILLS`, `POOL_[MIN,MAX]_SIZE`, `MAX_TASK_ATTEMPTS=2` unchanged.
Verify: `bun test src/swarm/pool.test.ts src/swarm/teams.test.ts` (exact-first, no-match→verification-failed, empty→blocked).

### A2 — Sidecar Omp adapter (new) — owner: `src/swarm/omp-adapter.ts` (new), `src/swarm/omp-adapter.test.ts` (new)
Implement adapter §A: `invoke({skillPath,prompt,timeoutMs}, signal)` → `AdapterResult`; `validate` first (absolute path under resolved skills dir, `SKILL.md` present, prompt non-empty + kickoff applied); timeout always (default `SWARM_AUTONOMOUS_RUN_CAP_S`, hard ceiling); bounded retry (3, 2s→8s + jitter, `Retry-After`, non-retryable fail-fast); single touchpoint; `errorText` redaction ≤300 chars. Holds no `ctx.models` ref.
Verify: `bun test src/swarm/omp-adapter.test.ts` (validate-reject, timeout-abort, retry-exhaustion, redaction).

### A3 — graphId + transition pointer — owner: `src/workflow/phase-loop.ts`, `src/workflow/phase-loop-store.test.ts`
Spike prototype A only: add optional `graphId?: string` + `GraphStatePtr { graphId, loopSeq, at }` per accepted transition; joint-commit rule (pointer only on loop⇔graph-store commit, else omit); stale-pointer → `BLOCKED`; `deriveLifecycle` untouched (n5 §1, schema-decision §1).
Verify: `bun test src/workflow/phase-loop.test.ts src/workflow/phase-loop-store.test.ts` (pointer written on joint commit, omitted on skew, digest-mismatch resume → BLOCKED).

## Wave B (parallel, file-disjoint, after A)

### B1 — Guarded XML schema + expansion — owner: `src/think/graph-schema.xsd` (new), `src/think/graph-expand.ts` (new), `src/think/graph-expand.test.ts` (new)
Schema §§3–4: `id`+`version`, node `id/kind` (8-way closed)/`stateBinding` advisory-only, edge `from/to` (known, acyclic)/`guard` (closed vocab), exactly two terminals (`merged,failed`), guard-chains reach one; strict reject → `InvalidTransitionError`, State unchanged; non-strict → recorded `GateOutcome` refusal. Expansion §5: deterministic byte-identical, idempotent re-run, atomic writes (`fsm-snapshot.json` first), header `<!-- graph:<id> version:<v> node:<cursor> phase:<lifecycle> -->`, `manifest.json` sha256.
Verify: `xmllint --noout --schema src/think/graph-schema.xsd <graph>.xml`; `diff <(expand-graph <g>.xml --run-1) <(expand-graph <g>.xml --run-2)` (empty diff); `bun test src/think/graph-expand.test.ts`.

### B2 — Flagged-strict error module — owner: `src/workflow/fsm-strict.ts` (new), `src/workflow/fsm-strict.test.ts` (new)
Extract strict gate (FSM §6, quality-bar §1): illegal `[state,event]` throws `{ name:"InvalidTransitionError", fromState, event, allowedEvents: nextEvents(state) }` (`FsmError`, `kind="rejection"`); terminal `allowedEvents: []`; corrupt → `PhaseLoopCorruptError` (never `InvalidTransitionError`); non-strict → `GateOutcome` refusal, no throw. Does not edit `phase-loop.ts` (wiring deferred to Wave C integration).
Verify: `bun test src/workflow/fsm-strict.test.ts` (strict-throw, non-strict-refusal, terminal-empty, corrupt-path).

## Wave C — Integrated verify + PR (no source edits)

Run quality-bar §7 gates in order; sandbox-only smoke (§E probe through `omp-adapter.ts` with full traceability `phaseId/linearId/graphId/laneId/workerId/stage/skill/attempt`; expect `ok:true` + skill echo, else `verification-failed`):
`bun run check`, `bun run lint`, `bun run deadcode`, `bun test src/workflow/phase-loop.test.ts src/workflow/phase-loop-store.test.ts src/swarm/pool.test.ts src/swarm/teams.test.ts src/swarm/lane.test.ts src/host/omp.test.ts src/host/omp-phase.test.ts`, `xmllint …`, idempotency `diff …`, `bun run scripts/grep-gate.ts`.
PR: Linear traceability (phaseId/linearId/graphId per call), graph `id`+`version` bump, CI evidence attached, `Greptile-skip` label + reason logged (n5 §6 convention; Main owns gate verdict).
