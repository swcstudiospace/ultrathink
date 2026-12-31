<!-- openwiki:v1 {"module":"src/think (1/3)","sourcesHash":"4d6aa6acca1534a4fdfb7b57a861a7b1a97c6cdba1d19019b897ed77132076c4","sourceSha":"01ee1eb464e985fc91c8dd2fc02a03143f0d0b65","sources":["src/think/acceptance.ts","src/think/blackboard.ts","src/think/causal.ts","src/think/compile.ts","src/think/double-uplift.ts","src/think/edge-review.ts","src/think/edge-types.ts","src/think/edge.ts","src/think/federation.ts","src/think/graph-expand.ts"]} -->
# src/think (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase compiles thought graphs into execution artefacts, evaluates plans against supplied evidence, and connects planning to memory and governance services.

## Interface

- `src/think/acceptance.ts` exports `compileCriterion`, `compileAcceptanceCriteria`, and `evaluateAcceptance`, with `AcceptanceCheck`, `AcceptanceFacts`, `EvaluatedCheck`, and `AcceptanceSummary` types.
- `src/think/blackboard.ts` exports `mergeBlackboards` and the `Blackboard`, `BlackboardEntry`, `BlackboardConflict`, and `MergedBlackboard` types.
- `src/think/causal.ts` exports `validateSignal`, `shadowReorder`, `respectsHardEdges`, `analyzeBlocked`, `planUnblock`, `createCalibrationLedger`, `recordCalibration`, `calibrationError`, `evaluateGate`, and `replayCounterfactual`.
- `src/think/compile.ts` exports `compileGraph`, `CompileGraphInput`, and `DurationEstimates`; its `CompiledGraph` and related result types are not exported.
- `src/think/double-uplift.ts` exports `promptAccounting`, `countXmlLines`, `buildStageMetrics`, `buildIssuesXml`, `injectIssuesXml`, `extractLinkedIssues`, `buildFinalPrompt`, `buildDispatchGate`, and async `runSecondUplift`.
- `src/think/edge-types.ts` exports `EDGE_TYPES`, `isEdgeType`, `validateEdge`, and `validateEdges`.
- `src/think/edge-review.ts` exports `reviewEdges` and `verifyEdges`; `VerifiedEdge` is exported but `EdgeFinding` is not.
- `src/think/edge.ts` exports `createEdgeContext`, `recallMemory`, `planDigest`, `buildPlanDocument`, `retainPlan`, `salientTerms`, and `andaShadow`.
- `src/think/federation.ts` exports `federateGraphs` and its federated graph types.
- `src/think/graph-expand.ts` exports `InvalidTransitionError`, `isInvalidTransitionError`, `validateGraphEdges`, `parseGraphXml`, `expandGraphXml`, `commitGraphPointer`, `validateExpansionIdempotence`, `sha256Hex`, and `headerFor`.

## Contracts

In `src/think/acceptance.ts`, classification tries a backticked path or bare name, then a backticked command, then a named test, then a metric pattern, then `manual`. `evaluateAcceptance` maps a present positive fact to `pass`, a present negative fact to `fail`, and any missing fact to `unrun`; counts are derived from those outcomes.

In `src/think/blackboard.ts`, `mergeBlackboards` throws on differing `programme` values. Nodes with one distinct conclusion keep the earliest entry by `at`; nodes with differing conclusions produce a conflict containing all entries and are excluded from merged `entries`.

In `src/think/causal.ts`, `validateSignal` returns `INVALID_SIGNAL` refusals rather than throwing for non-objects, missing `edgeKey`, non-finite or negative `cost`, `confidence` outside `[0,1]`, or a `source` other than `synthetic`/`replay`. `recordCalibration` instead throws on those conditions. Outputs from its reorder, blocked-analysis, unblock, gate, and replay functions are frozen; `evaluateGate` collects all denial reasons in `reasons` and sets `allow` only when that list is empty.

In `src/think/compile.ts`, `compileGraph` throws `TypeError` for invalid duration values, a non-positive default, or an invalid typed edge. It works on copied nodes, folds trivial nodes into a single dependent to a fixpoint, excludes declared loop-back pairs from node dependencies, sums constituent durations, and adds cycle, fold, loop-back, and wave-conflict annotations rather than dropping those cases.

In `src/think/double-uplift.ts`, `runSecondUplift` returns the issues-enriched first XML on provider error, empty reply, or failed XML check, with distinct `fallbackReason` values; an error named `AbortError` is rethrown. `injectIssuesXml` replaces an existing `ISSUES` block and returns the input unchanged for an empty reference list.

In `src/think/edge.ts`, `createEdgeContext`, `recallMemory`, `retainPlan`, and `andaShadow` convert failures into typed slot statuses instead of throwing. `buildPlanDocument` truncates its joined content to 8,000 characters and recall sections are capped at 2,000 characters.

In `src/think/graph-expand.ts`, `parseGraphXml` throws `InvalidTransitionError` for structural and semantic violations; `expandGraphXml` rethrows in strict mode and returns `ExpandRefusal` in non-strict mode before writing. `commitGraphPointer` and `validateExpansionIdempotence` return `false` or a non-valid status on mismatch or unreadable input instead of throwing.

## Connections

`src/think/compile.ts` depends on `dependencyLevels` from `src/think/graph.ts`, `splitRationaleSteps` from `src/track/plan.ts`, edge validation and review from `src/think/edge-types.ts` and `src/think/edge-review.ts`, and history helpers from `src/think/history.ts`. `src/think/causal.ts` depends on `topoSort` from `src/think/graph.ts` and `ThoughtGraph` from `src/think/types.ts`. `src/think/acceptance.ts` imports `criteriaLines` from `src/uplift/spec-quality.ts`. `src/think/double-uplift.ts` imports graph, shape, type, and XML helpers from `src/think/graph.ts`, `src/think/shape.ts`, `src/think/types.ts`, and `src/uplift/xml.ts`. `src/think/edge.ts` imports Anda, Hindsight, gateway, RAG, and redaction modules and Node `node:crypto`. `src/think/graph-expand.ts` imports Node `node:crypto`, `node:fs`, and `node:path`, plus `NODE_KINDS` from `src/think/types.ts`.

## Review notes

Check classification precedence and regex changes in `src/think/acceptance.ts` against all five kinds, especially criteria matching both test and metric patterns. Check that blackboard, causal, and compile tie-breaking and sorting remain deterministic and that frozen causal outputs are not mutated by callers. When changing `src/think/compile.ts`, verify folded-node step order, duration provenance, blocks-edge wave retargeting, and that history inputs only add `templateCitations`, `criticalPathEstimate`, and template annotations. When changing `src/think/double-uplift.ts`, test the accounting fallbacks for degraded, duplicate, and non-object nodes and each `runSecondUplift` fallback reason. When changing `src/think/graph-expand.ts`, verify validation precedes all writes and that snapshot, node, state, and manifest write order is preserved.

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

- `src/think/acceptance.ts`
- `src/think/blackboard.ts`
- `src/think/causal.ts`
- `src/think/compile.ts`
- `src/think/double-uplift.ts`
- `src/think/edge-review.ts`
- `src/think/edge-types.ts`
- `src/think/edge.ts`
- `src/think/federation.ts`
- `src/think/graph-expand.ts`
