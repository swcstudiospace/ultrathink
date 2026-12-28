<!-- openwiki:v1 {"module":"src/think (4/4)","sourcesHash":"21e128798e7f30424e883ad64e6ea388c3805638a40c73d2b89290953240452e","sourceSha":"5b003b602b2d740d52744747595168b1ed2ad39a","sources":["src/think/pipeline.ts","src/think/prompts.ts","src/think/reuplift-diff.ts","src/think/shape.ts","src/think/test.helpers.ts","src/think/types.ts"]} -->
# src/think (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think` builds a thought graph, fills each node through multiple branch candidates and a selector, records shape and evidence, and supplies prompts, graph types, and a re-uplift diff.

## Interface

- In the visible part of `src/think/pipeline.ts`, `sanitizeNodePair(thinking, conclusion)` returns a pair after selector-candidate and installed-pair sanitisation; it is called by `applyFill` and its survivor checks. `runThink(opts)` is the entry point called by `instantThink` in `src/think/test.helpers.ts`.
- `src/think/prompts.ts` exports `PromptValidationError`, `buildGraphSystemPrompt`, `GRAPH_SYSTEM_PROMPT`, `buildTotBranchSystemPrompt`, `TOT_BRANCH_SYSTEM_PROMPT`, `buildTotSelectorSystemPrompt`, `TOT_SELECTOR_SYSTEM_PROMPT`, `buildThinkAddendum`, `THINK_ADDENDUM`, and `THINK_ADDENDUM_UNTRACKED`. The visible pipeline code uses the graph, branch, and selector system-prompt constants.
- `src/think/shape.ts` exports `BRANCH_BUDGET`, `TOT_LENSES`, `lensesForCount`, `defaultBranchesForKind`, `allocateBranches`, `prescribedNodeCount`, `buildShapeBlock`, `derivedTopLevelCalls`, and `buildTotEvidence`, plus the `TotLens`, `SizingSignals`, and `ShapeBlock` types. The visible pipeline code calls `allocateBranches`, `buildShapeBlock`, and `buildTotEvidence`, and reads `TOT_LENSES` and `BRANCH_BUDGET`.
- `src/think/types.ts` exports node, step, and branch bounds, `ThoughtNode`, `ThoughtGraph`, `TotEvidence`, `BranchProvenance`, `ThinkConfig`, `FALLBACK_GRAPH`, kind/engine/reasoning sets, and the guards `isNodeKind`, `isBranchSelectionMode`, `isThinkEngine`, and `isThinkReasoningCeiling`.
- `src/think/reuplift-diff.ts` exports `DiffNode`, `DiffGraph`, and `diffGraphs(oldGraph, newGraph)`.

## Contracts

- `buildTotBranchSystemPrompt` and `buildThinkAddendum` throw `PromptValidationError` for non-positive-integer or inverted step ranges and for a non-boolean `tracked` value.
- `pairNormP` in `src/think/pipeline.ts` normalises case and marks, folds listed confusables in mixed-script words, replaces non-letter/number runs with spaces, and caps input at 128 words, 64 characters per word, and 4096 characters. `selectorCandidatePair` drops segments matching the imperative-ing or omission patterns only when the thinking/conclusion pair contains complementary or duplicated directive halves; `sanitizeGraphNodePairs` applies the same drop across adjacent and `dependsOn` node pairs and to nested branch/evidence conclusions.
- Branch and selection launches in `attemptBranch` and `attemptSelection` throw `BudgetExceededError` when their reservation callbacks refuse. `chargeCalls` floors and floors-at-zero the reported count, adds it in full to the branch or selection counter, releases the reservation count, and records overflow separately per pool against `BRANCH_BUDGET`.
- `attemptBranches` rethrows the first abort, throws `BranchPhaseError` when no branch succeeds, and otherwise returns survivors sorted by branch index. A sole survivor with no failed branches skips selection; other cases go through `attemptSelection`, whose unusable reply throws `FillRejectedError` and is wrapped as `SelectorFailedError` carrying survivors.
- `applyFill` degrades a node by clearing `thinking`, `conclusion`, `branches`, `selectedBranch`, `totEvidence`, and `branchProvenance` when the installed conclusion is empty or a non-empty rationale is fully filtered. It keeps non-chosen survivors for repair only when their installed conclusion is non-empty; otherwise it marks the node malformed-failed. On success it installs the filtered rationale and pair-sanitised conclusion and builds `totEvidence` for every allocated branch.
- `degradeNode` leaves failed fills empty and records the node in `failed` and `causes`; provider and malformed classification depend on completer reports and on whether causes are `FillRejectedError` but not `BudgetExceededError`. `runThink` retries graph building once only when the failure is not a provider failure, skips all fills after a graph provider failure, runs at most one repair pass unless repair is disabled or every node failed, and rethrows aborts after attaching the partial graph.
- `allocateBranches` stamps per-kind defaults, trims toward the 48-branch ceiling in the coded kind order, and never trims below kind floors; unknown kinds use the critique default. `buildShapeBlock` normalises invalid allocations to kind defaults or clamps them to 5–8 before summing and emitting flags. `diffGraphs` sorts added, removed, changed-edge, and unchanged lists lexicographically, and marks a node unchanged only when title, kind, question, and ordered dependencies match and every dependency is recursively unchanged.

## Connections

- `src/think/pipeline.ts` visible code depends on `opts.complete`, `opts.throttle`, `opts.signal`, `opts.sleep`, and `opts.random`, on graph helpers such as `dependencyLevels` and `topoSort`, and on shape and type exports from `src/think/shape.ts` and `src/think/types.ts`.
- `src/think/shape.ts` imports `dependencyLevels` from `src/think/graph.ts` and bounds and types from `src/think/types.ts`. `src/think/prompts.ts` imports only step bounds from `src/think/types.ts`. `src/think/types.ts` imports `DecisionProvenance` from `src/decisions/provenance.ts`.
- `src/think/test.helpers.ts` imports `abortableSleep` from `src/resilience/sleep.ts` and `runThink` from `src/think/pipeline.ts`, overriding only the retry sleep.

## Review notes

- Check reservation and settlement together: launch gates use in-flight counters, while `chargeCalls` settles reported attempts in full, so changes to either side can misstate `branchCalls`, `selectionCalls`, overflow, node attempt stamps, or the shape block.
- Check abort paths for exactly-once stamping, reservation release, no synthetic done events, and degradation of unfinished wave nodes without overwriting completed fills.
- Check any change to sanitisation segment splitting or normalisation against both the selector stage and the later installed-text and graph-pair sweeps in `runThink`, including predecessor-split and goal-text cases.
- Check prompt literal ranges against `src/think/types.ts`: the graph prompt text fixes 6 to 8 nodes in prose, while the branch prompt interpolates `MIN_STEPS` and `MAX_STEPS`.
- Check forged or legacy graph handling in `src/think/shape.ts` for null nodes, frozen nodes, duplicate or empty ids, invalid allocations, and missing evidence, and check `diffGraphs` for dependency cycles and removed dependencies.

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
