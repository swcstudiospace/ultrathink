# n5 missing-inputs register (Wave 4, read-only surfacing)

Scope: create-only. No code edits. Prior-wave docs are read as ground truth;
nothing here re-verifies them by gate/CI. Verdicts: RESOLVED (repo evidence),
ASSUMED (locked default, stated), OPEN-HITL (needs a human/operator answer).

Locked inputs given for this wave (not re-derived):
`vendor` (vendored pstack tree) · `guarded` (guarded versioned XML) ·
`flagged-strict` (strict default) · `all` (scope=all stages) · `bounded`
(pool/lane/attempt caps).

## 1. FSM ground truth — RESOLVED (table exists; n2 assumption superseded)

n2 assumed no transition table. That is superseded: `docs/fsm-decomposition.md`
§3 now carries the table (IDLE→PLANNING→READY→EXECUTING→VERIFYING→MERGED/FAILED,
plus BLOCKED/CI_WAIT cross-cutting, terminal MERGED/FAILED).
Source truth: `src/workflow/phase-loop.ts` (`PhaseLifecycle`, transition ring,
`FsmError`, `MAX_TRANSITIONS=50`, `FSM_SCHEMA_VERSION=2`); prototype A in
`docs/graph-state-spike.md`; `.planning/STATE.md` Graph Association.
Settled: state list, events (§2), advance-only-on-persisted-verified-State rule,
entry/exit actions (snapshot + `TransitionRecord`, audit strip, CAS digest check),
crash resume (tmp+fsync+rename, digest match else BLOCKED stale-pointer),
flagged-strict default (§6: illegal `[state,event]` throws
`InvalidTransitionError`, never silent; non-strict downgrades to recorded
`GateOutcome` refusal). Open (carried, not blocking): `PhaseLoopState` has no
`graphId` today — the decomposition assumes spike A lands (`graphId?` +
`GraphStatePtr`); top-level EXECUTING/VERIFYING fold node substates as a
read-only projection (spike meaning 2 rejected as storage).

## 2. Omp surface pin — RESOLVED

Pinned in `src/host/omp.ts`: `OmpNativeRuntime` (`ctx.models` lazy
`current()`/`resolve()`, `ctx.modelRegistry.resolver` auth-retry; in-process
only, never serialized); `RETRY_POLICY` max 3, backoff 2s→8s + jitter,
`Retry-After` honored, non-retryable verdicts (auth/content-blocked/
context-overflow) fail fast; per-task deadline from `SWARM_AUTONOMOUS_RUN_CAP_S`
(hard ceiling); `errorText` redacted ≤300 chars; `skill-preamble` skip is intent
(`docs/pstack-omp-adapter.md` §C). Adapter contract: single touchpoint
`src/swarm/omp-adapter.ts` (new) `invoke({skillPath,prompt,timeoutMs})` →
`AdapterResult`; `validate` first (absolute path under resolved skills dir,
`SKILL.md` present, poteto kickoff first line applied); no `ctx.models`
reference leaves the sidecar (failure domains separate; §B sidecar default,
overturn only on measured SLO trace evidence).

## 3. Skill allowlist + routing/timeout — RESOLVED with one ASSUMED gap rule

Allowlist RESOLVED: `STAGE_SKILLS` in `src/swarm/pool.ts` (`discuss:[how]`,
`plan:[architect,arena]`, `execute:[tdd]`, `review:[interrogate,no-comments]`);
`isSkillDir`/`listAvailableSkills` (dir holds `SKILL.md`);
`VENDORED_SKILLS_SUFFIX=adapters/pstack/skills`,
`resolveVendoredSkillsDir` walks up, undefined ⇒ `blocked` (never home-dir);
kickoff `prependPotetoKickoff` (`src/swarm/teams.ts`, `docs/poteto-autohook.md`;
opt-in via `poteto:true`/`ULTRATHINK_POTETO_MODE`, idempotent).
Routing gap ASSUMED (adapter rule adopted, code change deferred to build wave):
current `selectSkillForStage` (`pool.ts:131-136`) falls back to
`available[0]` (fail-open; empty tree ⇒ null/blocked). Adapter §C tightens to
fail-closed: exact-match-first wins; no exact match ⇒ `verification-failed`,
never silent fallback; empty tree ⇒ pool `blocked` + lane refusal. The
`available[0]`-fallback note is therefore a specified removal, not an accepted
behavior. Timeout/retry RESOLVED: per-task timeout enforced by adapter (§A),
retry mirrors native policy (3, 2s→8s, `Retry-After`).

## 4. Graph authority — RESOLVED (guarded versioned XML, locked)

Decision `docs/graph-schema-decision.md` §§3–4 (inputs: spike prototype A,
FSM §§1–6, `src/think/graph.ts` GoT model). Current XML
(`graphToXml`/`injectGraphXml`/`topoSort`/`workflowWaves`/`dependencyLevels`,
`readNodeText`/`parseNodeFill`) has no `graphId`/`version`/edge-ids/guards/
terminals — that absence is exactly what the decision fixes.
Guarded schema: `id` (stable charset) + `version` (bump on edit); node
`id/kind` (8-way closed)/`stateBinding` (advisory only, no lifecycle↔kind map);
edge `from/to` (known, acyclic)/`guard` (closed vocab:
`state_persisted,verified,ingest_acked,…`); exactly two terminals
(`merged,failed`), every guard-chain reaches one; strict rejection
(`InvalidTransitionError`, State unchanged; non-strict ⇒ recorded `GateOutcome`
refusal). Expansion contract: deterministic (same id/version/digest ⇒
byte-identical), idempotent re-run, atomic `.planning/` writes
(`fsm-snapshot.json` first, joint commit loop⇔graph store), header
`<!-- graph:<id> version:<v> node:<cursor> phase:<lifecycle> -->`,
`manifest.json` sha256 + resume digest re-verify. Loop-hardening-only
alternative weighed and rejected (cannot detect stale-pointer after edit).
Evidence: `docs/graph-schema-decision.md`, `docs/graph-state-spike.md`
(recommendation A: optional `graphId?` + `GraphStatePtr`, `deriveLifecycle`
untouched; failure modes: stale-pointer pin, ring eviction via counters,
joint-commit else omit pointer).

## 5. Harness + Swarm bounds — RESOLVED

Harness (`docs/fsm-harness.md`, `src/workflow/phase-loop.ts`): lifecycle
`ready/discussing/planning/executing/verifying/awaiting-decision/blocked/
paused/failed/completed/cleaned-up` via `deriveLifecycle`; `phaseLoopStatus`
(lifecycle, completedStages, blocker `{id,owner}`, attempts, transitionMetrics,
recentTransitions last 5 of 50-ring, signals output-only, nextEvents, closedBy
`{audit|validation|override}`); plain-text + JSON only, secret-free;
`phase verify` read-only (`record-present/readable`, `transition-seq-contiguous`,
`transition-stats-consistent`); `confirmShip` needs Verify-last + passing audit
cited by id (or owner override) + no open HTIL; corrupt ⇒
`PhaseLoopCorruptError`/quarantine, bytes preserved; worktree guard
(`worktree-lock.ts`, SPE-40315) fate-shared, heartbeat renewal per ADR-0017, fail-closed on doubt.
Swarm (`src/swarm/pool.ts`, `src/swarm/teams.ts`): `POOL_MIN_SIZE=1`,
`POOL_MAX_SIZE=8`, default 4; `TEAMS_MAX_LANES=6` (`ULTRATHINK_SWARM_MAX_LANES`
default 3, clamped 1..6); `MAX_TASK_ATTEMPTS=2` then `degraded`, never skip;
`drainPool` FIFO round-robin; per-worker one skill dir, `scrubbedEnv`
(`dropJevKeys`); metrics per drain (`queued/running/succeeded/failed`,
attempts histogram). All caps are code constants, not conventions.

## 6. Linear–Notion–Phase mapping + CI/Greptile-skip — RESOLVED + ASSUMED

Mapping RESOLVED as convention (`docs/tracking.md`, `.planning/STATE.md`
Graph Association/Tab6a): planner creates Linear issues → sub-issues
(level-by-level) → Notion Task/Issue/Sub-Issue rows (`track.budgetMs`,
`track.concurrency`); `ultrathink-kickoff` completes + sets Implementing;
`ultrathink-sync` looks rows up by Graph ID only (never branch/PR title),
fails open; Tab6a (graphId assoc + Omp gate + GSD 18 adapters) marked complete
for v1.23, direct GoT execution (n2/n4/n6 waves), no new GSD phases; example
`gsd-n6-18-plugin-connection`, `ut-mvjgzhcd-8e516812`. Phase↔graphId link is a
doc-level association (STATE.md claim vs `PhaseLoopState` lacking `graphId` is
the spike-A gap in §1, not a second gap).
CI/Greptile-skip ASSUMED (stated wave default): this wave skips gates/formatters
by instruction; no live CI or Greptile round is claimed for these docs.
Historical record only: PR #37 CI green + Greptile 5/5 (STATE.md) describes a
past merge, not this wave. Verification is Main's job on merge.

## 7. Register table

| # | Unknown | Class | Verdict | Evidence / locked answer |
|---|---|---|---|---|
| 1 | FSM transition table (n2 "no table" assumption) | repo-discoverable | RESOLVED | `docs/fsm-decomposition.md` §§1–6; `src/workflow/phase-loop.ts` (`MAX_TRANSITIONS=50`, `FSM_SCHEMA_VERSION=2`) |
| 2 | `graphId` on `PhaseLoopState` (STATE.md claim vs code) | repo-discoverable | ASSUMED (spike A default) | `docs/graph-state-spike.md` rec A: add optional `graphId?` + `GraphStatePtr`; `deriveLifecycle` untouched |
| 3 | Omp native surface (models/registry/retry/timeout) | repo-discoverable | RESOLVED | `src/host/omp.ts` (`OmpNativeRuntime`, `RETRY_POLICY`, cap, redaction); `docs/pstack-omp-adapter.md` §§A–B |
| 4 | Skill allowlist (stage→skills, SKILL.md presence) | repo-discoverable | RESOLVED | `src/swarm/pool.ts` (`STAGE_SKILLS`, `isSkillDir`, `listAvailableSkills`, `VENDORED_SKILLS_SUFFIX`); `docs/poteto-autohook.md` |
| 5 | Routing fallback `available[0]` (fail-open gap) | repo-discoverable | ASSUMED (fail-closed rule adopted; code change deferred) | `src/swarm/pool.ts:131-136` (current fallback) vs `docs/pstack-omp-adapter.md` §C (exact-match-first else `verification-failed`) |
| 6 | Graph schema authority (minimal-DAG vs guarded) | HITL-locked | ASSUMED (`guarded`) | `docs/graph-schema-decision.md` §§3–4 verdict + strict rejection rule |
| 7 | Vendored vs home-dir skill tree | HITL-locked | ASSUMED (`vendor`) | `resolveVendoredSkillsDir`; undefined ⇒ `blocked`, never home-dir (`pool.ts:88-101`) |
| 8 | FSM strictness default | HITL-locked | ASSUMED (`flagged-strict`) | `docs/fsm-decomposition.md` §6: strict default throws `InvalidTransitionError` |
| 9 | Stage coverage | HITL-locked | ASSUMED (`all`) | Adapter §§C–E cover `discuss/plan/execute/review`; verification round-trip defined per stage |
| 10 | Pool/lane/attempt bounds | HITL-locked | ASSUMED (`bounded`) | `POOL_[MIN,MAX]_SIZE=[1,8]` def 4, `TEAMS_MAX_LANES=6`, `MAX_TASK_ATTEMPTS=2`, FIFO never-drop (`pool.ts`, `teams.ts`) |
| 11 | Linear–Notion–Phase mapping convention | repo-discoverable | RESOLVED | `docs/tracking.md`; `.planning/STATE.md` Tab6a; `gsd-n6-18-plugin-connection` |
| 12 | CI/Greptile gate for this wave | wave instruction | ASSUMED (skip; Main verifies on merge) | wave brief: "Skip gates/formatters; report"; no live gate claimed |
| 13 | Live Linear/Notion round-trip (credentialed) | genuine unknown | OPEN-HITL | needs operator run of `track complete`/`kickoff`/`sync` against real workspace; fail-open behavior unobserved here |
| 14 | Sidecar latency/correctness SLO overturn evidence | genuine unknown | OPEN-HITL | needs measured round-trip trace through `invoke` (§B overturn rule); opinion never overturns |
