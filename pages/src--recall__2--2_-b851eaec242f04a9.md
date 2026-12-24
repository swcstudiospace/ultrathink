<!-- openwiki:v1 {"module":"src/recall (2/2)","sourcesHash":"3edd1501e01cd0b9389d07baee65ed0569e7bf7a239ec756daf1073973cf2a4e","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/recall/solana-integrity.ts","src/recall/turn-panels.ts"]} -->
# src/recall (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase builds and reconciles integer-scaled recall metric batches with devnet-pinned receipts, and maps per-prompt planner lookups into information panels.

## Interface

In `src/recall/solana-integrity.ts`: constants `SOLANA_NETWORK` (`"devnet"`), `DEVNET_RPC_URL` (`[link removed]`), `RECEIPT_KIND`, `BATCH_KIND`, `METRIC_UNITS`, `METRIC_SCALE`, and `EMPTY_ROOT` (64 zero hex digits). Types `MetricUnit`, `ScaledMetric`, `MetricBatch`, `MetricBatchInput`, `ReceiptProof`, `ReceiptProofInput`, `ReconcileVerdict`, `ReconcileResult`, `ReconcileOptions`, `DrillStep`, `DrillResult`, `DrillInput`. Functions: `isPinnedEndpoint(url)`, `endpointPin(url)`, `scaleMetric(name, value)`, `scaleRecallMetrics(metrics)`, `merkleRootOf(leaves)`, `metricLeaf(batch, entry)`, `canonicalBatchOf(identity, entries)`, `buildMetricBatch(input)`, `buildReceiptProof(batch, receipt)`, `parseReceiptProof(value)`, `reconcileBatch(batch, receipt, options)`, `replayDrill(drill)`, `reconcileCitation(result)`. Internal calls shown: `buildMetricBatch` calls `scaleRecallMetrics`, `canonicalBatchOf`, `merkleRootOf`, `metricLeaf`; `buildReceiptProof` calls `isPinnedEndpoint`; `reconcileBatch` calls `parseReceiptProof`; `replayDrill` calls `buildMetricBatch` and `reconcileBatch`. No external callers are shown.

In `src/recall/turn-panels.ts`: type `TurnPanels` and functions `buildTurnPanels(lookups, settings, invocation?)` and `withoutRows(lookup)`. `buildTurnPanels` calls the per-source converters listed under Connections.

## Contracts

`isPinnedEndpoint` returns `false` for non-strings; otherwise it trims, removes one trailing `/`, and compares exactly to `DEVNET_RPC_URL`. `endpointPin` wraps that as `{ok:true}` or `{ok:false, reason}`.

`scaleMetric` dispatches only on `"recall_at_k"`/`"mrr"` (ratio) and `"p50"`/`"p95"` (latency), otherwise throwing `RangeError`. Non-number or non-finite values throw `TypeError`; ratios outside `0..1` and negative latencies throw `RangeError`; scaling is `Math.round(value * 10_000)` for basis points and `Math.round(value * 1_000)` for microseconds, with a `RangeError` if the result is not a safe integer. `scaleRecallMetrics` always produces those four entries, sorted by name.

`merkleRootOf` returns `EMPTY_ROOT` for an empty list. It hashes leaves as SHA-256 with a `0x00` prefix and nodes with a `0x01` prefix over the two child hashes; an unpaired node is promoted unchanged. `metricLeaf` joins `BATCH_KIND`, `graphId`, `policyVersion`, `String(seq)`, name, `String(scaled)`, and unit with `|`. `canonicalBatchOf` is `JSON.stringify` of kind, identity, and entry name/scaled/unit objects.

`buildMetricBatch` trims `graphId` and throws `Error` if empty, `TypeError` unless `policyVersion` matches `/^[0-9a-f]{64}$/`, and `RangeError` unless `seq` is a safe integer `>= 0`. It returns the trimmed `graphId`, but `canonical`, `root`, and leaf strings are computed from the untrimmed `input`.

`buildReceiptProof` checks the endpoint first and throws `RangeError` if unpinned, `TypeError` unless `txRef` is 64 lowercase hex or 87–88 base58 characters, `RangeError` unless `slot` is a safe integer `>= 0`, and `TypeError` unless `Date.parse(readAt)` succeeds. It writes `SOLANA_NETWORK` and `DEVNET_RPC_URL` (not the caller's endpoint string), copies batch identity/root/leaf count, spreads `METRIC_UNITS`, and defaults `anchorState` to `"anchored"`.

`parseReceiptProof` returns `{ok:false}` with `network_mismatch` for a non-`devnet` network or unpinned endpoint, `unit_mismatch` for units differing from `METRIC_UNITS`, and `encoding_error` for non-records or any malformed field (`kind`, non-blank `graphId`, hex `policyVersion`, numeric safe-integer `seq`/`leafCount`/`slot`, hex `root`, valid `txRef`, `anchorState` in `anchored|pending|not-yet|unreachable`, parseable `readAt`). It performs no coercion and returns the constant network/endpoint/units with the receipt's other fields as given.

`reconcileBatch` never throws for the receipt inputs shown; `null`/`undefined` yields `not-yet`, `blocks:false`. Parse failures return their verdict with `blocks:true`. A successfully parsed receipt with `anchorState` `pending`, `not-yet`, or `unreachable` returns `pending`, `blocks:false` before any identity, unit, sequence, leaf-count, or root comparison. Then graph/policy mismatch and `seq` mismatch (batch `seq`, or `seq <​= options.lastSeq`) yield `replay`, `blocks:true`; `leafCount` or `root` mismatch yields `root_mismatch`, `blocks:true`; otherwise `ok`, `blocks:false`. `replayDrill` rebuilds each batch by index against `receipts[i]`, threads `lastSeq` only after an `ok` step, sets `ok` only if every step is `ok`, and sets `footprint` to all step `seq` values regardless of verdict. `reconcileCitation` formats `"<​verdict> seq <​seq> root <​root>[ [blocking]]​: <​detail>"`.

`buildTurnPanels` returns `undefined` when `settings.panels.informationPanels` is falsy, adds one panel per present lookup, passes `settings.recall.relevanceFloor.lessons` to both lessons and moments, converts a knowledge invocation to `{trigger: producerPanelTrigger(...), startedAt}` while passing `invocation` directly to the other converters, and returns `undefined` if no panels were added. `withoutRows` returns a shallow copy omitting `rows`.

## Connections

`src/recall/solana-integrity.ts` depends on `createHash` from `node:crypto`, `isRecord` from `../shared.ts`, the type `EvidenceAnchorState` from `../gateway/evidence.ts`, and the type `RecallMetrics` from `./ledger-adapters.ts`.

`src/recall/turn-panels.ts` depends on types `KnowledgeLookup` from `../kb/local-knowledge.ts`, `LessonsLookup`/`SkillsLookup` from `../teach/types.ts`, `RecallSettings` from `./config.ts`, and from `./adapters.ts` and `./panel-model.ts` the converters `lessonsLookupToPanel`, `momentsLookupToPanel`, `skillsLookupToPanel`, `substrateBriefToPanel`, `knowledgeLookupToPanel`, `producerPanelTrigger` plus types `ProducerInvocation`, `SubstrateBriefInput`, `PanelEnvelope`.

## Review notes

Check the `graphId` trim inconsistency in `buildMetricBatch`: returned identity is trimmed while `canonical`, leaves, and `root` use the raw input, so whitespace-padded IDs produce a batch whose fields do not re-derive its root. Check ordering changes in `reconcileBatch`, especially the `pending`/`unreachable` short-circuit before identity and root checks, and any change to which verdicts set `blocks`. Check `parseReceiptProof` field-by-field when adding or renaming receipt fields, including case-sensitive hex/base58 patterns and numeric-type requirements. Check `replayDrill` indexing, `lastSeq` advancing only on `ok`, and `footprint` including non-`ok` steps. In `src/recall/turn-panels.ts`, check that `moments` intentionally reuses `LessonsLookup` and the lessons relevance floor, and that adding a lookup updates both `TurnPanels` and the empty-panels `undefined` return.

<!-- openwiki:generated -->

## Used by

- `src/claude/hook.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/gateway/substrate.ts`
- `src/hitl/writeback.ts`
- `src/host/omp-render.ts`
- `src/host/omp.ts`
- `src/host/view.ts`
- `src/substrate/brief.ts`
- `src/teach/recall.ts`
- `src/teach/skills.ts`
- `src/track/pending.ts`
- `src/track/sync-todos.ts`

## Files

- `src/recall/solana-integrity.ts`
- `src/recall/turn-panels.ts`
