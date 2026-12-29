<!-- openwiki:v1 {"module":"src/think (4/4)","sourcesHash":"ebeeb8d82a45b2d58634ee302066e9d77d439b8a0b0ec5f63ba609379ee505d9","sourceSha":"d3fdb5691c6f8e127122b52f7f02ef83d3bfcc50","sources":["src/think/pipeline.ts","src/think/prompts.ts","src/think/reuplift-diff.ts","src/think/shape.ts","src/think/test.helpers.ts","src/think/types.ts"]} -->
# src/think (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase builds, fills, selects, sanitises, and records a Graph-of-Thought plan, together with its prompt text, shape accounting, vocabulary, and graph-diff helper.

## Interface

- `src/think/pipeline.ts` (part 2 of 2 only): exports `runThink(opts)` and `sanitizeNodePair(thinking, conclusion)`. `runThink` builds the graph, fills dependency levels via `fillWave`/`fillNode`, optionally repairs failures, applies a final cross-node sweep, and returns graph, shape, metrics, accounting, and degradation data. Internal helpers include `buildGraph`, `attemptBranch`, `attemptSelection`, `attemptBranches`, `attemptFill`, `applyFill`, `degradeNode`, `chargeCalls`, `repairPass`, and `sanitizeGraphNodePairs`.
- `src/think/prompts.ts`: exports `PromptValidationError`, prompt builders `buildGraphSystemPrompt`, `buildTotBranchSystemPrompt`, `buildTotSelectorSystemPrompt`, `buildThinkAddendum`, and prebuilt constants `GRAPH_SYSTEM_PROMPT`, `TOT_BRANCH_SYSTEM_PROMPT`, `TOT_SELECTOR_SYSTEM_PROMPT`, `THINK_ADDENDUM`, `THINK_ADDENDUM_UNTRACKED`. The pipeline excerpt calls the three system-prompt constants.
- `src/think/shape.ts`: exports `BRANCH_BUDGET`, `TOT_LENSES`, `lensesForCount`, `defaultBranchesForKind`, `allocateBranches`, `prescribedNodeCount`, `buildShapeBlock`, `derivedTopLevelCalls`, `buildTotEvidence`, and related types. The pipeline excerpt calls `allocateBranches`, `buildTotEvidence`, and `buildShapeBlock`.
- `src/think/types.ts`: exports node/step/branch bounds, `TOT_BRANCHES`, `FALLBACK_GRAPH`, types including `ThoughtNode`, `ThoughtGraph`, `TotEvidence`, `BranchProvenance`, `RationaleFlag`, and guards `isBranchSelectionMode`, `isNodeKind`, `isThinkEngine`, `isThinkReasoningCeiling`.
- `src/think/reuplift-diff.ts`: exports `diffGraphs(oldGraph, newGraph)` plus `DiffNode`/`DiffGraph` input types.
- `src/think/test.helpers.ts`: exports `instantThink(opts)`, which calls `runThink` with zero-delay sleep unless overridden.

## Contracts

- `src/think/prompts.ts`: `assertStepRange` throws `PromptValidationError` for non-positive or non-integer step bounds or `minSteps > maxSteps`; `buildThinkAddendum` throws the same error when `tracked` is not boolean.
- `src/think/pipeline.ts`: `buildGraph` retries a non-provider, non-abort graph failure once, then returns a fallback graph with either `failure` or `cause` set; aborts rethrow. `attemptBranch` and `attemptSelection` throw `BudgetExceededError` when their reservation callback refuses. `attemptBranches` rethrows the first abort, otherwise throws `BranchPhaseError` when no branch succeeds.
- `classifyFill` returns non-transient for aborts, budget exhaustion, malformed fills, and errors carrying a completer report; branch-phase transience requires every aggregated cause to be transient.
- `applyFill` installs only the pair-sanitised conclusion; an empty installed conclusion, or an empty installed rationale for non-empty input, clears node evidence, marks the node degraded, and either retains install-surviving branches for selection-only repair or marks the node malformed-failed. `installRationaleText` returns rationale text unchanged; `flagRationaleSentences` only records flags.
- `chargeCalls` floors non-negative finite counts, charges branch and selection pools separately, releases reservations, and records per-pool overflow above `BRANCH_BUDGET`.
- `src/think/shape.ts`: `allocateBranches` stamps kind defaults, then trims toward 48 without going below kind floors; when floors alone exceed 48, the floor sum is returned and `buildShapeBlock` records `branch_budget_exceeded`. Shape flags are computed data on the returned block.
- `src/think/reuplift-diff.ts`: `diffGraphs` sorts ids and edge lists, deduplicates dependencies, and marks a node unchanged only when its content, edges, and transitive dependencies match.

## Connections

- `src/think/prompts.ts` imports `MIN_STEPS`/`MAX_STEPS` from `src/think/types.ts`.
- `src/think/shape.ts` imports `dependencyLevels` from `src/think/graph.ts` and bounds/types from `src/think/types.ts`.
- `src/think/types.ts` imports `DecisionProvenance` from `src/decisions/provenance.ts`.
- `src/think/test.helpers.ts` imports `abortableSleep` from `src/resilience/sleep.ts` and `runThink` from `src/think/pipeline.ts`.
- The `src/think/pipeline.ts` excerpt also calls identifiers defined outside the excerpt, including `selectorCandidateText`, `sanitizeInstalledPair`, `normalizeGraph`, `parseNodeFill`, and `withRetry`; their definitions are not described here.

## Review notes

- Check any change to bounds in `src/think/types.ts` against prompt step ranges, branch allocation, shape flags, and evidence indexes in `src/think/shape.ts`.
- Check abort, late-settlement, and reservation paths together: stamping, `chargeCalls`, partial-graph attachment, and degraded-node sweeps must stay consistent.
- Check rationale changes preserve flag-and-keep behaviour: detection may add `rationaleFlags`, but installed thinking is not filtered by `installRationaleText`.
- Check selector-failure paths still degrade rather than install a fallback winner, and that repair eligibility distinguishes malformed, budget, provider, and stale-successor failures.
- Check `diffGraphs` cycle handling and duplicate-id behaviour explicitly; the excerpt shows a visiting-set guard but no dedicated cycle test.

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
