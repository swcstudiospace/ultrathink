<!-- openwiki:v1 {"module":"src/think (2/4)","sourcesHash":"f62db8b110c66ecdd8ba93e29f66abe21794a0e48c56892248a8e6e6682223e7","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["src/think/graph.ts","src/think/history.ts"]} -->
# src/think (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase normalises, orders, renders, and parses thought graphs, sanitises text installed on them, and derives structural templates and duration estimates from prior graph history.

## Interface

`src/think/graph.ts` exports `validateThoughtGraphEdges`, re-exports `validateGraphEdges` and `ExpandRefusal`, and provides `extractTag`, `extractJsonObject`, `normalizeGraph`, `isFallbackGraph`, `topoSort`, `dependencyLevels`, `workflowWaves`, `readNodeText`, `parseNodeFill`, `sanitizeInstalledText`, `dropSplitPairSegments`, `sanitizeInstalledPair`, `sanitizeInstalledGraph`, `hasPairHalfTexts`, `hasSplitPairTexts`, `parseSelectionReply`, `parseBranchSelection`, `parseBranchSelectionReason`, `graphToXml`, `injectGraphXml`, and `graphSketch`, plus `WorkflowWave` and `NodeFill` types. Within the shown code, `workflowWaves` calls `topoSort` and `dependencyLevels`; `graphToXml` calls the sanitisers and `workflowWaves`; `injectGraphXml` calls `graphToXml`; `parseNodeFill` calls `readNodeText`. No external callers are shown.

`src/think/history.ts` exports `GraphHistoryRecord`, `HistorySource`, `GraphTemplate`, `TemplateMatch`, and `DurationDistribution`, plus `localHistorySource`, `waveSignature`, `extractTemplates`, `matchTemplate`, `durationDistribution`, and `MIN_DISTRIBUTION_SAMPLES`. No callers are shown.

## Contracts

`normalizeGraph` in `src/think/graph.ts` accepts ids matching `/^[A-Za-z0-9_-]{1,64}$/` that are not own properties of `Object.prototype`, otherwise assigns `n<​k>` ids skipping reserved and used ids; duplicate resulting ids are skipped and `dependsOn` values are remapped through the rename map. Titles collapse whitespace; unknown kinds default to `understand` for index 0 and `generate` otherwise; dependencies at or after a node's position are dropped; the last node is forced to `synthesize` and gains every leaf as a dependency. Fewer than `minNodes` nodes returns a copy of `FALLBACK_GRAPH`; iteration stops at `maxNodes`.

`topoSort` ignores unknown dependency ids and appends unordered nodes in input order. `dependencyLevels` caps input at 2048 nodes and 2048 dependencies per node, trims ids, keeps the first occurrence per id, ignores unknown and self dependencies, and assigns cycle remnants levels after settled nodes. `isFallbackGraph` compares only goal, node count, and each node's `id`, `kind`, and `question`.

`parseNodeFill` returns the shared `REJECTED_FILL` object when rationale or conclusion is empty or step count is outside `MIN_STEPS`–`MAX_STEPS`. `parseSelectionReply` requires the whole trimmed reply to match one strict `<​selection><​selected><​reason><​/selection>` shape; `parseBranchSelection` instead reads the last `<​selection>` block via `selectionBlock`. `parseBranchSelectionReason` strips tags, decodes only selected entities, replaces control and bidi characters, escapes output, and clips plain text before escaping when `maxChars` is given.

`extractTemplates` and `durationDistribution` in `src/think/history.ts` consider only records whose trimmed, lowercased `outcome` is `shipped`. `matchTemplate` requires equal wave count and width distance at most 2. `durationDistribution` skips non-finite or negative hours and returns `undefined` only for zero samples.

## Connections

`src/think/graph.ts` imports `splitRationaleSteps` from `../track/plan.ts`, `escapeXml` from `../uplift/xml.ts`, `isCorrelationId` from `../workflow/correlation.ts`, constants and types from `./types.ts`, and `validateGraphEdges` from `./graph-expand.ts`. `src/think/history.ts` imports only the `NodeKind` type from `./types.ts`.

## Review notes

Check id renaming, reserved-id skipping, dependency remapping, and mutation of `node.dependsOn` in `normalizeGraph`; check the 2048 and 512/64-word bounds and sentence-splitting in `dependencyLevels` and `sanitizeInstalledText` for behaviour and performance changes. Check that `parseSelectionReply` and `parseBranchSelection` remain intentionally different, that `REJECTED_FILL` sharing is not mutated by callers, and that `sanitizeInstalledGraph`'s shallow copies are sufficient. In `src/think/history.ts`, note that `MIN_DISTRIBUTION_SAMPLES` is exported but not referenced by `durationDistribution` in the shown code, that `localHistorySource` copies the array but not the records, and that `matchTemplate` indexes `template.graphIds[0]`.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/oracle.ts`
- `services/ultrathink/engine/graph-view.ts`
- `services/ultrathink/engine/render.ts`
- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/ui/fixtures.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/think.ts`
- `src/hitl/pipeline.ts`
- `src/host/grokbot-cli.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot.ts`
- `src/host/omp.ts`
- `src/host/view.ts`
- `src/track/create.ts`
- `src/track/gateway.ts`
- `src/track/plan.ts`

## Files

- `src/think/graph.ts`
- `src/think/history.ts`
