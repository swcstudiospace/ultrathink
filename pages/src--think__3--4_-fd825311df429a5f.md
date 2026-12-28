<!-- openwiki:v1 {"module":"src/think (3/4)","sourcesHash":"7f6579ad04f63f4e70a94fa54c83bc190de49965f8dc40446f1a0c404ddfc2a0","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["src/think/pipeline.ts"]} -->
# src/think (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think/pipeline.ts` defines the think stage's result and option types, its internal fill-failure error types, and the text filtering applied to branch candidates before branch selection.

## Interface

Exported names in this part are `ThinkResult`, `RunThinkOptions`, and `selectorCandidateText(text: string): string` in `src/think/pipeline.ts`.

`ThinkResult` extends `UpliftResult` and adds `graph: ThoughtGraph`, `degraded` (with `graph: boolean`, `fills: string[]`, and optional `causes`, `repaired`, `graphFailure`, and `graphCause`), and optional `stageMetrics`, `shape`, `promptAccounting`, and `partial`. `RunThinkOptions` carries the input `uplift: UpliftResult`, a `complete(system, user, signal?) => Promise<​string>` callback, and optional `signal`, `minNodes`/`maxNodes`, `onProgress`, `concurrency`, `onEvent`, `fillRetries`, `repair`, `prescribedNodeCount`, `throttle`, `sleep`, and `random`. The non-exported `ThinkEvent` type used by `onEvent` is a discriminated union of a `graph` event and `node` start/done events. `selectorCandidateText` is the only exported function in this part; no call sites for it are shown in this part.

## Contracts

`FillRejectedError` sets its message from `MIN_STEPS`/`MAX_STEPS` imported from `src/think/types.ts`. `SelectorFailedError` and `BranchPhaseError` extend it, carry `branches`/`failedBranches` (and for `BranchPhaseError`, `causes`), and replace their message with the root cause's message text when one is present; `SelectorFailedError` also assigns `cause` when `providerCause` is supplied. `BudgetExceededError` extends `FillRejectedError` and overwrites its message with `branch budget exhausted`.

`branchCountFor(node)` returns `defaultBranchesForKind(node.kind)` when `node.allocatedBranches` is not a number, not an integer, or below 1; otherwise it clamps the value between `MIN_BRANCHES` and `MAX_BRANCHES`. `mutableGraphCopy(graph)` returns the original graph unless the graph, any node, or any `dependsOn` array is frozen, in which case it returns a shallow graph copy with shallow-copied nodes and copied `dependsOn` arrays. `predecessorBlock` omits dependency ids not present in the graph and substitutes `(predecessor unavailable)` for degraded predecessors or predecessors with an empty conclusion, XML-escaping ids, titles, and conclusions otherwise. `xmlWithoutOriginal` removes `<​ORIGINAL>...<​/ORIGINAL>` blocks, and `graphUserPayload`/`totBranchUserPayload` rebuild payloads with the original text in a separate escaped element. `safely` executes a callback and discards any thrown exception. `ensureLive` awaits `abortableSleep(0, signal)` only when `signal?.aborted` is true.

`selectorCandidateText` splits input on newlines and on sentence-ending punctuation (with a lookbehind exception for 1–3 digit ordinal markers), passes each segment through `selectorEmittedText` (NFC normalisation plus removal of format characters, variation selectors, and tatweel), and drops a segment when its further-normalised form (NFKD, combining-mark removal, lowercasing, confusable folding for mixed-script words, ordinal-suffix and lens-suffix rewriting, punctuation collapsing) matches any pattern in `SELECTOR_DIRECTIVE_RES`, the sticky `SELECTOR_SQUEEZED_RE` via `matchesSqueezed`, or any of the subsequent inline checks covering foreign-language imperatives, candidate/index/lens/superlative co-occurrence, neighbour-segment imperative/omission pairs, and length-bounded word scans; surviving segments are rejoined with `\n`.

## Connections

This part imports from `src/redact.ts` (`redactSecrets`), `src/resilience/limits.ts` (`clip`), `src/resilience/retry.ts` (`isTransientFailure`, `RetryPolicy`, `unwrapRetryError`, `withRetry`), `src/resilience/sleep.ts` (`abortableSleep`), `src/resilience/throttle.ts` (`FlightThrottle`), `src/shared.ts` (`isAbortError`), `src/track/plan.ts` (`nodeStepTitles`), `src/think/double-uplift.ts` (`buildStageMetrics`, `promptAccounting`, `StageMetrics`), `src/completion-report.ts` (`readReport`, `reportedAttemptsOf`, `reportedSuccessAttempts`, `runWithAttemptReporting`), `src/types.ts` (`TRUNCATED_REPLY`, `UpliftResult`), `src/uplift/xml.ts` (`escapeXml`), `src/think/graph.ts` (graph normalisation, parsing, sanitising, and sorting helpers), `src/think/prompts.ts` (`GRAPH_SYSTEM_PROMPT`, `TOT_BRANCH_SYSTEM_PROMPT`, `TOT_SELECTOR_SYSTEM_PROMPT`), `src/think/shape.ts` (branch allocation, lenses, shape and evidence builders), and `src/think/types.ts` (branch/node/step bounds and graph types). Within this part, actual use is visible for `escapeXml`, `abortableSleep`, `defaultBranchesForKind`, `TOT_LENSES`, `matchesSqueezed`, and the `MIN_*`/`MAX_*` bounds; other imports are not exercised in the code shown here.

## Review notes

Check changes to `selectorCandidateText` against both directions of error: the pattern list is large and order-sensitive, so a change can either let a directive segment through to the selector or drop legitimate conclusion text, and the judged normalised copy differs from the emitted text (combining marks are stripped for judging but preserved in output). Check that `branchCountFor` clamping stays consistent with allocation stamped elsewhere, since forged or legacy `allocatedBranches` values silently fall back or clamp. Check `mutableGraphCopy`: it copies only the graph, its nodes, and `dependsOn` arrays, so any other nested mutable state would still be shared. Check `safely` call sites when changing progress reporting, since callback exceptions are discarded there. Check error-message overwriting in `SelectorFailedError` and `BranchPhaseError`, which can replace the generic fill-rejected text with arbitrary cause text.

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
