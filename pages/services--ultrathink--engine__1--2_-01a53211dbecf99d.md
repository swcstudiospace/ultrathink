<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"f314e43005974ddffa3a6c82af5af8ca5a50b233284f9f5cee98452fda3c3c24","sourceSha":"036184a2a32e8617cdcbeafefde88b5deac65292","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/budget-report.ts","services/ultrathink/engine/ceiling-request.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless-resume.worker.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/prompt-store.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the server-side planning engine that runs, meters, guards, and renders hosted Ultrathink plans and client-driven journal sessions.

## Interface

- `services/ultrathink/engine/breaker.ts` exports `createCircuitBreaker`, `HALF_OPEN_RETRY_MS`, and types `BreakerState`, `CircuitBreakerOptions`, `ReleaseOutcome`, `Acquire`, `CircuitBreaker`; `services/ultrathink/engine/headless.ts` calls `peek`, `tryAcquire`, `release`, and `snapshot` via its optional `breaker`.
- `services/ultrathink/engine/budget-report.ts` exports `reportDailyBudget`, called by `services/ultrathink/engine/ceiling-request.ts` and by `reportBudget` in `services/ultrathink/engine/headless.ts`. `services/ultrathink/engine/ceiling-request.ts` exports `requestCeiling` and `CeilingInput`, called by `extendCeiling` in `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/engine/graph-view.ts` exports `buildGraphView`, `renderMermaid`, `renderTree`, `fenced`, `renderGraphBlock`, and types `GraphViewNode`, `GraphView`; `services/ultrathink/engine/plan-view.ts` calls `buildGraphView`.
- `services/ultrathink/engine/headless.ts` exports `createHeadlessPlanner`, `jobAnswersDir`, `UNPERSISTED_JOBS_MAX`, and types `JobStatus`, `JobUsage`, `ResultView`, `StartView`, `StartResult`, `JobOutcome`, `HeadlessPlanner`, `PlannerCall`, `HeadlessOptions`. `services/ultrathink/engine/headless-resume.worker.ts` exports `openService`, which calls it.
- `services/ultrathink/engine/journal.ts` exports `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, `sessionStatus`, `abandonSession`, `resumeDegradedSession`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `fail`, and associated view/result types; `services/ultrathink/engine/headless.ts` calls `resumeDegradedSession`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, and `fail`.
- `services/ultrathink/engine/plan-view.ts` exports `serverPlanView`, `clientPlanView`, and `ServerJobSnapshot`, called from `result` in `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/engine/plan.ts` exports `createPlanBackend`, `PlanCompleterError`, and types `PlanUsage`, `PlanErrorCode`, `PlanCallHooks`, `PlanBackend`, `PlanBackendOptions`, used by `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/engine/prompt-store.ts` exports `resolvePromptDbUrl`, `promptDbEnabled`, `createPromptStore`, `promptRecordFromSession`, `recordJournalSessionPrompt`, and store/row types; `services/ultrathink/engine/journal.ts` calls `recordJournalSessionPrompt`.

## Contracts

- `createCircuitBreaker` throws `RangeError` for non-positive-safe-integer `failureThreshold`, `windowMs`, `openMs`, `halfOpenMaxCalls`, or `minCalls`, for non-function `now`/`onTransition`, and for `failureRate` outside `0..1`. In `closed`, `release` records non-`ignored` outcomes only if state and generation still match admission; extra `release` calls return early. Opening requires a failure with window `failures >= failureThreshold`, `calls.length >= minCalls`, and rate `>= failureRate` after trimming entries aged `>= windowMs`. `state()`/`snapshot()`/`peek()` do not transition; only `tryAcquire` moves `open` to `half_open` after `openMs`. Probe `success` resets counters and closes, `failure` increments counters and re-opens, `ignored` frees no slot beyond the generation check; stale-generation probe releases return early. `transition` resets `inFlight`, increments `transitions`/`generation`, and wraps `onTransition` in try/catch.
- `reportDailyBudget` returns `false` when `dailyTokenCeiling <​= 0` or `createDataplane` returns falsy, otherwise returns `dataplane.report` with `remaining = max(0, ceiling - spentForDay(date))`. `requestCeiling` returns `undefined` on non-positive ceiling, falsy dataplane, failed `registerGraph`, failed budget report, failed `create`, denied/non-`requested` terminal grant states, or non-retryable grant errors; retryable grant errors match `unreachable`, `http-5xx`, or `http-429`. A granted positive token count is passed to `ledger.extend` capped at `dailyTokenCeiling`.
- `buildGraphView` returns `null` for missing/non-object graph, non-array or empty nodes, or fallback graph; it caps read nodes, text fields, steps, and rendered nodes, drops unknown/self/repeated dependencies, resolves duplicates with generated ids, filters dependencies to earlier topological positions, and never populates `totEvidence` on built nodes. It sets `truncated`, `branchBudgetExceeded`, `promptAccounting`, and `accountingLaundered` under the coded stamp/branch conditions.
- `createHeadlessPlanner.start` rejects malformed session ids, non-string/empty/over-limit prompts, disabled planning, closed/draining state, and unready backend before creating a job; claimed sessions check principal visibility and prompt hash. `BreakerRefusal` is a `PlanCompleterError` with status `424`. `guarded` throws `PlanCompleterError("upstream", ...)` if a call answers without admission.
- `services/ultrathink/engine/journal.ts` validates session ids against its UUID regex, cleans C0 controls except tab/newline, rejects empty/over-limit prompts and answers, and only calls `storeAnswer` for keys present in `listPending`. `abandonSession` does not rewrite `planned`/`invalid`/`skipped` meta. `resumeDegradedSession` returns `resumed: false` when `checkRecord` reports no degraded stages.
- `createPlanBackend.complete` acquires its FIFO semaphore, invokes `beforeSend` inside the semaphore, runs the completer in `AsyncLocalStorage` hooks context, converts errors via `classifyFailure`/`codeFor` into `PlanCompleterError`, and releases the semaphore in `finally`.
- `recordJournalSessionPrompt` and `PromptStore.record` catch failures and return `false`; `promptRecordFromSession` returns `undefined` without an original prompt or finite numeric `record.at`.

## Connections

- `services/ultrathink/engine/breaker.ts` has no imports in the given source.
- `services/ultrathink/engine/budget-report.ts` and `services/ultrathink/engine/ceiling-request.ts` depend on `src/substrate/dataplane.ts` and `services/ultrathink/cost/ledger.ts` types.
- `services/ultrathink/engine/graph-view.ts` depends on `src/claude/state.ts`, `src/think/graph.ts`, `src/think/types.ts`, `src/track/plan.ts`, `src/think/double-uplift.ts`, and `src/think/shape.ts`.
- `services/ultrathink/engine/headless.ts` depends on Node `crypto`/`fs`/`path`, `src/claude/complete.ts`, `src/claude/state.ts`, `src/config.ts`, `src/host/engine.ts`, `src/host/grokbot.ts`, `src/host/plan.ts`, `src/redact.ts`, `src/shared.ts`, `src/completion-report.ts`, and sibling `config`, `cost`, `obs`, `store`, `worker`, and engine modules.
- `services/ultrathink/engine/journal.ts` depends on `src/host/grokbot.ts`, `src/claude/state.ts`, `src/host/plan.ts`, `src/host/session-transitions.ts`, `services/ultrathink/obs/context.ts`, and `./prompt-store.ts`.
- `services/ultrathink/engine/plan.ts` depends on `src/claude/complete.ts`, `src/failover/classify.ts`, `src/failover/chain.ts`, `src/grok/complete.ts`, `src/route-defaults.ts`, and `src/completion-report.ts`.
- `services/ultrathink/engine/prompt-store.ts` depends on Bun `SQL`, Node `fs`, `src/claude/state.ts`, and `src/host/grokbot.ts`.

## Review notes

- Check breaker changes against generation/`inFlight` resets on every `transition`, the `trim` boundary `>= windowMs`, `openWait` clamping, and that no read path mutates state.
- Check `services/ultrathink/engine/graph-view.ts` cap changes for surrogate handling in `cut`/`clip`, duplicate-id accounting alignment between `readAll`, `read`, and `unstamped`, and Mermaid label sanitisation in `labelText`.
- Check `services/ultrathink/engine/headless.ts` for ordering: breaker pre-checks before run/job/slot creation, re-checks after slot wait, synchronous claim-to-`jobs.set` sequencing, ledger reserve/settle/abandon branches, and bounded `unpersisted`/`evicted` retention.
- Check env filtering in `plannerEnv` and `allowlistedEnv`, principal visibility in `claimVisibleTo`/`mayAct`, and any new export being wired through the callers named above.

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
- `services/ultrathink/engine/headless-resume.worker.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/plan.ts`
- `services/ultrathink/engine/prompt-store.ts`
