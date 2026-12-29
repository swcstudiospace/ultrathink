<!-- openwiki:v1 {"module":"src/claude (2/3)","sourcesHash":"8c9fb6e8f4b4f9ad4575be764ac23a4969131d470916e53c8edfb215c8bd6c63","sourceSha":"576221551a42296649ed18c35072f6e06c8b0818","sources":["src/claude/hook.ts"]} -->
# src/claude (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module orchestrates a `UserPromptSubmit` planning pipeline and related post-tool, compaction, and skills-command handlers in `src/claude/hook.ts`.

## Interface

Exported entry points in `src/claude/hook.ts`:

- `runPromptSubmit(input: PromptSubmitInput, deps: HookDeps): Promise<​PromptSubmitResult>` — consumes `session_id`, `transcript_path`, `cwd`, `prompt`, optional `skill`; returns `output`, `record`, `skipped`/`reason`/`notice`, `decisions`, and `panels`.
- `savePlanRecord(stateDir, sessionId, record, log?, lock?)` — persists a plan record and returns the saved record plus spec/state paths.
- `completePendingComposition(...) : Promise<​PendingCompositionOutcome>`, `queuePendingInput(store, sessionId, text)`, and `cancelPending(store, sessionId, reason)` — pending-invocation composition helpers.
- `isErrorToolResult(input)`, `runToolResultRecall(input, deps)`, `runTodoWriteRecall(input, deps)`, `runCompactionReset(input, deps)`, and `runSkillsPrompt(prompt, deps)` — `PostToolUse`, compaction, and `/ultrathink-skills` handlers.
- Types: `PromptSubmitInput`, `HookDeps`, `PromptSubmitResult`, `PendingCompositionOutcome`, `TodoWriteTodo`, `ToolResultInput`, `ToolResultRecall`, `ToolResultDeps`, `CompactionInput`.

`HookDeps` injects config, completer, state directory, and optional seams for think, clarify, brief, tracking, recall, grounding, skills, git, timers, progress, and pending injection. External callers are not shown in this source.

## Contracts

- A non-`uplift` decision returns a skip result without starting planning. A `skip-once` flag is cleared only when the decision reason is exactly `skip-once`.
- `throwIfCancelled` converts caller cancellation into an `AbortError`; stages re-check cancellation, while the separate budget controller permits partial-result handling.
- `bounded` lookups return a fallback on parent abort, timeout plus 150 ms grace, or rejection, converting errors to names rather than messages.
- `deterministicGraphId` hashes session, original prompt, repository, and ordered graph node fields; `savePlanRecord` reads the anchor key once, prunes carried fields from an unverified prior when a key exists, overlays late answers only when verified, and stamps the final merged record.
- `completePendingComposition` requires matching `invocationId`/`epoch`, then validates, injects, syncs todos, and hands off in order; mismatches return `pass-through`.
- Tracking proceeds only for `result.source === "llm"` with a non-fallback graph. The record is persisted before tracker creation, and checkpoints merge live refs.
- Failure, phase-boundary, and compaction recall handlers return early and write nothing when recall is disabled or the session id is absent.

## Connections

`src/claude/hook.ts` imports decision gating from `src/decisions/gate.ts`, uplift/think/clarify stages from `src/uplift/run.ts`, `src/think/pipeline.ts`, and `src/hitl/pipeline.ts`, tracker code from `src/track/plan.ts` and `src/track/pending.ts`, substrate calls from `src/substrate/brief.ts` and `src/substrate/dataplane-lifecycle.ts`, recall/teach/grounding from `src/recall/engine.ts`, `src/teach/recall.ts`, and `src/ragflow/ground.ts`, session state from `src/claude/state.ts`, and locking/atomic writes from `src/claude/atomic.ts`.

## Review notes

- Check every new stage for cancellation checks before side effects and for fallback behaviour on rejection.
- Check pending changes preserve epoch staleness checks, stage order, and the `SwarmGated` cleanup path.
- Check `savePlanRecord` changes preserve single-key capture, unverified-prior pruning, and stamping after all merges.
- Check graph-id inputs, tracker gating, and checkpoint merging before changing plan construction.
- Check recall changes preserve lock-held state threading, snapshot persistence, and dedupe/occurrence handling.

<!-- openwiki:generated -->

## Used by

- `hooks/answers.ts`
- `hooks/compact-reset.ts`
- `hooks/flow-eval.ts`
- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `hooks/uplift.ts`
- `scripts/cursor-hooks.ts`
- `scripts/mcp-register.ts`
- `scripts/onboard.ts`
- `scripts/setup.ts`
- `services/ultrathink/chaos/faults.ts`
- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/provider.ts`
- `services/ultrathink/engine/graph-view.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/plan.ts`
- `services/ultrathink/engine/prompt-store.ts`
- `services/ultrathink/engine/render.ts`
- `services/ultrathink/obs/audit.ts`

## Files

- `src/claude/hook.ts`
