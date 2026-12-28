<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"678470f1b94b8280396c3c0fe81f37945e361460b39b701bd5709c8fd566d226","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/render.ts","services/ultrathink/engine/retention.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the hosted ultrathink planning engine: circuit-breaking, server and client plan execution, and bounded rendering and retention of plan state.

## Interface

- `services/ultrathink/engine/breaker.ts` exports `createCircuitBreaker`, `HALF_OPEN_RETRY_MS`, `BreakerState`, `CircuitBreakerOptions`, `ReleaseOutcome`, `Acquire`, and `CircuitBreaker` (`state`, `tryAcquire`, `peek`, `snapshot`). `services/ultrathink/engine/headless.ts` calls `peek`, `tryAcquire`, `release`, and `snapshot`.
- `services/ultrathink/engine/graph-view.ts` exports `GraphViewNode`, `GraphView`, `buildGraphView`, `renderMermaid`, `renderTree`, `fenced`, and `renderGraphBlock`. `services/ultrathink/engine/plan-view.ts` calls `buildGraphView`; `services/ultrathink/engine/render.ts` calls `buildGraphView`, `fenced`, and `renderGraphBlock`.
- `services/ultrathink/engine/headless.ts` exports `createHeadlessPlanner`, `UNPERSISTED_JOBS_MAX`, and the `JobStatus`, `JobUsage`, `ResultView`, `StartView`, `StartResult`, `JobOutcome`, `HeadlessPlanner`, `PlannerCall`, and `HeadlessOptions` types. The returned planner exposes `enabled`, `start`, `result`, `status`, optional `cancel` and `beginDrain`, `shutdown`, `upstream`, and `backendReady`.
- `services/ultrathink/engine/journal.ts` exports `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, `sessionStatus`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `fail`, and related types. `services/ultrathink/engine/headless.ts` imports `cleanText`, `isSessionId`, `isolatedConfigEnv`, and `fail` from it.
- `services/ultrathink/engine/plan-view.ts` exports `ServerJobSnapshot`, `serverPlanView`, and `clientPlanView`; `services/ultrathink/engine/headless.ts` calls both from `result`.
- `services/ultrathink/engine/plan.ts` exports `createPlanBackend`, `PlanCompleterError`, `PlanUsage`, `PlanErrorCode`, `PlanCallHooks`, `PlanBackend`, and `PlanBackendOptions`. `services/ultrathink/engine/headless.ts` creates the backend lazily and calls `ready` and `complete`.
- `services/ultrathink/engine/render.ts` exports `ChatQuestion`, `RenderOptions`, `RenderedPlan`, `DEFAULT_MAX_CHARS`, and `renderChatPlan`; `services/ultrathink/engine/plan-view.ts` calls `renderChatPlan`.
- `services/ultrathink/engine/retention.ts` exports `SweepOptions`, `SweepResult`, `SweeperOptions`, `Sweeper`, `nextNamesBatch`, `sweepStateDir`, and `createSweeper`. No caller is shown in the given source.

## Contracts

- `createCircuitBreaker` throws `RangeError` for non-positive-safe-integer `failureThreshold`, `windowMs`, `openMs`, `halfOpenMaxCalls`, or `minCalls`, for non-function `now` or `onTransition`, and for `failureRate` outside `0..1`. Defaults are `halfOpenMaxCalls` 1, `minCalls` `min(10, failureThreshold)`, `failureRate` 0.5, and `now` `Date.now`. While closed, a failure opens the breaker only when windowed failures reach `failureThreshold`, windowed calls reach `minCalls`, and the failure share reaches `failureRate`. `state`, `peek`, and `snapshot` do not transition an elapsed open breaker; only `tryAcquire` moves `open` to `half_open`. Release callbacks are idempotent, `ignored` records no closed call, and callbacks whose captured generation differs from the current generation are ignored. `onTransition` exceptions are caught.
- `buildGraphView` returns `null` for a missing or non-object graph, non-array or empty `nodes`, or a fallback graph. It reads at most 256 nodes, keeps at most 24, deduplicates ids with generated replacements, drops unknown, self, and repeated dependencies, filters dependencies that do not precede the node in topological order, and sets `truncated` when its caps cut input. It does not assign `totEvidence`, sets `branchBudgetExceeded` when claimed or recorded branch use exceeds 48, and derives `promptAccounting` and `accountingLaundered` from the stamp and deduplication checks in the code.
- `services/ultrathink/engine/journal.ts` and `services/ultrathink/engine/headless.ts` reject non-UUID session ids, non-string or empty cleaned prompts, and prompts over the configured limit. Headless `result` clamps `waitSeconds` to `0..45` and rejects details other than `brief` or `full`. Headless `start` checks breaker `peek` before creating a job, rechecks closure, draining, breaker, abort, and session claim after slot admission, and maps completer codes `upstream`, `timeout`, and `rate_limited` to breaker `failure`, other codes to `ignored`.
- `services/ultrathink/engine/plan.ts` filters child environment variables through `CHILD_ENV_ALLOWLIST`, serializes calls through a FIFO semaphore, invokes `beforeSend` after acquiring a slot, and throws `PlanCompleterError` with codes `auth`, `rate_limited`, `upstream`, `timeout`, `aborted`, or `upstream_unavailable`.
- `renderChatPlan` composes required units before optional graph units, shortens the specification first, then drops whole units, and finally slices to `maxChars`.
- `sweepStateDir` throws `TypeError` or `RangeError` only for invalid `stateDir`, `retentionDays`, or `maxEntries` in the given code; `retentionDays` 0 returns `disabled: true`. It keeps `running` jobs, keeps unfinished journals until the `4 * retentionDays` stuck cutoff, uses `lstat`, skips non-session-id names, symlinks and other non-files, caps each directory batch and parsed file size, and counts failures in `errors` while continuing.

## Connections

`services/ultrathink/engine/graph-view.ts` depends on `src/claude/state.ts`, `src/think/graph.ts`, `src/think/pipeline.ts`, `src/think/types.ts`, `src/track/plan.ts`, `src/think/double-uplift.ts`, and `src/think/shape.ts`. `services/ultrathink/engine/headless.ts` depends on `src/claude/complete.ts`, `src/claude/state.ts`, `src/config.ts`, `src/host/engine.ts`, `src/host/grokbot.ts`, `src/host/plan.ts`, `src/redact.ts`, `src/shared.ts`, `src/completion-report.ts`, `services/ultrathink/config/config.ts`, `services/ultrathink/cost/ledger.ts`, `services/ultrathink/obs/context.ts`, `services/ultrathink/obs/fair-share.ts`, `services/ultrathink/obs/log.ts`, `services/ultrathink/obs/otel.ts`, `services/ultrathink/obs/trace.ts`, `services/ultrathink/store/store.ts`, and `services/ultrathink/worker/atomic.ts`. `services/ultrathink/engine/plan.ts` depends on `src/claude/complete.ts`, `src/failover/classify.ts`, `src/failover/chain.ts`, `src/grok/complete.ts`, `src/route-defaults.ts`, and `src/completion-report.ts`.

## Review notes

- Check breaker `generation`, `inFlight`, window trimming, and the three-part open condition together; stale releases and half-open probes interact.
- Check graph caps and budgets (`262144`, 4 MiB, 1 MiB, 24, 256) before any allocation or sanitisation order changes, and keep stamped, unstamped, and duplicate-id accounting aligned with the branches shown.
- Check headless ledger reserve, settle, and abandon paths for each of dispatched, refused, aborted, cut-off, and unadmitted calls, plus principal visibility in `sessionClaim`, `claimVisibleTo`, and `mayAct`.
- Check both environment allowlists and any new child-process variable, and check retention dev/inode revalidation before recursive journal removal.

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
