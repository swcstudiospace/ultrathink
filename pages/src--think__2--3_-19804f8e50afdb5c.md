<!-- openwiki:v1 {"module":"src/think (2/3)","sourcesHash":"e7a107dfc33ae2e479af2f7037c96e957194743f6eac80a75c21d3be45d44e0e","sourceSha":"32a1c851773b08993459180da774524d0d52d2a8","sources":["src/think/graph.ts","src/think/grounding.ts","src/think/history.ts","src/think/pipeline.ts","src/think/prompts.ts","src/think/reuplift-diff.ts"]} -->
# src/think (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/think` builds and executes a Graph-of-Thought plan: it normalises a model-supplied thought graph, fills each node through branched completions with selection, grounds nodes in retrieved documents, and serialises the result.

## Interface

- `src/think/graph.ts` exports `validateThoughtGraphEdges`, re-exports `validateGraphEdges` and `ExpandRefusal`, and provides `extractTag`, `extractJsonObject`, `normalizeGraph`, `isFallbackGraph`, `topoSort`, `dependencyLevels`, `workflowWaves`, `readNodeText`, `parseNodeFill`, `matchesSqueezed`, `parseSelectionReply`, `parseBranchSelection`, `parseBranchSelectionReason`, `graphToXml`, `injectGraphXml`, and `graphSketch`, plus types `WorkflowWave` and `NodeFill`. `src/think/pipeline.ts` calls most of these.
- `src/think/pipeline.ts` exports `ThinkResult`, `RunThinkOptions`, and `runThink`, the orchestration entry point visible in the given source; no external caller is shown.
- `src/think/grounding.ts` exports `MAX_GROUNDED_NODES_PER_PLAN` (8), `GroundingDeps`, `GroundingHit`, `groundingMarker`, `groundQuery`, and `groundNodes`; `runThink` calls the latter two.
- `src/think/history.ts` exports `GraphHistoryRecord`, `HistorySource`, `localHistorySource`, `waveSignature`, `GraphTemplate`, `extractTemplates`, `TemplateMatch`, `matchTemplate`, `MIN_DISTRIBUTION_SAMPLES`, `DurationDistribution`, and `durationDistribution`. No caller is shown in the given source.
- `src/think/prompts.ts` exports `PromptValidationError`, builders `buildGraphSystemPrompt`, `buildTotBranchSystemPrompt`, `buildTotSelectorSystemPrompt`, `buildThinkAddendum`, and constants `GRAPH_SYSTEM_PROMPT`, `TOT_BRANCH_SYSTEM_PROMPT`, `TOT_SELECTOR_SYSTEM_PROMPT`, `THINK_ADDENDUM`, `THINK_ADDENDUM_UNTRACKED`. `runThink` consumes the three system-prompt constants.
- `src/think/reuplift-diff.ts` exports `DiffNode`, `DiffGraph`, and `diffGraphs`; `ChangedEdge` and `GraphDiff` are not exported. No caller is shown.

## Contracts

- `normalizeGraph` in `src/think/graph.ts` keeps only ids matching `^[A-Za-z0-9_-]{1,64}$` that are not `Object.prototype` keys, otherwise assigning positional ids that skip reserved and used ids; duplicate ids are dropped, `dependsOn` references to renamed ids are rewritten, dependencies at or after the node's own position are dropped, titles are collapsed to one line, and unknown kinds default to `understand` for index 0 else `generate`. Overflow truncates from the middle, preserving the last node; below `minNodes` it returns a copy of `FALLBACK_GRAPH`. The last node is forced to kind `synthesize` and gains every leaf node as a dependency.
- `parseNodeFill` returns an all-empty `ok: false` result unless both rationale and conclusion tags are present and `splitRationaleSteps` yields between `MIN_STEPS` and `MAX_STEPS` steps. `parseSelectionReply` accepts only a whole reply (optionally code-fenced) of one `<​selection>` block with a numeric `<​selected>` and non-empty `<​reason>`, mapping the 1-based value to 0-based or to a position in a presented-indices array, else `undefined`.
- `topoSort` appends any node not reached by Kahn's algorithm at the end, in input order. `dependencyLevels` caps input at 2048 nodes and 2048 dependencies per node, trims ids, keeps the first occurrence per id, ignores unknown and self dependencies, levels acyclic nodes by Kahn's algorithm, and assigns cycle remnants using Kosaraju SCC detection; emitted levels drop non-string-id and duplicate-id entries.
- `groundQuery` returns an absent hit for a blank query, propagates caller abort, converts a throwing lookup to a degraded hit, and returns a section only when the marker status is `ok` and `formatDocsSection` is non-empty. `groundNodes` looks up nodes sequentially in graph order, up to the cap, stamping `node.grounding` on each looked-up node.
- `extractTemplates` and `durationDistribution` in `src/think/history.ts` consider only records whose outcome trims and lowercases to `shipped`; templates are grouped by wave signature and sorted by uses descending then signature. `matchTemplate` requires equal wave counts and width distance at most 2, else returns `undefined`. `durationDistribution` skips non-finite or negative hours and returns `undefined` when no samples exist.
- In `src/think/pipeline.ts`, a failed fill leaves `thinking` and `conclusion` empty and marks the node degraded; an unusable selector reply degrades the node rather than installing a deterministic pick. Branch and selection launches are gated on in-flight reservations against `BRANCH_BUDGET`, while settled calls charge completer-reported attempt counts without capping at that budget. A graph-call provider failure skips all fills; abort attaches the partial graph to the thrown error via a non-enumerable `partial` property.
- `buildTotBranchSystemPrompt` and `buildThinkAddendum` in `src/think/prompts.ts` throw `PromptValidationError` for non-positive-integer or inverted step ranges and for a non-boolean `tracked`, respectively.
- `diffGraphs` does not mutate its inputs, sorts all output id lists lexicographically, and marks a node an unchanged subgraph only when title, kind, question, and sorted dependencies match and every dependency is recursively unchanged.

## Connections

- `src/think/graph.ts` depends on `splitRationaleSteps` from `src/track/plan.ts`, `escapeXml` from `src/uplift/xml.ts`, `isCorrelationId` from `src/workflow/correlation.ts`, and `./types.ts` and `./graph-expand.ts` within `src/think`.
- `src/think/grounding.ts` depends on `groundDocs` and `formatDocsSection` from `src/ragflow/ground.ts`, types from `src/ragflow/types.ts` and `src/gateway/types.ts`, and `redactSecrets` from `src/redact.ts`.
- `src/think/history.ts` depends only on `NodeKind` from `./types.ts` and performs no I/O in the given source.
- `src/think/pipeline.ts` depends on resilience helpers (`src/resilience/limits.ts`, `retry.ts`, `sleep.ts`, `throttle.ts`), `src/redact.ts`, `src/shared.ts`, `src/track/plan.ts`, `src/completion-report.ts`, `src/types.ts`, and within `src/think` on `./graph.ts`, `./prompts.ts`, `./shape.ts`, `./grounding.ts`, `./edge.ts`, `./double-uplift.ts`, and `./types.ts`.
- `src/think/prompts.ts` depends only on `MIN_STEPS` and `MAX_STEPS` from `./types.ts`; `src/think/reuplift-diff.ts` has no imports.

## Review notes

- Check any change to id validation, renaming, or dependency filtering in `normalizeGraph` against prototype-key ids, duplicate ids, forward references, and graphs exactly at `minNodes`/`maxNodes`.
- Check changes to `dependencyLevels` or `topoSort` with duplicate, padded, unknown, and cyclic ids, and with inputs above the 2048 caps, since downstream waves and accounting derive from their output.
- Check changes to fill, selection, and retry classification in `src/think/pipeline.ts` for attempt-count stamping on abort, late settlement, selector failure, and budget exhaustion, and for whether a degraded node can leak a conclusion or evidence.
- Check changes to `parseBranchSelectionReason` for entity decoding, control/bidi replacement, and clipping, since its output is spliced into plan artefacts.
- Check changes to `groundQuery`/`groundNodes` for abort propagation versus degraded conversion, and for markers or sections being recorded when a lookup returns no hits.
- Check changes to `diffGraphs` for mutation of inputs and for cycles in dependencies, which the `visiting` set guards.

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
- `src/think/prompts.ts`
- `src/think/reuplift-diff.ts`
