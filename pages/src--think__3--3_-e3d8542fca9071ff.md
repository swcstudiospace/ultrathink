<!-- openwiki:v1 {"module":"src/think (3/3)","sourcesHash":"fe7f82e39f31ccc373b53547cd2388be77d3d460fe9655ee93926f2bcb00f7ee","sourceSha":"92655400a44010d1ed7ab68e116dcaebf9efc2c3","sources":["src/think/prompts.ts","src/think/replay.ts","src/think/reuplift-diff.ts","src/think/shape.ts","src/think/test.helpers.ts","src/think/types.ts"]} -->
# src/think (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think` supplies the shared thought-graph vocabulary, planner and selector prompt text, Tree-of-Thought branch and shape accounting, structural graph diffing, replay assessment, and a test wrapper around the pipeline entry point.

## Interface

- `src/think/types.ts` exports the size constants `MIN_NODES`, `MAX_NODES`, `MIN_STEPS`, `MAX_STEPS`, `MIN_BRANCHES`, `MAX_BRANCHES`, and `TOT_BRANCHES`; the `NodeKind`, `ThoughtNode`, `ThoughtGraph`, `TotEvidence`, `BranchProvenance`, `GroundingMarker`, and `ThinkConfig` types; the guards `isNodeKind`, `isBranchSelectionMode`, `isThinkEngine`, and `isThinkReasoningCeiling`; and the deeply frozen `FALLBACK_GRAPH`.
- `src/think/prompts.ts` exports `PromptValidationError`, the builders `buildGraphSystemPrompt`, `buildTotBranchSystemPrompt`, `buildTotSelectorSystemPrompt`, and `buildThinkAddendum`, plus the prebuilt constants `GRAPH_SYSTEM_PROMPT`, `TOT_BRANCH_SYSTEM_PROMPT`, `TOT_SELECTOR_SYSTEM_PROMPT`, `THINK_ADDENDUM`, and `THINK_ADDENDUM_UNTRACKED` built at module load.
- `src/think/shape.ts` exports `BRANCH_BUDGET`, `TOT_LENSES`, `lensesForCount`, `defaultBranchesForKind`, `allocateBranches`, `prescribedNodeCount`, `buildShapeBlock`, `derivedTopLevelCalls`, and `buildTotEvidence`, together with the `TotLens`, `SizingSignals`, and `ShapeBlock` types.
- `src/think/reuplift-diff.ts` exports `diffGraphs` and the `DiffNode` and `DiffGraph` input types; its result types `ChangedEdge` and `GraphDiff` are not exported from that file.
- `src/think/replay.ts` exports `assessReplay` and the `ProbeState`, `ReplayProbe`, `NodeReplay`, and `ReplayAssessment` types.
- `src/think/test.helpers.ts` exports `instantThink`, which calls `runThink` from `src/think/pipeline.ts` with a zero-delay `sleep`.

## Contracts

- `buildTotBranchSystemPrompt` and `buildThinkAddendum` in `src/think/prompts.ts` throw `PromptValidationError` (with `code` `"invalid-prompt-input"`) on non-positive-integer or inverted step ranges and on a non-boolean `tracked` option; `buildGraphSystemPrompt` and `buildTotSelectorSystemPrompt` take no parameters.
- `allocateBranches` in `src/think/shape.ts` mutates its input array: it replaces null, non-object, or array entries with `critique` placeholder nodes, writes `allocatedBranches` only on non-frozen nodes, and leaves frozen nodes to read back the kind default. Trimming runs in a fixed order — extra `generate` nodes, then `compare`, `synthesize`, `understand`, then `critique` to its floor of 6, the first `generate`, then largest-first decrements — and never stamps below a kind floor, so the returned total can exceed `BRANCH_BUDGET` when floors alone exceed it. Unknown kinds fall back to the `critique` allocation in `defaultBranchesForKind`.
- `prescribedNodeCount` returns `MIN_NODES` for the single-surface, single-deliverable, uncomplicated case, 8 for the high-complexity signals, 7 for the middle signals, and 6 otherwise; it reads only `SizingSignals` fields.
- `buildShapeBlock` never throws on malformed graphs in the shown code: non-usable nodes are filtered for level and allocation computation while `nodeCount` counts raw entries, and violations are reported as `flags` entries with codes including `node_count_out_of_range`, `branch_budget_exceeded`, and `tot_evidence_missing`.
- `diffGraphs` in `src/think/reuplift-diff.ts` copies and sorts each node's dependencies before comparing, returns all id lists sorted lexicographically, and marks a node unchanged only when title, kind, question, and sorted dependencies match and every dependency is recursively unchanged; a dependency on the current recursion stack yields not-unchanged.
- `assessReplay` in `src/think/replay.ts` derives `tainted` and `blastRadius` by walking reverse dependency edges from `missing` nodes, and sets `replayableAsDrawn` only when no node is missing, none is tainted, and none is unprobed. `graphDiff` is present only when a `freshGraph` argument is supplied.

## Connections

- `src/think/prompts.ts` imports `MIN_STEPS` and `MAX_STEPS` from `src/think/types.ts` as the defaults for `buildTotBranchSystemPrompt`.
- `src/think/shape.ts` imports `dependencyLevels` from `src/think/graph.ts` and the node, branch, and evidence types and limits from `src/think/types.ts`; `ThoughtGraph.shape` in `src/think/types.ts` in turn references `ShapeBlock` from `src/think/shape.ts`.
- `src/think/replay.ts` imports `diffGraphs` from `src/think/reuplift-diff.ts` for the optional `graphDiff`.
- `src/think/types.ts` imports the `DecisionProvenance` type from `src/decisions/provenance.ts`.
- `src/think/test.helpers.ts` imports `abortableSleep` from `src/resilience/sleep.ts` and `runThink` from `src/think/pipeline.ts`; because `...opts` is spread after the default `sleep`, a caller-supplied `sleep` overrides the zero-delay one.

## Review notes

- Check index bases when touching evidence code: `TotEvidence` branch and selected-branch indexes built by `buildTotEvidence` are 1-based, while `ThoughtNode.selectedBranch` and `BranchProvenance.branch` in `src/think/types.ts` are 0-based.
- Changing `TOT_LENSES` order or length changes every `lensesForCount` result, since it slices the array by clamped count; changing `BRANCH_ALLOCATION` changes both allocation and the floor behaviour of the budget backstop.
- `allocateBranches` has observable side effects on its argument, including replacing malformed entries and stamping nodes, so callers passing shared or frozen graphs need re-checking after any change; `runThink` is referenced as copying the fallback before allocating.
- Duplicate node ids behave differently across files: `index` in `src/think/reuplift-diff.ts` keeps the last occurrence, while `derivedTopLevelCalls` in `src/think/shape.ts` keeps the first non-empty trimmed id.
- Any change to the constants in `src/think/types.ts` flows into prompt defaults, sizing range flags, and lens slicing simultaneously, so all three files need review together.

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
