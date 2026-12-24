<!-- openwiki:v1 {"module":"src/host (7/8)","sourcesHash":"6d3e365b5f7c2e2c759c9441a45fdf93be9ae79734c39d7531cc429d30b9a5d3","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["src/host/omp.ts","src/host/paths.ts","src/host/plan-store.ts","src/host/plan.ts","src/host/progress.ts","src/host/types.ts"]} -->
# src/host (7/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase adapts the shared planner to each host, resolving per-host state locations, storing recoverable Omp plans, reporting progress, and wiring the Omp extension's dashboard, commands, recall, and flight delivery.

## Interface

- `src/host/types.ts` exports `HOSTS`, `HostId`, and `isHostId`; the other files in this set use `HostId` for host selection.
- `src/host/paths.ts` exports `isPlanningPath`, `stateDirForHost`, `resolveStateDirDetail`, and `resolveStateDir`; `src/host/plan.ts` calls `resolveStateDir` when no state directory is supplied.
- `src/host/plan-store.ts` exports `StoredPlan`, `planKey`, `savePlan`, `loadPlan`, and `claimPlan`; the shown portion of `src/host/omp.ts` calls them from `saveReleased`, `recoverPlan`, and `markPlanDelivered`.
- `src/host/plan.ts` exports `PlanRequest`, `PlanResponse`, `PlanOptions`, `wouldSkipPlanning`, and `planPrompt`; `src/host/omp.ts` calls `wouldSkipPlanning` in its `before_agent_start` handler to decide whether an existing flight survives a follow-up prompt.
- `src/host/progress.ts` exports `StageName`, `ProgressEvent`, `ProgressSink`, `createFdProgressSink`, and `parseProgressLine`; `ProgressSink` is the `progress` option and event type used by `src/host/plan.ts`. No caller of `createFdProgressSink` or `parseProgressLine` appears in the given sources.
- The shown portion of `src/host/omp.ts` ends with `export default createOmpExtension()`; its other names, including `openInsightUi`, `gateDelivery`, `settle`, `start`, `launch`, and the `pi.on` handlers, are internal to the factory scope shown.

## Contracts

- In `src/host/paths.ts`, an `ULTRATHINK_STATE_DIR` override is accepted only when trimmed, absolute, resolved inside the home directory, not the home directory itself, and not a planning path; otherwise `resolveStateDirDetail` returns the host default plus a `rejected` reason of `empty`, `relative`, `outside-home`, `home-directory`, or `planning-path`.
- In `src/host/plan-store.ts`, `savePlan` throws on a non-url-safe key and when exactly one of `planId`/`planHash` is present or they do not match the hash-derived identity of the text; it writes via a `wx` temp file and rename, with directory mode `0o700` and file mode `0o600`. `loadPlan` returns `"absent"` or `"unreadable"` instead of throwing for missing, unparsable, or mismatched records, and `claimPlan` deletes the record, returning `"claimed"`, `"lost"`, or `"unwritable"`. Pruning on save scans at most 200 entries, removes parseable records older than 24 hours, and removes orphan temp files only when the writer pid is dead and the file is at least 60 seconds old.
- In `src/host/plan.ts`, `planPrompt` returns `{ context: "", skipped }` for disabled/child, parent-session, cron, and empty prompts, for precheck and uplift decisions, for an unknown host (with an `unresolved`/`unsupported-host` `ModelResolution`), for an aborted signal, and for engine errors, where the error detail is reduced by `causeOf` to a redacted name/code label. A non-cancelled skip clears the session carrier unless the host was invalid; an aborted turn leaves the carrier untouched. `wouldSkipPlanning` consumes nothing and returns `false` if its precheck throws.
- In `src/host/progress.ts`, `createFdProgressSink` accepts only a decimal `ULTRATHINK_PROGRESS_FD` of 3 or more, counts lines the fd refuses in `dropped`, retries `EAGAIN` writes up to 100 stalls, and returns `false` from its write helper on other errors. `parseProgressLine` accepts only JSON objects with a known `type`, a finite numeric `at`, and that type's required fields.
- In the shown portion of `src/host/omp.ts`, insight UI text is clamped to 24 rows of 120 columns with the tail row retained, labels are collapsed to one line via `uiOneLine`, and a lifetime is current only while it is the active, undisposed, unaborted lifetime. `teardownInsight` returns early once disposed, aborts the controller, and disposes the dashboard at most once. `sendSessionText` and `sendSwarmCard` send nothing after shutdown or when the live session id differs from the captured one. `openInsightUi` refuses before mounting when UI is disabled, when the session is a subagent session, or when no session id exists. Flight retries are capped at three relaunches and require no cancellation, timeout, deliberate skip, released text, or budget exhaustion.

## Connections

- `src/host/paths.ts` depends on `node:os`, `node:path`, `detectHost` from `src/host/detect.ts`, and `HostId`.
- `src/host/plan-store.ts` depends on `node:crypto`, `node:fs`, `node:path`, `errorCode` from `src/claude/atomic.ts`, and `planGateHash` from `src/host/completion-gate.ts`.
- `src/host/plan.ts` depends on config loading, `runPromptSubmit` and state helpers from `src/claude/`, uplift detection, `selectEngine` from `src/host/engine.ts`, the plan carrier, gateway tracking, and the Decisions, MCP, substrate, and workflow helpers named in its imports; it passes the selected engine, captured config/control, state directory, correlation id, and progress sink into `runPromptSubmit`.
- The shown portion of `src/host/omp.ts` depends on the host `pi` API (`pi.on`, `pi.sendMessage`, `pi.sendUserMessage`, `pi.registerCommand`, `pi.getThinkingLevel`), `flightConfig`, `teachContext`, insight snapshot/dashboard/action helpers, `CompletionGate`, recall planning, swarm lane helpers, phase-session helpers, and the plan-store functions above.

## Review notes

- When changing `src/host/omp.ts`, check that session id, submission, and generation checks still suppress stale flights, dashboards, cards, and command replies after switch or shutdown, and that `teardownInsight` and `markPlanDelivered` stay once-only.
- When changing the gate or retry logic, check the three-relaunch cap, the remaining-budget calculation, and that a plan body is never altered by its `planId`/`planHash` identity.
- When changing `src/host/plan-store.ts`, check key validation, the paired identity check on both write and read, and that pruning never removes unparseable records or live writers' temp files.
- When changing `src/host/plan.ts`, check carrier clearing on every non-cancelled skip, the armed skip-once consumption order, and that `wouldSkipPlanning` remains read-only.
- When changing `src/host/paths.ts` or `src/host/progress.ts`, check each rejection reason against its branch and each progress event type against its required-field validation.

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
