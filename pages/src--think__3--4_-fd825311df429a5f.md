<!-- openwiki:v1 {"module":"src/think (3/4)","sourcesHash":"a128f4ffbea6b54f84ed3edf1a74307dcad09cc9848ee024d3f67abd164d702b","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/think/pipeline.ts"]} -->
# src/think (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think/pipeline.ts` defines the think pipeline's public result and options types and filters branch-candidate text before it reaches the selector.

## Interface

Exported from `src/think/pipeline.ts` (part 1 only): `ThinkResult`, `RunThinkOptions`, and `selectorCandidateText(text: string): string`.

`ThinkResult` extends `UpliftResult` and requires `graph: ThoughtGraph` and `degraded: { graph: boolean; fills: string[]; causes?; repaired?; graphFailure?; graphCause? }`; `stageMetrics`, `shape`, `promptAccounting`, and `partial` are optional. `RunThinkOptions` requires `uplift: UpliftResult` and `complete: (system, user, signal?) => Promise<​string>`, with optional `signal`, `minNodes`/`maxNodes`, `onProgress`, `concurrency`, `onEvent`, `fillRetries`, `repair`, `prescribedNodeCount`, `throttle`, `sleep`, and `random`. No call site for either type or for `selectorCandidateText` is shown in this part, except `RunThinkOptions` referenced by the internal `FillContext` type. Internal, non-exported names include `ThinkEvent`, `FillRejectedError`, `SelectorFailedError`, `BudgetExceededError`, `BranchPhaseError`, `FailedBranch`, `BranchFill`, `TreeFill`, and `FillContext`.

## Contracts

`branchCountFor` returns `defaultBranchesForKind(node.kind)` when `node.allocatedBranches` is not a number, not an integer, or below 1; otherwise it clamps the value to `MIN_BRANCHES`–`MAX_BRANCHES`. `mutableGraphCopy` returns the graph unchanged only when the graph, every node, and every `dependsOn` array are unfrozen; otherwise it returns a shallow copy with each node shallow-copied and `dependsOn` array-copied. `safely` executes a callback and discards any synchronous throw. `ensureLive` calls `abortableSleep(0, signal)` only when `signal?.aborted` is true.

`predecessorBlock` returns `(no predecessors)` when no dependency resolves in the graph; each predecessor contributes `(predecessor unavailable)` when `degraded` is set or its trimmed conclusion is empty, otherwise the `escapeXml`-escaped conclusion, with escaped `id` and `title` attributes. `xmlWithoutOriginal` removes every `<​ORIGINAL>...<​/ORIGINAL>` block. `graphUserPayload` and `totBranchUserPayload` escape interpolated `original`, goal, graph sketch, node, and lens fields with `escapeXml`.

`selectorCandidateText` splits input on newlines and on sentence-ending punctuation except directly after a 1–3 digit ordinal marker, maps each segment through `selectorEmittedText`, filters segments, and joins survivors with `\n`. `selectorEmittedText` applies NFC and removes format characters, variation selectors, and tatweel from the emitted text. Filtering normalises a judged copy (NFKD, combining-mark and tatweel removal, lowercasing, confusable folding for mixed-script words, ordinal-suffix and lens-suffix rewriting, format-character removal, non-alphanumeric collapsing) and drops a segment when any directive regex, squeezed-form regex, foreign-language pattern, token-window heuristic, oversize-segment scan, or neighbouring-segment pair test matches; segments over 512 words or 8192 normalised characters, and segments over 64 words, take the bounded paths coded there.

`SelectorFailedError` and `BranchPhaseError` extend `FillRejectedError`; they store their branch payloads, set `cause` when a provider cause is supplied, and replace `message` with the cause's text when that text is non-empty. `BudgetExceededError` extends `FillRejectedError` and sets its message to `branch budget exhausted`.

## Connections

This part imports from `src/redact.ts`, `src/resilience/limits.ts`, `src/resilience/retry.ts`, `src/resilience/sleep.ts`, `src/resilience/throttle.ts`, `src/shared.ts`, `src/track/plan.ts`, `src/think/double-uplift.ts`, `src/completion-report.ts`, `src/types.ts`, `src/uplift/xml.ts`, `src/think/graph.ts`, `src/think/prompts.ts`, `src/think/shape.ts`, and `src/think/types.ts`. Within the shown code, `escapeXml`, `graphSketch`, `defaultBranchesForKind`, `TOT_LENSES`, `MIN_BRANCHES`/`MAX_BRANCHES`, `MIN_STEPS`/`MAX_STEPS`, and `abortableSleep` are exercised directly.

## Review notes

Check any change to the sentence splitter against numbered rationale steps, since the ordinal exception exists in the split regex. Check normalisation order in `selectorCandidateText`: emitted text and judged text diverge deliberately, and confusable folding is conditional on script mixing. Check the 64-word, 512-word, and 8192-character cutoffs and the immediate-neighbour pair test for both missed drops and quadratic rescans. Check `branchCountFor` for non-integer, below-floor, and above-ceiling stamps. Check `mutableGraphCopy`: it tests frozen state on the graph, nodes, and `dependsOn` only, and copies only those levels. Check error classes so `cause` and `message` propagation is not lost when a new failure type is added.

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
