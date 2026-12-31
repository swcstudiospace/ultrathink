<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"cd31286821cc2403c9d3839fd636b33dfa2f6717db34a5596e198742cb69f10a","sourceSha":"71f6ed801b4125c467ac3dd40ecc0bcfe3747bea","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/budget-report.ts","services/ultrathink/engine/ceiling-request.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless-resume.worker.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/prompt-store.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the hosted planning engine that runs, meters, guards, resumes, and renders server-side and client-driven ultrathink plans.

## Interface

- `services/ultrathink/engine/breaker.ts`: exports `createCircuitBreaker`, `HALF_OPEN_RETRY_MS`, and types `BreakerState`, `CircuitBreakerOptions`, `ReleaseOutcome`, `Acquire`, `CircuitBreaker`; `createHeadlessPlanner` in `services/ultrathink/engine/headless.ts` consumes it via `opts.breaker` (`tryAcquire`, `peek`, `snapshot`).
- `services/ultrathink/engine/headless.ts`: exports `createHeadlessPlanner`, `jobAnswersDir`, `UNPERSISTED_JOBS_MAX`, and types including `HeadlessPlanner`, `HeadlessOptions`, `JobStatus`, `ResultView`, `StartResult`; the returned planner exposes `start`, `result`, `status`, optional `cancel`/`resumeFills`/`beginDrain`, `shutdown`, `upstream`, and `backendReady`.
- `services/ultrathink/engine/journal.ts`: exports `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, `sessionStatus`, `abandonSession`, `resumeDegradedSession`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `fail`, and result/view types; `headless.ts` calls `resumeDegradedSession`, `isSessionId`, `cleanText`, and `fail`.
- `services/ultrathink/engine/graph-view.ts`: exports `buildGraphView`, `renderMermaid`, `renderTree`, `fenced`, `renderGraphBlock`, `GraphView`, and `GraphViewNode`; `services/ultrathink/engine/plan-view.ts` calls `buildGraphView`.
- `services/ultrathink/engine/plan-view.ts`: exports `serverPlanView`, `clientPlanView`, and `ServerJobSnapshot`; `headless.ts` calls both view functions from `result`.
- `services/ultrathink/engine/plan.ts`: exports `createPlanBackend`, `PlanCompleterError`, and types `PlanBackend`, `PlanUsage`, `PlanErrorCode`, `PlanCallHooks`, `PlanBackendOptions`; `headless.ts` lazily builds it via `planBackend()` unless a completer or backend is injected.
- `services/ultrathink/engine/budget-report.ts` exports `reportDailyBudget`; `services/ultrathink/engine/ceiling-request.ts` exports `requestCeiling` and `CeilingInput`; both are called from `headless.ts`.
- `services/ultrathink/engine/prompt-store.ts`: exports `resolvePromptDbUrl`, `promptDbEnabled`, `createPromptStore`, `promptRecordFromSession`, `recordJournalSessionPrompt`, and store/row types; `journal.ts` calls `recordJournalSessionPrompt` after non-`needs-model` runs.
- `services/ultrathink/engine/headless-resume.worker.ts`: exports `openService`, used by its own `import.meta.main` entry.

## Contracts

- `createCircuitBreaker` throws `RangeError` for non-positive-safe-integer `failureThreshold`/`windowMs`/`openMs`/`halfOpenMaxCalls`/`minCalls`, non-function `now`/`onTransition`, or `failureRate` outside `0..1`; defaults are `halfOpenMaxCalls=1`, `minCalls=min(10, failureThreshold)`, `failureRate=0.5`, `now=Date.now`. In `closed`, `release` counts non-`ignored` outcomes only when state and generation still match; opening requires a failure with `failures >= failureThreshold`, `calls.length >= minCalls`, and rate `>= failureRate` after trimming entries aged `>= windowMs`. `release` is idempotent per acquire. `peek` does not transition or consume a probe; only `tryAcquire` performs `open -> half_open`. `onTransition` exceptions are caught.
- In `headless.ts`, `start` rejects malformed session ids, non-string/empty/over-limit prompts, disabled planning, closed/draining planner, and unready backend; an open breaker is checked via `peek` before job creation and again after slot wait. Model calls go through `guarded`, which throws `BreakerRefusal` (a `PlanCompleterError` with status `424`) when the breaker refuses; `releaseFor` maps `upstream`/`timeout`/`rate_limited` to `failure`, success to `success`, others to `ignored`.
- `graph-view.ts` returns `null` for missing/empty/fallback graphs, repairs duplicate/empty ids, drops unknown/self/repeated dependencies, filters back edges by topological position, caps nodes/steps/text fields, and omits `totEvidence` on built nodes.
- `journal.ts` validates session ids against a UUID regex, strips C0 controls except tab/newline in `cleanText`, and returns `JournalResult` failures instead of throwing for guarded filesystem paths.
- `plan.ts` filters child env through `CHILD_ENV_ALLOWLIST`, classifies failures via `codeFor` into `PlanErrorCode`, and wraps non-`PlanCompleterError` errors with `toPlanError`.
- `prompt-store.ts` inserts with `ON CONFLICT (session_id, created_at) DO NOTHING`; `record` and `recordJournalSessionPrompt` catch failures and return `false`.

## Connections

- Depends on `src/host/plan.ts` (`planPrompt`), `src/claude/state.ts` (`readSession`), `src/host/grokbot.ts` (journal/meta helpers), `src/think/graph.ts` and `src/think/types.ts` (graph ordering/kinds), `src/substrate/dataplane.ts` (budget/ceiling), plus sibling `../cost/ledger.ts`, `../store/store.ts`, `../obs/*`, `../config/config.ts`, and `../worker/atomic.ts`. `plan.ts` depends on `src/claude/complete.ts`, `src/grok/complete.ts`, `src/failover/*`, and `src/completion-report.ts`.

## Review notes

- Check breaker changes against generation/staleness handling in `closedAcquire`/`probeAcquire`, the `trim` boundary (`>= windowMs`), and that `state()`/`snapshot()` remain non-transitioning.
- Check `headless.ts` changes for ordering: session claim, breaker `peek`, slot admission, re-checks, then `jobs.set`; also ledger reserve/settle/abandon paths and the `dispatched`/`BreakerRefusal` zero-settle case.
- Check `graph-view.ts` caps and sanitizers (`flat`, `block`, `labelText`, budget in `capField`) together, since counts, `truncated`, `branchBudgetExceeded`, and `accountingLaundered` derive from the same read set.
- Check any new error code in `plan.ts` against `failureCode`/`releaseFor` in `headless.ts` and `PLAN_ERROR_CODES`; unmapped codes change breaker and billing behaviour.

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
