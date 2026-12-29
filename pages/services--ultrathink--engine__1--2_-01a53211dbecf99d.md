<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"0f005b45950db06e944f3d5e7dc28543c93062dcfda535904e64bb340c6c8611","sourceSha":"156ba13d9dda34e9c215a985ec885c3b9a64b957","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/budget-report.ts","services/ultrathink/engine/ceiling-request.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/prompt-store.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the server-side planning engine, handling upstream protection, budget extension, plan execution, session journaling, and rendering of completed plans.

### Interface (exported names and what calls them)

- `services/ultrathink/engine/breaker.ts` exports `createCircuitBreaker`, `HALF_OPEN_RETRY_MS`, and the `BreakerState`, `CircuitBreakerOptions`, `ReleaseOutcome`, `Acquire`, and `CircuitBreaker` types. `services/ultrathink/engine/headless.ts` uses an injected breaker through `peek`, `tryAcquire`, and `snapshot`.
- `services/ultrathink/engine/budget-report.ts` exports `reportDailyBudget`, called by `services/ultrathink/engine/ceiling-request.ts` and `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/engine/ceiling-request.ts` exports `CeilingInput` and `requestCeiling`, called by the ceiling-extension path in `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/engine/graph-view.ts` exports `GraphViewNode`, `GraphView`, `buildGraphView`, `renderMermaid`, `renderTree`, `fenced`, and `renderGraphBlock`. `services/ultrathink/engine/plan-view.ts` calls `buildGraphView`.
- `services/ultrathink/engine/headless.ts` exports `JobStatus`, `JobUsage`, `ResultView`, `StartView`, `StartResult`, `JobOutcome`, `HeadlessPlanner`, `PlannerCall`, `HeadlessOptions`, `UNPERSISTED_JOBS_MAX`, and `createHeadlessPlanner`. No caller is shown in the given sources.
- `services/ultrathink/engine/journal.ts` exports journal option and view types, `JournalErrorCode`, `JournalResult`, `fail`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, and `sessionStatus`. `services/ultrathink/engine/headless.ts` imports several helpers, and `services/ultrathink/engine/plan-view.ts` imports `JournalResult`.
- `services/ultrathink/engine/plan-view.ts` exports `ServerJobSnapshot`, `serverPlanView`, and `clientPlanView`, both called from `result` in `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/engine/plan.ts` exports `PlanUsage`, `PlanErrorCode`, `PlanCompleterError`, `PlanCallHooks`, `PlanBackend`, `PlanBackendOptions`, and `createPlanBackend`, used lazily by `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/engine/prompt-store.ts` exports `PromptVerdict`, `PromptRecordRow`, `PromptStoreDb`, `PromptStore`, `resolvePromptDbUrl`, `promptDbEnabled`, `createPromptStore`, `promptRecordFromSession`, and `recordJournalSessionPrompt`. The last is called after non-`needs-model` completion in `services/ultrathink/engine/journal.ts`.

### Contracts (invariants and failure behaviour the code enforces)

- `createCircuitBreaker` validates its numeric options and hooks, throwing `RangeError` for invalid construction input. While closed, a failure opens the breaker only when window failures reach `failureThreshold`, total calls reach `minCalls`, and the failure rate reaches `failureRate`. `peek` performs no transition or probe acquisition; the shown open-to-`half_open` transition occurs in `tryAcquire`.
- Breaker releases are idempotent through a local released flag. Generation checks discard closed-call and probe results after a later transition. A successful probe clears recorded calls and both failure counters before closing; a failed probe increments both counters and reopens.
- `reportDailyBudget` returns `false` when `dailyTokenCeiling <​= 0` or no dataplane is created; otherwise it reports the non-negative ceiling minus that day's ledger spend. `requestCeiling` likewise returns `undefined` for a non-positive ceiling, unavailable dataplane, failed graph registration, failed daily report, failed creation, denial, terminal non-`requested` state, abort, or deadline. Granted tokens passed to `ledger.extend` are capped by `Math.min` against the daily ceiling.
- `buildGraphView` returns `null` for a missing or malformed graph, no object nodes, or a fallback graph. It assigns unique bounded view ids, resolves dependencies only to known non-self ids, filters cyclic or forward dependencies by topological position, caps nodes and text fields, and sets flags including `truncated`, `branchBudgetExceeded`, and `accountingLaundered` under the conditions implemented in the file.
- `createHeadlessPlanner` validates session ids and prompt input, refuses starts when disabled, closed, draining, backend-unready, breaker-refused, or session-conflicted, and bounds queued admission through the fair-share slot code. Existing visible claims with the same prompt hash are joined; mismatched hashes produce `session_conflict`.
- Model calls in `services/ultrathink/engine/headless.ts` reserve ledger tokens before dispatch and settle, bill reported usage, or abandon reservations on the paths coded there. Breaker refusals use `PlanCompleterError` with code `upstream_unavailable` through the local `BreakerRefusal` subclass.
- `services/ultrathink/engine/journal.ts` accepts only UUID-shaped session ids matching its pattern, cleans C0 controls except tab and newline from prompts and answers, checks answer length, and only passes keys present in the live pending list to `storeAnswer`.
- `createPlanBackend` applies an environment allowlist, serializes calls through its semaphore, runs `beforeSend` after acquiring a slot, and converts non-`PlanCompleterError` failures through failure classification into `PlanCompleterError`.
- `promptRecordFromSession` returns `undefined` without an original prompt or a finite numeric record timestamp. `recordJournalSessionPrompt` returns `false` when no store, row, or successful insert is available.

### Connections (what it depends on)

- `services/ultrathink/engine/breaker.ts` has no imports in the given source.
- `services/ultrathink/engine/budget-report.ts` and `services/ultrathink/engine/ceiling-request.ts` depend on the substrate dataplane and the cost ledger type.
- `services/ultrathink/engine/graph-view.ts` depends on session records, graph sanitisation and ordering helpers, pipeline helpers, thought types, rationale splitting, prompt accounting, and branch allocation.
- `services/ultrathink/engine/headless.ts` depends on the plugin planner, session and record checks, the store, ledger, fair-share admission, request context, logging, tracing spans, atomic job-file writes, and the other engine files listed above.
- `services/ultrathink/engine/journal.ts` depends on grokbot journal storage, session-transition replay, request context, isolated configuration directories, and `services/ultrathink/engine/prompt-store.ts`.
- `services/ultrathink/engine/plan-view.ts` depends on session reading, journal metadata, chat-plan rendering, and `buildGraphView`.
- `services/ultrathink/engine/plan.ts` depends on Claude and Grok completers, failure classification, failover chaining, route defaults, and completion reports.
- `services/ultrathink/engine/prompt-store.ts` depends on Bun SQL, journal metadata, and the session record path.

### Review notes (what to check when it changes)

- Check breaker boundary changes against window trimming, `minCalls`, `failureRate`, generation invalidation, probe capacity, and `retryAfterMs` calculations.
- Check graph-view changes against input-size budgets before copying, duplicate-id handling, pair-text sanitisation, branch-accounting derivation, and dropped dependency edges.
- Check headless changes against admission visibility, the synchronous claim-to-`jobs.set` sequence, slot release on every refusal path, ledger reservation settlement, breaker classification, and job persistence or eviction bounds.
- Check journal changes against session-id validation, principal stamping and visibility, pending-key validation before path use, and meta-versus-transition status selection.
- Check plan-backend changes against the child-environment allowlist, semaphore abort behaviour, `beforeSend` enforcement, per-attempt usage reporting, and failover hook isolation.
- Check ceiling and prompt-store changes against non-positive ceilings, polling abort and deadline handling, grant capping, insert idempotence, and timestamp requirements.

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
