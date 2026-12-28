<!-- openwiki:v1 {"module":"src/host (7/8)","sourcesHash":"cfc79b3bc7a643062c1c96542f4de84585ff1b21f49afe60ec653089b0d88c64","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/host/omp.ts","src/host/paths.ts","src/host/plan-store.ts","src/host/plan.ts","src/host/progress.ts","src/host/types.ts"]} -->
# src/host (7/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the Omp host integration and shared host plumbing for state-directory resolution, durable plan storage, single-entry planning, and progress events.

## Interface

In `src/host/types.ts`, `HOSTS`, `HostId`, and `isHostId` define and test the recognised host identifiers. In `src/host/paths.ts`, `isPlanningPath`, `stateDirForHost`, `resolveStateDirDetail`, and `resolveStateDir` resolve per-host state directories; `resolveStateDir` is called by `src/host/plan.ts` and `resolveStateDirDetail` exposes any rejected override. In `src/host/plan-store.ts`, `StoredPlan`, `planKey`, `savePlan`, `loadPlan`, and `claimPlan` hash, persist, read, and claim one plan record. In `src/host/plan.ts`, `PlanRequest`, `PlanResponse`, `PlanOptions`, `wouldSkipPlanning`, and `planPrompt` form the planning entry; the visible part of `src/host/omp.ts` calls `wouldSkipPlanning` from its `before_agent_start` handler. In `src/host/progress.ts`, `StageName`, `ProgressEvent`, `ProgressSink`, `createFdProgressSink`, and `parseProgressLine` define, emit, and validate progress events. The visible part of `src/host/omp.ts` ends with a default export of `createOmpExtension()` and, in the portion shown, registers lifecycle handlers on `pi.on` and commands via `pi.registerCommand`, including `ultrathink-ui`, `ultrathink-recall`, `ultrathink-skills`, and `ultrathink-swarm`.

## Contracts

`src/host/paths.ts` accepts `ULTRATHINK_STATE_DIR` only when the trimmed value is absolute, resolves inside the home directory, is not the home directory itself, and is not a planning path; otherwise `resolveStateDirDetail` returns the host fallback with `rejected` reason `empty`, `relative`, `outside-home`, `home-directory`, or `planning-path`. `src/host/plan-store.ts` rejects keys failing its URL-safe pattern, requires `planId` and `planHash` together, and verifies both against `planGateHash(text)` and the derived `plan-<​hash prefix>` id on save and on parse; `savePlan` writes via a `<​key>.json.tmp-<​pid>-<​hex>` file then renames, `loadPlan` returns `absent` for missing or invalid keys and `unreadable` for other read or parse failures, and `claimPlan` unlinks the record returning `claimed`, `lost`, or `unwritable`. Pruning on save scans at most 200 entries, removes parsed records older than 24 hours, and removes orphan temp files only when the writer pid is dead and the file is at least 60 seconds old. `src/host/plan.ts` returns `{ context: "", skipped }` for child/disabled, parent-session, cron, empty, command, preamble, uplift-decision, selection, abort, and engine-error paths; an `invalidHost` request returns an `unresolved`/`unsupported-host` resolution without using a detected host, and an aborted turn does not clear the plan carrier while other skips do. `src/host/progress.ts` returns no sink unless `ULTRATHINK_PROGRESS_FD` is an integer `>= 3`, counts refused writes in `dropped`, and `parseProgressLine` returns `undefined` unless the line is a JSON object with a known `type`, finite `at`, and that type's required fields. In the visible part of `src/host/omp.ts`, insight lifetimes are owned by `activeInsight` plus `disposed` and abort state, `teardownInsight` is idempotent, stale-session senders check `shutDown` and the live session id before sending, fallback text is clamped to 24 rows and 120 columns, and dashboard refresh publishes only the latest `refreshSeq`.

## Connections

`src/host/paths.ts` depends on `detectHost` from `src/host/detect.ts` and `HostId`. `src/host/plan-store.ts` depends on `errorCode` from `src/claude/atomic.ts` and `planGateHash` from `src/host/completion-gate.ts`. `src/host/plan.ts` depends on config loading, `runPromptSubmit` from `src/claude/hook.ts`, `selectEngine` from `src/host/engine.ts`, carrier helpers from `src/host/carrier.ts`, state helpers from `src/claude/state.ts`, and view building from `src/host/view.ts`. `src/host/progress.ts` depends on `ModelResolution` and `ActivityNotice` types. The visible part of `src/host/omp.ts` calls snapshot, dashboard, recall, swarm-lane, phase, gate, and store helpers whose definitions are outside the portion shown.

## Review notes

Check that changes to `src/host/paths.ts` preserve every rejection branch and that no host in `stateDirForHost` falls through without a return. Check that `src/host/plan-store.ts` keeps key validation, paired identity validation, atomic rename, and prune limits aligned between `savePlan`, `loadPlan`, `claimPlan`, and `parseRecord`. Check that `src/host/plan.ts` keeps deterministic skips before engine selection, keeps the carrier-clearing exception for cancelled turns, and reuses rather than remints a valid session correlation id. Check that `src/host/progress.ts` required-field validation matches producers of each event type. In `src/host/omp.ts`, check that new senders keep the stale-session and shutdown guards, that teardown remains single-dispose, and that command handlers routed through the command port do not throw into the host runner.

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
