<!-- openwiki:v1 {"module":"src/track (1/2)","sourcesHash":"6405679a478099f0b229d8756df5006e579eb3774eef6f5c725042f20d0c2fa5","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["src/track/code-blocked-prd.ts","src/track/combined.ts","src/track/create.ts","src/track/event-mirror.ts","src/track/gateway.ts","src/track/git.ts","src/track/join-key.ts","src/track/observability.ts","src/track/pending.ts"]} -->
# src/track (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/track` creates and reconciles external tracker rows, gates pending uplift work, and records drift and observability events derived from those operations.

## Interface

`src/track/code-blocked-prd.ts` exports `ModelPrice`, `CodeBlockedPrdRequest`, `CodeBlockedPrd`, `selectCheapest`, `createCodeBlockedPrd`, and `getCodeBlockedPrd`; storage is an in-process `Map`.

`src/track/create.ts` exports `ToolCaller`, `CreateTrackingDeps`, `stepKey`, `footer`, `platformTimers`, `createTracking`, `NotionTrackerInstall`, `NotionInstallDeps`, and `installNotionTracker`. Internally it also drives adoption, retry, breaker, and read-back helpers that are not exported.

`src/track/gateway.ts` exports `Tracker`, `substrateCaller`, `createGatewayTracker`, `shellArg`, `trackCommand`, `CloseSubIssueInput`, `CloseSubIssueDeps`, `SubIssueCloseoutPlan`, `planSubIssueCloseout`, `CloseSubIssueResult`, `closeSubIssue`, `SubIssueCloseoutLedgerEvent`, `SubIssueCloseoutOutcome`, `CloseSubIssueProductionDeps`, `runSubIssueCloseout`, and `createSubIssueCloser`. Its tracker calls `createTracking` from `src/track/create.ts`.

`src/track/combined.ts` exports `StateDriftEntry`, `CombinedDriftReport`, `stateDriftFromComparison`, and `combinedDriftReport`. `src/track/event-mirror.ts` exports `DriftEvent`, `StormItem`, `DriftEventLog`, `driftEventsFromReport`, `publishDriftEvents`, `stormRule`, `mirrorCloseoutDrift`, `readMirrorForReconciler`, `renderDriftMirror`, `parseDriftMirror`, and `verifyDriftMirror`.

`src/track/git.ts` exports `parseRepoSlug`, `GitRun`, `createGitRun`, `resolveRepoSlug`, and `resolveBranch`. `src/track/join-key.ts` exports `JoinKey`, `joinKeyFooter`, `parseJoinKey`, `hasJoinKey`, and `isJoinKeyStamped`, and `footer` in `src/track/create.ts` delegates to it.

`src/track/observability.ts` exports the event types and `OBSERVABILITY_EVENT_TYPES`, `ObservabilityEvent`, `ObservabilitySink`, `CreateObservabilityEventInput`, `waitDurationMs`, `createObservabilityEvent`, `emitObservabilityEvent`, `ObservabilityRecorder`, `createEventRecorder`, `formatObservabilityEvent`, `eventTypeForTransition`, and `A11Y_CONTRACT`.

`src/track/pending.ts` exports `PendingState`, `PendingInvocation`, `UPLIFT_TIMEOUT_MS`, `INJECTION_RETRY_BUDGET`, `PENDING_ARIA_LIVE`, `PENDING_GATE_HELD_REASON`, `validateTodoSnapshot`, `injectionBackoffMs`, `pendingStatusText`, `FailureSurface`, `getFailureSurface`, `ForceStopSeam`, `SyncValidatedResult`, `ForceStopResult`, `PendingStore`, `defaultPendingStore`, `SyncValidatedInput`, `syncValidatedTodos`, and `forceStopFinishOff`.

## Contracts

`createCodeBlockedPrd` returns `count: 0` with `PRD_NO_SELECTED_MODEL` for an empty selected model, bare `count: 0` when `treeOfThoughtFinished !== true`, and `PRD_NO_PRICE` when `selectCheapest` finds no callable model with a finite price; `selectCheapest` allows price `0` and breaks ties by Unicode code-point order. If `redactSecrets(text) !== text` for either the supplied `fullBody` or generated text, it returns `PRD_SECRET_SCAN_MATCH` and stores nothing. Successful results always carry `secretScanMatches: 0`, `heading: "Code Blocked PRD"`, counts derived from the stored text, and a shallow copy is returned while the map stores the original object.

`createTracking` returns `TrackingRefs` with `status` computed as `complete`, `partial`, or `failed`; an empty `plan.graphId` records an error and creates no rows. Calls go through `withRetry` with three attempts, provider breakers open on provider-wide permanent failures, and uncertain creates use read-back before any repeat, with `ReadBackFailedError` preventing repetition when read-back fails. Stale recorded rows whose titles differ from current planned titles are removed from refs before creation, and their dependent step rows are removed with them.

`createGatewayTracker` returns `undefined` when neither Linear nor Notion nor substrate is configured, when the caller signal is already aborted, when credential lookup is stopped by budget or abort, when remaining budget is exhausted, or when no provider has a header and no substrate caller exists. A non-UUID Notion data source disables Notion. `closeSubIssue` throws on blocked plans or failed writes and performs the Linear write before the Notion write; `runSubIssueCloseout` converts those paths into `already-closed`, `unavailable`, `blocked`, `held`, or `closed` outcomes and records drift-blocked closeouts without applying proposed repairs.

`PendingStore` throws on stale `invocationId`/`epoch`, illegal transitions, invalid TODO snapshots, non-retryable retries, and non-dismissible dismissals. `syncValidatedTodos` and `forceStopFinishOff` return `{ ok: false, ... }` instead of throwing for their checked failure paths. `createObservabilityEvent` throws on an event type outside `OBSERVABILITY_EVENT_TYPES`, and `waitDurationMs` clamps negative waits to `0`.

`parseDriftMirror` returns `undefined` for a missing stamp, checksum mismatch, malformed JSON, or malformed event fields; `verifyDriftMirror` requires exact length, order, and field equality with `driftEventsFromReport`.

## Connections

`src/track/code-blocked-prd.ts` depends only on `redactSecrets` from `../redact.ts`. `src/track/combined.ts` depends on the `DriftReport` type from `src/track/reconciler.ts`, whose contents are not shown here. `src/track/event-mirror.ts` depends on `CombinedDriftReport` and `node:crypto`.

`src/track/create.ts` depends on `../think/types.ts`, `../host/progress.ts`, `../resilience/limits.ts`, `../resilience/retry.ts`, `../resilience/sleep.ts`, `../shared.ts`, `src/track/types.ts`, `../workflow/correlation.ts`, `src/track/join-key.ts`, and `../teach/digest.ts`; several of those files are not shown here.

`src/track/gateway.ts` depends on `node:path`, `node:url`, `../redact.ts`, `../config.ts`, `../mcp/client.ts`, `../mcp/oauth.ts`, `../mcp/store.ts`, `../host/progress.ts`, `../think/types.ts`, `../resilience/sleep.ts`, `../shared.ts`, `src/track/create.ts`, `src/track/types.ts`, `../mcp/notion-db.ts`, `../workflow/correlation.ts`, `../workflow/protected-paths.ts`, and `src/track/reconciler.ts`.

`src/track/git.ts` uses `Bun.spawnSync` in its default spawn. `src/track/pending.ts` depends on `node:crypto`, `../claude/state.ts`, `../recall/engine.ts`, and `src/track/observability.ts`. `src/track/observability.ts` has no imports in the shown source.

## Review notes

Check any change to `nodeKey`, `stepKey`, `joinKeyFooter`, or footer parsing for cross-graph or cross-step collisions and for adoption mismatches, because stale-row removal and read-back matching depend on those keys and on title normalization in `src/track/create.ts`.

Check changes to secret handling in `src/track/code-blocked-prd.ts` and credential-error formatting in `src/track/gateway.ts` against the stored and returned objects, not only against error strings.

Check budget, abort, breaker, and retry changes together: `withSignal`, `classifyTrackerFailure`, `classifyCreate`, `failedBeforeCreation`, and the final `budget exhausted` error jointly determine whether a create may repeat.

Check `ALLOWED_TRANSITIONS`, `checkTimeout`, `applyTimeout`, `retry`, and `syncValidatedTodos` together for ordering, because `Injected -> TODOsSynced -> ForceStoppedOrFinishedOff -> HandedOff` is enforced across multiple functions.

Check drift changes for determinism: `stateDriftFromComparison`, `combinedDriftReport`, and `stormRule` sort their outputs, while `driftEventsFromReport` preserves report order before assigning `seq`.

<!-- openwiki:generated -->

## Used by

- `hooks/pr-sync.ts`
- `hooks/uplift.ts`
- `scripts/reconcile-filing.ts`
- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/oracle.ts`
- `services/ultrathink/engine/graph-view.ts`
- `services/ultrathink/plane/tools.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot-track.ts`
- `src/host/grokbot.ts`
- `src/host/omp.ts`
- `src/host/plan.ts`
- `src/host/uplift-delivery.ts`
- `src/host/view.ts`
- `src/kb/local-knowledge.ts`
- `src/mcp/cli.ts`
- `src/mcp/client.ts`

## Files

- `src/track/code-blocked-prd.ts`
- `src/track/combined.ts`
- `src/track/create.ts`
- `src/track/event-mirror.ts`
- `src/track/gateway.ts`
- `src/track/git.ts`
- `src/track/join-key.ts`
- `src/track/observability.ts`
- `src/track/pending.ts`
