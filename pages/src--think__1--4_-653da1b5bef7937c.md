<!-- openwiki:v1 {"module":"src/think (1/4)","sourcesHash":"8dec2bab943c39929ce39395a8f760cf487b4879d4f43bacc329440c555e65aa","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["src/think/causal.ts","src/think/compile.ts","src/think/double-uplift.ts","src/think/edge-review.ts","src/think/edge-types.ts","src/think/graph-expand.ts"]} -->
# src/think (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think` validates, compiles, expands, and evaluates thought graphs without executing their steps.

## Interface

`src/think/edge-types.ts` exports `EDGE_TYPES`, `EdgeType`, `TypedEdge`, `EdgeValidation`, `isEdgeType`, `validateEdge`, and `validateEdges`. `src/think/edge-review.ts` exports `VerifiedEdge`, `ReviewEdgesOptions`, `reviewEdges`, and `verifyEdges`; `compileGraph` calls the latter two internally. `src/think/compile.ts` exports `DurationEstimates`, `CompileGraphInput`, and `compileGraph`. `src/think/causal.ts` exports `validateSignal`, `shadowReorder`, `respectsHardEdges`, `analyzeBlocked`, `planUnblock`, `createCalibrationLedger`, `recordCalibration`, `calibrationError`, `evaluateGate`, and `replayCounterfactual`, plus their option/result types. `src/think/double-uplift.ts` exports `promptAccounting`, `countXmlLines`, `buildStageMetrics`, `buildIssuesXml`, `injectIssuesXml`, `extractLinkedIssues`, `buildFinalPrompt`, `buildDispatchGate`, and `runSecondUplift`. `src/think/graph-expand.ts` exports `parseGraphXml`, `expandGraphXml`, `validateGraphEdges`, `commitGraphPointer`, `validateExpansionIdempotence`, `sha256Hex`, `headerFor`, `InvalidTransitionError`, and related types. No callers outside these files are shown, except internal calls described here.

## Contracts

`validateEdge` and `validateSignal` return typed refusals instead of throwing: edges require a known type and non-empty trimmed endpoints; signals require a non-empty `edgeKey`, finite non-negative `cost`, `confidence` in `[0,1]`, and `source` of `synthetic` or `replay`. `shadowReorder` silently drops invalid signals, scores targets by `confidence * 100 - cost`, keeps sealed nodes at their base indices, tie-breaks by base topological order, and falls back to base order when its candidate order violates `dependsOn` or sealed placement; returned objects, arrays, and scores are frozen. `analyzeBlocked` labels nodes with blocked dependencies `upstream-blocked`, others `self-blocked`, and derives root blockers and maximum blocked depth with cycle protection. `planUnblock` Kahn-orders root blockers, appends cyclic leftovers in input order, and returns sorted uncovered blocked nodes. `recordCalibration` throws on non-`synthetic`/`replay` sources, empty `edgeKey`, or confidences outside `[0,1]`; `calibrationError` is mean absolute error, or `0` when empty. `evaluateGate` accumulates denial reasons for non-advisory orders, hard-edge or sealed violations, unplanned roots, uncovered nodes, too few ledger entries (default 1), and error above the threshold (default `0.5`, checked only when entries exist). `replayCounterfactual` reports, rather than repairs, hard-edge, sealed, and `maxMoves` violations.

`compileGraph` throws `TypeError` for non-finite or negative duration entries, a non-positive default duration, or an invalid typed edge. It folds nodes with at most one step into a single dependent to a fixpoint, preserving steps dependency-first and summing constituent durations; loop-back edges are removed from dependencies and annotated; cycles found by Tarjan SCC are annotated; `blocks` edges add wave dependencies and produce `wave-conflict` annotations when the base levelling co-located endpoints. Optional `history` only adds template citations/annotations and a p50/p90 estimate.

`reviewEdges` reports per-type cycles, `blocks` wave conflicts only when wave data is supplied, and dangling `cites` only when `nodeIds` is supplied. `verifyEdges` marks an edge unverified if any finding implicates it, expanding cycle findings to all same-type edges inside the cycle.

`parseGraphXml` in `src/think/graph-expand.ts` throws `InvalidTransitionError` for closed-markup, identifier, guard, terminal, reachability, and cycle violations. `expandGraphXml` writes nothing before validation, then writes `fsm-snapshot.json`, node files, `STATE.md`, and finally `manifest.json`, each non-manifest write via temporary file, fsync, and rename. `commitGraphPointer` and `validateExpansionIdempotence` return `false` or a `missing`/`stale` result instead of throwing on skew or unreadable state.

`runSecondUplift` returns the issue-injected first XML without calling `complete` when there are no issues, rethrows `AbortError`, and maps other provider or validation failures to fallback results with distinct `fallbackReason` values.

## Connections

`src/think/causal.ts` depends on `topoSort` from `src/think/graph.ts` and `ThoughtGraph` from `src/think/types.ts`. `src/think/compile.ts` depends on `splitRationaleSteps` from `src/track/plan.ts`, edge validation/review from `src/think/edge-types.ts` and `src/think/edge-review.ts`, levelling from `src/think/graph.ts`, and history helpers from `src/think/history.ts`. `src/think/double-uplift.ts` depends on `src/think/graph.ts`, `src/think/shape.ts`, `src/think/types.ts`, and XML helpers from `src/uplift/xml.ts`. `src/think/graph-expand.ts` uses Node `crypto`, `fs`, and `path`, plus `NODE_KINDS` from `src/think/types.ts`.

## Review notes

Check that any new signal, edge, guard, node-kind, or lifecycle value is rejected or handled at every validator that enumerates it. Preserve frozen return values, lexicographic/deterministic ordering in `src/think/compile.ts` and `src/think/graph-expand.ts`, sealed-node and hard-edge fallbacks in `src/think/causal.ts`, and the write order and digest checks in `expandGraphXml`. For changes to `promptAccounting`, test measured, degraded, wave-bundled, duplicated, and malformed node records separately, since each branch changes branch or selection counts.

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

- `src/think/causal.ts`
- `src/think/compile.ts`
- `src/think/double-uplift.ts`
- `src/think/edge-review.ts`
- `src/think/edge-types.ts`
- `src/think/graph-expand.ts`
