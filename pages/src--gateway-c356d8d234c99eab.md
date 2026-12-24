<!-- openwiki:v1 {"module":"src/gateway","sourcesHash":"2d79473d65442d636b9fd74329ef4a1b96ff1a5c7c0bb9a5362bde213639a1de","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/gateway/client.ts","src/gateway/evidence.ts","src/gateway/hindsight.ts","src/gateway/loop-recall.ts","src/gateway/prior-graphs.ts","src/gateway/ragflow.ts","src/gateway/reconcile-resume.ts","src/gateway/settings.ts","src/gateway/substrate.ts","src/gateway/trace.ts","src/gateway/types.ts"]} -->
# src/gateway

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the opt-in desk-gateway backend, translating local service calls into single JSON-RPC `tools/call` requests and normalising the replies into typed local results.

## Interface

- `src/gateway/types.ts` exports `ServiceBackend`, `GatewayConfig`, `DEFAULT_GATEWAY_CONFIG`, `GatewayTokenSource`, `GatewayFailure`, `GatewayCallResult`, `SEAT_PATTERN`, `GRAPH_ID_PATTERN`, and the `DESK_GATEWAY_*`, `ULTRATHINK_*_BACKEND`, `ULTRATHINK_GATEWAY`, and `GATEWAY_STORE_PROVIDER` constants.
- `src/gateway/settings.ts` exports `ResolvedGateway`, `GatewayResolution`, `serviceBackend`, `resolveGatewayToken`, `resolveGateway`, and `gatewayStatus`; `resolveGateway` is called internally by the gateway gates in `src/gateway/loop-recall.ts` and `src/gateway/trace.ts`.
- `src/gateway/client.ts` exports `GatewayClientOptions`, `createGatewayClient` (returning `call(name, args)`), and `gatewayErrorKind`; `call` is wrapped by every other gateway client in this module, and `gatewayErrorKind` maps failures for `src/gateway/hindsight.ts` and `src/gateway/ragflow.ts`.
- `src/gateway/evidence.ts` exports `EvidenceAnchorState`, `EvidenceVerdict`, `EvidenceStatus`, `EvidenceStatusInput`, and `evidenceStatus`, which calls the `desk_evidence_status` tool.
- `src/gateway/hindsight.ts` exports `createGatewayHindsightClient`, returning a `HindsightClient` backed by `desk_memory_recall` and `desk_memory_retain`; `src/gateway/ragflow.ts` exports `createGatewayRagflowClient`, returning a `RagflowClient` backed by `desk_docs_search`.
- `src/gateway/substrate.ts` exports `GatewayBriefInput`, `GatewayEmitInput`, `GatewayBriefResult`, `gatewayBrief` (`desk_brief`), and `gatewayEmit` (`desk_event_emit`).
- `src/gateway/loop-recall.ts` exports `PriorGraphRecord`, `HealthProjection`, `LoopRecallOutcome`, `GraphHealthOutcome`, `LoopRecallInput`, `GraphHealthInput`, `gatewayLoopRecall`, `gatewayGraphHealth`, `fetchLoopRecall`, and `fetchGraphHealth`; the `fetch*` forms resolve the gateway from a `SubstrateGatewayBinding` before delegating.
- `src/gateway/prior-graphs.ts` exports `PriorGraphSummary`, `PriorGraphBudget`, `summarizePriorGraphs`, and `citeInContext`, consuming `PriorGraphRecord` values; `src/gateway/reconcile-resume.ts` exports `LocalSeq`, `ReconcileResult`, `reconcileResume`, and `formatReconciliationLine`, consuming `HealthProjection`.
- `src/gateway/trace.ts` exports `TraceEntryView`, `TraceLayerStatus`, `TraceDrift`, `NodeTraceView`, `NodeTraceOutcome`, `NodeTraceInput`, `gatewayNodeTrace`, `fetchNodeTrace`, `LocalTraceState`, `TraceVerdict`, `TraceReconcileResult`, `reconcileByTrace`, `formatTraceReconciliationLine`, `driftClarification`, and `raiseDriftOnBus`.

## Contracts

- `src/gateway/client.ts` POSTs `{jsonrpc: "2.0", id: 1, method: "tools/call"}` to `<​url>/mcp/<​seat>` with an `Authorization: [redacted] header; it accepts a JSON body or the last non-`[DONE]` SSE `data:` record, prefers `result.structuredContent`, else parses the first text content item as JSON (falling back to `{text: raw}`, then `{}`, then the bare result when it has no `content`).
- Failures are classified by structure: a top-level `error` whose message contains `unknown_tool`, or a payload `error === "unknown_tool"`, yields `unready`; `not_configured` (by `error` or `state`), any other payload `error`, `isError === true`, a non-2xx status, and an unparseable body yield `degraded`; transport outcomes yield `timeout` or `network`. `gatewayErrorKind` maps these kinds to `timeout`/`network`/`not-found`/`server` from the kind alone. Reasons are whitespace-collapsed, passed through `redactSecrets` with the seat token, and capped at 200 characters with a `...` marker, except the timeout reason, which is formatted without capping.
- `src/gateway/settings.ts` requires a URL passing `checkServiceUrl` and a token, returning `no-url`, `bad-url`, or `no-token` otherwise; seats must match `SEAT_PATTERN`, an invalid `DESK_GATEWAY_SEAT` override falls back to the configured seat, and a timeout env value is used only when an integer in 1..120000. `ULTRATHINK_GATEWAY=0` forces `direct` in `serviceBackend`.
- `src/gateway/evidence.ts`, `src/gateway/loop-recall.ts`, `src/gateway/substrate.ts`, and `src/gateway/trace.ts` return typed sentinel results (`unreachable`, `absent`, `{ok: false}`, or `false`) on an aborted signal, a `GRAPH_ID_PATTERN` mismatch, a failed call, or (in the `fetch*` wrappers) any caught exception; `gatewayEmit` also rejects kinds not matching its pattern and requires `value.ok === true`.
- Parsers accept snake_case and camelCase aliases, trim and length-cap strings (200–256 chars), floor positive finite numbers to counts, and drop non-record rows; `src/gateway/evidence.ts` reports `pending` when a root exists without an explicit state and `not-yet` when none does, and carries a boolean verdict through with `readAt` as the fallback timestamp.
- `src/gateway/loop-recall.ts` and `src/gateway/trace.ts` discard an otherwise successful result as `deferred` when `budgetCheck` over the measured elapsed time fails (default budget 5000 ms).
- `src/gateway/hindsight.ts` rejects retain content under 8 characters and recall queries under 2, truncates content to 8000 and queries to 500 characters, caps tags at 10 of 40 characters, maps `maxTokens` to a limit of `maxTokens/400` clamped to 1..20, filters recall hits locally by tag match, and returns `bad-request` without calling the gateway for `getDocument`, `deleteDocument`, `setDocumentTags`, and `deleteBank`; `ensureBank` returns a fixed local result without a call. `src/gateway/ragflow.ts` applies the same query minimum and truncation, clamps `topK` to 1..20, drops chunks at or below the similarity threshold only when similarity is present, and `listDatasets` returns one fixed placeholder without a call.
- `src/gateway/reconcile-resume.ts` and `reconcileByTrace` in `src/gateway/trace.ts` are pure: drift is `remote.drift || seq mismatch`, or (for trace) any mismatch of the latest `ultrathink`/`envelope` entry's seq or `toState` against the local record; both set `htilRepeat` when the caller-supplied `driftCount >= 2` and increment the count only on drift, and neither writes the local record.

## Connections

- Transport and parsing: `requestJson` from `src/net/http.ts`, `createSseParser` from `src/mcp/sse.ts`, `redactSecrets` from `src/redact.ts`, `isRecord` and `collapseWhitespace` from `src/shared.ts`.
- Configuration: `readStore` and `storePath` from `src/mcp/store.ts`, `checkServiceUrl` from `src/net/safe-url.ts`.
- Domain types and helpers: `src/hindsight/types.ts`, `src/ragflow/types.ts`, `SubstrateGatewayBinding` from `src/substrate/brief.ts`, `budgetCheck` from `src/pstack/startup.ts`, `parseEmbedPlane` from `src/recall/plane.ts`, and `askOnBus` with hitl types from `src/hitl/bus.ts` and `src/hitl/types.ts` (used only by `raiseDriftOnBus`).

## Review notes

- Check any new failure path still classifies by `kind`, keeps `gatewayErrorKind` exhaustive, and passes reasons through `redactSecrets` and the 200-char cap before they reach `HindsightError`/`RagflowError` messages or bank-error strings.
- Check alias additions in the defensive parsers against both casings and that new fields do not convert absent data into `anchored`, a verdict, or a health projection: `parseHealth` requires a finite non-negative `seq`, and trace agreement requires both seq and state equality on an `envelope` entry.
- Check budget changes: the fetch completes before `overBudget` runs, so `deferred` discards a received result; confirm the phase entries passed to `budgetCheck` still reflect real timing.
- Check limits that silently alter data: retain/recall truncation, the tag filter applied after recall, Ragflow threshold filtering dropping chunks with no similarity, `summarizePriorGraphs` folding at most 200 records by default, and `sourceFor` synthesising an `example.com` URL when no valid source or receipt path is present.
- Check the no-call shortcuts (`ensureBank`, `listDatasets`, the `bad-request` document methods, invalid graph/kind early returns) still match what callers of the `HindsightClient` and `RagflowClient` interfaces expect, and that `gatewayStatus` output still contains only origin, seat, and token source.

<!-- openwiki:generated -->

## Used by

- `hooks/pr-sync.ts`
- `src/claude/hook.ts`
- `src/completion-report.ts`
- `src/config.ts`
- `src/config/services.ts`
- `src/doctor/env-check.ts`
- `src/hindsight/cli.ts`
- `src/hindsight/settings.ts`
- `src/hitl/bus.ts`
- `src/hitl/writeback.ts`
- `src/pstack/envelope.ts`
- `src/ragflow/cli.ts`
- `src/ragflow/ground.ts`
- `src/ragflow/settings.ts`
- `src/recall/ledger-adapters.ts`
- `src/recall/ledger-anchor.ts`
- `src/recall/solana-integrity.ts`
- `src/stack/hindsight.ts`
- `src/stack/substrate.ts`
- `src/stack/summary.ts`

## Files

- `src/gateway/client.ts`
- `src/gateway/evidence.ts`
- `src/gateway/hindsight.ts`
- `src/gateway/loop-recall.ts`
- `src/gateway/prior-graphs.ts`
- `src/gateway/ragflow.ts`
- `src/gateway/reconcile-resume.ts`
- `src/gateway/settings.ts`
- `src/gateway/substrate.ts`
- `src/gateway/trace.ts`
- `src/gateway/types.ts`
