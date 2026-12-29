<!-- openwiki:v1 {"module":"src/host (7/8)","sourcesHash":"39c435ac2791c4fd54b44071a8bf0e4d7eac242d64caf500592b2cc3ca8e260f","sourceSha":"ffc033a0b263dde8463c3c3e4c04c56f5cd8e699","sources":["src/host/omp.ts","src/host/paths.ts","src/host/plan-store.ts","src/host/plan.ts","src/host/progress.ts","src/host/types.ts"]} -->
# src/host (7/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/host` adapts the shared planner to individual hosts, resolves host-scoped state, persists Omp plans for re-delivery, and defines the progress-event wire format.

## Interface

In the shown part of `src/host/omp.ts`, the only export is the default result of `createOmpExtension()`; internal handlers register via `pi.on` for `session_start`, `session_switch`, `session_shutdown`, `agent_start`, `agent_end`, `turn_end`, `tool_execution_start`, `tool_execution_end`, `turn_start`, `tool_result`, and `before_agent_start`, and via `pi.registerCommand` for `ultrathink-*` verbs plus `ultrathink-ui`, `ultrathink-recall`, `ultrathink-skills`, and `ultrathink-swarm`, routed through `createOmpCommandPort`. `src/host/paths.ts` exports `isPlanningPath`, `stateDirForHost`, `resolveStateDirDetail`, and `resolveStateDir`; `resolveStateDirDetail` calls the first two. `src/host/plan-store.ts` exports `StoredPlan`, `planKey`, `savePlan`, `loadPlan`, and `claimPlan`; the shown Omp code calls `planKey`, `savePlan`, `loadPlan`, and `claimPlan`. `src/host/plan.ts` exports `PlanRequest`, `PlanResponse`, `PlanOptions`, `wouldSkipPlanning`, and `planPrompt`; the shown Omp code calls `wouldSkipPlanning`, and `planPrompt` wraps the internal `planPromptTurn`. `src/host/progress.ts` exports `StageName`, `ProgressEvent`, `ProgressSink`, `createFdProgressSink`, and `parseProgressLine`, with no caller in the shown sources. `src/host/types.ts` exports `HOSTS`, `HostId`, and `isHostId`.

## Contracts

In `src/host/paths.ts`, an `ULTRATHINK_STATE_DIR` override is accepted only if non-empty after trimming, absolute, resolved inside the home directory, not the home directory itself, and not a planning path; otherwise `resolveStateDirDetail` returns the host default plus a `rejected` reason of `empty`, `relative`, `outside-home`, `home-directory`, or `planning-path`. In `src/host/plan-store.ts`, `savePlan` rejects keys failing `KEY_PATTERN`, rejects a lone `planId` or `planHash`, and rejects an identity whose hash does not equal `planGateHash(text)` or whose id is not `plan-<​hash[0:12]>`; it writes `<​stateDir>/plans/<​key>.json` via a `wx` temp file and rename with modes `0o700`/`0o600`. `loadPlan` returns `"absent"` for invalid keys or `ENOENT` and `"unreadable"` for other read, parse, or record-shape failures; `claimPlan` unlinks and returns `"claimed"`, `"lost"`, or `"unwritable"`. Pruning on save scans at most 200 entries, deletes parseable records older than 24 hours, and deletes orphan temp files only when the writer pid is dead and the file is at least 60 seconds old. In `src/host/plan.ts`, deterministic skips, aborted signals, selection skips, and throws produce `{ context: "" }` with a `skipped` code; `planPrompt` clears the turn carrier after a skip except when cancelled or `invalidHost`. In `src/host/progress.ts`, `parseProgressLine` returns `undefined` unless the line is a JSON object with a known `type`, finite numeric `at`, and that type's required fields; `createFdProgressSink` returns `undefined` unless `ULTRATHINK_PROGRESS_FD` is an integer `>= 3`, and counts refused writes in `dropped`. In the shown `src/host/omp.ts`, insight text is clamped to 24 rows and 120 columns, `teardownInsight` is idempotent, dashboard callbacks check `insightCurrent` and a monotonically increasing `refreshSeq`, `sendSessionText` and `sendSwarmCard` suppress delivery after shutdown or session-id change, relaunches are capped at 3 per submission within `maxRunMs`, and a plan key already in `deliveredKeys` is not recovered again.

## Connections

`src/host/paths.ts` depends on `node:os`, `node:path`, `detectHost` from `src/host/detect.ts`, and `HostId`. `src/host/plan-store.ts` depends on `node:crypto`, `node:fs`, `node:path`, `errorCode` from `src/claude/atomic.ts`, and `planGateHash` from `src/host/completion-gate.ts`. `src/host/plan.ts` depends on configuration, Claude hook/state/transcript modules, uplift detection, substrate brief fetching, MCP and tracker gateways, `src/host/carrier.ts`, `src/host/engine.ts`, `src/host/view.ts`, and workflow correlation helpers. `src/host/progress.ts` depends on `node:fs`, `ModelResolution`, and `ActivityNotice`. The shown `src/host/omp.ts` references identifiers defined outside the excerpt, including `flightConfig`, `readInsightSnapshot`, `createInsightDashboard`, `confirmInsightLesson`, `readInsightSnapshot` callbacks, `CompletionGate`, `spawnGuarded`, `planLanes`, recall planners, and phase/session stores.

## Review notes

Check any change to `src/host/paths.ts` against all five rejection reasons and every host branch, since `src/host/plan.ts` and Omp derive state locations from it. Check changes to `src/host/plan-store.ts` for the key-to-filename mapping, paired `planId`/`planHash` validation on both write and read, and pruning limits. Check changes to `src/host/plan.ts` for skip ordering before engine selection, abort checks after selection and after `runPromptSubmit`, and carrier clearing exceptions. Check changes to `src/host/progress.ts` for required-field coverage per event type. In the shown `src/host/omp.ts`, check session-staleness guards on every awaited path, single-aside delivery via `gateAsideDelivered` and `deliveredInline`, gate state transitions in `gateDelivery`, retry eligibility in `retryDue`, and that refused UI paths return before mounting a dashboard or publishing a card.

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
- `services/ultrathink/stdio/main.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`

## Files

- `src/host/omp.ts`
- `src/host/paths.ts`
- `src/host/plan-store.ts`
- `src/host/plan.ts`
- `src/host/progress.ts`
- `src/host/types.ts`
