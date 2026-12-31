<!-- openwiki:v1 {"module":"src/think (3/3)","sourcesHash":"a9d28972df05536740b34e98c2cd01307b6e3faa1befe48c55f7302a9be06375","sourceSha":"32a1c851773b08993459180da774524d0d52d2a8","sources":["src/think/shape.ts","src/think/test.helpers.ts","src/think/types.ts"]} -->
# src/think (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase defines the shared thought-graph vocabulary, the fixed node and branch sizing and evidence rules for finished graphs, and a zero-delay test entry point, in `src/think/types.ts`, `src/think/shape.ts`, and `src/think/test.helpers.ts`.

## Interface

- `src/think/types.ts` exports the bounds `MIN_NODES` (6), `MAX_NODES` (8), `MIN_STEPS` (5), `MAX_STEPS` (8), `MIN_BRANCHES` (5), `MAX_BRANCHES` (8), and `TOT_BRANCHES` (equal to `MIN_BRANCHES`); the types `SelectorMode`, `TotEvidence`, `BranchSelectionMode`, `BranchProvenance`, `NodeKind`, `RationaleFlag`, `GroundingMarker`, `ThoughtNode`, `ThoughtGraph`, `ThinkEngine`, `ThinkReasoningCeiling`, and `ThinkConfig`; the lists `BRANCH_SELECTION_MODES`, `NODE_KINDS`, `THINK_ENGINES`, and `THINK_REASONING_CEILINGS`; the guards `isBranchSelectionMode`, `isNodeKind`, `isThinkEngine`, and `isThinkReasoningCeiling`; and the frozen `FALLBACK_GRAPH`. Within the shown source, `ShapeBlock` is referenced as the optional `shape` field of `ThoughtGraph`.
- `src/think/shape.ts` exports `BRANCH_BUDGET` (48), `TotLens`, `TOT_LENSES`, `lensesForCount`, `defaultBranchesForKind`, `allocateBranches`, `SizingSignals`, `prescribedNodeCount`, `ShapeBlock`, `buildShapeBlock`, `derivedTopLevelCalls`, and `buildTotEvidence`. Within the shown source, `buildShapeBlock` calls the unexported `computeShapeFlags`, and `allocateBranches`, `derivedTopLevelCalls`, and the flag logic call `defaultBranchesForKind`.
- `src/think/test.helpers.ts` exports `instantThink`, which calls `runThink` from `src/think/pipeline.ts`.

## Contracts

- Each guard returns true only for a string present in its corresponding set, and false for non-strings and unlisted strings.
- `TOT_LENSES` holds eight lenses in a fixed order. `lensesForCount` floors its argument, clamps it to `MIN_BRANCHES`..`MAX_BRANCHES`, and returns that many leading lenses.
- `defaultBranchesForKind` returns the per-kind default from its table (5 to 8 by kind); a kind missing from the table returns the `critique` default of 8. `allocateBranches` stamps `allocatedBranches` on each non-frozen node, replaces any null, non-object, or array entry with a `critique` placeholder whose id is `forged-<​position>`, and returns the summed allocation, counting an unstamped node at its kind default. When the sum exceeds 48 it trims, in order, later `generate` nodes to 5, `compare` to 6, `synthesize` and `understand` to 5, `critique` to 6, the first `generate` to 5, then the largest remaining allocations one step at a time. It never stamps below a kind floor (6 for `critique`, 5 otherwise), so the returned total can remain above 48.
- `prescribedNodeCount` returns 6 when there is exactly one surface and one deliverable and no complicating signal; 8 when surfaces are at least 5, extra generate threads are at least 2, or `programmeScale` or `highAmbiguity` is set; 7 for 2-4 surfaces, multiple deliverables, `deconfliction`, or at least one external-resource verdict; and 6 otherwise.
- `buildShapeBlock` always sets `topLevelCalls` to null, reports the raw node count including unusable entries, sets `branchBudget.used` to `actualBranchCalls` when given and otherwise to the normalised allocation sum, and computes `dependencyLevels` over usable nodes only. Normalisation maps a non-number, non-finite, non-integer, or negative `allocatedBranches` to the kind default and clamps any other value to 5..8.
- `computeShapeFlags` returns flags rather than throwing for the violations it checks: node count outside 6..8, node count below a supplied prescribed count, an invalid raw allocation or more delivered branches than allocated, `totEvidence` missing or mismatched on a node that carries `allocatedBranches` and a conclusion or evidence, summed or measured branch calls above 48, and dependency levels above 3 (4 when the capped node count reaches 8).
- `derivedTopLevelCalls` returns 4 plus one per dependency level plus derived selection calls. It ignores unusable nodes and duplicate or empty trimmed ids, counts a measured non-negative integer `selectionAttempts` as-is, adds one bundled selection call per level containing an unmeasured `wave-bundled` node, adds one per `per-node` or `selector-fallback` node, skips degraded nodes with no branch or evidence fill, and otherwise adds one where the derived survivor count is at least 2.
- `buildTotEvidence` defaults each branch index to its 1-based position, defaults `survived` to true, and passes a null `selectedBranch` through as null. In `src/think/types.ts`, `TotEvidence` branch indexes are 1-based while `ThoughtNode.selectedBranch` and `BranchProvenance.branch` are 0-based indexes into `branches`.
- `FALLBACK_GRAPH` is a six-node linear chain (`understand`, `decompose`, `generate`, `critique`, `aggregate`, `synthesize`); `freezeGraph` freezes each node, each `dependsOn` array, the node array, and the graph object.
- `instantThink` passes a sleep function that calls `abortableSleep(0, signal)`, but spreads the caller's options after it, so a caller-supplied `sleep` in those options replaces it.

## Connections

- `src/think/shape.ts` depends on `dependencyLevels` from `src/think/graph.ts` and on the bounds, `NodeKind`, `SelectorMode`, `ThoughtGraph`, `ThoughtNode`, and `TotEvidence` from `src/think/types.ts`.
- `src/think/types.ts` depends on the `DecisionProvenance` type from `src/decisions/provenance.ts` and refers to `ShapeBlock` from `src/think/shape.ts` as the type of `ThoughtGraph.shape`.
- `src/think/test.helpers.ts` depends on `abortableSleep` from `src/resilience/sleep.ts` and on `runThink`, `RunThinkOptions`, and `ThinkResult` from `src/think/pipeline.ts`.

## Review notes

- Changing `MIN_BRANCHES` or `MAX_BRANCHES` in `src/think/types.ts` also changes `lensesForCount`, the trim targets and floors in `allocateBranches`, and the ranges used by the flag and normalisation logic in `src/think/shape.ts`; check all of them together.
- Adding a `NodeKind` requires updating both `NODE_KINDS` and the allocation table: the guard and the allocator read different lists, and a kind absent from the table silently receives the `critique` default of 8 rather than an error.
- The `shapeEdition` written by `buildShapeBlock` comes from a single unexported constant in `src/think/shape.ts`; changing sizing, allocation, or selection counting does not update it automatically.
- `derivedTopLevelCalls` matches `selectorMode` strings exactly, so renaming a `SelectorMode` value changes the derived count without any type error at the comparison sites.
- Evidence flagging is keyed on `allocatedBranches` being present: a node shape change that stops stamping it also stops `tot_evidence_missing` checks for that node.
- Check the index base whenever branch data moves between `TotEvidence` (1-based) and `ThoughtNode.branches`, `selectedBranch`, or `branchProvenance` (0-based).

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
