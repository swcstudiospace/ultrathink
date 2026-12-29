<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"0ee4066e60ef6f7c4b8874e83940aedab9c8cb5c66fa03594d82f716c8cabba9","sourceSha":"3ddf5085b2915fb047011666b10783f2e987fd13","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/budget-report.ts","services/ultrathink/engine/ceiling-request.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless-resume.worker.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/prompt-store.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the server-side planning engine that runs, meters, guards, and renders hosted ultrathink plans and their session journals.

## Interface

- `services/ultrathink/engine/breaker.ts` exports `createCircuitBreaker`, `CircuitBreaker`, `CircuitBreakerOptions`, `BreakerState`, `Acquire`, `ReleaseOutcome`, and `HALF_OPEN_RETRY_MS`.
- `services/ultrathink/engine/headless.ts` exports `createHeadlessPlanner`, `HeadlessPlanner`, `HeadlessOptions`, `StartResult`, `ResultView`, `JobStatus`, `jobAnswersDir`, and `UNPERSISTED_JOBS_MAX`; within these sources it is the integrator that calls the breaker, ledger, plan backend, ceiling, budget, and view code.
- `services/ultrathink/engine/journal.ts` exports `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, `sessionStatus`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `fail`, and result/error types.
- `services/ultrathink/engine/plan.ts` exports `createPlanBackend`, `PlanBackend`, `PlanCompleterError`, `PlanErrorCode`, and `PlanUsage`.
- `services/ultrathink/engine/graph-view.ts` exports `buildGraphView`, `renderMermaid`, `renderTree`, `renderGraphBlock`, `fenced`, `GraphView`, and `GraphViewNode`; `services/ultrathink/engine/plan-view.ts` exports `serverPlanView`, `clientPlanView`, and `ServerJobSnapshot`, and calls `buildGraphView`.
- `services/ultrathink/engine/budget-report.ts` exports `reportDailyBudget`; `services/ultrathink/engine/ceiling-request.ts` exports `requestCeiling` and `CeilingInput` and calls `reportDailyBudget`.
- `services/ultrathink/engine/prompt-store.ts` exports `createPromptStore`, `recordJournalSessionPrompt`, `promptRecordFromSession`, `resolvePromptDbUrl`, and `promptDbEnabled`; `services/ultrathink/engine/journal.ts` calls `recordJournalSessionPrompt`.
- `services/ultrathink/engine/headless-resume.worker.ts` exports `openService` and, as main, runs a planner that stops at a selected model call.

## Contracts

- `createCircuitBreaker` in `services/ultrathink/engine/breaker.ts` throws `RangeError` for non-positive-safe-integer `failureThreshold`, `windowMs`, `openMs`, `halfOpenMaxCalls`, or `minCalls`, for non-function `now`/`onTransition`, and for `failureRate` outside `0..1`. While closed it opens only on a failure where window failures reach `failureThreshold`, window calls reach `minCalls`, and failure share reaches `failureRate`. `peek()` does not consume a probe or change state; the `open` to `half_open` transition occurs in `tryAcquire`. Extra `release` calls are no-ops, releases from an older generation are ignored, and `onTransition` exceptions are caught.
- `reportDailyBudget` in `services/ultrathink/engine/budget-report.ts` returns `false` when `dailyTokenCeiling <​= 0` or no dataplane is created; otherwise it reports `max(0, ceiling - spentForDay(date))`.
- `requestCeiling` in `services/ultrathink/engine/ceiling-request.ts` returns `undefined` for non-positive ceiling, missing dataplane, failed graph registration, failed budget report, failed creation, denied/final non-`requested` states, non-retryable grant errors, abort, or deadline. Polling is every 5,000 ms; a granted amount is passed to `ledger.extend` capped at `dailyTokenCeiling`.
- `buildGraphView` in `services/ultrathink/engine/graph-view.ts` returns `null` for missing/empty/fallback graphs, deduplicates ids, drops unknown/self/repeated dependencies, filters back edges after topological ordering, caps text and node counts, sets `truncated` when caps cut content, and sets `branchBudgetExceeded` for claimed branches above 48.
- `createHeadlessPlanner` in `services/ultrathink/engine/headless.ts` validates session id, prompt, limits, enabled/draining/backend-ready state, maps breaker `peek()` refusal to `upstream_unavailable` before job creation, and settles ledger reservations by success, cut-off usage, refusal, or abandon paths shown in `meteredCompleter`.
- `recordJournalSessionPrompt` and `PromptStore.record` in `services/ultrathink/engine/prompt-store.ts` return `false` on missing store/row or insert failure instead of throwing to the caller shown.

## Connections

- `services/ultrathink/engine/headless.ts` depends on `../config/config.ts`, `../cost/ledger.ts`, `../store/store.ts`, `../obs/*`, `../worker/atomic.ts`, and `src/claude/state.ts`, `src/host/plan.ts`, `src/host/grokbot.ts`, `src/redact.ts`.
- `services/ultrathink/engine/plan.ts` depends on `src/claude/complete.ts`, `src/grok/complete.ts`, `src/failover/*`, and `src/completion-report.ts`, and passes only allowlisted environment keys to child completers.
- `services/ultrathink/engine/graph-view.ts` depends on `src/think/graph.ts`, `src/think/types.ts`, `src/think/shape.ts`, `src/think/double-uplift.ts`, and `src/track/plan.ts`.
- `services/ultrathink/engine/budget-report.ts` and `services/ultrathink/engine/ceiling-request.ts` depend on `src/substrate/dataplane.ts`; `services/ultrathink/engine/prompt-store.ts` depends on Bun `SQL`, journal meta, and session record files.

## Review notes

- Check breaker changes against generation/staleness, window trimming, `minCalls` defaulting, and half-open `inFlight` accounting.
- Check `services/ultrathink/engine/headless.ts` for principal visibility in claims/actions, slot release on every refusal path, reservation settle/abandon pairing, and held-job answer cleanup.
- Check `services/ultrathink/engine/graph-view.ts` caps, surrogate handling, Mermaid label filtering, duplicate-id accounting, and stamp-derived `promptAccounting` rejection paths.
- Check env allowlists in `services/ultrathink/engine/plan.ts` and `services/ultrathink/engine/headless.ts`, and error-code mapping in `releaseFor` and `failureCode` when adding failure modes.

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
