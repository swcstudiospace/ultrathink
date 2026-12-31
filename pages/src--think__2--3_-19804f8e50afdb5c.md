<!-- openwiki:v1 {"module":"src/think (2/3)","sourcesHash":"6f9eae2ef2bd94ee2c9bc80532f73901d9c286c521f095c102c2d38adce412d1","sourceSha":"1b91f83fc0d3207fb6df90b074c4bfc9f2a67def","sources":["src/think/graph.ts","src/think/grounding.ts","src/think/history.ts","src/think/pipeline.ts","src/think/plan-memory.ts","src/think/prompt-cache.ts"]} -->
# src/think (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase turns model replies into a normalised thought graph, fills its nodes through branching and selection, renders it as XML, and derives grounding, history, forecasting, retrieval, and prompt-cache data from it.

## Interface

- `src/think/graph.ts` exports `validateGraphEdges` and `ExpandRefusal` (re-exported), `validateThoughtGraphEdges`, `extractTag`, `extractJsonObject`, `normalizeGraph`, `isFallbackGraph`, `topoSort`, `dependencyLevels`, `workflowWaves`, `readNodeText`, `parseNodeFill`, `matchesSqueezed`, `parseSelectionReply`, `parseBranchSelection`, `parseBranchSelectionReason`, `graphToXml`, `injectGraphXml`, `graphSketch`, plus `WorkflowWave` and `NodeFill` types. `src/think/pipeline.ts` calls most of these.
- `src/think/pipeline.ts` exports `runThink`, `ThinkResult`, and `RunThinkOptions`; `runThink` is the orchestrator that calls the graph, grounding, and shape functions.
- `src/think/grounding.ts` exports `MAX_GROUNDED_NODES_PER_PLAN` (8), `GroundingDeps`, `GroundingHit`, `groundingMarker`, `groundQuery`, and `groundNodes`; `runThink` calls `groundQuery` and `groundNodes`.
- `src/think/history.ts` exports `GraphHistoryRecord`, `HistorySource`, `localHistorySource`, `waveSignature`, `GraphTemplate`, `extractTemplates`, `TemplateMatch`, `matchTemplate`, `MIN_DISTRIBUTION_SAMPLES` (3), `DurationDistribution`, and `durationDistribution`. No caller is shown in the given source.
- `src/think/plan-memory.ts` exports `KindStats`, `kindStats`, `NodeForecast`, `PlanForecast`, `forecastPlan`, `PlanSummary`, `PlanHit`, `retrievePlans`, and `summarisePlan`. No caller is shown.
- `src/think/prompt-cache.ts` exports `StructuredPrompt`, `structurePrompt`, `PrefixFinding`, `lintStablePrefix`, `CacheUsageRecord`, `CacheReport`, and `cacheReport`. No caller is shown.

## Contracts

- `normalizeGraph` in `src/think/graph.ts` accepts node ids matching `/^[A-Za-z0-9_-]{1,64}$/` that are not `Object.prototype` keys, otherwise assigns `n<​k>` ids skipping reserved and used ids; duplicate ids are dropped, later `dependsOn` entries are rewritten through the rename map, dependencies at or after the node's own position are dropped, excess nodes are spliced from the middle keeping the last node, the last node is forced to kind `synthesize` with every leaf added to its `dependsOn`, and fewer than `minNodes` nodes returns a copy of `FALLBACK_GRAPH`.
- `parseNodeFill` returns the shared rejected object unless both rationale and conclusion tags are present and `splitRationaleSteps` yields between `MIN_STEPS` and `MAX_STEPS` steps. `parseSelectionReply` returns a value only when the trimmed, optionally code-fenced reply matches one strict `<​selection><​selected><​reason><​/selection>` shape with a non-empty reason and an in-range index. `dependencyLevels` slices input to 2048 nodes, caps each node's dependency list at 2048, trims ids, keeps the first occurrence per id, and skips self and unknown dependencies.
- `groundQuery` in `src/think/grounding.ts` rethrows when `deps.signal` is aborted, returns an absent hit for an empty query, maps lookup outcomes through `groundingMarker`, and returns a degraded hit on other thrown errors. `groundNodes` iterates at most `MAX_GROUNDED_NODES_PER_PLAN` nodes sequentially and assigns `node.grounding` on each looked-up node.
- `extractTemplates` and `durationDistribution` in `src/think/history.ts` consider only records whose outcome trims and lowercases to `shipped`; `durationDistribution` also skips non-finite and negative hours and returns `undefined` when no samples remain. `matchTemplate` requires equal wave counts and width distance at most 2.
- `forecastPlan` in `src/think/plan-memory.ts` returns `null` effort and wall-clock when any estimate is `null`, and `null` wall-clock with a flag when its depth-first walk finds a cycle. `retrievePlans` drops hits with score at most 0 and defaults to a limit of 5.
- `runThink` in `src/think/pipeline.ts` stamps branch allocations, shape, attempt counts, and fill fields onto a mutable copy of the built graph, marks `partial` when the graph fell back or any fill failed, and on abort attaches the graph as a non-enumerable `partial` property on the error before rethrowing.

## Connections

- `src/think/graph.ts` depends on `splitRationaleSteps` from `src/track/plan.ts`, `escapeXml` from `src/uplift/xml.ts`, `isCorrelationId` from `src/workflow/correlation.ts`, and `./types.ts` and `./graph-expand.ts` within `src/think`.
- `src/think/grounding.ts` depends on `groundDocs` and `formatDocsSection` from `src/ragflow/ground.ts`, types from `src/ragflow/types.ts` and `src/gateway/types.ts`, and `redactSecrets` from `src/redact.ts`.
- `src/think/pipeline.ts` depends on modules under `src/resilience`, `src/track`, `src/uplift`, `src/ragflow` (via grounding), and sibling files `src/think/graph.ts`, `src/think/grounding.ts`, `src/think/prompts.ts`, `src/think/shape.ts`, `src/think/edge.ts`, `src/think/double-uplift.ts`, and `src/think/types.ts`.
- `src/think/history.ts` and `src/think/plan-memory.ts` depend only on types from `src/think/types.ts` and `src/think/history.ts`; `src/think/prompt-cache.ts` has no imports in the given source.

## Review notes

- Check any change to `normalizeGraph`, `dependencyLevels`, or `topoSort` against duplicate, padded, unknown, and cyclic ids, since `runThink` orders fills and waves from their output and mutates node fields in place.
- Check changes to attempt counting in `src/think/pipeline.ts` (`chargeCalls`, `attemptBranch`, `attemptSelection`) for exactly-once stamping, reservation release, and abort handling, because shape, prompt accounting, and per-node attempt fields are derived from those counters.
- Check changes to `parseSelectionReply`, `parseBranchSelection`, and `parseBranchSelectionReason` for tag-shape strictness and entity decoding ranges, since selector output and recorded reasons flow into plan artefacts and XML.
- Check changes to `groundQuery` and `groundNodes` for abort propagation versus degraded returns and for the per-plan lookup cap.
- Check changes to shipped-only filtering in `src/think/history.ts` and `src/think/plan-memory.ts`, since templates, distributions, and forecasts all draw from that filtered set.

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

- `src/think/graph.ts`
- `src/think/grounding.ts`
- `src/think/history.ts`
- `src/think/pipeline.ts`
- `src/think/plan-memory.ts`
- `src/think/prompt-cache.ts`
