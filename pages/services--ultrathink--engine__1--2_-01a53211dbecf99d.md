<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"1412a5b09ec851a59f43d645df212c14b50601194b0727c611b036c90b310749","sourceSha":"ffc033a0b263dde8463c3c3e4c04c56f5cd8e699","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/budget-report.ts","services/ultrathink/engine/ceiling-request.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/render.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the server-side ultrathink planning engine, covering upstream failure isolation, token-budget handling, session journals, and rendering of finished plans for callers.

## Interface

`services/ultrathink/engine/breaker.ts` exports `createCircuitBreaker`, the `CircuitBreaker` interface (`state`, `tryAcquire`, `peek`, `snapshot`), `BreakerState`, `CircuitBreakerOptions`, `ReleaseOutcome`, `Acquire`, and `HALF_OPEN_RETRY_MS`. `services/ultrathink/engine/budget-report.ts` exports `reportDailyBudget`; `services/ultrathink/engine/ceiling-request.ts` exports `requestCeiling` and `CeilingInput`. `services/ultrathink/engine/graph-view.ts` exports `buildGraphView`, `renderMermaid`, `renderTree`, `renderGraphBlock`, `fenced`, `GraphView`, and `GraphViewNode`. `services/ultrathink/engine/headless.ts` exports `createHeadlessPlanner`, `HeadlessPlanner` (`start`, `result`, `status`, optional `cancel`/`beginDrain`, `shutdown`, `upstream`, `backendReady`), `JobStatus`, `ResultView`, `StartView`, `StartResult`, `JobOutcome`, `PlannerCall`, `HeadlessOptions`, and `UNPERSISTED_JOBS_MAX`. `services/ultrathink/engine/journal.ts` exports `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, `sessionStatus`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `fail`, and result/view types. `services/ultrathink/engine/plan-view.ts` exports `serverPlanView`, `clientPlanView`, and `ServerJobSnapshot`; `services/ultrathink/engine/plan.ts` exports `createPlanBackend`, `PlanBackend`, `PlanCompleterError`, `PlanErrorCode`, `PlanUsage`, and hook/option types; `services/ultrathink/engine/render.ts` exports `renderChatPlan`, `DEFAULT_MAX_CHARS`, and render types. Within the shown sources, `services/ultrathink/engine/headless.ts` calls the breaker, ceiling, budget, plan-backend, and plan-view code; `services/ultrathink/engine/plan-view.ts` and `services/ultrathink/engine/render.ts` call `buildGraphView`; no callers outside these files are shown.

## Contracts

`createCircuitBreaker` throws `RangeError` for non-positive safe-integer `failureThreshold`, `windowMs`, `openMs`, `halfOpenMaxCalls`, or `minCalls`, for non-function `now`/`onTransition`, and for `failureRate` outside `0..1`. In `closed` state it opens only on a failure where window failures reach `failureThreshold`, window calls reach `minCalls`, and the failure share reaches `failureRate`; `ignored` outcomes are not recorded. `peek` performs no transition or probe allocation, `open` to `half_open` occurs only in `tryAcquire`, probe concurrency is capped by `halfOpenMaxCalls`, stale-generation releases are ignored, repeated releases are no-ops, and `onTransition` exceptions are caught. `reportDailyBudget` returns `false` when the ceiling is non-positive or no dataplane exists; `requestCeiling` returns `undefined` on non-positive ceiling, missing dataplane, failed registration/report/creation, denied or undecided grants, or deadline/abort, and caps a grant at the daily ceiling before calling `ledger.extend`. `buildGraphView` returns `null` for missing, empty, or fallback graphs, deduplicates ids, drops unknown/self dependencies, orders topologically, strips back edges by position, and applies its length and count caps with `truncated` set when caps cut content. `createHeadlessPlanner.start` rejects malformed session ids, non-string or empty prompts, over-limit prompts, disabled or draining state, and an open breaker before creating job state; `services/ultrathink/engine/journal.ts` similarly validates ids, prompts, keys, and answers and maps conflicts and missing sessions to its error codes. `createPlanBackend.complete` runs `beforeSend` after semaphore acquisition and converts failures to `PlanCompleterError`.

## Connections

`services/ultrathink/engine/budget-report.ts` and `services/ultrathink/engine/ceiling-request.ts` depend on the substrate dataplane factory and the `Ledger` type. `services/ultrathink/engine/graph-view.ts` and `services/ultrathink/engine/render.ts` depend on session records, think-graph sanitisation/topology helpers, pipeline/plan helpers, and branch allocation/accounting. `services/ultrathink/engine/headless.ts` depends on the store, ledger, fair-share admission, request context, logging/tracing, atomic file writes, and the plugin `planPrompt` path. `services/ultrathink/engine/journal.ts` depends on grokbot journal storage; `services/ultrathink/engine/plan.ts` depends on Claude/Grok completers, failover classification/chain, and completion reports.

## Review notes

Check breaker changes for generation, `inFlight`, window trimming, and exactly-once transition behaviour. Check `services/ultrathink/engine/graph-view.ts` and `services/ultrathink/engine/render.ts` changes against every cap, sanitiser, duplicate-id, cycle, and stamp-accounting path, since records are treated as untrusted input. Check `services/ultrathink/engine/headless.ts` for ledger reserve/settle/abandon pairing, breaker release classification, slot release, and persistence failure handling; check `services/ultrathink/engine/plan.ts` and `services/ultrathink/engine/journal.ts` for env allowlist and path/key validation changes.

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
