<!-- openwiki:v1 {"module":"src/claude (2/3)","sourcesHash":"f88840a900b32e1116230c9095c1f6dc728254d3f5bf47366ea75cba5a981e8b","sourceSha":"32a1c851773b08993459180da774524d0d52d2a8","sources":["src/claude/hook.ts"]} -->
# src/claude (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module orchestrates one `UserPromptSubmit` planning turn in `src/claude/hook.ts`, from uplift decision through thinking, tracking, persistence, and hook-context output, plus related tool-result recall handlers.

## Interface

Exported entry points in `src/claude/hook.ts` are `runPromptSubmit` (`PromptSubmitInput`, `HookDeps` → `PromptSubmitResult`), `savePlanRecord`, `completePendingComposition`, `queuePendingInput`, `cancelPending`, `isErrorToolResult`, `runToolResultRecall`, `runTodoWriteRecall`, `runCompactionReset`, and `runSkillsPrompt`. Exported types include `PromptSubmitInput`, `HookDeps`, `PromptSubmitResult`, `PendingCompositionOutcome`, `TodoWriteTodo`, `ToolResultInput`, `ToolResultRecall`, `ToolResultDeps`, and `CompactionInput`. `HookDeps` injects configuration, control state, the completer, engine label, state directory, and optional seams for clarification, thinking, git, brief/emit, loop recall, graph health, tracking, knowledge, recall, grounding, skills, pending-store injection, progress, timers, logging, and cancellation. Internal helpers call these seams; external callers are not shown in this source.

## Contracts

`runPromptSubmit` returns a deterministic skip when `decideUplift` does not choose uplift, spending the skip-once flag only for `skip-once` skips, and returns a Jev skip when `planGate` refuses planning. Caller cancellation is converted by `throwIfCancelled` to an `AbortError` and checked at stage boundaries; the separate budget controller aborts `lifetime` without being treated as caller cancellation. Lookups run through `bounded`, which returns a fallback on parent abort, timeout after a 150 ms grace period, or rejection. `deterministicGraphId` derives tracker identity from session, original prompt, repository, and ordered graph node fields. `savePlanRecord` performs its read-modify-write under `withFileLock`, drops carried ship/mismatch/late-answer provenance when a keyed prior seal does not verify, overlays verified late clarifications by normalized question, re-stamps or removes `originSeal`, and writes spec XML and session JSON. Pending composition validates invocation ID/epoch, then proceeds `PlanReady` → injection → todo sync → force-stop → `HandedOff`, returning stage-specific failure instead of throwing. A `TrackPlan` is built and tracked only for LLM results with a non-fallback graph. Recall handlers return empty audit results when recall is disabled or the session ID is absent; todo snapshots distinguish forward transitions `pending→in_progress` and `in_progress→completed`, and ambiguous Sub Issue matches produce a hold line rather than a closure.

## Connections

`src/claude/hook.ts` imports `src/decisions/gate.ts` and `src/claude/plan-gate.ts` for gating, `src/uplift/run.ts` and `src/think/pipeline.ts` for uplift and Graph of Thought, `src/hitl/pipeline.ts` for clarification, `src/track/plan.ts`, `src/track/gateway.ts`, and `src/track/pending.ts` for tracking, `src/claude/state.ts`, `src/claude/atomic.ts`, and `src/claude/origin-seal.ts` for persistence, `src/recall/engine.ts` and related recall modules for mid-session recall, `src/teach/*` and `src/ragflow/ground.ts` for lessons/skills/docs, `src/substrate/*` and `src/gateway/*` for briefs and lifecycle events, and `src/pstack/*` for the subagent roster.

## Review notes

Check that cancellation and budget-abort paths remain distinct, that any new stage checks `throwIfCancelled` before side effects, and that fail-open catches do not swallow cancellation. Verify graph-ID inputs whenever node fields or repository resolution change, since tracker adoption depends on byte-identical derivation. Review seal/key handling in `savePlanRecord` for prune-versus-carry changes, pending epoch checks for superseded flights, and recall state writes for lock and snapshot preservation.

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
- `services/ultrathink/engine/headless-resume.worker.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/plan.ts`
- `services/ultrathink/engine/prompt-store.ts`

## Files

- `src/claude/hook.ts`
