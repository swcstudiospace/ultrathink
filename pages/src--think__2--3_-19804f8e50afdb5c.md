<!-- openwiki:v1 {"module":"src/think (2/3)","sourcesHash":"b0dd665e9d45d655764ea8f321f71ebbf8e4651d52ec60c42feafb38c2da46bd","sourceSha":"01ee1eb464e985fc91c8dd2fc02a03143f0d0b65","sources":["src/think/graph.ts","src/think/grounding.ts","src/think/history.ts","src/think/pipeline.ts","src/think/plan-memory.ts","src/think/preflight-sequencing.ts","src/think/prompt-cache.ts"]} -->
# src/think (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think` turns model replies into ordered, filled thought graphs and adds grounding, history-based forecasting, preflight gating, and prompt-cache helpers around that pipeline.

## Interface

- `src/think/graph.ts` exports `validateThoughtGraphEdges` and re-exports `validateGraphEdges`/`ExpandRefusal`, plus `extractTag`, `extractJsonObject`, `normalizeGraph`, `isFallbackGraph`, `topoSort`, `dependencyLevels`, `workflowWaves`, `readNodeText`, `parseNodeFill`, `matchesSqueezed`, `parseSelectionReply`, `parseBranchSelection`, `parseBranchSelectionReason`, `graphToXml`, `injectGraphXml`, and `graphSketch`, with types `WorkflowWave` and `NodeFill`.
- `src/think/pipeline.ts` exports `runThink`, `ThinkResult`, and `RunThinkOptions`; `runThink` is called with an uplift result and a `complete(system, user, signal)` function and returns the uplift fields plus `graph`, `degraded`, and optional metrics, shape, accounting, memory, governance, and grounding slots.
- `src/think/grounding.ts` exports `MAX_GROUNDED_NODES_PER_PLAN`, `GroundingDeps`, `GroundingHit`, `groundingMarker`, `groundQuery`, and `groundNodes`.
- `src/think/history.ts` exports `GraphHistoryRecord`, `HistorySource`, `localHistorySource`, `waveSignature`, `GraphTemplate`, `extractTemplates`, `TemplateMatch`, `matchTemplate`, `MIN_DISTRIBUTION_SAMPLES`, `DurationDistribution`, and `durationDistribution`.
- `src/think/plan-memory.ts` exports `kindStats`, `forecastPlan`, `retrievePlans`, and `summarisePlan` with their result types; `src/think/preflight-sequencing.ts` exports `BindingState` and `sequencePreflight`; `src/think/prompt-cache.ts` exports `structurePrompt`, `lintStablePrefix`, and `cacheReport` with their types.

## Contracts

- `normalizeGraph` in `src/think/graph.ts` keeps node ids matching `/^[A-Za-z0-9_-]{1,64}$/` that are not `Object.prototype` keys, otherwise assigns unused positional `n<​k>` ids, drops duplicate ids, remaps `dependsOn` through renames, drops dependencies at or after the node's own position, truncates excess nodes from the middle, forces the last node to kind `synthesize` with every leaf as a dependency, and returns a copy of `FALLBACK_GRAPH` when fewer than `minNodes` parse.
- `dependencyLevels` slices input to 2048 nodes, caps each node's dependency list at 2048 entries, trims ids, keeps the first occurrence per id, ignores unknown and self dependencies, and assigns cycle remnants after the Kahn pass using strongly-connected-component break points.
- `parseNodeFill` returns the shared rejected fill unless both rationale/thinking and conclusion/answer tags are present and `splitRationaleSteps` yields between `MIN_STEPS` and `MAX_STEPS`; `parseSelectionReply` accepts only one whole-reply `<​selection><​selected>N<​/selected><​reason>…<​/reason><​/selection>` block, optionally code-fenced, and maps `N` through the presented indices when given an array.
- `groundQuery` in `src/think/grounding.ts` returns an absent hit for empty queries, rethrows when the caller's signal has aborted, converts other lookup throws to a degraded hit, and returns a section only for `ok` markers; `groundNodes` stamps at most `MAX_GROUNDED_NODES_PER_PLAN` nodes sequentially.
- `runThink` in `src/think/pipeline.ts` retries the graph call once only when the failure carries no completer report or reports a truncated reply, skips all fills when the graph call failed with a provider report, fills level-by-level via `dependencyLevels`, gates branch and selection launches on in-flight reservations against `BRANCH_BUDGET` while charging reported attempts uncapped, degrades failed nodes with empty thinking/conclusion, runs one repair pass unless every node failed, and on abort attaches the partial graph to the thrown error.
- `extractTemplates` and `durationDistribution` in `src/think/history.ts` consider only records whose outcome trims/lowercases to `shipped`; `kindStats` in `src/think/plan-memory.ts` iterates all given records. `sequencePreflight` in `src/think/preflight-sequencing.ts` does not mutate its input graph and suffixes gate ids (`preflight:<​repo>#<​n>`) until unique.

## Connections

- `src/think/graph.ts` depends on `src/track/plan.ts`, `src/uplift/xml.ts`, `src/workflow/correlation.ts`, `./types.ts`, and `./graph-expand.ts`.
- `src/think/pipeline.ts` depends on `src/redact.ts`, `src/resilience/*`, `src/shared.ts`, `src/track/plan.ts`, `src/completion-report.ts`, `src/types.ts`, `./double-uplift.ts`, `./edge.ts`, `./graph.ts`, `./prompts.ts`, `./shape.ts`, `./grounding.ts`, and `./types.ts`.
- `src/think/grounding.ts` depends on `src/ragflow/ground.ts`, `src/ragflow/types.ts`, `src/gateway/types.ts`, and `src/redact.ts`; `src/think/history.ts` and `src/think/plan-memory.ts` depend only on `./types.ts` and each other; `src/think/preflight-sequencing.ts` and `src/think/prompt-cache.ts` depend only on `./types.ts` or nothing.

## Review notes

- Check id, rename, and dependency-remapping changes in `normalizeGraph` against downstream maps keyed by node id, and check truncation against the forced `synthesize` last node.
- Check any relaxation of `parseNodeFill` or `parseSelectionReply`: both are the only gates between raw model text and installed conclusions or selector verdicts in `src/think/pipeline.ts`.
- Check abort and attempt-stamping paths in `attemptBranch`/`attemptSelection` together: stamps, reservations, and the partial graph on abort must stay consistent, and settled spend is intentionally not capped by the launch gate.
- Check grounding changes for the abort-rethrow versus degraded-hit split in `groundQuery` and for section sanitisation before injection into graph and branch payloads.
- Check history consumers for the shipped-only filter difference between `src/think/history.ts` and `kindStats`, and template/duration changes for determinism of ordering and tie-breaking.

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
- `src/think/preflight-sequencing.ts`
- `src/think/prompt-cache.ts`
