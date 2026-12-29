<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"fc3cd1bac83c6a50077cf1ec75380f19440e8a6d147e58220e7424106064d50f","sourceSha":"dbcd2c93e10296b87bfa57845b8f5535084b3e5d","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/budget-report.ts","services/ultrathink/engine/ceiling-request.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/prompt-store.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase runs planning jobs, guards upstream model calls, and derives bounded result views and budget reports from finished sessions.

## Interface

- `services/ultrathink/engine/breaker.ts` exports `createCircuitBreaker`, `HALF_OPEN_RETRY_MS`, and types `BreakerState`, `CircuitBreakerOptions`, `CircuitBreaker`, `Acquire`, `ReleaseOutcome`. `createHeadlessPlanner` in `services/ultrathink/engine/headless.ts` calls `peek`, `tryAcquire`, `release`, and `snapshot` on an injected breaker.
- `services/ultrathink/engine/headless.ts` exports `createHeadlessPlanner`, `UNPERSISTED_JOBS_MAX`, and types including `HeadlessPlanner`, `HeadlessOptions`, `JobStatus`, `ResultView`, and `StartResult`. Its planner exposes `start`, `result`, `status`, optional `cancel` and `beginDrain`, `shutdown`, `upstream`, and `backendReady`.
- `services/ultrathink/engine/plan.ts` exports `createPlanBackend`, `PlanCompleterError`, and types `PlanBackend`, `PlanErrorCode`, `PlanUsage`, and `PlanCallHooks`. `services/ultrathink/engine/headless.ts` calls `complete` behind ledger reservation and breaker admission.
- `services/ultrathink/engine/journal.ts` exports `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, `sessionStatus`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `fail`, and related result types.
- `services/ultrathink/engine/graph-view.ts` exports `buildGraphView`, `renderMermaid`, `renderTree`, `fenced`, `renderGraphBlock`, and `GraphView` types. `services/ultrathink/engine/plan-view.ts` exports `serverPlanView` and `clientPlanView`, both using `buildGraphView`.
- `services/ultrathink/engine/budget-report.ts` exports `reportDailyBudget`; `services/ultrathink/engine/ceiling-request.ts` exports `requestCeiling` and `CeilingInput`. Both are called from `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/engine/prompt-store.ts` exports `resolvePromptDbUrl`, `promptDbEnabled`, `createPromptStore`, `promptRecordFromSession`, and `recordJournalSessionPrompt`, called after completed journal sessions in `services/ultrathink/engine/journal.ts`.

## Contracts

- `createCircuitBreaker` throws `RangeError` for non-positive safe-integer options, invalid `failureRate`, or non-function `now`/`onTransition`. Release functions are idempotent; stale-generation releases are ignored. `open` to `half_open` occurs only in `tryAcquire`; `peek` and `state` do not transition state.
- In `services/ultrathink/engine/headless.ts`, an open breaker refusal at start returns `upstream_unavailable` before job creation. A refused model call becomes `BreakerRefusal` with status `424`. Jobs settle once; persist failures retain bounded in-memory jobs and evicted tombstones.
- `services/ultrathink/engine/journal.ts` validates session ids against a UUID pattern, cleans control characters, rejects empty or over-limit prompts and answers, and maps filesystem or parse failures through `guard` to `engine_error`.
- `services/ultrathink/engine/graph-view.ts` returns `null` for missing, empty, or fallback graphs. It deduplicates ids, drops unknown, self, and cyclic dependencies, caps nodes, text, steps, and joint input size, and never populates persisted `totEvidence` in the view.
- `reportDailyBudget` returns `false` when the ceiling is not positive or no dataplane is created. `requestCeiling` polls until grant, denial, non-retryable failure, abort, or deadline, and caps any ledger extension at the daily ceiling.
- `recordJournalSessionPrompt` in `services/ultrathink/engine/prompt-store.ts` catches failures and returns `false`; rows require an original prompt and finite record timestamp.

## Connections

- `services/ultrathink/engine/headless.ts` depends on the store, ledger, fair-share admission, request context, logging, tracing, `planPrompt`, session state, and the job journal helpers.
- `services/ultrathink/engine/plan.ts` depends on Claude and Grok completers, failure classification, failover chaining, and completion reports; child environment variables are filtered through its allowlist.
- `services/ultrathink/engine/graph-view.ts` depends on graph sanitisation, topology, wave calculation, branch allocation, prompt accounting, and rationale splitting from `src/think`, `src/track`, and `src/claude`.
- `services/ultrathink/engine/budget-report.ts` and `services/ultrathink/engine/ceiling-request.ts` depend on `createDataplane` and the ledger's daily and run spending methods.
- `services/ultrathink/engine/prompt-store.ts` depends on Bun SQL, journal metadata, and session record files.

## Review notes

- Check breaker changes against window trimming, `minCalls` and `failureRate` interaction, generation staleness, probe accounting, and the single `open` to `half_open` transition point.
- Check headless changes for admission rechecks after queue waits, principal visibility, slot release on every refusal path, ledger settle versus abandon paths, and single settlement in `finalize`.
- Check graph-view changes for cap ordering, duplicate-id handling, pair-half blanking, stamp-derived accounting, and divergence from the separate plan view logic it mirrors.
- Check plan backend changes for `beforeSend` execution, per-attempt usage reporting, semaphore release, and error-code mapping.
- Check journal and prompt-store changes for session-id validation, path construction from validated keys only, and failure paths that return result codes instead of throwing.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/faults.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/mcp/tool-host.ts`
- `services/ultrathink/mcp/tools-connector.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/server.ts`
- `services/ultrathink/ui/fixtures.ts`
- `services/ultrathink/worker/mirror.ts`

## Files

- `services/ultrathink/engine/breaker.ts`
- `services/ultrathink/engine/budget-report.ts`
- `services/ultrathink/engine/ceiling-request.ts`
- `services/ultrathink/engine/graph-view.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/plan.ts`
- `services/ultrathink/engine/prompt-store.ts`
