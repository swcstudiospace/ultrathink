<!-- openwiki:v1 {"module":"src/host (7/8)","sourcesHash":"fce0db9c90d6a38d2e37b3cf31d9592d8342de190c8eee8ec84c9af4a73cfbb3","sourceSha":"036184a2a32e8617cdcbeafefde88b5deac65292","sources":["src/host/omp.ts","src/host/paths.ts","src/host/plan-store.ts","src/host/plan.ts","src/host/progress.ts"]} -->
# src/host (7/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase adapts Ultrathink planning, state storage, progress reporting, and commands to host environments, principally the Omp extension shown in part 2 of `src/host/omp.ts`.

## Interface

- `src/host/omp.ts` (part 2 only): registers `pi.on` handlers for session, agent, turn, and tool events; registers `ultrathink-<​verb>`, `ultrathink-ui`, `ultrathink-recall`, `ultrathink-skills`, and `ultrathink-swarm` commands when `pi.registerCommand` exists; ends with `export default createOmpExtension()`. Internal planner flights, recall, insight-dashboard lifetimes, swarm lanes, and gate delivery are coordinated here.
- `src/host/paths.ts`: exports `isPlanningPath`, `stateDirForHost`, `resolveStateDirDetail`, `resolveStateDir`, and `StateDirDetail`.
- `src/host/plan-store.ts`: exports `StoredPlan`, `planKey`, `savePlan`, `loadPlan`, and `claimPlan`.
- `src/host/plan.ts`: exports `PlanRequest`, `PlanResponse`, `PlanOptions`, `wouldSkipPlanning`, and `planPrompt`; `wouldSkipPlanning`, `loadPlan`, `savePlan`, and `claimPlan` are called from the shown part of `src/host/omp.ts`.
- `src/host/progress.ts`: exports `StageName`, `ProgressEvent`, `ProgressSink`, `createFdProgressSink`, and `parseProgressLine`.

## Contracts

- `src/host/plan.ts`: deterministic skips, cancellation, selection failure, and planner errors produce empty context rather than throwing to the caller. `planPrompt` clears the session carrier after a skip except for cancelled turns and invalid hosts. An invalid host produces an unresolved `ModelResolution` with host `unknown`. A signal already aborted before engine selection selects nothing; an abort after planning suppresses carrier and context delivery.
- `src/host/paths.ts`: `ULTRATHINK_STATE_DIR` is accepted only when absolute, resolved inside the home directory, not the home directory itself, and not a planning path. Otherwise `resolveStateDirDetail` returns the host default plus `rejected: {value, reason}` with reason `empty`, `relative`, `outside-home`, `home-directory`, or `planning-path`.
- `src/host/plan-store.ts`: keys must match its URL-safe pattern. `savePlan` rejects mismatched or incomplete `planId`/`planHash` pairs and verifies both against `planGateHash(text)`. Writes use directory mode `0o700`, file mode `0o600`, and temp-file rename. `loadPlan` returns `absent` or `unreadable` for missing or invalid records; `claimPlan` deletes the record and returns `claimed`, `lost`, or `unwritable`. Pruning on save scans at most 200 entries, removes parseable records older than 24 hours, and removes orphan temp files only when their pid is dead and the file is at least 60 seconds old.
- `src/host/progress.ts`: the fd sink requires `ULTRATHINK_PROGRESS_FD` to be an integer at least 3, writes JSON lines without throwing, retries `EAGAIN` with a bounded stall count, and exposes `dropped`. `parseProgressLine` returns `undefined` unless the line is a JSON object with a known `type`, finite numeric `at`, and that type's required fields.
- Shown `src/host/omp.ts`: session switch and shutdown cancel flights, clear per-session `turns`/`resolutions` without live flights, and tear down the single active insight lifetime. `teardownInsight` is idempotent through `disposed`, aborts its controller, and disposes its dashboard once. Stale insight, recall, swarm, and session-text deliveries are suppressed when shutdown occurred or the live session id differs. Gate delivery deduplicates by released text or plan hash; a deferred plan gets at most one aside, and failed planner flights relaunch at most three times within `maxRunMs`.

## Connections

- `src/host/paths.ts` depends on `detectHost` and `HostId` from sibling host modules and on Node `os`/`path`.
- `src/host/plan-store.ts` depends on `errorCode` from `src/claude/atomic.ts` and `planGateHash` from `src/host/completion-gate.ts`, plus Node `crypto`, `fs`, and `path`.
- `src/host/plan.ts` depends on config loading, Claude hook/state/transcript modules, uplift detection and commands, substrate brief fetching, MCP and gateway tracking, engine selection, carrier writing, plan-view building, and correlation-id helpers.
- `src/host/progress.ts` depends only on Node `fs` and the `ModelResolution` and `ActivityNotice` types.
- The shown part of `src/host/omp.ts` calls insight, recall, swarm, phase, control, session-record, ship, and activity helpers whose definitions are outside this excerpt.

## Review notes

- Check stale-session guards after every new `await`, especially insight refresh, recall, swarm spawn/status, and command replies.
- Preserve insight teardown ordering: mark disposed, clear active lifetime, abort, then dispose once; do not let it touch planner flights.
- Verify gate identity stays beside, not inside, plan text so rehashing still matches; check `savePlan`/`loadPlan` identity validation together.
- Test state-dir overrides for each rejection reason and ensure no path resolves into `.planning`.
- When changing carriers, retain the cancelled-turn and invalid-host exceptions to carrier clearing.
- Treat progress input as untrusted: required-field validation must precede any cast to `ProgressEvent`.

<!-- openwiki:generated -->

## Used by

- `conformance/omp-subject.ts`
- `hooks/answers.ts`
- `hooks/compact-reset.ts`
- `hooks/discovery-manifest.helpers.ts`
- `hooks/engine.ts`
- `hooks/flow-eval.ts`
- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `hooks/uplift.ts`
- `scripts/standalone-smoke.ts`
- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/provider.ts`
- `services/ultrathink/chaos/pipeline/run.ts`
- `services/ultrathink/config/config.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/prompt-store.ts`
- `services/ultrathink/engine/record-evidence.ts`
- `services/ultrathink/engine/sessions.ts`

## Files

- `src/host/omp.ts`
- `src/host/paths.ts`
- `src/host/plan-store.ts`
- `src/host/plan.ts`
- `src/host/progress.ts`
