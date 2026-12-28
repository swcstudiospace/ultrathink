<!-- openwiki:v1 {"module":"src/think (4/4)","sourcesHash":"86f4d2ab3909050fa4615ca539669be4a2ba3299efeead35d210ba4a784fa44b","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/think/pipeline.ts","src/think/prompts.ts","src/think/reuplift-diff.ts","src/think/shape.ts","src/think/test.helpers.ts","src/think/types.ts"]} -->
# src/think (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module builds a Graph-of-Thought plan by generating a reasoning-node graph, filling each node through parallel lens branches and selection, and recording the resulting graph, evidence, and shape.

## Interface

- `src/think/types.ts` exports node/step/branch bounds (`MIN_NODES`, `MAX_NODES`, `MIN_STEPS`, `MAX_STEPS`, `MIN_BRANCHES`, `MAX_BRANCHES`, `TOT_BRANCHES`), guards (`isNodeKind`, `isBranchSelectionMode`, `isThinkEngine`, `isThinkReasoningCeiling`), types including `ThoughtNode`, `ThoughtGraph`, `TotEvidence`, `BranchProvenance`, `ThinkConfig`, and the frozen `FALLBACK_GRAPH`.
- `src/think/prompts.ts` exports `PromptValidationError`, prompt builders `buildGraphSystemPrompt`, `buildTotBranchSystemPrompt`, `buildTotSelectorSystemPrompt`, `buildThinkAddendum`, and prebuilt constants `GRAPH_SYSTEM_PROMPT`, `TOT_BRANCH_SYSTEM_PROMPT`, `TOT_SELECTOR_SYSTEM_PROMPT`, `THINK_ADDENDUM`, `THINK_ADDENDUM_UNTRACKED`.
- `src/think/shape.ts` exports `BRANCH_BUDGET` (48), `TOT_LENSES`, `lensesForCount`, `defaultBranchesForKind`, `allocateBranches`, `prescribedNodeCount`, `buildShapeBlock`, `derivedTopLevelCalls`, and `buildTotEvidence`.
- `src/think/pipeline.ts` exports, in the part shown, `sanitizeNodePair` and `runThink`; `runThink` is called by `instantThink` in `src/think/test.helpers.ts`, and internally calls graph building, `allocateBranches`, wave filling, repair, final sanitisation, and `buildShapeBlock`.
- `src/think/reuplift-diff.ts` exports `DiffNode`, `DiffGraph`, and `diffGraphs` for comparing two graphs without mutating them.

## Contracts

- `buildTotBranchSystemPrompt` and `buildThinkAddendum` throw `PromptValidationError` on non-positive-integer step bounds, inverted step ranges, or a non-boolean `tracked` value.
- `allocateBranches` in `src/think/shape.ts` stamps per-kind branch counts, replaces non-object node entries with critique placeholders, skips frozen nodes, and trims toward the 48-branch ceiling without going below kind floors; if floors alone exceed the ceiling it returns the floor sum and `computeShapeFlags` emits `branch_budget_exceeded`.
- `buildShapeBlock` normalises invalid or out-of-range allocations to clamped values or kind defaults before summing, and emits flags for node-count, branch-count, budget, wave-depth, and evidence mismatches.
- In `src/think/pipeline.ts`, branch and selection launches are gated on in-flight reservations (`branchLaunched`, `selectionLaunched`) against `BRANCH_BUDGET`; `chargeCalls` charges floored, non-negative reported counts in full, releases each reservation once, and records overflow separately per pool.
- A sole surviving branch with no failures skips the selector; otherwise `attemptFill` runs a per-node selector. Selector failures are wrapped in `SelectorFailedError` carrying survivors for selection-only retry, and exhausted selector failures degrade the node via `degradeNode`, which empties thinking/conclusion and clears branches, evidence, and provenance.
- `applyFill` installs only `sanitizeNodePair` output; if the installed conclusion is empty it degrades the node, retaining viable non-chosen survivors for repair or marking it malformed-failed when none survive. Abort errors propagate, with `attachPartialGraph` marking unfilled nodes degraded and attaching the partial graph to the error.
- Pair sanitisation (`selectorCandidatePair`, `selectorCandidatePairWithPredecessor`, `sanitizeGraphNodePairs`) drops segments matching the omission pattern shown or `PAIR_IMP_ING` when complementary halves appear within a node, across thinking/conclusion, across predecessor or dependency/adjacent node pairs, or graph-wide with extra texts.
- `diffGraphs` sorts ids and edge lists lexicographically, deduplicates dependencies when indexing, and marks a node unchanged only when title, kind, question, and sorted dependencies match and every dependency is recursively unchanged.

## Connections

- `src/think/shape.ts` imports `dependencyLevels` from `src/think/graph.ts` and types and bounds from `src/think/types.ts`.
- `src/think/prompts.ts` imports `MIN_STEPS` and `MAX_STEPS` from `src/think/types.ts`.
- `src/think/types.ts` imports `DecisionProvenance` from `src/decisions/provenance.ts`.
- `src/think/test.helpers.ts` imports `abortableSleep` from `src/resilience/sleep.ts` and `runThink` from `src/think/pipeline.ts`, overriding only the retry sleep.
- The pipeline code shown uses the prompt constants from `src/think/prompts.ts`, shape helpers and `TOT_LENSES` from `src/think/shape.ts`, and graph, parsing, retry, sanitisation, and accounting helpers whose definitions are outside the part shown.

## Review notes

- Check any change to branch allocation, reservation gating, or `chargeCalls` against measured-attempt stamps, per-pool overflow fields, and the shape block's `used` value together; launches and settled spend are accounted separately.
- Check abort paths for exactly-once stamping and reservation release in both branch and selection calls, including late settlements after a race is lost.
- Check changes to segment splitting, normalisation, or the omission pattern against cross-node and predecessor cases, not only single-node text.
- Check that degraded, emptied, and repair-skipped nodes stay distinct: they differ in `malformedFailed`, `providerFailed`, retained survivors, and whether repair may retry them.
- Check `diffGraphs` recursion on cyclic or missing dependencies, and `allocateBranches` handling of frozen, forged, or non-object node entries.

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

- `src/think/pipeline.ts`
- `src/think/prompts.ts`
- `src/think/reuplift-diff.ts`
- `src/think/shape.ts`
- `src/think/test.helpers.ts`
- `src/think/types.ts`
