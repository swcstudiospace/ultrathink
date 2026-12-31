<!-- openwiki:v1 {"module":"src/think (3/3)","sourcesHash":"502027e121c779dcccad264d95f30c6a146ed1f2e55c97dedce89b6b0eb6b754","sourceSha":"a701a36dc242aabdc0cba1cc66c63d0cd358ec4b","sources":["src/think/shape.ts","src/think/test.helpers.ts","src/think/types.ts"]} -->
# src/think (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase defines the thought-graph vocabulary and the sizing, branching, evidence, and shape-reporting rules applied to a plan.

## Interface

- `src/think/types.ts` exports the bounds `MIN_NODES` (6), `MAX_NODES` (8), `MIN_STEPS` (5), `MAX_STEPS` (8), `MIN_BRANCHES` (5), `MAX_BRANCHES` (8), and `TOT_BRANCHES` (equal to `MIN_BRANCHES`). It also exports the types `SelectorMode`, `TotEvidence`, `BranchSelectionMode`, `BranchProvenance`, `NodeKind`, `RationaleFlag`, `ThoughtNode`, `ThoughtGraph`, `ThinkEngine`, `ThinkReasoningCeiling`, and `ThinkConfig`; the lists `BRANCH_SELECTION_MODES`, `NODE_KINDS`, `THINK_ENGINES`, and `THINK_REASONING_CEILINGS`; the guards `isBranchSelectionMode`, `isNodeKind`, `isThinkEngine`, and `isThinkReasoningCeiling`, each accepting only a string present in its corresponding set; and the frozen constant `FALLBACK_GRAPH`.
- `src/think/shape.ts` exports `BRANCH_BUDGET` (48), the `TotLens` type and the eight-entry `TOT_LENSES` list (`direct`, `robust`, `complete`, `contrarian`, `evidence`, `robust-2`, `evidence-2`, `complete-2`), and the `SizingSignals` and `ShapeBlock` types. Its functions are `lensesForCount`, `defaultBranchesForKind`, `allocateBranches`, `prescribedNodeCount`, `buildShapeBlock`, `derivedTopLevelCalls`, and `buildTotEvidence`. Within the given source, `allocateBranches` calls `defaultBranchesForKind`, and `buildShapeBlock` calls the unexported `computeShapeFlags` and `dependencyLevels`.
- `src/think/test.helpers.ts` exports `instantThink`, which calls `runThink` from `src/think/pipeline.ts` with a `sleep` that delegates to `abortableSleep(0, signal)`, allowing caller options to override that default because they are spread afterwards.

## Contracts

- `lensesForCount` floors the requested count, clamps it to 5–8, and returns that prefix of `TOT_LENSES`. `defaultBranchesForKind` returns per-kind defaults (5 for `decompose` and `refine`, 6 for `understand`, `synthesize`, and `aggregate`, 7 for `generate` and `compare`, 8 for `critique`), and any kind absent from the table falls back to the `critique` default of 8.
- `allocateBranches` mutates the node array: it replaces each null, non-object, or array entry with a `critique` placeholder whose id is `forged-<​index+1>`, stamps `allocatedBranches` on non-frozen nodes only, and returns the summed allocation. When the sum exceeds 48 it trims, in order, `generate` nodes after the first down to 5, `compare` to 6, `synthesize` and `understand` to 5, `critique` to 6, the first `generate` to 5, then repeatedly decrements the largest allocation that is above its floor (6 for `critique`, otherwise the table floor or 5). No trim goes below a floor, so when floors alone exceed 48 the returned total stays above 48.
- `prescribedNodeCount` returns 6 (`MIN_NODES`) when `surfaces` and `deliverables` are both 1 and every complicating signal is false or zero; 8 when `surfaces >= 5`, `extraGenerateThreads >= 2`, `programmeScale`, or `highAmbiguity` holds; 7 when `surfaces` is 2–4, `deliverables > 1`, `deconfliction`, or `externalResourceVerdicts >= 1` holds; and 6 otherwise.
- `buildShapeBlock` stamps `shapeEdition` as `got-tot-shape/1`, counts nodes by raw array length (including unusable entries), sets `branchBudget.used` to `actualBranchCalls` when given instead of the normalized allocated sum, always sets `topLevelCalls` to `null`, and computes `dependencyLevels` over usable nodes only. Its flags are record-only values in the returned block: `node_count_out_of_range`, `node_count_below_sizing_table` (only when `prescribed` is passed), `branch_count_out_of_range` (invalid raw `allocatedBranches`, or delivered branches exceeding the normalized allocation), `tot_evidence_missing` (only for nodes with `allocatedBranches` set and a conclusion or evidence present, when evidence is absent, its branch count differs from `evidence.allocatedBranches`, its `allocatedBranches` differs from the node's, or `selectedBranch` is null or undefined), `branch_budget_exceeded` (normalized sum or `actualBranchCalls` above 48), and `wave_depth_exceeds_call_budget` (levels above 3, or 4 at 8 or more nodes, with node count capped at 2048 for this comparison).
- `normalizedAllocatedBranches`, used by both `allocateBranches`'s readers and the flags, treats a non-number, non-finite, non-integer, or negative `allocatedBranches` as the kind default and clamps valid integers to 5–8.
- `derivedTopLevelCalls` returns `4 + levels + selectCalls` over nodes deduplicated by trimmed non-empty string id (first occurrence wins). A non-negative integer `selectionAttempts` is summed per node; otherwise a level containing an unmeasured `wave-bundled` node adds one call, each `per-node` or `selector-fallback` node adds one, and a node with no selector mode adds one when its surviving branch count (derived from evidence branches, node branches, or the clamped allocation/kind default) is at least 2. Degraded nodes with neither branches nor evidence are skipped.
- `buildTotEvidence` defaults branch indexes to 1-based position, defaults `survived` to `true`, and preserves a null `selectedBranch` as null.
- `FALLBACK_GRAPH` in `src/think/types.ts` is a six-node chain (`understand` → `decompose` → `generate` → `critique` → `aggregate` → `synthesize`, each depending on the previous node), frozen at graph, array, node, and `dependsOn` level by `freezeGraph`.

## Connections

- `src/think/shape.ts` imports `dependencyLevels` from `src/think/graph.ts` and the bounds, `NodeKind`, `SelectorMode`, `ThoughtGraph`, `ThoughtNode`, and `TotEvidence` from `src/think/types.ts`.
- `src/think/types.ts` imports the `DecisionProvenance` type from `src/decisions/provenance.ts` and references `ShapeBlock` from `src/think/shape.ts` as the type of `ThoughtGraph.shape`.
- `src/think/test.helpers.ts` imports `abortableSleep` from `src/resilience/sleep.ts` and `runThink`, `RunThinkOptions`, and `ThinkResult` from `src/think/pipeline.ts`.

## Review notes

- Check any change to the bounds in `src/think/types.ts` against every consumer of `MIN_BRANCHES`/`MAX_BRANCHES` clamping in `src/think/shape.ts`, since the same literals appear as floors, ceilings, and flag thresholds.
- When changing `BRANCH_ALLOCATION`, verify both `defaultBranchesForKind` (unknown kinds resolve to `critique`) and the trim order and floors in `allocateBranches`, including the frozen-node and forged-entry paths.
- When changing flag logic, check that raw length (flags, node count) and usable-node filtering (levels, sums) remain distinct, and that `buildShapeBlock`'s `used` still reflects `actualBranchCalls` when supplied.
- When changing selection accounting, compare `derivedTopLevelCalls`' deduplication and per-node counting against the evidence fields written by `buildTotEvidence`, especially 1-based indexes and null `selectedBranch`.
- Check that `FALLBACK_GRAPH` nodes remain unfrozen-copyable by callers: `allocateBranches` skips frozen nodes, so allocations only appear if the graph is copied first.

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

- `src/think/shape.ts`
- `src/think/test.helpers.ts`
- `src/think/types.ts`
