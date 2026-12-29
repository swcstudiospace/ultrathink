<!-- openwiki:v1 {"module":"src/host (7/8)","sourcesHash":"3cab6d1d0cbd25699f1ebaf6d6751752a7ce3b2396c84b8c00ff0a740c2d91d5","sourceSha":"3ddf5085b2915fb047011666b10783f2e987fd13","sources":["src/host/omp.ts","src/host/paths.ts","src/host/plan-store.ts","src/host/plan.ts","src/host/progress.ts","src/host/session-transitions.ts","src/host/types.ts"]} -->
# src/host (7/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/host` wires the shared planning pipeline into the Omp extension and provides host state paths, durable plan storage, progress events, and the session transition ledger.

## Interface

- `src/host/omp.ts` (part 2 only): default-exports `createOmpExtension()`. Seen internals register `pi.on` handlers for `session_start`, `session_switch`, `session_shutdown`, `agent_start`/`agent_end`/`turn_end`, `tool_execution_*`, `turn_start`, `tool_result`, and `before_agent_start`, plus commands `ultrathink-<​verb>`, `ultrathink-ui`, `ultrathink-recall`, `ultrathink-skills`, and `ultrathink-swarm` through `createOmpCommandPort`.
- `src/host/paths.ts`: `isPlanningPath`, `stateDirForHost`, `resolveStateDirDetail`, `resolveStateDir`, and `StateDirDetail`.
- `src/host/plan-store.ts`: `StoredPlan`, `planKey`, `savePlan`, `loadPlan`, and `claimPlan`; used by the Omp flight code for re-delivery.
- `src/host/plan.ts`: `PlanRequest`, `PlanResponse`, `PlanOptions`, `wouldSkipPlanning`, and `planPrompt`, which delegate to `runPromptSubmit`.
- `src/host/progress.ts`: `StageName`, `ProgressEvent`, `ProgressSink`, `createFdProgressSink`, and `parseProgressLine`.
- `src/host/session-transitions.ts`: `LedgerSessionStatus`, `PendingQuestion`, `SessionTransition`, `SESSION_TRANSITIONS_FILE`, `readSessionTransitions`, `replaySessionStatus`, `latestTransitionMs`, and `appendSessionTransition`.
- `src/host/types.ts`: `HOSTS`, `HostId`, and `isHostId`.

## Contracts

- `src/host/paths.ts`: `ULTRATHINK_STATE_DIR` is accepted only if non-empty, absolute, resolved inside the home directory, not the home directory itself, and not a planning path; otherwise it returns the host default with `rejected.reason` of `empty`, `relative`, `outside-home`, `home-directory`, or `planning-path`.
- `src/host/plan-store.ts`: `savePlan` rejects non-url-safe keys and requires `planId`/`planHash` together, matching `planGateHash(text)` and `plan-<​hash[0:12]>`. Writes use a temp file then rename, prune records older than 24h scanning at most 200 entries, and remove orphan temps only for dead pids older than 60s. `loadPlan` returns `absent` or `unreadable` instead of throwing for missing or malformed records; `claimPlan` deletes and returns `claimed`, `lost`, or `unwritable`.
- `src/host/plan.ts`: skips, cancellation, and errors become `{context: ""}` with a `skipped` reason; deterministic prechecks run before engine selection. `wouldSkipPlanning` is read-only, treats an armed skip-once as plannable, and returns `false` on any failure. `planPrompt` clears the session carrier on skip except for cancelled turns and `invalidHost`; an unknown host yields an `unresolved`/`unsupported-host` `ModelResolution`.
- `src/host/omp.ts`: insight lifetimes are owned by `insightCurrent` (active, undisposed, unaborted); `teardownInsight` is idempotent. Session-scoped senders suppress output after shutdown or session-id change. Dashboard refresh publishes only the latest `refreshSeq`. Fallback text is clamped to 24 rows and 120 columns. `gateDelivery` deduplicates released plans by text/hash, maps `failed_or_cancelled` to a notice unless deliberately skipped, `partial_failure` to an advisory, and `waiting_for_plan` to no delivery. Flight retry is capped at 3 relaunches within `maxRunMs`; deferred flights deliver one aside.
- `src/host/progress.ts`: `createFdProgressSink` accepts only a numeric fd `>= 3`, never throws, retries `EAGAIN` with at most 100 stalls, and counts dropped lines. `parseProgressLine` returns `undefined` unless the type, finite `at`, and per-type required fields validate.
- `src/host/session-transitions.ts`: appends run under `withFileLock`, derive `seq`/`from` from the prior tail, terminate a torn final line first, project `questions` to declared fields, insert a `meta-recovery` entry when meta is ahead, and return `false` rather than throw. Reads skip malformed lines and rebuild entries from known fields only.

## Connections

- `src/host/plan.ts` depends on `src/config.ts`, `src/claude/hook.ts`, `src/claude/state.ts`, `src/host/engine.ts`, `src/host/carrier.ts`, `src/host/view.ts`, and trackers via `src/track/gateway.ts`.
- `src/host/plan-store.ts` depends on Node `fs`/`crypto`, `errorCode` from `src/claude/atomic.ts`, and `planGateHash` from `src/host/completion-gate.ts`.
- `src/host/paths.ts` depends on `detectHost` from `src/host/detect.ts` and `HostId` from `src/host/types.ts`.
- `src/host/session-transitions.ts` depends on `withFileLock` from `src/claude/atomic.ts`.
- `src/host/omp.ts` fragment calls `readInsightSnapshot`, `createInsightDashboard`, `CompletionGate`, `flightConfig`, the plan starter, swarm lane helpers, recall helpers, and phase helpers, none defined in the shown fragment.

## Review notes

- Check stale-session suppression on every new await-then-send path, single-delivery invariants for inline versus aside plans, and that retry/relaunch cannot resurrect cancelled or superseded flights.
- Check that `planId`/`planHash` are never persisted apart, appended to plan text, or trusted from disk without rehashing.
- Check changes to state-dir resolution against home containment and planning-path exclusion, and to ledger validation against forged lines steering replay.
- Check UI delivery uses `triggerTurn: false` for display paths and that new commands still route through the version-floored command port.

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
- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/stdio/main.ts`

## Files

- `src/host/omp.ts`
- `src/host/paths.ts`
- `src/host/plan-store.ts`
- `src/host/plan.ts`
- `src/host/progress.ts`
- `src/host/session-transitions.ts`
- `src/host/types.ts`
