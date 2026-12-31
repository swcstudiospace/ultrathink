<!-- openwiki:v1 {"module":"src/think (1/3)","sourcesHash":"ab345ed504c1381709cff8e79be8f593221e0f2351a11e78287619e43db493cd","sourceSha":"a701a36dc242aabdc0cba1cc66c63d0cd358ec4b","sources":["src/think/causal.ts","src/think/compile.ts","src/think/double-uplift.ts","src/think/edge-review.ts","src/think/edge-types.ts","src/think/edge.ts","src/think/graph-expand.ts"]} -->
# src/think (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides pure graph compilation, advisory causal ordering, typed-edge validation, double-uplift prompt assembly, memory/governance side legs, and guarded XML graph expansion for thought graphs.

## Interface

- `src/think/causal.ts` exports `validateSignal`, `shadowReorder`, `respectsHardEdges`, `analyzeBlocked`, `planUnblock`, `createCalibrationLedger`, `recordCalibration`, `calibrationError`, `evaluateGate`, and `replayCounterfactual`, plus their result/option types. Internally, `shadowReorder` calls `validateSignal` and `respectsHardEdges`; `evaluateGate` calls `respectsHardEdges` and `calibrationError`.
- `src/think/compile.ts` exports `compileGraph` and `CompileGraphInput`/`DurationEstimates`. `compileGraph` calls `validateEdge`, `reviewEdges`, `verifyEdges`, `dependencyLevels`, `splitRationaleSteps`, and, when history is supplied, `extractTemplates`, `matchTemplate`, and `durationDistribution`.
- `src/think/double-uplift.ts` exports `promptAccounting`, `countXmlLines`, `buildStageMetrics`, `buildIssuesXml`, `injectIssuesXml`, `extractLinkedIssues`, `buildFinalPrompt`, `buildDispatchGate`, and async `runSecondUplift`. `runSecondUplift` calls `injectIssuesXml`, `buildIssuesXml`, and `checkUpliftXml`; `buildFinalPrompt` calls `extractLinkedIssues`.
- `src/think/edge-types.ts` exports `EDGE_TYPES`, `EdgeType`, `TypedEdge`, `EdgeValidation`, `isEdgeType`, `validateEdge`, and `validateEdges`, where `validateEdges` maps `validateEdge`.
- `src/think/edge-review.ts` exports `VerifiedEdge`, `ReviewEdgesOptions`, `reviewEdges`, and `verifyEdges`; `verifyEdges` calls `reviewEdges`.
- `src/think/edge.ts` exports `createEdgeContext`, `recallMemory`, `planDigest`, `buildPlanDocument`, `retainPlan`, `salientTerms`, `andaShadow`, and slot/dependency/context types. `andaShadow` calls `buildPlanDocument`; `retainPlan` and `recallMemory` use the resolved clients in the context.
- `src/think/graph-expand.ts` exports `InvalidTransitionError`, `isInvalidTransitionError`, `ParsedGraph`, `ExpandOptions`, `ExpandSuccess`, `ExpandRefusal`, `sha256Hex`, `headerFor`, `validateGraphEdges`, `parseGraphXml`, `expandGraphXml`, `GraphPointer`, `commitGraphPointer`, `ExpansionIdempotence`, and `validateExpansionIdempotence`. `parseGraphXml` and `expandGraphXml` call `validateGraphEdges`.

## Contracts

- In `src/think/causal.ts`, `validateSignal` returns `{ok:false, code:"INVALID_SIGNAL", reason}` rather than throwing for non-objects, empty `edgeKey`, negative/non-finite `cost`, `confidence` outside `[0,1]`, or `source` outside `synthetic`/`replay`. `shadowReorder` silently skips invalid signals and signals whose `edgeKey` has no target after splitting on `"->"`, scores a node as the sum of `confidence*100-cost` over signals targeting it, sorts movable nodes by descending score with base topological index breaking ties, pins `sealedNodeIds` at base indices, and falls back to a hard-edge-respecting topological reorder or the base order when interleaving violates `dependsOn`. Outputs from `validateSignal`, `shadowReorder`, `analyzeBlocked`, `planUnblock`, `recordCalibration`, `createCalibrationLedger`, `evaluateGate`, and `replayCounterfactual` are frozen with `Object.freeze`. `recordCalibration` instead throws `Error` on a non-`synthetic`/`replay` source, out-of-range confidences, or empty `edgeKey`, and returns a new ledger. `calibrationError` returns `0` for an empty ledger; `evaluateGate` separately denies by default when entries are below `minCalibrationEntries ?? 1`, and denies when mean absolute error exceeds `maxCalibrationError ?? 0.5`, the order violates hard edges, a sealed node moved from its base index, a root blocker lacks a plan step, or `plan.uncovered` is non-empty. `analyzeBlocked` ignores blocked ids not in the graph, marks a node `self-blocked` only when none of its `dependsOn` are blocked, and treats those as `rootBlockers`; `planUnblock` orders roots with Kahn's algorithm, appends unplaced cycle roots in input order, and lists blocked non-roots with no dependency path to a root in `uncovered`.
- In `src/think/compile.ts`, `compileGraph` throws `TypeError` for a non-positive/non-finite `defaultDurationHours`, any negative/non-finite entry in `durations`, or an invalid entry in `typedEdges`. It works on copied nodes, repeatedly folds a node with at most one step into its single dependent, excludes `loopBackEdges` from dependency levelling, annotates cycles found by Tarjan SCC rather than recursing indefinitely, levels merged nodes with `dependencyLevels`, adds `blocks` edges as extra dependencies so endpoints separate into waves, and emits a `wave-conflict` annotation when the untyped waves would not already separate them. A merged node's hours are the sum over itself and `mergedFrom`, with provenance `estimate` only when every constituent has an entry in `durations`. History, when present, only adds `templateCitations`, a `template` annotation, and `criticalPathEstimate`; waves, hours, and the critical path are computed before that block.
- In `src/think/edge-types.ts` and `src/think/edge-review.ts`, `validateEdge` returns `{ok:false, code:"INVALID_EDGE", reason}` rather than throwing, trims endpoints and an optional non-empty `reason`, and `reviewEdges` reports per-type cycles including self-loops, `blocks` edges whose source wave is not strictly earlier when wave data is supplied, and `cites` edges with endpoints outside `nodeIds` when supplied. `verifyEdges` returns new edge objects in input order with `verified:false` for any edge implicated by a finding, including every same-type edge whose endpoints are both in a reported cycle.
- In `src/think/double-uplift.ts`, `promptAccounting` accepts measured totals, derived counts from shaped nodes, or a legacy `TOT_BRANCHES` formula for a bare count; non-integer or negative stamps are ignored by `safeNum`, allocations are clamped to `MIN_BRANCHES..MAX_BRANCHES`, and duplicate or invalid node ids are dropped before summing. `injectIssuesXml` returns the input unchanged for empty refs and replaces an existing `<​ISSUES>...<​/ISSUES>` block before inserting before the last closing tag. `buildFinalPrompt` always reports `truncation_markers: 0`, `rationale_preserved_pct: 100`, and `full_prompt_beneath: true`. `runSecondUplift` returns the enriched first XML with `source:"fallback"` for empty refs, empty replies, provider errors, and failed `checkUpliftXml` results mapped to distinct `fallbackReason` strings; an error whose `name` is `"AbortError"` is rethrown. When the model reply lacks `<​ISSUES>`, the gateway refs are re-injected.
- In `src/think/edge.ts`, `createEdgeContext`, `recallMemory`, `retainPlan`, and `andaShadow` catch failures and report typed slots (`absent`/`disabled`/`failed`/`space-refused`) instead of throwing, except that `raced` rejects with `Error("aborted")` when the context signal aborts and those callers convert that into a `failed` slot. Recall and writeback make no client call when hindsight is `off`, not `ready`, or has no client. `buildPlanDocument` sanitizes the session id to `[A-Za-z0-9._-]`, caps it at 64 characters, falls back to a digest-derived document id, redacts the joined content, and truncates it to 8,000 characters. `andaShadow` writes evidence first and returns without probing when the write or any probe operation fails.
- In `src/think/graph-expand.ts`, `parseGraphXml` throws `InvalidTransitionError` for closed-markup violations, invalid ids/kinds/guards, duplicate nodes, terminals other than exactly `merged` and `failed`, the first `validateGraphEdges` refusal, or a node whose guard-chain reaches no terminal. `expandGraphXml` rethrows in strict mode (the default) and returns `ExpandRefusal` with nothing written in non-strict mode; on success it writes `fsm-snapshot.json` first and `manifest.json` last, each file via a `*.tmp-<​pid>` file with `fsyncSync` then `renameSync`. `commitGraphPointer` and `validateExpansionIdempotence` catch errors and return `false` or a `missing`/`stale` result rather than throwing.

## Connections

- `src/think/causal.ts` depends on `topoSort` from `src/think/graph.ts` and the `ThoughtGraph` type from `src/think/types.ts`.
- `src/think/compile.ts` depends on `splitRationaleSteps` from `src/track/plan.ts`, `reviewEdges`/`verifyEdges` from `src/think/edge-review.ts`, `validateEdge` from `src/think/edge-types.ts`, history helpers and `MIN_DISTRIBUTION_SAMPLES` from `src/think/history.ts`, `dependencyLevels` from `src/think/graph.ts`, and `ThoughtNode` from `src/think/types.ts`.
- `src/think/double-uplift.ts` depends on `dependencyLevels` from `src/think/graph.ts`, `defaultBranchesForKind` from `src/think/shape.ts`, branch constants and types from `src/think/types.ts`, and `escapeXmlText`/`checkUpliftXml` from `src/uplift/xml.ts`.
- `src/think/edge-review.ts` depends only on `EDGE_TYPES`, `EdgeType`, and `TypedEdge` from `src/think/edge-types.ts`.
- `src/think/edge.ts` depends on `node:crypto`, `resolveAnda`/`escapeKipField`/`operationFailure` from `src/anda/client.ts`, `ANDA_SPACE` from `src/anda/types.ts`, `resolveHindsight` from `src/hindsight/settings.ts`, hindsight and gateway types, `flattenText` from `src/ragflow/ground.ts`, `redactSecrets` from `src/redact.ts`, and `ThoughtGraph` from `src/think/types.ts`.
- `src/think/graph-expand.ts` depends on `node:crypto`, `node:fs`, `node:path`, and `NODE_KINDS`/`NodeKind` from `src/think/types.ts`.

## Review notes

- When `src/think/causal.ts` changes, check that hard `dependsOn` order and sealed indices still hold after scoring, that equal scores keep base order, and that invalid signals are still refused or skipped rather than counted. Check gate defaults and the empty-ledger path together, since `calibrationError` alone returns `0` there.
- When `src/think/compile.ts` changes, check fold order (dependency steps before parent steps), merged duration sums and provenance, `blocks` retargeting with its `wave-conflict` annotation, deduplication between untyped and typed cycle annotations, and that history still cannot alter waves, hours, or the critical path.
- When `src/think/double-uplift.ts` changes, check the measured-versus-derived branch and selection counting for degraded nodes with and without present fills, wave-bundled selection counting, `<​ISSUES>` idempotent replacement, linked-issue extraction, and that `runSecondUplift` still rethrows aborts while mapping other failures to distinct fallback reasons.
- When `src/think/edge.ts` changes, check redaction and length caps on recall queries, hits, plan documents, and evidence payloads, the document-id fallback, and that disabled or unready legs make no client call.
- When `src/think/graph-expand.ts` changes, check deterministic lexicographic ordering, closed-markup rejection with line/node context, terminal reachability, write ordering with `manifest.json` last, and digest or file-hash mismatch reporting in `validateExpansionIdempotence`.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/oracle.ts`
- `services/ultrathink/engine/graph-view.ts`
- `services/ultrathink/engine/record-evidence.ts`
- `services/ultrathink/engine/render.ts`
- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/ui/fixtures.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/resumable-planning.worker.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/think.ts`
- `src/hitl/pipeline.ts`
- `src/host/duet-model.fixture.ts`
- `src/host/grokbot-cli.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot.ts`
- `src/host/omp.ts`
- `src/host/view.ts`

## Files

- `src/think/causal.ts`
- `src/think/compile.ts`
- `src/think/double-uplift.ts`
- `src/think/edge-review.ts`
- `src/think/edge-types.ts`
- `src/think/edge.ts`
- `src/think/graph-expand.ts`
