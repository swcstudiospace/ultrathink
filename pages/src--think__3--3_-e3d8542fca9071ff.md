<!-- openwiki:v1 {"module":"src/think (3/3)","sourcesHash":"1c59fdf528eff131495d0c7487effca69c522e44cdc4a6cf22b3103e9da80ee3","sourceSha":"01ee1eb464e985fc91c8dd2fc02a03143f0d0b65","sources":["src/think/prompts.ts","src/think/replay.ts","src/think/reuplift-diff.ts","src/think/shape.ts","src/think/test.helpers.ts","src/think/types.ts","src/think/uplift-stream.ts","src/think/work-orders.ts"]} -->
# src/think (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think` defines shared thought-graph types and constants, builds planning prompts, allocates and audits Tree-of-Thought shape, and derives replay, diff, streaming, and work-order views from a graph.

## Interface

- `src/think/types.ts` exports `MIN_NODES`/`MAX_NODES` (6/8), `MIN_STEPS`/`MAX_STEPS` (5/8), `MIN_BRANCHES`/`MAX_BRANCHES` (5/8), `TOT_BRANCHES`, the `NodeKind`, `ThoughtNode`, `ThoughtGraph`, `TotEvidence`, `BranchProvenance`, `RationaleFlag`, `GroundingMarker`, `ThinkConfig`, `ThinkEngine`, and `ThinkReasoningCeiling` types, the `NODE_KINDS`, `BRANCH_SELECTION_MODES`, `THINK_ENGINES`, and `THINK_REASONING_CEILINGS` lists, guards `isNodeKind`, `isBranchSelectionMode`, `isThinkEngine`, and `isThinkReasoningCeiling`, and the frozen `FALLBACK_GRAPH`.
- `src/think/prompts.ts` exports `PromptValidationError`, builders `buildGraphSystemPrompt`, `buildTotBranchSystemPrompt(minSteps, maxSteps)`, `buildTotSelectorSystemPrompt`, and `buildThinkAddendum({tracked})`, plus prebuilt `GRAPH_SYSTEM_PROMPT`, `TOT_BRANCH_SYSTEM_PROMPT`, `TOT_SELECTOR_SYSTEM_PROMPT`, `THINK_ADDENDUM`, and `THINK_ADDENDUM_UNTRACKED`. No caller is shown in the given sources.
- `src/think/shape.ts` exports `BRANCH_BUDGET` (48), `TOT_LENSES`, `TotLens`, `lensesForCount`, `defaultBranchesForKind`, `allocateBranches`, `SizingSignals`, `prescribedNodeCount`, `ShapeBlock`, `buildShapeBlock`, `derivedTopLevelCalls`, and `buildTotEvidence`.
- `src/think/reuplift-diff.ts` exports `DiffNode`, `DiffGraph`, and `diffGraphs(oldGraph, newGraph)`; its `ChangedEdge` and `GraphDiff` interfaces are not exported.
- `src/think/replay.ts` exports `ProbeState`, `ReplayProbe`, `NodeReplay`, `ReplayAssessment`, and `assessReplay(graph, probe, freshGraph?)`, which calls `diffGraphs` only when `freshGraph` is supplied.
- `src/think/uplift-stream.ts` exports `StreamEventType`, `StreamEvent`, `streamGraph`, and `renderStream`. `src/think/work-orders.ts` exports `WorkOrderUnit`, `WorkOrder`, and `emitWorkOrders`.
- `src/think/test.helpers.ts` exports `instantThink(opts)`, which calls `runThink` from `src/think/pipeline.ts`.

## Contracts

- `buildTotBranchSystemPrompt` in `src/think/prompts.ts` throws `PromptValidationError` when either step bound is a non-integer or below 1, or when `minSteps > maxSteps`; `buildThinkAddendum` throws the same error when `tracked` is not a boolean. The other builders take no validated input.
- `allocateBranches` in `src/think/shape.ts` mutates `allocatedBranches` on unfrozen nodes, replaces null, non-object, or array entries with a `critique` placeholder, and trims in a fixed order (extra `generate` nodes, then `compare`, `synthesize`, `understand`, then `critique`, the first `generate`, then largest-first decrements) without going below per-kind floors; if floors alone exceed 48 it returns the floor sum. `defaultBranchesForKind` returns the `critique` default for an unknown kind. `lensesForCount` floors and clamps the count to 5–8.
- `prescribedNodeCount` in `src/think/shape.ts` returns 6 for the single-surface/single-deliverable case, 8 when any 8-row condition holds, 7 when any 7-row condition holds, and 6 otherwise.
- `buildShapeBlock` in `src/think/shape.ts` always sets `topLevelCalls` to `null` and reports violations as entries in `flags` rather than throwing; `derivedTopLevelCalls` returns `4 + levels + selectCalls` computed from usable, de-duplicated nodes.
- `diffGraphs` in `src/think/reuplift-diff.ts` sorts all output lists lexicographically, de-duplicates and sorts each node's `dependsOn`, and counts a node as an unchanged subgraph only when title, kind, question, and edges match and every dependency is recursively unchanged.
- `assessReplay` in `src/think/replay.ts` treats absence from the probe map as `unprobed`, computes the blast radius as transitive dependents of missing nodes excluding the missing nodes themselves, sorts `blastRadius`, and sets `replayableAsDrawn` only when nothing is missing, tainted, or unprobed.
- `streamGraph` in `src/think/uplift-stream.ts` and `emitWorkOrders` in `src/think/work-orders.ts` skip dependency ids not present in the graph and throw an `Error` naming the cycle when one is detected. `emitWorkOrders` numbers waves from 1 by dependency depth and lists only existing, earlier-wave dependencies as `entryCriteria`.

## Connections

- `src/think/prompts.ts` imports `MIN_STEPS` and `MAX_STEPS` from `src/think/types.ts`. `src/think/replay.ts` imports `diffGraphs` from `src/think/reuplift-diff.ts` and the `ThoughtGraph` type from `src/think/types.ts`.
- `src/think/shape.ts` imports `dependencyLevels` from `src/think/graph.ts` and constants and types from `src/think/types.ts`; `src/think/types.ts` in turn references `ShapeBlock` from `src/think/shape.ts` and `DecisionProvenance` from `src/decisions/provenance.ts`.
- `src/think/uplift-stream.ts` and `src/think/work-orders.ts` depend only on the `ThoughtGraph` type from `src/think/types.ts`. `src/think/test.helpers.ts` imports `abortableSleep` from `src/resilience/sleep.ts`; in `instantThink`, a `sleep` supplied in `opts` overrides the zero-delay default because `opts` is spread last.

## Review notes

- Check changes to the numeric constants in `src/think/types.ts` against every consumer shown here: step-range validation and prompt text in `src/think/prompts.ts`, and branch clamping, allocation, and flag computation in `src/think/shape.ts`.
- When editing `src/think/shape.ts`, verify forged-input handling stays intact: non-object nodes, invalid or missing `allocatedBranches`, frozen nodes, and duplicate or empty ids in `derivedTopLevelCalls`, plus the trim order and floors in `allocateBranches`.
- When editing `src/think/reuplift-diff.ts` or `src/think/replay.ts`, verify sorting, the transitive blast-radius traversal, and the three-way `summary`/`replayableAsDrawn` logic, including the unprobed-but-nothing-missing case.
- When editing `src/think/uplift-stream.ts` or `src/think/work-orders.ts`, verify unknown dependency ids are still skipped, cycles still throw, and ordering and wave numbering are unchanged.
- When editing `FALLBACK_GRAPH` in `src/think/types.ts`, verify it remains frozen by `freezeGraph` and that any new node kind is added to `NODE_KINDS`, `BRANCH_ALLOCATION` in `src/think/shape.ts`, and the prompt text in `src/think/prompts.ts` together.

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

- `src/think/prompts.ts`
- `src/think/replay.ts`
- `src/think/reuplift-diff.ts`
- `src/think/shape.ts`
- `src/think/test.helpers.ts`
- `src/think/types.ts`
- `src/think/uplift-stream.ts`
- `src/think/work-orders.ts`
