<!-- openwiki:v1 {"module":"src/host (7/8)","sourcesHash":"71e4de7527c7219ab01be40734af8a8568d59c5dcff177a94f64a23850391591","sourceSha":"576221551a42296649ed18c35072f6e06c8b0818","sources":["src/host/omp.ts","src/host/paths.ts","src/host/plan-store.ts","src/host/plan.ts","src/host/progress.ts","src/host/types.ts"]} -->
# src/host (7/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part adapts the shared planning engine to each host, resolves host-scoped state, and delivers plans, progress, recall, and dashboard output in the Omp extension.

## Interface

- `src/host/types.ts` exports `HOSTS`, `HostId`, and `isHostId(value)` for the eight literal host ids.
- `src/host/paths.ts` exports `isPlanningPath(dir)`, `stateDirForHost(host, env)`, `resolveStateDirDetail(env)`, `resolveStateDir(env)`, and `StateDirDetail`.
- `src/host/plan-store.ts` exports `StoredPlan`, `planKey(input)`, `savePlan(stateDir, plan)`, `loadPlan(stateDir, key)`, and `claimPlan(stateDir, key)`.
- `src/host/plan.ts` exports `PlanRequest`, `PlanResponse`, `PlanOptions`, `wouldSkipPlanning(request, options)`, and `planPrompt(request, env, options)`; `planPrompt` wraps the internal `planPromptTurn`.
- `src/host/progress.ts` exports `StageName`, `ProgressEvent`, `ProgressSink`, `createFdProgressSink(env, write)`, and `parseProgressLine(line)`.
- In the shown part of `src/host/omp.ts`, the only export is `export default createOmpExtension()`; the visible code registers `pi.on(...)` lifecycle handlers and `pi.registerCommand(...)` handlers for `ultrathink-*` verbs, `ultrathink-ui`, `ultrathink-recall`, `ultrathink-skills`, and `ultrathink-swarm`, routed through `createOmpCommandPort`.

## Contracts

- `src/host/paths.ts`: an `ULTRATHINK_STATE_DIR` override is used only when trimmed, absolute, resolved inside the resolved home directory, not equal to home, and not a planning path; otherwise `resolveStateDirDetail` returns the host fallback plus `rejected.reason` as `empty`, `relative`, `outside-home`, `home-directory`, or `planning-path`.
- `src/host/plan-store.ts`: keys must match its url-safe pattern; `planId` and `planHash` must appear together and match `planGateHash(text)` with `planId` derived from the hash prefix. `savePlan` writes a temp file then renames it, prunes records older than 24 hours, and `loadPlan` returns `"absent"` for missing/invalid keys and `"unreadable"` for unreadable or invalid records. `claimPlan` deletes the record and returns `"claimed"`, `"lost"`, or `"unwritable"`.
- `src/host/plan.ts`: deterministic skips are decided before engine selection; skips, cancellations, selection failures, and planner errors return empty `context` with a `skipped` code. `planPrompt` clears the turn carrier after a skip except when the turn was cancelled or `invalidHost` is set. An aborted signal before or after selection, or after `runPromptSubmit`, returns `skipped: "aborted"` without delivering context.
- `src/host/progress.ts`: `createFdProgressSink` accepts only a numeric `ULTRATHINK_PROGRESS_FD` of at least 3, writes JSON lines without throwing to the caller, and counts refused writes in `dropped` after bounded `EAGAIN` retries. `parseProgressLine` returns `undefined` unless the line is a JSON object with a known `type`, finite numeric `at`, and that type's required fields.
- In `src/host/omp.ts` part 2, insight output is tied to an `InsightLifetime`: `insightCurrent` requires the active, undisposed, unaborted lifetime, `teardownInsight` is idempotent, stale-session helpers suppress sends after shutdown or session-id change, refresh publishes only the latest sequence, and fallback text is clamped to 24 rows by 120 columns. Gated delivery in `gateDelivery` returns a released plan at most once per plan hash/text, and relaunches in `retryDue`/`retryFailed` stop after 3 retries or when cancelled, timed out, deliberately skipped, already released, or outside `maxRunMs`.

## Connections

- `src/host/paths.ts` depends on `node:os`, `node:path`, `./detect.ts`, and `./types.ts`.
- `src/host/plan-store.ts` depends on `node:crypto`, `node:fs`, `node:path`, `../claude/atomic.ts` for `errorCode`, and `./completion-gate.ts` for `planGateHash`.
- `src/host/plan.ts` depends on config, Claude hook/state/transcript helpers, uplift detection, substrate brief fetching, MCP/tracker gateways, `./carrier.ts`, `./detect.ts`, `./engine.ts`, `./paths.ts`, `./view.ts`, and workflow correlation helpers.
- `src/host/progress.ts` depends on `node:fs`, `./engine.ts`, and `./activity-notice.ts`.
- The shown `src/host/omp.ts` code calls host APIs on `pi` and `ctx`, plus insight, recall, swarm, phase, plan-store, control, and pending-gate helpers named in that part.

## Review notes

- Check path changes against every host branch in `stateDirForHost` and every rejection reason in `resolveStateDirDetail`.
- Check plan-store changes for key validation, paired `planId`/`planHash` validation on both write and read, temp-file cleanup, and prune limits.
- Check planning changes for skip ordering before engine selection, armed-skip consumption, abort checks, carrier clearing, and correlation-id reuse.
- Check progress changes for fd validation, partial-write handling, stall bound, and required-field validation per event type.
- For `src/host/omp.ts`, check session-switch and shutdown paths so stale flights, dashboards, recall deliveries, swarm replies, and phase reports cannot publish into a new session.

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
- `services/ultrathink/stdio/main.ts`
- `src/claude/hook.ts`

## Files

- `src/host/omp.ts`
- `src/host/paths.ts`
- `src/host/plan-store.ts`
- `src/host/plan.ts`
- `src/host/progress.ts`
- `src/host/types.ts`
