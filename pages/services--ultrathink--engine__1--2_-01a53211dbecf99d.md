<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"32f0bab98e5bb20a9ce56e76118d58de57708969823be0be8d8865fd2ed2c32b","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/render.ts","services/ultrathink/engine/retention.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the hosted ultrathink planning engine, including guarded model calls, server and client plan sessions, and bounded rendering and cleanup of persisted plan state.

## Interface

- `services/ultrathink/engine/breaker.ts` exports `createCircuitBreaker`, `CircuitBreaker`, `CircuitBreakerOptions`, `BreakerState`, `Acquire`, `ReleaseOutcome`, and `HALF_OPEN_RETRY_MS` (`1000`).
- `services/ultrathink/engine/plan.ts` exports `createPlanBackend`, `PlanBackend`, `PlanBackendOptions`, `PlanCallHooks`, `PlanCompleterError`, `PlanErrorCode`, and `PlanUsage`.
- `services/ultrathink/engine/headless.ts` exports `createHeadlessPlanner`, `HeadlessPlanner`, `HeadlessOptions`, `StartResult`, `ResultView`, `StartView`, `JobStatus`, `JobUsage`, `JobOutcome`, `PlannerCall`, and `UNPERSISTED_JOBS_MAX`. Its `start`, `result`, `status`, optional `cancel`/`beginDrain`, `shutdown`, `upstream`, and `backendReady` methods are the planner surface.
- `services/ultrathink/engine/journal.ts` exports `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, `sessionStatus`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `fail`, and result/view types. `services/ultrathink/engine/plan-view.ts` exports `serverPlanView`, `clientPlanView`, and `ServerJobSnapshot`.
- `services/ultrathink/engine/graph-view.ts` exports `buildGraphView`, `renderMermaid`, `renderTree`, `renderGraphBlock`, `fenced`, `GraphView`, and `GraphViewNode`; `services/ultrathink/engine/render.ts` exports `renderChatPlan`, `DEFAULT_MAX_CHARS`, `ChatQuestion`, `RenderOptions`, and `RenderedPlan`.
- `services/ultrathink/engine/retention.ts` exports `sweepStateDir`, `createSweeper`, `nextNamesBatch`, and sweep/sweeper types.
- Within the shown sources, `headless.ts` calls the breaker, plan backend, journal helpers, and plan views; `plan-view.ts` calls `buildGraphView` and `renderChatPlan`; `render.ts` also calls `buildGraphView`; `retention.ts` calls `isSessionId`. External callers are not shown.

## Contracts

- `createCircuitBreaker` throws `RangeError` for non-positive-safe-integer `failureThreshold`, `windowMs`, `openMs`, `halfOpenMaxCalls`, or `minCalls`, for a non-function `now`/`onTransition`, or for `failureRate` outside `0..1`. Defaults are `halfOpenMaxCalls=1`, `minCalls=min(10, failureThreshold)`, `failureRate=0.5`, and `now=Date.now`.
- In `closed`, a non-`ignored` release records the call after trimming entries at least `windowMs` old; opening requires a failure with `failures >= failureThreshold`, `calls.length >= minCalls`, and rate `>= failureRate`. Releases are idempotent, and releases whose generation no longer matches, or that arrive when not `closed`, do not record. `open` refuses until `openMs` elapses; only `tryAcquire` performs `open -> half_open`. `peek` and `state`/`snapshot` do not transition. In `half_open`, at most `halfOpenMaxCalls` probes are in flight; extra acquires return `retryAfterMs=HALF_OPEN_RETRY_MS`. Probe `success` clears counters/window and closes; `failure` increments failure counts and re-opens; `ignored` only frees the stale-checked slot. `onTransition` exceptions are caught.
- `createPlanBackend` filters child environment through `CHILD_ENV_ALLOWLIST`, queues calls through a FIFO semaphore bounded by `max(1, floor(concurrency))`, runs `hooks.beforeSend` after acquiring, and converts non-`PlanCompleterError` failures via `classifyFailure` into `PlanCompleterError` with message `plan <​code>`. `ready` requires the `claude` binary; a missing `grok` binary with grok fallback still returns `ok:true` with detail.
- `headless.ts` validates session id, cleaned non-empty prompt, and `maxInputChars`; refuses when disabled, closed/draining, backend not ready, or `breaker.peek()` refuses, before creating run/job/slot state. Starts claim an existing session by `promptSha256`, wait via fair-share admission, and re-check drain/breaker/abort after waiting. Model calls reserve ledger tokens before dispatch and settle, abandon, or zero-settle on refusal/abort paths; an answer without `beforeSend` dispatch is rejected. `judge` maps abort reasons, engine skips, breaker refusal, and record checks to `planned`/`failed`/`invalid`/`skipped`. `finalize` is settled-once, releases the slot, persists atomically via job files, updates the run row, emits `onOutcome`, and retains unpersisted jobs in memory capped at 50 with 1000 eviction tombstones.
- `journal.ts` accepts only UUID-shaped session ids, cleans C0 controls except tab/newline, rejects empty/oversized prompts and answers, joins concurrent identical `startPlan` calls per state directory/session, and maps the exact session-conflict message to `session_conflict`. `answerRequest` only forwards keys present in the live pending list.
- `buildGraphView` returns `null` for missing/non-array/empty graphs and fallback graphs; otherwise it bounds reads to 256 nodes, repairs duplicate/empty/colliding ids with generated ids, drops unknown/self/repeated dependencies, topologically orders, keeps at most 24 nodes, filters back edges by position, caps text fields, and sets `truncated`, `branchBudgetExceeded`, `promptAccounting`, or `accountingLaundered` under the stamp/branch checks in the code. `GraphViewNode.totEvidence` is declared but never assigned by `buildGraphView`.
- `renderChatPlan` assembles required header/request/specification/questions units before optional graph units, shortens the specification first, then drops optional units, and finally slices to `maxChars`. `renderMermaid` uses positional node ids and whitelist-filtered quoted labels; `fenced` chooses a fence longer than any backtick run in the text.
- `sweepStateDir` throws only for invalid `stateDir`, `retentionDays`, or `maxEntries`; `retentionDays=0` returns `disabled:true` without reading. It uses `lstat`, skips non-session-id names, symlinks, wrong kinds, oversized or unparsable files, keeps `running` jobs at any age, keeps unfinished journals until the stuck cutoff, and counts failures in `errors` while continuing.

## Connections

- Node built-ins used include `node:crypto`, `node:fs`, `node:path`, `node:async_hooks`, plus `Bun.which` as the default binary lookup in `plan.ts`.
- Shared code imports include `src/claude/state.ts`, `src/claude/complete.ts`, `src/host/plan.ts`, `src/host/grokbot.ts`, `src/host/engine.ts`, `src/think/graph.ts`, `src/think/pipeline.ts`, `src/think/types.ts`, `src/think/shape.ts`, `src/think/double-uplift.ts`, `src/track/plan.ts`, `src/failover/*`, `src/grok/complete.ts`, `src/completion-report.ts`, and `src/redact.ts`.
- Service-local imports include `config/config.ts`, `cost/ledger.ts`, `obs/context.ts`, `obs/fair-share.ts`, `obs/log.ts`, `obs/otel.ts`, `obs/trace.ts`, `store/store.ts`, and `worker/atomic.ts`.

## Review notes

- Check any change to breaker thresholds, `trim`, generation checks, or `inFlight` accounting against stale releases, double releases, probe saturation, and the rule that `peek` must not consume the `open -> half_open` transition.
- Check `headless.ts` changes for ordering: validation, session claim, breaker pre-check, slot admission, post-wait re-check, second claim, run creation, and persistence; also verify every ledger reservation reaches exactly one of settle/abandon/zero-settle and that `dispatched`/`BreakerRefusal` handling stays consistent.
- Check environment allowlists in `plan.ts` and `headless.ts` together; adding a pass-through key changes what child processes can see.
- Check `graph-view.ts` caps and budgets before sanitisation, id first-ownership, cycle filtering, stamp accounting against `readAll`, and the duplicate-id `accountingLaundered` conditions.
- Check `retention.ts` dev/ino revalidation before recursive journal removal, scan resumption in `nextNamesBatch`, and the distinction between finished, unfinished, and stuck journals.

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
- `services/ultrathink/engine/graph-view.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/plan.ts`
- `services/ultrathink/engine/render.ts`
- `services/ultrathink/engine/retention.ts`
