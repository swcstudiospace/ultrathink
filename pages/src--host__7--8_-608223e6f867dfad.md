<!-- openwiki:v1 {"module":"src/host (7/8)","sourcesHash":"aba680955ae06ee9c00f6ae80b1b177f46174178069b151ec099d247dfb8e203","sourceSha":"156ba13d9dda34e9c215a985ec885c3b9a64b957","sources":["src/host/omp.ts","src/host/paths.ts","src/host/plan-store.ts","src/host/plan.ts","src/host/progress.ts","src/host/session-transitions.ts","src/host/types.ts"]} -->
# src/host (7/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase adapts shared planning, state storage, progress reporting, and session history to supported hosts, including the Omp extension wiring in the second part of `src/host/omp.ts`.

## Interface

- `src/host/types.ts` exports `HOSTS`, the `HostId` union, and `isHostId(value)` for runtime host validation.
- `src/host/paths.ts` exports `isPlanningPath`, `stateDirForHost`, `resolveStateDirDetail`, `resolveStateDir`, and `StateDirDetail`; `src/host/plan.ts` calls `resolveStateDir` when no state directory is supplied.
- `src/host/plan-store.ts` exports `StoredPlan`, `planKey`, `savePlan`, `loadPlan`, and `claimPlan`; the seen part of `src/host/omp.ts` calls `planKey`, `savePlan`, `loadPlan`, and `claimPlan` for released-plan recovery.
- `src/host/plan.ts` exports `PlanRequest`, `PlanResponse`, `PlanOptions`, `wouldSkipPlanning`, and `planPrompt`; the seen part of `src/host/omp.ts` calls `wouldSkipPlanning` before starting a replacement flight.
- `src/host/progress.ts` exports `StageName`, `ProgressEvent`, `ProgressSink`, `createFdProgressSink`, and `parseProgressLine`.
- `src/host/session-transitions.ts` exports `LedgerSessionStatus`, `PendingQuestion`, `SessionTransition`, `SESSION_TRANSITIONS_FILE`, `readSessionTransitions`, `replaySessionStatus`, `latestTransitionMs`, and `appendSessionTransition`.
- The seen part of `src/host/omp.ts` ends with `export default createOmpExtension()` and registers host event handlers and `ultrathink-*`, `ultrathink-ui`, `ultrathink-recall`, `ultrathink-skills`, and `ultrathink-swarm` commands.

## Contracts

- `src/host/paths.ts` accepts `ULTRATHINK_STATE_DIR` only when the trimmed value is absolute, resolves inside the home directory, is not the home directory itself, and is not a planning path; otherwise it returns the host fallback and records `empty`, `relative`, `outside-home`, `home-directory`, or `planning-path` in `StateDirDetail.rejected`.
- `src/host/plan-store.ts` hashes `{sessionId, submission, prompt, cwd}` into plan keys, rejects non-url-safe keys on save, writes records atomically via a unique temp file plus rename under `<​stateDir>/plans/`, requires `planId` and `planHash` together and matching `planGateHash(text)`, and validates the same identity on load. `claimPlan` deletes the record and returns `claimed`, `lost`, or `unwritable`; pruning removes parseable records older than 24 hours, scans at most 200 entries, and removes orphan temp files only when the writer pid is dead and the file is at least 60 seconds old.
- `src/host/plan.ts` returns `{context: "", skipped}` for disabled, child, parent-session, cron, empty, command, trivial, aborted, unresolved, and engine-error paths; deterministic skip checks run before engine selection. `planPrompt` clears the turn carrier after a skip except when the turn was cancelled or `invalidHost` was set.
- `src/host/progress.ts` only creates an fd sink for `ULTRATHINK_PROGRESS_FD` values that are integers at least 3, retries partial and `EAGAIN` writes up to 100 stalls, counts refused lines in `dropped`, and `parseProgressLine` rejects lines without a known type, finite `at`, or the required fields for that type.
- `src/host/session-transitions.ts` appends under `withFileLock`, derives `seq` and `from` from existing valid entries, terminates a torn tail before appending, projects gated questions to declared fields, validates status and phase enums plus timestamp and positive integer `seq` on read, inserts a `meta-recovery` entry when the journal meta is ahead of the ledger, and returns `false` instead of throwing when an append fails.
- In the seen part of `src/host/omp.ts`, insight UI work is owned by an `InsightLifetime`; stale, disposed, aborted, switched, or shut-down lifetimes publish nothing. Dashboard refresh publishes only the latest sequence, text fallbacks are clamped to 24 rows and 120 columns, display-only insight, recall, activity, and swarm-card messages use `triggerTurn: false`, gated plan delivery deduplicates by released text or plan hash, aside delivery is attempted once per flight, automatic planner relaunches stop at three, and stored-plan recovery is refused for keys already delivered in-process or records older than the instance start.

## Connections

- `src/host/paths.ts` depends on `src/host/detect.ts`, `src/host/types.ts`, `node:os`, and `node:path`.
- `src/host/plan-store.ts` depends on `src/host/completion-gate.ts` for `planGateHash`, `src/claude/atomic.ts` for `errorCode`, `node:crypto`, `node:fs`, and `node:path`.
- `src/host/plan.ts` depends on configuration, Claude hook and state modules, uplift detection, substrate brief fetching, MCP and tracker gateways, `src/host/carrier.ts`, `src/host/detect.ts`, `src/host/engine.ts`, `src/host/paths.ts`, `src/host/view.ts`, and workflow correlation helpers.
- `src/host/progress.ts` depends on `src/host/engine.ts` and `src/host/activity-notice.ts` types and `node:fs`.
- `src/host/session-transitions.ts` depends on `src/claude/atomic.ts`, `node:fs`, and `node:path`.
- The seen part of `src/host/omp.ts` calls insight, recall, swarm, phase, session-record, completion-gate, and plan-store helpers supplied by the wider module and host runtime.

## Review notes

- Check host additions against `HOSTS`, `stateDirForHost`, detection, and every dispatch site consistently.
- Check state-directory changes against home containment, planning-path rejection, and rejection-reason reporting.
- Check plan-store changes against key-to-filename safety, paired plan identity validation, atomic rename, claim deletion, and prune limits.
- Check planning changes for skip ordering before engine selection, abort handling, carrier clearing on non-cancelled skips, and preservation of `modelResolution` on post-selection failures.
- Check progress changes for required-field validation per event type and for fd-sink failure counting without throwing.
- Check ledger changes for lock scope, `seq` and `from` derivation, torn-line handling, field projection, and meta-recovery ordering.
- In `src/host/omp.ts`, check lifetime ownership on session switch and shutdown, stale-send suppression after awaits, one-aside and one-inline delivery, retry bounds, and fallback row and column limits.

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
