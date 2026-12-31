<!-- openwiki:v1 {"module":"src/think (2/3)","sourcesHash":"96b6fa1fdcd92224490ed9ae659f6e10bfbcb2fd65861f8d7e7dab904114dca6","sourceSha":"92655400a44010d1ed7ab68e116dcaebf9efc2c3","sources":["src/think/graph.ts","src/think/grounding.ts","src/think/history.ts","src/think/pipeline.ts","src/think/plan-memory.ts"]} -->
# src/think (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase turns model replies into validated thought graphs, fills and selects node rationales, and adds grounding, history-based forecasting, and plan retrieval around that pipeline.

## Interface

- `src/think/graph.ts` exports parsing and graph utilities called by `src/think/pipeline.ts`: `normalizeGraph`, `extractJsonObject`, `parseNodeFill`, `parseSelectionReply`, `parseBranchSelectionReason`, `topoSort`, `dependencyLevels`, `graphSketch`, and `injectGraphXml`. It also exports `extractTag`, `readNodeText`, `matchesSqueezed`, `parseBranchSelection`, `graphToXml`, `isFallbackGraph`, `workflowWaves`, and re-exports `validateGraphEdges` and `ExpandRefusal` from `src/think/graph-expand.ts`. `validateThoughtGraphEdges` adapts an array or graph object to that shared validator.
- `src/think/grounding.ts` exports `MAX_GROUNDED_NODES_PER_PLAN`, `GroundingDeps`, `GroundingHit`, `groundingMarker`, `groundQuery`, and `groundNodes`; `runThink` calls the latter two.
- `src/think/history.ts` exports `GraphHistoryRecord`, `HistorySource`, `localHistorySource`, `waveSignature`, `extractTemplates`, `matchTemplate`, `durationDistribution`, and related types. No caller is shown in the given sources.
- `src/think/pipeline.ts` exports `ThinkResult`, `RunThinkOptions`, and `runThink`, which orchestrates graph construction, node filling, repair, grounding, edge recall/writeback, metrics, and XML injection.
- `src/think/plan-memory.ts` exports `kindStats`, `forecastPlan`, `retrievePlans`, and `summarisePlan`, plus their result types. No caller is shown in the given sources.

## Contracts

- `normalizeGraph` accepts node ids matching `/^[A-Za-z0-9_-]{1,64}$/` that are not `Object.prototype` keys, replaces invalid ids with unused positional `n<​k>` ids, drops later duplicate ids, and remaps renamed dependencies. It drops dependencies that are unknown or not earlier in model order, truncates excess nodes by splicing before the last node, and returns a deep-enough copy of `FALLBACK_GRAPH` when fewer than `minNodes` remain. The final node is forced to kind `synthesize` and given every leaf as a dependency.
- `extractJsonObject` tries the whole text, then its outermost brace slice, then the shortest and longest code-fence spans; it returns `null` if none parse. `parseNodeFill` returns an all-empty rejected fill unless both rationale/thinking and conclusion/answer tags are present and `splitRationaleSteps` yields `MIN_STEPS`..`MAX_STEPS` steps.
- `parseSelectionReply` accepts only one whole-reply `<​selection><​selected>N<​/selected><​reason>…<​/reason><​/selection>` block, optionally code-fenced, and maps the 1-based value either by count or through presented indices. `parseBranchSelection` instead reads only the final `<​selection>` block found by `selectionBlock`. `parseBranchSelectionReason` strips tags, decodes only listed named entities or XML-valid numeric code points excluding specified bidi/control ranges, re-escapes via `escapeXml`, and clips plain text before escaping when `maxChars` is set.
- `topoSort` appends any nodes not emitted by Kahn’s algorithm in input order. `dependencyLevels` trims ids, keeps the first node per trimmed id, caps input and per-node dependencies at 2048, ignores unknown/self dependencies, and assigns cycle remnants after settled nodes using SCC detection.
- `groundQuery` returns absent for an empty query, degraded for thrown lookups, and propagates abort errors; successful sections pass through `sanitizeSection`, which redacts secrets and strips leading heading markers from lines after the first. `groundNodes` runs sequentially, stamps `node.grounding` only for the first `MAX_GROUNDED_NODES_PER_PLAN` nodes, and returns sections only for hits.
- `extractTemplates` and `durationDistribution` consider only records whose trimmed lowercase outcome is `shipped`; `durationDistribution` also skips non-finite or negative hours. `matchTemplate` requires equal wave count and distance at most 2. In `src/think/plan-memory.ts`, by contrast, `kindStats` aggregates all given records and checks only `typeof hours === "number"`.
- In `runThink`, progress callbacks are wrapped so sink exceptions are swallowed, aborted fills attach the partial graph to the thrown error, failed fills leave nodes degraded with empty thinking/conclusion, and completer-reported failures are not retried by the fill classifier. Branch accounting charges reported attempt counts while launch gates track in-flight reservations against `BRANCH_BUDGET`.

## Connections

`src/think/graph.ts` depends on `src/track/plan.ts`, `src/uplift/xml.ts`, `src/workflow/correlation.ts`, `src/think/types.ts`, and `src/think/graph-expand.ts`. `src/think/grounding.ts` depends on `src/ragflow/ground.ts`, `src/ragflow/types.ts`, `src/gateway/types.ts`, and `src/redact.ts`. `src/think/pipeline.ts` depends on resilience, completion-report, edge, shape, prompt, grounding, and graph modules. `src/think/history.ts` and `src/think/plan-memory.ts` depend only on think types/history types in the given sources.

## Review notes

Check changes to id renaming, reserved-id generation, dependency pruning, and synthesis fan-in together, because later position, provenance, and XML output all consume the resulting ids and `dependsOn` lists. Check `parseSelectionReply` against `parseBranchSelection` when selection parsing changes: they enforce different reply shapes. Check abort paths in branch/selection attempts for exactly-once attempt stamping and reservation release. Check any change to shipped-only filtering for consistency between `src/think/history.ts` and `kindStats` in `src/think/plan-memory.ts`.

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
