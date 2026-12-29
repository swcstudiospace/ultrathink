<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"b86224a423d11c2730925894264facb062e3271416e2d4153db73ab4e46ad5aa","sourceSha":"4eac4139f95e17ebbc2bbbf2c97cf30e7dc359f2","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/budget-report.ts","services/ultrathink/engine/ceiling-request.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/prompt-store.ts","services/ultrathink/engine/render.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This engine executes planning jobs, meters and guards their model calls, and converts persisted plan records into bounded views for callers.

## Interface

- `services/ultrathink/engine/breaker.ts` exports `BreakerState`, `CircuitBreakerOptions`, `ReleaseOutcome`, `Acquire`, `CircuitBreaker`, `HALF_OPEN_RETRY_MS`, and `createCircuitBreaker`. `services/ultrathink/engine/headless.ts` calls `peek`, `tryAcquire`, `release`, and `snapshot`.
- `services/ultrathink/engine/budget-report.ts` exports `reportDailyBudget`; `services/ultrathink/engine/ceiling-request.ts` exports `CeilingInput` and `requestCeiling`, and calls `reportDailyBudget` internally. `services/ultrathink/engine/headless.ts` calls both and uses the granted dataplane for usage reports.
- `services/ultrathink/engine/graph-view.ts` exports `GraphViewNode`, `GraphView`, `buildGraphView`, `renderMermaid`, `renderTree`, `fenced`, and `renderGraphBlock`. `services/ultrathink/engine/render.ts` and `services/ultrathink/engine/plan-view.ts` call `buildGraphView`; `render.ts` also calls `renderGraphBlock` and `fenced`.
- `services/ultrathink/engine/headless.ts` exports `JobStatus`, `JobUsage`, `ResultView`, `StartView`, `StartResult`, `JobOutcome`, `HeadlessPlanner`, `PlannerCall`, `HeadlessOptions`, `UNPERSISTED_JOBS_MAX`, and `createHeadlessPlanner`, whose returned object exposes `start`, `result`, `status`, optional `cancel` and `beginDrain`, `shutdown`, `upstream`, and `backendReady`.
- `services/ultrathink/engine/journal.ts` exports `JournalOptions`, `PendingView`, `PlanView`, `SessionView`, `RequestView`, `JournalErrorCode`, `JournalResult`, `fail`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, and `sessionStatus`. `services/ultrathink/engine/headless.ts` imports `cleanText`, `isSessionId`, `isolatedConfigEnv`, and `fail`.
- `services/ultrathink/engine/plan-view.ts` exports `ServerJobSnapshot`, `serverPlanView`, and `clientPlanView`; `services/ultrathink/engine/headless.ts` calls the latter two from `result`.
- `services/ultrathink/engine/plan.ts` exports `PlanUsage`, `PlanErrorCode`, `PlanCompleterError`, `PlanCallHooks`, `PlanBackend`, `PlanBackendOptions`, and `createPlanBackend`; `services/ultrathink/engine/headless.ts` builds it lazily in `planBackend` and calls `ready` and `complete`.
- `services/ultrathink/engine/prompt-store.ts` exports `PromptVerdict`, `PromptRecordRow`, `PromptStoreDb`, `PromptStore`, `resolvePromptDbUrl`, `promptDbEnabled`, `createPromptStore`, `promptRecordFromSession`, and `recordJournalSessionPrompt`; `services/ultrathink/engine/journal.ts` calls `recordJournalSessionPrompt` after non-`needs-model` runs.
- `services/ultrathink/engine/render.ts` exports `ChatQuestion`, `RenderOptions`, `RenderedPlan`, `DEFAULT_MAX_CHARS`, and `renderChatPlan`; `services/ultrathink/engine/plan-view.ts` calls it in `renderPlanView`.

## Contracts

- `createCircuitBreaker` in `services/ultrathink/engine/breaker.ts` throws `RangeError` unless `failureThreshold`, `windowMs`, and `openMs` are positive safe integers, optional `halfOpenMaxCalls` and `minCalls` meet the same rule when present, `now` and `onTransition` are functions when present, and `failureRate` is a number from 0 to 1. Defaults are `halfOpenMaxCalls` 1, `minCalls` `min(10, failureThreshold)`, `failureRate` 0.5, and `now` `Date.now`.
- In `services/ultrathink/engine/breaker.ts`, `peek` does not change state or consume a probe. `tryAcquire` is the only shown path that moves `open` to `half_open` after `openMs`. A closed-state release records only when the outcome is not `ignored`, the state is still `closed`, and the acquire generation is current; each `release` closure acts once. Opening requires a failed recorded call with `failures >= failureThreshold`, `calls.length >= minCalls`, and `failures / calls.length >= failureRate` after window trimming. Half-open probe `success` clears calls and counters and transitions to `closed`; `failure` increments failure counters and re-opens; `ignored` only decrements in-flight count when the generation still matches. `transition` increments `transitions` and `generation`, resets `inFlight`, and catches `onTransition` exceptions.
- `reportDailyBudget` in `services/ultrathink/engine/budget-report.ts` returns `false` when `dailyTokenCeiling <​= 0` or `createDataplane` returns falsy; otherwise it reports `remaining` as `max(0, dailyTokenCeiling - spent)` for the UTC date derived from `now`.
- `requestCeiling` in `services/ultrathink/engine/ceiling-request.ts` returns `undefined` when the ceiling is non-positive, the dataplane is absent, graph registration fails, the daily-budget report fails, creation fails, a grant is denied or in a non-`requested` non-`granted` state, a poll error reason does not match `unreachable`, `http-5xx`, or `http-429`, or the loop ends by abort or deadline. Polling sleeps `DECISION_POLL_MS` (5000 ms). A positive grant calls `ledger.extend` with `min(grant tokens, dailyTokenCeiling)`.
- `buildGraphView` in `services/ultrathink/engine/graph-view.ts` returns `null` when the record graph is missing, `graph.nodes` is not an array, no object nodes remain, or `isFallbackGraph` matches. It bounds reads to 256 nodes, rendered nodes to 24, identifier, title, question, step, conclusion, and goal text to the constants in that file, generates replacement ids for duplicate, empty, or colliding bounded ids, drops unknown, self, and repeated dependencies, filters dependencies to earlier topological positions, and sets `branchBudgetExceeded` when claimed branch counts or recorded shape usage exceed 48. Built nodes never assign `totEvidence`. `promptAccounting` is assigned only as a stamped or derived line suffixed `(derived)`, and `accountingLaundered` is set in the stamp and dropped-id conditions coded there.
- `renderMermaid` in `services/ultrathink/engine/graph-view.ts` emits positional node ids, numeric subgraph ids, node labels passed through `labelText`, and class definitions from `PALETTE`. `fenced` chooses a fence longer than any backtick run in the text.
- `createHeadlessPlanner` in `services/ultrathink/engine/headless.ts` validates session ids with `isSessionId`, requires string prompts, applies `cleanText` and `maxInputChars`, returns `fail("disabled")` when `serverPlanning` is false, `fail("not_ready")` when closed, draining, or the backend is not ready, and checks `breaker.peek` before creating a run row, job file, or slot. Its job files store `sessionId`, `runId`, `status`, timestamps, optional `error`, usage, `promptSha256`, and optional `principal`; `recoverInterrupted` rewrites persisted `running` files as `failed` with error `interrupted`. Metered calls reserve before dispatch, settle or abandon after, settle breaker refusals and aborts that were not dispatched at 0, and classify breaker outcomes through `releaseFor`: `upstream`, `timeout`, and `rate_limited` become `failure`, other codes become `ignored`.
- `services/ultrathink/engine/journal.ts` accepts session ids matching its UUID-shaped pattern, applies `cleanText` to prompts and answers, rejects empty or over-limit input with the codes shown, checks pending keys against `listPending` before `storeAnswer`, and rewrites state-dir occurrences in answer errors to `[state]`.
- `createPlanBackend` in `services/ultrathink/engine/plan.ts` filters child environment variables through `CHILD_ENV_ALLOWLIST`, limits concurrent completions with its FIFO `Semaphore`, converts non-`PlanCompleterError` failures through `classifyFailure` and `codeFor`, and returns `{ ok: false, detail: "claude CLI not found" }` from `ready` when `which("claude")` finds nothing.
- `services/ultrathink/engine/prompt-store.ts` inserts with `ON CONFLICT (session_id, created_at) DO NOTHING`; `createPromptStore` returns `undefined` when disabled by `ULTRATHINK_PROMPT_DB=0` or no URL resolves; `record` and `recordJournalSessionPrompt` catch failures and return `false`. `promptRecordFromSession` returns `undefined` without an original prompt or a finite numeric record timestamp.
- `renderChatPlan` in `services/ultrathink/engine/render.ts` uses `DEFAULT_MAX_CHARS` only via callers' options, strips original, graph, clarifications, and tracker blocks plus tracker attributes and URLs from specification text, keeps required units before optional graph units, first shortens specification text to 55% of the cap, and hard-slices only if the composed text still exceeds `maxChars`.

## Connections

- `services/ultrathink/engine/breaker.ts` has no imports in the shown source.
- `services/ultrathink/engine/budget-report.ts` and `services/ultrathink/engine/ceiling-request.ts` import `createDataplane` from `src/substrate/dataplane.ts` and type-only `Ledger` from `services/ultrathink/cost/ledger.ts`.
- `services/ultrathink/engine/graph-view.ts` imports `SessionRecord` from `src/claude/state.ts`; `isFallbackGraph`, `topoSort`, and `workflowWaves` from `src/think/graph.ts`; `NODE_KINDS`, `NodeKind`, `ThoughtNode`, and `TotEvidence` from `src/think/types.ts`; `splitRationaleSteps` from `src/track/plan.ts`; `promptAccounting` from `src/think/double-uplift.ts`; and `allocateBranches` from `src/think/shape.ts`.
- `services/ultrathink/engine/headless.ts` imports Node `crypto`, `fs`, and `path`; planning, session, config, host, redaction, completion-report, fair-share, logging, tracing, store, atomic-write, ledger, and journal helpers from the paths shown at its top; and sibling `budget-report.ts`, `ceiling-request.ts`, `breaker.ts`, `graph-view.ts`, `journal.ts`, `plan-view.ts`, and `plan.ts`.
- `services/ultrathink/engine/journal.ts` imports Node `crypto`, `fs`, and `path`; `src/host/grokbot.ts`; `src/host/plan.ts` as a type; `src/host/session-transitions.ts`; `services/ultrathink/obs/context.ts`; and sibling `prompt-store.ts`.
- `services/ultrathink/engine/plan-view.ts` imports `src/claude/state.ts`, `src/host/grokbot.ts`, sibling `graph-view.ts`, `headless.ts` types, `journal.ts` types, and `render.ts`.
- `services/ultrathink/engine/plan.ts` imports `AsyncLocalStorage`, Claude and Grok completer factories, failure classification, failover chain construction, route defaults, and completion-report attachment from the `src/...` paths shown at its top.
- `services/ultrathink/engine/prompt-store.ts` imports `SQL` from `bun`, `readFileSync`, `sessionRecordPath` and `SessionRecord` from `src/claude/state.ts`, and `journalDir` and `readMeta` from `src/host/grokbot.ts`.
- `services/ultrathink/engine/render.ts` imports `SessionRecord`, `Clarification`, graph helpers, `ThoughtNode`, sibling `graph-view.ts`, and `oneLine` from sibling `text.ts`.

## Review notes

- Check changes to `services/ultrathink/engine/breaker.ts` against generation checks, one-shot `release` closures, window trimming, and the three-part opening condition; a change that lets stale releases record can alter opening behaviour after recovery.
- Check `services/ultrathink/engine/headless.ts` for ordering among `sessionClaim`, `breakerRefusal`, `takeSlot`, the second `sessionClaim`, `jobs.set`, and `persist`: the shown code relies on synchronous claim-to-insert sections and on breaker refusal preceding job creation.
- Check `services/ultrathink/engine/headless.ts` billing paths for dispatched versus undispatched failures, because settlement differs among success, reported-usage failure, abort or `BreakerRefusal` before dispatch, and other failures.
- Check `services/ultrathink/engine/graph-view.ts` caps and id repair together: changes to `readAll`, `ids`, `byRaw`, `unstamped`, or stamp scanning affect both rendered nodes and the `promptAccounting` and `accountingLaundered` outcomes.
- Check `services/ultrathink/engine/plan.ts` environment filtering and `PlanCallHooks.beforeSend` handling, since `services/ultrathink/engine/headless.ts` treats an answer without admission as an upstream failure in `guarded`.
- Check `services/ultrathink/engine/journal.ts` and `services/ultrathink/engine/prompt-store.ts` for the boundary between journal visibility and prompt recording: journal status uses transitions, meta timestamps, and pending listings, while prompt recording separately reads meta and the session record file.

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
- `services/ultrathink/engine/render.ts`
