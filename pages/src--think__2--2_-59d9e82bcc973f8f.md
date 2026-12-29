<!-- openwiki:v1 {"module":"src/think (2/2)","sourcesHash":"04890bec91efce79c19e24d28624314e78825aa4fbb08361a1aab5794f93d5ce","sourceSha":"4eac4139f95e17ebbc2bbbf2c97cf30e7dc359f2","sources":["src/think/pipeline.ts","src/think/prompts.ts","src/think/reuplift-diff.ts","src/think/shape.ts","src/think/test.helpers.ts","src/think/types.ts"]} -->
# src/think (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think` builds a thought graph via model calls, fills each node with branched candidates and a selected winner, and records shape, evidence and degradation for the result.

## Interface

- `src/think/pipeline.ts` exports `runThink(opts: RunThinkOptions): Promise<​ThinkResult>`, plus `ThinkResult` and `RunThinkOptions`. `RunThinkOptions` requires `uplift` and a caller-supplied `complete(system, user, signal?)`; optional fields include `signal`, `minNodes`/`maxNodes`, `concurrency`, `fillRetries`, `repair`, `prescribedNodeCount`, `throttle`, `sleep`, `random`, `onProgress` and `onEvent`. `src/think/test.helpers.ts` exports `instantThink`, which calls `runThink` with `abortableSleep(0, signal)` as the default `sleep`.
- `src/think/prompts.ts` exports `PromptValidationError`, builders `buildGraphSystemPrompt`, `buildTotBranchSystemPrompt(minSteps?, maxSteps?)`, `buildTotSelectorSystemPrompt`, `buildThinkAddendum({tracked})`, and constants `GRAPH_SYSTEM_PROMPT`, `TOT_BRANCH_SYSTEM_PROMPT`, `TOT_SELECTOR_SYSTEM_PROMPT`, `THINK_ADDENDUM`, `THINK_ADDENDUM_UNTRACKED`.
- `src/think/shape.ts` exports `BRANCH_BUDGET` (48), `TOT_LENSES`, `lensesForCount`, `defaultBranchesForKind`, `allocateBranches`, `prescribedNodeCount`, `buildShapeBlock`, `derivedTopLevelCalls`, `buildTotEvidence`, and types `TotLens`, `SizingSignals`, `ShapeBlock`.
- `src/think/types.ts` exports limits `MIN_NODES`/`MAX_NODES` (6/8), `MIN_STEPS`/`MAX_STEPS` (5/8), `MIN_BRANCHES`/`MAX_BRANCHES` (5/8), `TOT_BRANCHES`, types `ThoughtGraph`, `ThoughtNode`, `NodeKind`, `SelectorMode`, `TotEvidence`, `BranchProvenance`, `RationaleFlag`, `ThinkConfig`, guards `isNodeKind`, `isBranchSelectionMode`, `isThinkEngine`, `isThinkReasoningCeiling`, and frozen `FALLBACK_GRAPH`.
- `src/think/reuplift-diff.ts` exports `diffGraphs(oldGraph, newGraph)` and types `DiffNode`, `DiffGraph`; the return type is not exported.

## Contracts

- `runThink` in `src/think/pipeline.ts` topo-sorts nodes, calls `allocateBranches`, fills by `dependencyLevels`, emits one `graph` event then node `start`/`done` events, and returns uplift fields overwritten with injected XML, `graph`, `shape`, `stageMetrics`, `promptAccounting`, `partial` and `degraded {graph, fills, causes?, repaired?, graphFailure?, graphCause?}`.
- Graph build retries once only when `isProviderFailure` is false; a completer report with cause other than `TRUNCATED_REPLY` counts as provider failure. On final failure it substitutes `normalizeGraph(null, ...)` and sets `fallback: true`, with `failure` for provider failures and `cause` otherwise. If `failure` is present, all fills are skipped and every node is marked degraded.
- Each fill runs allocated branches in parallel; abort in any branch wins via a race watcher. A single survivor with no failed branches skips selection; otherwise `attemptSelection` must parse a `<​selection>` naming a presented index. Selector failure is wrapped in `SelectorFailedError` carrying survivors; on exhaustion `applySelectorFallback` degrades the node rather than installing a survivor.
- `classifyFill` treats abort, `BudgetExceededError`, plain `FillRejectedError`, and any error carrying a completer report as non-transient; `BranchPhaseError` is transient only if every branch cause is transient. Default fill attempts are `1 + fillRetries` with `fillRetries` defaulting to 2, base 500 ms, cap 8000 ms.
- The 48 ceiling gates launches on in-flight reservations (`branchLaunched`/`selectionLaunched`); settlement charges completer-reported attempt counts uncapped via `chargeCalls`, separately per branch/selection pool, recording per-pool overflow.
- Degraded nodes get empty `thinking`/`conclusion` and cleared `branches`, `selectedBranch`, `totEvidence`, `branchProvenance`. Causes are redacted, single-lined and clipped to 200 chars. A repair pass (unless `repair === false`) makes one attempt per failed or stale node, skipping `malformedFailed` nodes, and is skipped entirely when every node failed. On abort, `attachPartialGraph` defines a non-enumerable `partial: {graph}` on the error and rethrows.
- `allocateBranches` in `src/think/shape.ts` stamps kind defaults, trims generate/compare/synthesize/understand then critique and largest allocations, never below kind floors; floors may leave the total over 48, which `computeShapeFlags` flags instead. `buildShapeBlock` flags are returned as data; no code path in the shown source blocks on them.
- `buildTotBranchSystemPrompt` and `buildThinkAddendum` throw `PromptValidationError` on non-integer/non-positive step bounds, `minSteps > maxSteps`, or non-boolean `tracked`. `diffGraphs` does not mutate inputs, sorts all outputs lexicographically, and marks a node unchanged only if title/kind/question/dependsOn match and every dependency is recursively unchanged.

## Connections

- `src/think/pipeline.ts` depends on `../redact.ts`, `../resilience/limits.ts`, `../resilience/retry.ts`, `../resilience/sleep.ts`, `../resilience/throttle.ts`, `../shared.ts`, `../track/plan.ts`, `./double-uplift.ts`, `../completion-report.ts`, `../types.ts`, `../uplift/xml.ts`, and sibling `./graph.ts`, `./prompts.ts`, `./shape.ts`, `./types.ts`.
- `src/think/shape.ts` depends only on `./graph.ts` (`dependencyLevels`) and `./types.ts`. `src/think/prompts.ts` depends only on `./types.ts`. `src/think/reuplift-diff.ts` has no imports. `src/think/types.ts` imports only a type from `../decisions/provenance.ts`.

## Review notes

- Check index bases: `BranchProvenance.branch` and `ThoughtNode.selectedBranch` are 0-based into survivors, while `TotEvidence` branch and selected indexes are 1-based; `attemptSelection` returns a presented-order index converted in `treeFillFrom`.
- Check any change to launch gating against settlement: gating on settled `branchCalls` instead of reservations, or capping `chargeCalls`, alters retry/repair availability and the `branch_budget_exceeded` flag.
- Check retry changes against the report-carrying rule: reclassifying report-bearing errors as transient multiplies completer-internal attempts.
- Check abort paths for double `done` events, synthetic `done` on abort, and stamps from late settlements; `fillWave` shares `ctx.doneNodes` with `fillNode` for idempotence.
- Check forged-record handling in `src/think/shape.ts`: non-object nodes, frozen nodes, and invalid `allocatedBranches` are normalized or skipped rather than thrown on; keep `normalizedAllocatedBranches`, `branchCountFor` and `promptAccounting`-facing counts consistent.
- Check `flagRationaleSentences` changes for annotation-only behaviour: it returns flags and `applyFill` installs `fill.thinking` unchanged, storing flags on `node.rationaleFlags`.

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
- `src/track/create.ts`

## Files

- `src/think/pipeline.ts`
- `src/think/prompts.ts`
- `src/think/reuplift-diff.ts`
- `src/think/shape.ts`
- `src/think/test.helpers.ts`
- `src/think/types.ts`
