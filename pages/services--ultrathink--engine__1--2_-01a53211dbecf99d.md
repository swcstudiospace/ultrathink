<!-- openwiki:v1 {"module":"services/ultrathink/engine (1/2)","sourcesHash":"d27e2aab6bc50c296a84a0c13dc5acb443a458c98b11dd730a2935a067290f6e","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["services/ultrathink/engine/breaker.ts","services/ultrathink/engine/graph-view.ts","services/ultrathink/engine/headless.ts","services/ultrathink/engine/journal.ts","services/ultrathink/engine/plan-view.ts","services/ultrathink/engine/plan.ts","services/ultrathink/engine/render.ts","services/ultrathink/engine/retention.ts"]} -->
# services/ultrathink/engine (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the server-side ultrathink planning engine, covering upstream circuit-breaking, background plan execution, client journals, plan rendering, and state-directory retention.

## Interface

- `services/ultrathink/engine/breaker.ts` exports `createCircuitBreaker`, the `CircuitBreaker` interface (`state`, `tryAcquire`, `peek`, `snapshot`), `BreakerState`, `CircuitBreakerOptions`, `ReleaseOutcome`, `Acquire`, and `HALF_OPEN_RETRY_MS` (1000).
- `services/ultrathink/engine/headless.ts` exports `createHeadlessPlanner` and the `HeadlessPlanner` interface (`start`, `result`, `status`, optional `cancel`/`beginDrain`, `shutdown`, `upstream`, `backendReady`), plus `JobStatus`, `JobUsage`, `ResultView`, `StartView`, `StartResult`, `JobOutcome`, `HeadlessOptions`, `PlannerCall`, and `UNPERSISTED_JOBS_MAX`.
- `services/ultrathink/engine/plan.ts` exports `createPlanBackend`, `PlanBackend` (`label`, `ready`, `complete`), `PlanCompleterError`, `PlanErrorCode`, `PlanUsage`, `PlanCallHooks`, and `PlanBackendOptions`.
- `services/ultrathink/engine/journal.ts` exports `startPlan`, `listPendingRequests`, `showRequest`, `answerRequest`, `sessionStatus`, `isSessionId`, `cleanText`, `isolatedConfigEnv`, `fail`, and the `JournalResult<​T>`, `JournalErrorCode`, `JournalOptions`, `PendingView`, `PlanView`, `SessionView`, and `RequestView` types.
- `services/ultrathink/engine/plan-view.ts` exports `serverPlanView`, `clientPlanView`, and `ServerJobSnapshot`; both return `JournalResult<​ResultView>`.
- `services/ultrathink/engine/graph-view.ts` exports `buildGraphView`, `renderMermaid`, `renderTree`, `renderGraphBlock`, `fenced`, `GraphView`, and `GraphViewNode`. Within the given sources, `services/ultrathink/engine/plan-view.ts` and `services/ultrathink/engine/render.ts` call `buildGraphView`; `renderGraphBlock` composes `renderTree` and `renderMermaid`.
- `services/ultrathink/engine/render.ts` exports `renderChatPlan`, `DEFAULT_MAX_CHARS` (`brief: 40000`, `full: 80000`), `ChatQuestion`, `RenderOptions`, and `RenderedPlan`.
- `services/ultrathink/engine/retention.ts` exports `sweepStateDir`, `createSweeper`, `nextNamesBatch`, `SweepOptions`, `SweepResult`, `SweeperOptions`, and `Sweeper`.

## Contracts

- In `services/ultrathink/engine/breaker.ts`, `createCircuitBreaker` throws `RangeError` for non-positive-safe-integer `failureThreshold`, `windowMs`, `openMs`, `halfOpenMaxCalls`, or `minCalls`, a `failureRate` outside `0..1`, or non-function `now`/`onTransition`. Defaults are `halfOpenMaxCalls` 1, `minCalls` `min(10, failureThreshold)`, `failureRate` 0.5, and `now` `Date.now`. While closed, a recorded failure opens the breaker only when window failures reach `failureThreshold`, window calls reach `minCalls`, and the failure share reaches `failureRate`; `ignored` outcomes are not recorded. `tryAcquire` is the only place an elapsed `open` breaker moves to `half_open`; `peek`, `state`, and `snapshot` do not transition it. Refusals return `{ ok: false, state: "open", retryAfterMs }`, clamped to at least 1 and at most `openMs` while open, or `HALF_OPEN_RETRY_MS` when half-open probe slots are full. Each `release` acts at most once, and releases whose stored generation no longer matches the current generation are dropped. A throwing `onTransition` hook is caught inside `transition`.
- In `services/ultrathink/engine/graph-view.ts`, `buildGraphView` returns `null` when `record.graph` is missing, `graph.nodes` is not an array, no object nodes remain, or `isFallbackGraph` matches. It reads at most 256 nodes and renders at most 24. Ids are flattened, capped at 40 chars, and made unique, with duplicates, empties, and truncation collisions replaced by generated `n<​i>` ids; dependencies resolving to unknown, self, or repeated ids are dropped, and after `topoSort` any dependency not positioned earlier is filtered out. Per-field caps are 120 (title), 1000 (question), 600 per step with at most 12 steps, 2000 (conclusion), and 300 (goal); any cap sets `truncated`. `built` nodes never assign `totEvidence`. `branchBudgetExceeded` is set when claimed branch counts from the read nodes, `shape.branchBudget.used`, or a `branch_budget_exceeded` shape flag exceed 48. `promptAccounting` is set only from the stamped or derived line labelled `(derived)`; `accountingLaundered` is set when stamps are present but no stamped line survives, or when raw ids were dropped during dedupe.
- In `services/ultrathink/engine/plan.ts`, `complete` acquires a FIFO semaphore (limit `max(1, floor(concurrency))`), throwing `PlanCompleterError` with code `aborted` if the signal is already aborted or aborts while queued. Other failures are converted by `toPlanError` to a `PlanCompleterError` whose message is `plan <​code>`, with the original error on `cause`; `codeFor` maps `auth` to `auth`, `plan-limit`/`billing`/`rate-limit` to `rate_limited`, `timeout` to `timeout`, `aborted` to `aborted`, and everything else to `upstream`. The child environment is rebuilt from the allowlist in `CHILD_ENV_ALLOWLIST` only. `ready()` returns `{ ok: false }` when `which("claude")` finds nothing.
- In `services/ultrathink/engine/headless.ts`, `start` rejects with `invalid_session_id`, `invalid_input`, `disabled`, `not_ready`, or `engine_error` codes before creating a job, re-checks breaker, drain, and caller-abort state after the slot wait, and answers an existing visible claim with the same prompt hash by joining it, a different hash with `session_conflict`, and an invisible claim with `not_found`. A breaker refusal settles its ledger reservation to 0; a call that reported partial usage is billed on that usage; other failures abandon the reservation. `finalize` runs once per job, releases the plan slot, and keeps unpersisted settled jobs in memory bounded by `UNPERSISTED_JOBS_MAX` (50) and `EVICTED_JOBS_MAX` (1000).
- In `services/ultrathink/engine/journal.ts`, session ids must match the UUID regex in `SESSION_ID_PATTERN`; prompts and answers are passed through `cleanText`, which drops C0 controls except tab and newline and trims. `answerRequest` only calls `storeAnswer` for a key present in the current `listPending` result. Filesystem and parse failures inside `guard` become `engine_error` with no detail.
- In `services/ultrathink/engine/render.ts`, `renderChatPlan` keeps required units (header, request, specification, questions) ahead of optional Graph of Thought waves and the diagram, shortens the specification to 55% of `maxChars` first, and finally slices the composed text to `maxChars`, setting `truncated: true` whenever anything is dropped.
- In `services/ultrathink/engine/retention.ts`, `sweepStateDir` throws `TypeError` for a blank `stateDir` and `RangeError` for negative or non-finite `retentionDays` or `maxEntries <​ 1`; `retentionDays: 0` returns `disabled: true` without reading anything. Entries are examined with `lstatSync`, only session-id names are considered, files over 1048576 bytes or not parsing to a JSON object are skipped, jobs with status `running` are always kept, and unfinished journals are kept until the 4x stuck cutoff. Read and removal failures increment `errors` and the walk continues.

## Connections

- `services/ultrathink/engine/headless.ts` depends on `services/ultrathink/engine/breaker.ts` for the breaker type, `services/ultrathink/engine/journal.ts` for `isSessionId`, `cleanText`, `isolatedConfigEnv`, and `fail`, `services/ultrathink/engine/plan-view.ts` for result views, and `services/ultrathink/engine/plan.ts` for the backend; outside the module it uses the store, cost ledger, fair-share admission, request context, logger, span sink, and atomic writer passed in through `HeadlessOptions`.
- `services/ultrathink/engine/graph-view.ts` reads `SessionRecord` and calls `hasPairHalfTexts`, `hasSplitPairTexts`, `isFallbackGraph`, `sanitizeInstalledGraph`, `sanitizeInstalledText`, `topoSort`, and `workflowWaves`, plus `sanitizeNodePair`, `selectorCandidateText`, `splitRationaleSteps`, `promptAccounting`, and `allocateBranches` from the imported think/track modules.
- `services/ultrathink/engine/journal.ts` and `services/ultrathink/engine/plan-view.ts` read journal meta and session records from the state directory through the imported grokbot and state helpers; `services/ultrathink/engine/render.ts` consumes the same `SessionRecord` and the graph view builders.
- `services/ultrathink/engine/retention.ts` operates directly on the `jobs`, `sessions`, and `journal` children of `stateDir` with `node:fs` and uses `isSessionId` from `services/ultrathink/engine/journal.ts` to bound which names it will touch.
- `services/ultrathink/engine/plan.ts` builds Claude and Grok completers and, when `fallback` is `"grok"`, a failover chain over exactly those two candidates, reading the Grok model from the imported route defaults.

## Review notes

- In `services/ultrathink/engine/breaker.ts`, check any change to `trim`, `recordClosedCall`, or the generation checks: window expiry, the three-part open condition, and stale-release rejection all interact, and `peek` must stay free of transitions and probe consumption.
- In `services/ultrathink/engine/graph-view.ts`, check the budget constants (256 read, 24 kept, 262144 per field, 4 MiB capped-field budget, 1 MiB joint budget) and the stamped/derived accounting paths together; `accountingLaundered` and `branchBudgetExceeded` depend on which node set (`readAll` versus deduped `read`) each computation scans.
- In `services/ultrathink/engine/headless.ts`, check every exit from `meteredCompleter` for exactly one of settle, bill, or abandon, and every `start` path after `takeSlot` for exactly one `slotRelease`; also check claim visibility in `sessionClaim`/`mayAct` before changing admission handling.
- In `services/ultrathink/engine/plan.ts`, check that new environment variables are added to `CHILD_ENV_ALLOWLIST` deliberately and that per-call hooks still travel through the `AsyncLocalStorage` store rather than shared state.
- In `services/ultrathink/engine/retention.ts`, check that path handling stays `lstat`-based, that the dev/ino recheck before `rmSync` on journals is preserved, and that the module-level `scans` map still closes and replaces handles when a directory is swapped.
- In `services/ultrathink/engine/render.ts` and `services/ultrathink/engine/graph-view.ts`, check that model-supplied strings still pass through `flat`, `block`, `labelText`, or the installed-text sanitizers before reaching chat text, Mermaid labels, or the wave tree.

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
