# pstack–Omp adapter design

Sidecar adapter between the vendored pstack skill tree
(`adapters/pstack/`, see `adapters/pstack/README.md`) and Omp's native
planning surface (`src/host/omp.ts`). Locks the decisions for
SPE-40660…40665. No code yet; this doc is the contract the
implementation must satisfy.

## (A) Sidecar module shape

One module, one touchpoint: `src/swarm/omp-adapter.ts` (new) is the
only caller of GSD-Core native Omp calls on the pstack path. It
replicates the native call shape — it does not bypass it:

```ts
interface OmpAdapterCall { skillPath: string; prompt: string; timeoutMs: number; }
interface OmpAdapter {
  invoke(call: OmpAdapterCall, signal: AbortSignal): Promise<AdapterResult>;
}
type AdapterResult = { ok: true; text: string } | { ok: false; reason: string };
```

Rules:

- `validate` first: absolute `skillPath` under the resolved skills dir,
  `SKILL.md` present (`isSkillDir` semantics in `src/swarm/pool.ts`),
  prompt non-empty with the poteto kickoff first line already applied
  (`prependPotetoKickoff`, `src/swarm/teams.ts`). Invalid → `ok: false`,
  never invoked.
- `timeout` always: per-task deadline on every invoke (default from
  Swarm cap `SWARM_AUTONOMOUS_RUN_CAP_S`; hard ceiling, no opt-out).
  Expiry aborts the signal and returns `ok: false` (`timeout`).
- `retry` bounded: same policy as native (`RETRY_POLICY`, max 3,
  backoff 2s→8s with jitter, `Retry-After` honored; `src/host/omp.ts`).
  Non-retryable verdicts (auth, content-blocked, context-overflow)
  fail immediately. Exhaustion returns the last reason.
- Single touchpoint: lanes/pool never call Omp directly; all pstack
  traffic flows through `invoke`. Logging/redaction follows
  `errorText` (redacted, ≤300 chars).

## (B) Why not an in-process shim (default)

Default: **sidecar, not in-process shim.** An in-process shim would
share the host model registry, timers, and failure state with native
planning (`OmpNativeRuntime`, `trackQuery`, failure windows in
`src/host/omp.ts`), so a pstack fault (hung skill, poisoned prompt,
leaked credential) becomes a host fault. The sidecar keeps failure
domains separate: it holds no `ctx.models` reference, serializes only
`{ skillPath, prompt, timeoutMs }`, and surfaces failures as data
(`AdapterResult`), never thrown host state.

Overturn rule: revisit only with surface evidence — a measured
round-trip through the sidecar that fails a latency/correctness SLO
the shim demonstrably passes, with the trace attached. Opinion or
convenience never overturns this.

## (C) One-skill-per-subagent routing

Each worker picks exactly one entry (`PoolWorker.skill`,
`src/swarm/pool.ts`). Stage table (from `STAGE_SKILLS`):

| Stage     | Skills (priority order)      |
|-----------|------------------------------|
| `discuss` | `how`                        |
| `plan`    | `architect`, `arena`         |
| `execute` | `tdd`                        |
| `review`  | `interrogate`, `no-comments` |

Resolution (`selectSkillForStage` tightened to fail-closed):

1. Exact-match-first: first listed skill present on disk
   (`listAvailableSkills`) wins.
2. No exact match → task is `verification-failed`, never silent
   fallback. (Current pool falls back to `available[0]`/fails open to
   the poteto dir — the adapter removes both fallbacks.)
3. Empty skill tree → pool is `blocked` (`createPool` semantics);
   lanes refuse with the reason, never a home-dir path.

The kickoff carries the resolved absolute dir
(`Read <skillDir>/worker.md before anything else.` +
`Skill: <skillDir>/SKILL.md`), so the subagent loads one skill only.
`skill-preamble` stays a deliberate skip (`src/host/omp.ts`): skill
ownership of the prompt is intent, not failure.

## (D) Traceability + Swarm bounds

Every adapter call carries:

- `phaseId` (GSD-Core `PhaseLifecycle` id), `linearId` (e.g.
  `SPE-40660`), `graphId` + `laneId` (lane brief first line
  `Graph ID: <id>`, `planLanes`), `workerId`/`stage`/`skill`,
  `attempt` number.

Bounds (pool surface, `src/swarm/pool.ts` + `teams.ts`):

- Pool size clamped to `[POOL_MIN_SIZE, POOL_MAX_SIZE]` = `[1, 8]`,
  default 4; lanes per command capped at `TEAMS_MAX_LANES` = 6.
- Queue waits, never drops: `drainPool` FIFO round-robin;
  `run → false` retries to `maxAttempts` (default 2), then `degraded`
  — a task is never skipped.
- Per-task timeout enforced by the adapter (see A); per-worker
  isolation: one skill dir per worker, `skillPath` fixed at
  `createPool`, scrubbed env (`dropJevKeys`) per lane.
- Metrics per drain: `queued / running / succeeded / failed`
  (`degraded`+`blocked` count as failed), plus `attempts` histogram.
  No metrics, no ship.

## (E) Round-trip verification (definition)

Verification is an observed round trip, not config presence:

> A stage is verified iff the adapter invoked the routed skill's
> worker on a probe prompt and the returned text names the expected
> skill path and worker contract, within timeout, through the single
> touchpoint — recorded with the traceability fields above.

Concretely: `invoke({ skillPath: <resolved>/SKILL.md, prompt: probe,
timeoutMs }) → ok: true` and output echoes the skill identity; any
`ok: false`, wrong-skill echo, or missing trace field =
`verification-failed`. Presence of the vendored tree, `STAGE_SKILLS`,
or env flags proves nothing.
