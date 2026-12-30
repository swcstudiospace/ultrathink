<!-- openwiki:v1 {"module":"src/host (7/8)","sourcesHash":"3fef652081dbeaa570ffdee17e702e5db7726cf37c1dc81996e0feb022137452","sourceSha":"2c2a32670c43c92e011796ebf63b1034da7f3930","sources":["src/host/omp.ts","src/host/paths.ts","src/host/plan-store.ts","src/host/plan.ts","src/host/progress.ts"]} -->
# src/host (7/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part provides the Omp host extension together with shared host plumbing for state-directory resolution, durable plan storage, cross-host planning, and progress events.

## Interface

- `src/host/omp.ts` (part 2 of 2 only): the visible tail has `export default createOmpExtension();`. The shown code registers `pi.on` handlers for session, agent, turn, and tool events, `before_agent_start`, and commands including `ultrathink-*`, `ultrathink-ui`, `ultrathink-recall`, `ultrathink-skills`, and `ultrathink-swarm` through a routed command port. Dashboard, recall, swarm, flight, and gate helpers in this part are internal closures.
- `src/host/paths.ts`: exports `isPlanningPath`, `stateDirForHost`, `resolveStateDirDetail`, `resolveStateDir`, and `StateDirDetail`.
- `src/host/plan-store.ts`: exports `StoredPlan`, `planKey`, `savePlan`, `loadPlan`, and `claimPlan`.
- `src/host/plan.ts`: exports `PlanRequest`, `PlanResponse`, `PlanOptions`, `wouldSkipPlanning`, and `planPrompt`. The visible Omp code calls `wouldSkipPlanning`; no provided source calls `planPrompt`.
- `src/host/progress.ts`: exports `StageName`, `ProgressEvent`, `ProgressSink`, `createFdProgressSink`, and `parseProgressLine`. `plan.ts` consumes `ProgressSink` through `PlanOptions.progress`.

## Contracts

- `src/host/paths.ts`: an `ULTRATHINK_STATE_DIR` override is accepted only when trimmed, non-empty, absolute, lexically resolved inside the home directory, not the home directory itself, and not a `.planning` path. Otherwise `resolveStateDirDetail` returns the host default plus a `rejected` reason: `empty`, `relative`, `outside-home`, `home-directory`, or `planning-path`.
- `src/host/plan-store.ts`: keys must match its URL-safe pattern. `planId` and `planHash` must appear together and must match `planGateHash(text)` and the derived `plan-<​hash-prefix>` id, on both save and load. Writes use a `wx` temp file with mode `0600` then rename, under a `0700` `plans` directory. `loadPlan` distinguishes missing (`absent`) from unreadable or malformed (`unreadable`); `claimPlan` deletes the record and returns `claimed`, `lost`, or `unwritable`.
- `src/host/plan.ts`: skips, cancellations, and errors return empty `context`. Deterministic skip checks run before engine selection. `wouldSkipPlanning` is read-only and treats an armed skip-once as plannable. `planPrompt` clears the turn carrier after a skip except when the turn was cancelled or the host was invalid. An invalid host returns an `unresolved`/`unsupported-host` `ModelResolution` built from fixed fields.
- `src/host/progress.ts`: the fd sink is created only for a numeric `ULTRATHINK_PROGRESS_FD` of at least 3; failed writes increment `dropped` instead of throwing. `parseProgressLine` accepts only known event types with a finite numeric `at` and the required fields for that type.
- `src/host/omp.ts`: the insight dashboard has one active lifetime; `teardownInsight` is once-only via `disposed`, aborts its controller, clears its loading widget, and disposes its dashboard at most once. Session-scoped replies are suppressed after shutdown or session-id change. Dashboard open refuses when UI is disabled, in a subagent session, or without a session id. Only the latest refresh sequence updates `lastSnapshot`. Gate delivery deduplicates by released text or plan hash, keeps validated identity outside the plan body, and permits one gate aside per flight. Planner relaunches are capped at 3 and bounded by the remaining run budget.

## Connections

- `src/host/paths.ts` depends on Node `os`/`path`, `detectHost` from `src/host/detect.ts`, and `HostId` from `src/host/types.ts`.
- `src/host/plan-store.ts` depends on Node `crypto`/`fs`/`path`, `errorCode` from `src/claude/atomic.ts`, and `planGateHash` from `src/host/completion-gate.ts`.
- `src/host/plan.ts` depends on config loading, `runPromptSubmit` and state helpers under `src/claude/`, engine selection, carrier and view helpers under `src/host/`, tracker creation under `src/track/`, and brief fetching under `src/substrate/`.
- `src/host/progress.ts` depends on Node `fs`, `ModelResolution` from `src/host/engine.ts`, and `ActivityNotice` from `src/host/activity-notice.ts`.
- `src/host/omp.ts`: the visible part calls the host `pi` API and names such as `readInsightSnapshot`, `createInsightDashboard`, `flightConfig`, `CompletionGate`, `spawnGuarded`, and `runControl`; their definitions and imports are not in the provided part.

## Review notes

- Check stale-session suppression in every new awaited Omp path: shutdown, session switch, insight epoch, and refresh sequence.
- Check that any new dashboard close path still goes through the once-only teardown and does not touch planner flights.
- Check plan-store changes against the key pattern, paired identity validation, atomic rename, claim deletion, 24-hour pruning, and orphan-temp rules.
- Check `plan.ts` changes for carrier clearing on skips and for preserving the cancelled-turn exception.
- Check state-dir changes against every rejection reason and every per-host environment variable.
- Check progress changes for required-field validation and the sink's no-throw, dropped-count behaviour.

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
