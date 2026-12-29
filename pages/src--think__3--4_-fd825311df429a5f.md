<!-- openwiki:v1 {"module":"src/think (3/4)","sourcesHash":"2a3b70a10e16d4110a1c658637224e33cbb1ebe32c7a0d43c88be3d0ce058ce6","sourceSha":"d3fdb5691c6f8e127122b52f7f02ef83d3bfcc50","sources":["src/think/pipeline.ts"]} -->
# src/think (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/think/pipeline.ts` defines the think pipeline's result and option types, internal fill-error types, payload builders for graph and branch calls, and filtering of text presented to the branch selector.

## Interface

- `ThinkResult` in `src/think/pipeline.ts` extends `UpliftResult` and adds `graph: ThoughtGraph`, required `degraded`, and optional `stageMetrics`, `shape`, `promptAccounting`, and `partial`. Its `degraded` object requires `graph: boolean` and `fills: string[]`, with optional `causes`, `repaired`, `graphFailure`, and `graphCause`.
- `RunThinkOptions` in `src/think/pipeline.ts` requires `uplift: UpliftResult` and `complete: (system, user, signal?) => Promise<​string>`. Optional fields include `signal`, `minNodes`, `maxNodes`, `onProgress`, `concurrency`, `onEvent`, `fillRetries`, `repair`, `prescribedNodeCount`, `throttle`, `sleep`, and `random`.
- `selectorCandidateText(text: string): string` is the only exported function in this part. No call site for it appears in the provided part.
- Un-exported `ThinkEvent` is the type of the `onEvent` callback value: either a `graph` event or a `node` event with `phase: "start" | "done"`.

## Contracts

- `FillRejectedError` extends `Error`, sets `name` to `"FillRejectedError"`, and constructs its message from `MIN_STEPS` and `MAX_STEPS` imported from `src/think/types.ts`.
- `SelectorFailedError` extends `FillRejectedError`, stores `branches`, `failedBranches`, and optional `providerCause`, and when `providerCause` is present assigns it to `cause` and replaces `message` with its text when that text is non-empty.
- `BudgetExceededError` extends `FillRejectedError` and replaces `message` with `"branch budget exhausted"`.
- `BranchPhaseError` extends `FillRejectedError`, stores `failedBranches`, `causes` defaulting to `[cause]`, and `cause`, and replaces `message` with the cause's text when non-empty.
- `branchCountFor(node)` returns `defaultBranchesForKind(node.kind)` when `node.allocatedBranches` is not an integer number or is below `1`; otherwise it returns that value clamped with `Math.max(MIN_BRANCHES, Math.min(MAX_BRANCHES, v))`.
- `mutableGraphCopy(graph)` returns the same object when neither the graph, any node, nor any `dependsOn` array is frozen; otherwise it returns a shallow graph copy whose nodes and `dependsOn` arrays are also copied.
- `safely(call)` invokes `call` and discards any thrown value.
- `ensureLive(signal)` awaits `abortableSleep(0, signal)` only when `signal?.aborted` is true.
- `predecessorBlock(graph, node)` returns `"(no predecessors)"` when no `dependsOn` id resolves; for each resolved predecessor it emits `"(predecessor unavailable)"` when `degraded` is true or the trimmed conclusion is empty, otherwise the `escapeXml`-escaped conclusion, inside a `<​predecessor>` element with escaped `id` and `title`.
- `xmlWithoutOriginal(xml)` removes every `<​ORIGINAL>...<​/ORIGINAL>` span and one following newline when present.
- `selectorCandidateText` splits on newlines and on sentence-final punctuation with exceptions in its split regex, passes each segment through `selectorEmittedText`, drops segments matching its directive, squeezed-form, foreign-language, token-pair, or length-dependent checks, and joins survivors with `"\n"`. `selectorEmittedText` returns the segment normalized to NFC with format characters, variation selectors, and tatweel removed.

## Connections

- This part imports from `src/redact.ts`, `src/resilience/limits.ts`, `src/resilience/retry.ts`, `src/resilience/sleep.ts`, `src/resilience/throttle.ts`, `src/shared.ts`, `src/track/plan.ts`, `src/completion-report.ts`, `src/types.ts`, and `src/uplift/xml.ts`.
- Within `src/think`, it imports from `src/think/double-uplift.ts`, `src/think/graph.ts`, `src/think/prompts.ts`, `src/think/shape.ts`, and `src/think/types.ts`.
- Payload builders use `escapeXml` from `src/uplift/xml.ts`, `graphSketch` from `src/think/graph.ts`, `TOT_LENSES` and `defaultBranchesForKind` from `src/think/shape.ts`, and branch limits from `src/think/types.ts`.

## Review notes

- Check changes to `selectorCandidateText` against both copies it derives per segment: the emitted segment from `selectorEmittedText` and the normalized judged copy, including NFKD mark stripping, confusable folding, the `robustµ2` rewrite, and the 8-word, 64-word, 512-word, and 8192-character thresholds that select different checks.
- Check that changes to `branchCountFor` keep its fallback and clamping consistent with `allocateBranches` imported from `src/think/shape.ts` and with `MIN_BRANCHES` and `MAX_BRANCHES` from `src/think/types.ts`.
- Check error-class changes for their effect on `message`, `name`, and `cause`, since `BranchPhaseError` and `SelectorFailedError` overwrite the inherited message from a carried cause.
- Check `mutableGraphCopy` whenever graph or node shapes gain nested mutable fields, because its copy is shallow apart from `nodes` and each `dependsOn`.
- Check any new use of `safely` and `ensureLive`, because the former discards callback exceptions and the latter only acts when the signal is already aborted.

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
