# pstack-Omp adapter design

Sidecar adapter between the vendored pstack skill tree
(`adapters/pstack/`, see `adapters/pstack/README.md`) and Omp's native
planning surface (`src/host/omp.ts`). Locks the decisions for
SPE-40660-40665. This doc is the contract the implementation satisfies;
it is not a proposal for future code.

## Current state

- The adapter exists: `src/swarm/omp-adapter.ts` is the single
  touchpoint on the pstack path (see (A)); its default runner fails
  closed when no native runner is bound.
- Workbook resolution has landed (PR series #318-#322, SPE-42790):
  the vendored skill tree, dispatcher enforcement of required
  workbooks, required-workbook blocks in lane briefs, and workbook
  resolution in the fleet resolver. Required workbooks are the
  `LaneWorkbooks` shape (`src/swarm/lane.ts`), checked fail-closed at
  plan time and rendered by `requiredWorkbooksBlock`
  (`src/swarm/teams.ts`) under the brief-format contract in (F).
- Downstream, the mandate seam is `assignment_prompt` in agent-swarm
  `scripts/swarm_run.py`: that function assembles the dispatched
  prompt, so any downstream workbook mandate or extraction (the
  agent-swarm `orch_plan` side) attaches there and must consume the
  (F) format exactly, never a local variant.

## (A) Sidecar module shape

One module, one touchpoint: `src/swarm/omp-adapter.ts` is the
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

## (F) Required workbooks brief-format contract

`requiredWorkbooksBlock` (`src/swarm/teams.ts`) emits exactly this
shape, and nothing else inside the block:

```text
Required workbooks - read these before anything else:
- frame skill: <absolute path>
- frame worker: <absolute path>
- stage skill: <absolute path>
- playbook: <absolute path>
- principle: <absolute path>
<blank line>
```

Rules:

- The header line is byte-exact:
  `Required workbooks - read these before anything else:`.
- One `- <label>: <absolute path>` line per required workbook, in
  `workbookPaths` order: `frame skill`, `frame worker`, one
  `stage skill` per stage skill, `playbook`, then one `principle`
  per principle. Every path is absolute; plan time refuses a lane
  whose workbook is relative or missing on disk.
- The block is terminated by a blank line (the returned string ends
  `\n\n`, exactly one blank line). An extractor reads the header,
  collects the consecutive `- ` lines, and stops at that blank line;
  any prose before or after the block stays outside it.
- This format is pinned by the extractable-contract test in
  `src/swarm/teams.test.ts`. Changing the header, a label, the line
  shape, the order, or the blank-line termination is a contract
  change: update that test, this section, and the downstream
  extractor at the `assignment_prompt` seam (see Current state)
  together, or the downstream extraction silently drifts.
- Downstream proof: agent-swarm's `apply_result` refuses an
  `IN_REVIEW` result for a task with required workbooks unless
  `result.workbook_digests` maps every required absolute path to
  the lowercase hex sha256 of the file's current bytes; the
  verifier recomputes each digest (missing file = `E-DEP`
  refusal, missing/mismatched digest = `E-CONTRACT` refusal).
  `FAILED`/`BLOCKED` results need no proof, and the dispatched
  prompt must never print expected digests.
