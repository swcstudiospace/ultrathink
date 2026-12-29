<!-- openwiki:v1 {"module":"src/think (1/2)","sourcesHash":"92c93025155f7e87795446e64375097ff5cd375e66f060fd7f0cc740877cc39b","sourceSha":"4eac4139f95e17ebbc2bbbf2c97cf30e7dc359f2","sources":["src/think/causal.ts","src/think/compile.ts","src/think/double-uplift.ts","src/think/edge-review.ts","src/think/edge-types.ts","src/think/graph-expand.ts","src/think/graph.ts","src/think/history.ts"]} -->
# src/think (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase transforms thought-graph data into normalized graphs, validated expansions, compiled execution plans, advisory causal decisions, and double-uplift prompt artefacts.

## Interface

- `src/think/graph.ts` exports `normalizeGraph`, `isFallbackGraph`, `topoSort`, `dependencyLevels`, `workflowWaves`, `validateThoughtGraphEdges`, XML/JSON extraction helpers, `readNodeText`, `parseNodeFill`, `parseSelectionReply`, `parseBranchSelection`, `parseBranchSelectionReason`, `matchesSqueezed`, `graphToXml`, `injectGraphXml`, and `graphSketch`. Within the given sources, `src/think/causal.ts` calls `topoSort`; `src/think/compile.ts` calls `dependencyLevels`; `src/think/double-uplift.ts` calls `dependencyLevels`.
- `src/think/graph-expand.ts` exports `parseGraphXml`, `expandGraphXml`, `validateGraphEdges`, `InvalidTransitionError`, `isInvalidTransitionError`, `sha256Hex`, `headerFor`, `commitGraphPointer`, and `validateExpansionIdempotence`. `src/think/graph.ts` re-exports `validateGraphEdges` and `ExpandRefusal`.
- `src/think/compile.ts` exports `compileGraph`, `CompileGraphInput`, and `DurationEstimates`; its returned `CompiledGraph` shape is declared without an `export` keyword in the given source.
- `src/think/causal.ts` exports `validateSignal`, `shadowReorder`, `respectsHardEdges`, `analyzeBlocked`, `planUnblock`, `createCalibrationLedger`, `recordCalibration`, `calibrationError`, `evaluateGate`, and `replayCounterfactual`.
- `src/think/edge-types.ts` exports `EDGE_TYPES`, `EdgeType`, `TypedEdge`, `EdgeValidation`, `isEdgeType`, `validateEdge`, and `validateEdges`. `src/think/edge-review.ts` exports `VerifiedEdge`, `ReviewEdgesOptions`, `reviewEdges`, and `verifyEdges`; `src/think/compile.ts` calls all three edge modules.
- `src/think/history.ts` exports `GraphHistoryRecord`, `HistorySource`, `localHistorySource`, `waveSignature`, `extractTemplates`, `matchTemplate`, `durationDistribution`, and `MIN_DISTRIBUTION_SAMPLES`. `src/think/double-uplift.ts` exports `promptAccounting`, `countXmlLines`, `buildStageMetrics`, `buildIssuesXml`, `injectIssuesXml`, `extractLinkedIssues`, `buildFinalPrompt`, `buildDispatchGate`, and `runSecondUplift`. No call sites outside `src/think` are shown in the given sources.

## Contracts

- Failure styles differ by function: `validateSignal` and `validateEdge` return `{ ok: false, code, reason }`; `recordCalibration` throws `Error`; `compileGraph` throws `TypeError` for invalid duration values, a non-positive default, or an invalid typed edge; `parseGraphXml` throws `InvalidTransitionError`, while `expandGraphXml` returns `ExpandRefusal` only when `strict` is false.
- `src/think/graph.ts` `normalizeGraph` drops non-object entries, de-duplicates ids, replaces invalid or prototype-key ids positionally, rewrites renamed dependencies, drops dependencies not earlier in node order, truncates excess nodes from the middle, returns the fallback graph when fewer than `minNodes` remain, and forces the last node to `synthesize` with leaf fan-in.
- `dependencyLevels` ignores nodes beyond the first 2048, caps each dependency list at 2048, trims ids, keeps the first occurrence of an id, and assigns cycle remnants after Kahn processing. `parseNodeFill` returns an empty rejected fill unless closed rationale and conclusion text yield between `MIN_STEPS` and `MAX_STEPS` steps. `parseSelectionReply` accepts only one whole-reply `<​selection>` block containing `<​selected>` and non-empty `<​reason>`.
- `src/think/graph-expand.ts` requires graph and node ids matching `[A-Za-z0-9_-]{1,64}`, a positive-integer version, closed node kinds and guard names, exactly the terminals `merged` and `failed`, no duplicate nodes, acyclic combined edges and `dependsOn`, and a guard-chain from every node to a terminal. Successful expansion writes `fsm-snapshot.json` first and `manifest.json` last, each via temporary file, `fsync`, and rename. `commitGraphPointer` and `validateExpansionIdempotence` return failure values instead of throwing on missing, corrupt, or mismatched manifests.
- `src/think/compile.ts` works on copied nodes, folds a trivial node only when it has exactly one dependent, sums merged constituents' durations, excludes declared loop-back pairs from dependency levelling, adds `blocks` dependencies before re-levelling, and emits `folded`, `loopBack`, `cycle`, `wave-conflict`, and optional `template` annotations. History-derived fields are added only when `history` is not `undefined`.
- `src/think/causal.ts` `shadowReorder` silently discards invalid signals, scores a node from signals whose `edgeKey` target follows the final `->`, keeps sealed ids at their base indices, and falls back to base order when interleaving or re-sorting violates hard edges or sealed placement. Outputs use shallow `Object.freeze`. `evaluateGate` denies with accumulated reasons, using defaults of one calibration entry and maximum error `0.5`; `replayCounterfactual` reports violations and counts moved positions rather than throwing.
- `src/think/edge-review.ts` checks cycles separately per edge type, checks `blocks` wave order only when waves are supplied, and checks `cites` endpoints only when `nodeIds` are supplied. `src/think/history.ts` uses only records whose trimmed lowercase outcome is `shipped`; template matches require equal wave counts and distance at most 2.
- `src/think/double-uplift.ts` `runSecondUplift` returns the ISSUES-enriched first XML on provider error, empty reply, or failed XML check; it rethrows only errors named `AbortError`. `buildFinalPrompt` returns fixed `truncation_markers: 0`, `rationale_preserved_pct: 100`, and `full_prompt_beneath: true`; `buildDispatchGate` always returns `specialists_before_final: 0`.

## Connections

- `src/think/graph.ts` depends on `splitRationaleSteps` from `src/track/plan.ts`, `escapeXml` from `src/uplift/xml.ts`, `isCorrelationId` from `src/workflow/correlation.ts`, and types and constants from `src/think/types.ts`.
- `src/think/compile.ts` depends on `src/track/plan.ts`, `src/think/edge-review.ts`, `src/think/edge-types.ts`, `src/think/history.ts`, `src/think/graph.ts`, and `src/think/types.ts`. `src/think/causal.ts` depends on `topoSort` and `ThoughtGraph` from `src/think/graph.ts` and `src/think/types.ts`.
- `src/think/graph-expand.ts` uses Node `crypto`, `fs`, and `path` APIs plus `NODE_KINDS` from `src/think/types.ts`. `src/think/double-uplift.ts` depends on `dependencyLevels`, `defaultBranchesForKind` from `src/think/shape.ts`, branch constants from `src/think/types.ts`, and `escapeXmlText` and `checkUpliftXml` from `src/uplift/xml.ts`. The contents of those imported modules are not shown here.

## Review notes

- Check any change to id renaming, middle truncation, back-edge dropping, or synthesis fan-in in `normalizeGraph`, because downstream maps key by node id. Check the 2048 caps and cycle-remnant assignment in `dependencyLevels` for changed wave membership.
- Check strict versus non-strict paths in `src/think/graph-expand.ts` keep validation before directory creation and file writes, preserve write order, and keep line numbers after comment blanking. Check `commitGraphPointer` still leaves listed file hashes unchanged.
- In `src/think/compile.ts`, verify merged duration provenance, loop-back exclusion, folded-endpoint resolution for `blocks`, and that history changes only add citations and estimates. In `src/think/causal.ts`, verify sealed-node index handling, fallback to base order, gate defaults, and the different throw/return/refusal styles.
- In `src/think/double-uplift.ts`, scrutinize `promptAccounting` fallback precedence for degraded, measured, and legacy nodes, and confirm `runSecondUplift` preserves every supplied issue identifier while retaining its abort and fallback behaviour.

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
- `src/track/create.ts`

## Files

- `src/think/causal.ts`
- `src/think/compile.ts`
- `src/think/double-uplift.ts`
- `src/think/edge-review.ts`
- `src/think/edge-types.ts`
- `src/think/graph-expand.ts`
- `src/think/graph.ts`
- `src/think/history.ts`
