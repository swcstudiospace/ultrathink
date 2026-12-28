<!-- openwiki:v1 {"module":"src/think (3/4)","sourcesHash":"cb9ef8fa2516e94403c999c9190690d9126da210e7bbeee9dc738a64b64c9952","sourceSha":"5b003b602b2d740d52744747595168b1ed2ad39a","sources":["src/think/pipeline.ts"]} -->
# src/think (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This portion of `src/think/pipeline.ts` defines the think pipeline's result and option types, its internal fill-failure types, payload builders for graph and tree-of-thought branch calls, and the exported selector-candidate text filter.

## Interface

Exported names in the shown portion are `ThinkResult`, `RunThinkOptions`, and `selectorCandidateText(text: string): string` in `src/think/pipeline.ts`. `ThinkResult` extends `UpliftResult` and adds `graph`, `degraded` (`graph`, `fills`, optional `causes`, `repaired`, `graphFailure`, `graphCause`), and optional `stageMetrics`, `shape`, `promptAccounting`, and `partial`. `RunThinkOptions` carries the caller's `uplift`, a `complete(system, user, signal?) => Promise<​string>` callback, an optional `AbortSignal`, node bounds, `onProgress`/`onEvent` sinks, `concurrency`, `fillRetries`, `repair`, `prescribedNodeCount`, `throttle`, and `sleep`/`random` seams. `ThinkEvent` is an unexported union of a `graph` event and `node` start/done events referenced by `onEvent`. No external callers are shown in this portion; internal helpers include `predecessorBlock`, `graphUserPayload`, `totBranchUserPayload`, `branchCountFor`, `mutableGraphCopy`, `selectorEmittedText`, `safely`, and `ensureLive`, plus unexported error classes `FillRejectedError`, `SelectorFailedError`, `BudgetExceededError`, and `BranchPhaseError`, and the constant `PAIR_IMP_ING`.

## Contracts

`branchCountFor` returns `defaultBranchesForKind(node.kind)` when `allocatedBranches` is not an integer `>= 1`, otherwise clamps it to `MIN_BRANCHES..MAX_BRANCHES`. `mutableGraphCopy` returns the graph unchanged only when neither the graph, its nodes, nor their `dependsOn` arrays are frozen; otherwise it returns shallow node copies with copied `dependsOn` arrays. `ensureLive` awaits `abortableSleep(0, signal)` when the signal is already aborted. `safely` swallows any exception thrown by its callback. `SelectorFailedError` and `BranchPhaseError` extend `FillRejectedError`; they store branch data and, when a cause has text, replace the generic message with that text and set `cause`. `BudgetExceededError` also extends `FillRejectedError` with message `branch budget exhausted`. `selectorCandidateText` splits input on newlines and sentence boundaries (not after a 1–3 digit ordinal marker), strips format/variation-selector/tatweel characters from emitted text, judges a separately normalised copy (NFKD, combining marks removed, lowercased, confusables folded conditionally, punctuation collapsed to spaces), drops segments matched by the directive, squeezed-letter, foreign-language, token co-occurrence, neighbour-pair, and length-gated rules, and joins surviving segments with `\n`.

## Connections

`src/think/pipeline.ts` imports from `src/redact.ts`, `src/resilience/limits.ts`, `src/resilience/retry.ts`, `src/resilience/sleep.ts`, `src/resilience/throttle.ts`, `src/shared.ts`, `src/track/plan.ts`, `src/think/double-uplift.ts`, `src/completion-report.ts`, `src/types.ts`, `src/uplift/xml.ts`, `src/think/graph.ts`, `src/think/prompts.ts`, `src/think/shape.ts`, and `src/think/types.ts`. In the shown code, `escapeXml`, `graphSketch`, `matchesSqueezed`, `defaultBranchesForKind`, `TOT_LENSES`, `MIN_BRANCHES`/`MAX_BRANCHES`, `MIN_STEPS`/`MAX_STEPS`, and `abortableSleep` are directly exercised; other imports are not used in this portion.

## Review notes

Check any change to `selectorCandidateText` against both false drops of legitimate conclusions and missed steering phrasing, especially the normalised-versus-emitted text divergence, the 64/512-word and 8192-character gates, and neighbour-segment pairing. Note the segment rule guarded by `words.length <​= 0 && words.some(...)` can never fire as written. Verify `branchCountFor` clamping stays aligned with allocation in `src/think/shape.ts`, that `mutableGraphCopy` still protects a frozen fallback graph, and that new failure classes preserve the `FillRejectedError` hierarchy and cause/message behaviour.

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
