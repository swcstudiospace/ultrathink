<!-- openwiki:v1 {"module":"src/think (2/4)","sourcesHash":"a63efe270bfb8006bbd13c0bd582bbde22a502081837807c8c1fbcebb202874e","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["src/think/graph.ts","src/think/history.ts"]} -->
# src/think (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think` converts model or persisted thought-graph data into validated, ordered and filtered graph structures and XML, and derives structural and duration summaries from prior shipped graphs.

## Interface

In `src/think/graph.ts`: `validateThoughtGraphEdges`, re-exported `validateGraphEdges` and type `ExpandRefusal`, `extractTag`, `extractJsonObject`, `normalizeGraph`, `isFallbackGraph`, `topoSort`, `dependencyLevels`, `workflowWaves` with `WorkflowWave`, `readNodeText`, `parseNodeFill` with `NodeFill`, `matchesSqueezed`, `sanitizeInstalledText`, `dropSplitPairSegments`, `sanitizeInstalledPair`, `sanitizeInstalledGraph`, `hasPairHalfTexts`, `hasSplitPairTexts`, `parseSelectionReply`, `parseBranchSelection`, `parseBranchSelectionReason`, `graphToXml`, `injectGraphXml` and `graphSketch`. Within the shown code, `workflowWaves` calls `topoSort` and `dependencyLevels`; `graphToXml` calls the sanitising functions, `workflowWaves` and the internal XML builders; `injectGraphXml` calls `graphToXml`. No external callers are shown.

In `src/think/history.ts`: types `GraphHistoryRecord`, `HistorySource`, `GraphTemplate`, `TemplateMatch` and `DurationDistribution`; functions `localHistorySource`, `waveSignature`, `extractTemplates`, `matchTemplate` and `durationDistribution`; constant `MIN_DISTRIBUTION_SAMPLES`. No callers are shown.

## Contracts

`normalizeGraph` in `src/think/graph.ts` accepts node ids matching `/^[A-Za-z0-9_-]{1,64}$/` that are not `Object.prototype` keys, otherwise assigns unused `n<​k>` ids, skips later duplicates, and rewrites `dependsOn` through the rename map. Missing titles fall back to the id after whitespace collapsing, missing kinds default positionally, and missing questions fall back to `prompt` then `` `Reason about ${id}` ``. Excess nodes are removed by `splice(maxNodes - 1, ...)`, preserving the final supplied node; fewer than `minNodes` returns a copied `FALLBACK_GRAPH`. Dependencies are retained only when their renamed target exists at an earlier position. The last node is forced to kind `synthesize` and gains every node that nothing else depends on. `isFallbackGraph` requires equal goal, node count, and per-index `id`, `kind` and `question`.

`extractJsonObject` returns `null` when neither whole text, brace slice nor fenced forms parse. `parseNodeFill` returns the shared `REJECTED_FILL` object when rationale or conclusion is empty or step count is outside `MIN_STEPS`..`MAX_STEPS`. `topoSort` ignores dangling dependencies and appends unresolved nodes in input order. `dependencyLevels` truncates input to 2048 nodes and each dependency list to 2048 entries, trims ids, keeps first occurrence per trimmed id, ignores unknown and self dependencies, and assigns cycle remnants after settled nodes. `parseSelectionReply` accepts only a whole reply, optionally fence-wrapped, consisting of one `<​selection>` with numeric `<​selected>` and non-empty `<​reason>`; out-of-range or unlisted values return `undefined`. `parseBranchSelection` instead reads the last usable `<​selection>` block. `parseBranchSelectionReason` strips tags, decodes only permitted entities/code points, removes literal control and bidi characters, escapes the result, and clips by escaped width. `sanitizeInstalledText` returns the concatenation of sentence segments that do not match its candidate, ordinal, lens, superlative or directive patterns; `sanitizeInstalledPair`, `sanitizeInstalledGraph`, `dropSplitPairSegments`, `hasPairHalfTexts` and `hasSplitPairTexts` apply additional cross-segment or cross-node pattern matching.

In `src/think/history.ts`, `extractTemplates` and `durationDistribution` consider only records whose trimmed lowercase `outcome` is `shipped`. `matchTemplate` requires equal wave count and summed absolute width difference at most 2. `durationDistribution` skips non-finite or negative hours and returns `undefined` with no samples; the shown function does not compare sample count with `MIN_DISTRIBUTION_SAMPLES`.

## Connections

`src/think/graph.ts` depends on `splitRationaleSteps` from `../track/plan.ts`, `escapeXml` from `../uplift/xml.ts`, `isCorrelationId` from `../workflow/correlation.ts`, constants and types from `./types.ts`, and `validateGraphEdges` from `./graph-expand.ts`. `src/think/history.ts` depends only on the `NodeKind` type from `./types.ts`.

## Review notes

Check changes to `NODE_ID`, positional id allocation and the rename map together, since graph ids key later maps and XML attributes. Check any change to sanitising regexes, segment splitting or word/length caps for both dropped legitimate text and unbounded scanning. Keep `parseSelectionReply` strictness distinct from the looser `parseBranchSelection` path. Verify `graphToXml` still sanitises goal, title, question, rationale and conclusion and only emits `corr` when `isCorrelationId` accepts it; `graphSketch` applies no sanitising beyond title whitespace collapsing. In `src/think/history.ts`, check ordering ties, shipped-only filtering and percentile indexing when record selection changes.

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
