<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"d19fe3b88d9a17896bdb520ef78fedac883e070ebf615e61a2374857d89a40d7","sourceSha":"d3fdb5691c6f8e127122b52f7f02ef83d3bfcc50","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/budget-report.ts","services/ultrathink/engine/ceiling-request.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/render.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module runs hosted planning jobs, guards their model calls, and converts finished plan records into bounded views for callers.

## Interface

- `services/ultrathink/engine/breaker.ts` exports `createCircuitBreaker`, `CircuitBreaker`, `CircuitBreakerOptions`, `BreakerState`, `Acquire`, `ReleaseOutcome`, and `HALF_OPEN_RETRY_MS`. `services/ultrathink/engine/headless.ts` calls `peek`, `tryAcquire`, `release`, and `snapshot` on an injected breaker.
- `services/ultrathink/engine/headless.ts` exports `createHeadlessPlanner`, `HeadlessPlanner`, `HeadlessOptions`, `StartResult`, `ResultView`, `StartView`, `JobStatus`, `JobUsage`, `JobOutcome`, `PlannerCall`, and `UNPERSISTED_JOBS_MAX`. Its planner exposes `start`, `result`, `status`, optional `cancel` and `beginDrain`, `shutdown`, `upstream`, and `backendReady`.
- `services/ultrathink/engine/journal.ts` exports `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, `sessionStatus`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `fail`, and result and view types. `services/ultrathink/engine/headless.ts` reuses its validation, text cleaning, environment, and error helpers.
- `services/ultrathink/engine/plan.ts` exports `createPlanBackend`, `PlanBackend`, `PlanBackendOptions`, `PlanCallHooks`, `PlanUsage`, `PlanErrorCode`, and `PlanCompleterError`, consumed by `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/engine/ceiling-request.ts` exports `requestCeiling` and `CeilingInput`; `services/ultrathink/engine/budget-report.ts` exports `reportDailyBudget`. Both are called from `services/ultrathink/engine/headless.ts`, and the former also calls the latter.
- `services/ultrathink/engine/graph-view.ts` exports `buildGraphView`, `renderMermaid`, `renderTree`, `renderGraphBlock`, `fenced`, `GraphView`, and `GraphViewNode`. `services/ultrathink/engine/plan-view.ts` exports `serverPlanView`, `clientPlanView`, and `ServerJobSnapshot`; `services/ultrathink/engine/render.ts` exports `renderChatPlan`, `DEFAULT_MAX_CHARS`, and rendering types, used by the plan view.

## Contracts

- `createCircuitBreaker` throws `RangeError` for non-positive or non-integer counts and durations, non-function `now` or `onTransition`, or `failureRate` outside `0..1`. In `closed` state it opens only on a failure when window failures reach `failureThreshold`, window size reaches `minCalls`, and the failure ratio reaches `failureRate`. `peek` does not change state or consume a probe; only `tryAcquire` moves `open` to `half_open` after `openMs`. Probe `success` clears counters and closes, `failure` increments counters and reopens, and `ignored` only frees the slot. Each `release` acts once, and releases whose generation no longer matches the current state are ignored.
- `reportDailyBudget` returns `false` when `dailyTokenCeiling <​= 0` or no dataplane is created; otherwise it reports `max(0, ceiling - spentForDay(date))`. `requestCeiling` returns `undefined` for non-positive ceilings, missing dataplane, failed graph registration, failed budget report, failed creation, denied or terminal grant states, and non-retryable grant errors; granted tokens are passed to `ledger.extend` capped at the daily ceiling. Polling stops on abort or deadline.
- `buildGraphView` returns `null` for missing, non-array, empty, or fallback graphs. It bounds read nodes and field sizes, deduplicates ids with generated replacements, drops unknown, self, and repeated dependencies, orders nodes topologically, filters back edges by position, and caps node, title, question, step, and conclusion lengths, setting `truncated` when caps cut material. Built nodes do not set `totEvidence`. It sets `branchBudgetExceeded` and `accountingLaundered` from record fields, stamps, and derived accounting as implemented.
- `createHeadlessPlanner.start` rejects malformed session ids, non-string or over-limit prompts, disabled, closed, draining, or not-ready states before creating a job. A differing prompt hash for an existing visible session yields `session_conflict`; an invisible existing claim yields `not_found`. An open breaker is checked with `peek` before slot admission and again after waiting. Job persistence, run-row updates, ledger settlement, hooks, logging, spans, and grant reporting are wrapped so failures in several of those paths do not replace the primary job outcome.
- `createPlanBackend.complete` acquires its semaphore, invokes `beforeSend` inside that acquisition, and releases the semaphore in `finally`. Errors are converted to `PlanCompleterError` with codes mapped from the classified failure.

## Connections

- `services/ultrathink/engine/headless.ts` depends on `Ledger` and ceiling error types, `Store`, fair-share admission, request context, logging, tracing, span types, atomic writes, and modules under `src/claude`, `src/host`, `src/config`, and related paths.
- `services/ultrathink/engine/graph-view.ts` and `services/ultrathink/engine/render.ts` depend on session records and graph, pipeline, shape, and plan helpers from `src/claude`, `src/think`, and `src/track`.
- `services/ultrathink/engine/budget-report.ts` and `services/ultrathink/engine/ceiling-request.ts` depend on `createDataplane` from the substrate module and on `Ledger` day and run spending methods.
- `services/ultrathink/engine/plan.ts` depends on Claude and Grok completers, failure classification, failover chaining, route defaults, and completion reports.

## Review notes

- Check breaker changes against generation handling, stale closed and probe releases, `openedAt` updates, and the single `open` to `half_open` transition point.
- Check graph changes for budget accounting before large allocations, id deduplication, dependency filtering, and agreement between stamp-derived, recorded, and derived accounting lines.
- Check headless changes for ordering among claim checks, breaker checks, slot admission, abort handling, ledger reserve and settle or abandon paths, and persistence failure retention.
- Check plan backend changes for the child environment allowlist, semaphore release, `beforeSend` execution, per-attempt usage reporting, and error-code mapping.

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
- `services/ultrathink/engine/render.ts`
