<!-- openwiki:v1 {"module":"src/think (4/4)","sourcesHash":"d296fb4855d9777fa6e293a2a0007adf291c4f156bc02d89df28e34a80c4d844","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/think/pipeline.ts","src/think/prompts.ts","src/think/reuplift-diff.ts","src/think/shape.ts","src/think/test.helpers.ts","src/think/types.ts"]} -->
# src/think (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think` builds a thought graph with model calls, fills each node through parallel branch candidates and selection, sanitises installed text, and records shape and spend evidence.

## Interface

In the shown part of `src/think/pipeline.ts`, `sanitizeNodePair(thinking, conclusion)` returns a pair after selector-candidate and installed-pair sanitisation, and `runThink(opts: RunThinkOptions)` is the top-level entry that builds, fills, optionally repairs, sweeps, and returns a `ThinkResult`.

`src/think/prompts.ts` exports `PromptValidationError`, `buildGraphSystemPrompt`/`GRAPH_SYSTEM_PROMPT`, `buildTotBranchSystemPrompt`/`TOT_BRANCH_SYSTEM_PROMPT`, `buildTotSelectorSystemPrompt`/`TOT_SELECTOR_SYSTEM_PROMPT`, and `buildThinkAddendum`/`THINK_ADDENDUM`/`THINK_ADDENDUM_UNTRACKED`. `src/think/shape.ts` exports `BRANCH_BUDGET`, `TOT_LENSES`, `lensesForCount`, `defaultBranchesForKind`, `allocateBranches`, `prescribedNodeCount`, `buildShapeBlock`, `derivedTopLevelCalls`, and `buildTotEvidence`. `src/think/reuplift-diff.ts` exports `DiffNode`, `DiffGraph`, and `diffGraphs`. `src/think/types.ts` exports node/branch/step bounds, `ThoughtNode`, `ThoughtGraph`, `TotEvidence`, `BranchProvenance`, guards `isNodeKind`, `isBranchSelectionMode`, `isThinkEngine`, `isThinkReasoningCeiling`, and frozen `FALLBACK_GRAPH`. `src/think/test.helpers.ts` exports `instantThink`, which calls `runThink` with a zero-delay `sleep` unless overridden.

Internal callers in the shown code include `buildGraph`, `rawCompletion`, `attemptBranch`, `attemptSelection`, `attemptBranches`, `attemptFill`, `fillNode`, `fillWave`, `repairPass`, `applyFill`, and `degradeNode`; nothing outside the shown excerpts is described.

## Contracts

`runThink` in `src/think/pipeline.ts` topologically sorts nodes, calls `allocateBranches`, fills dependency levels via `fillWave`, skips all fills after a provider-classified graph failure, and runs `repairPass` only when `opts.repair !== false`, some node failed, and not every node failed. An abort rethrows after `attachPartialGraph` defines a non-enumerable `partial.graph` when the error object accepts it, marking nodes without a trimmed conclusion as `degraded`.

`attemptBranches` returns surviving branches sorted by `branchIndex`; with none, it throws `BranchPhaseError`. A single survivor with no failures skips selection unless forced; otherwise `attemptSelection` must parse a verdict, else the failure becomes `SelectorFailedError` carrying survivors upward. `applyFill` installs only `sanitizeNodePair` output, builds `totEvidence` for all allocated branches with 1-based indexes, and clears failure sets on success. If installed sanitisation empties the conclusion, it clears the node, marks it degraded, and either stores install-surviving non-chosen branches for repair or marks it `malformedFailed` when none survive.

`classifyFill` treats aborts, completer-reported errors, `BudgetExceededError`, and `FillRejectedError` as non-transient; `BranchPhaseError` is transient only when every aggregated cause is transient. `chargeCalls` floors finite counts at zero, charges the reported count into `branchCalls` or `selectionCalls` separately, releases only the caller's reservation, and records per-pool overflow above `BRANCH_BUDGET`.

In `src/think/shape.ts`, `allocateBranches` replaces non-object entries with a `critique` placeholder, does not stamp frozen nodes, trims by the coded kind order, and never trims below kind floors, so the returned total may exceed 48. `buildShapeBlock` normalises invalid allocations to kind defaults or clamps integers to 5–8, always returns `topLevelCalls: null`, and emits record-only flags. `diffGraphs` in `src/think/reuplift-diff.ts` does not mutate inputs, sorts ids and edge lists lexicographically, and marks a node unchanged only when title, kind, question, ordered dependencies, and every dependency subtree match.

`src/think/prompts.ts` throws `PromptValidationError` for non-positive-integer or inverted step ranges and for a non-boolean `tracked`; prompt-builder constants are evaluated at module load.

## Connections

`src/think/prompts.ts` imports `MIN_STEPS` and `MAX_STEPS` from `src/think/types.ts`. `src/think/shape.ts` imports `dependencyLevels` from `src/think/graph.ts` and types/bounds from `src/think/types.ts`. `src/think/types.ts` imports `DecisionProvenance` from `src/decisions/provenance.ts`. `src/think/test.helpers.ts` imports `abortableSleep` from `src/resilience/sleep.ts` and `runThink` from `src/think/pipeline.ts`.

The shown `src/think/pipeline.ts` code also calls names whose definitions are outside the shown part, including `normalizeGraph`, `extractJsonObject`, `selectorCandidateText`, `sanitizeInstalledPair`, `sanitizeInstalledText`, `parseNodeFill`, `parseSelectionReply`, `withRetry`, `isTransientFailure`, `readReport`, and throttle methods `acquire`/`noteFailure`/`noteSuccess` on `opts`.

## Review notes

Check any change to `PAIR_OMIT`, `pairNormP`, or `pairSegmentsP` in `src/think/pipeline.ts` against both selector-stage and graph-wide pair dropping, including nested `branches` and `totEvidence.branches` texts. Check branch/selection accounting together: reservation gates use launched counters, settlement uses charged counts, and stamps must remain exactly-once across abort, race-loss, and late settlement paths in `attemptBranch` and `attemptSelection`.

Check that emptied-conclusion paths do not substitute a losing branch, do not retain `totEvidence`, and set `malformedFailed` only for deterministic install rejection. In `src/think/shape.ts`, verify forged allocations, frozen nodes, duplicate logic in `derivedTopLevelCalls`, and floor-versus-ceiling behaviour. In `src/think/reuplift-diff.ts`, verify cycle handling through `visiting` and memoisation on cyclic input.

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
