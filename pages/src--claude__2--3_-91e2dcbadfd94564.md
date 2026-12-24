<!-- openwiki:v1 {"module":"src/claude (2/3)","sourcesHash":"896beab8195f65babd3a7df6ace100e69ac72164c2321dc4b77ed912a1783962","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["src/claude/hook.ts"]} -->
# src/claude (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `src/claude/hook.ts` orchestrates one prompt through uplift, thought-graph planning, clarification, tracking, persistence, and recall, and also handles tool-result, todo, compaction, and skills-command events.

## Interface

Exported entry points are `runPromptSubmit(input, deps)`, `runToolResultRecall(input, deps)`, `runTodoWriteRecall(input, deps)`, `runCompactionReset(input, deps)`, and `runSkillsPrompt(prompt, deps)`. `runPromptSubmit` takes `PromptSubmitInput` and the injected `HookDeps` port — completer, config, control state, state directory, and optional seams for think, clarify, brief, emit, loop-recall, graph-health, Realm probe, tracker, closeout, pending injection/force-stop, pstack dispatch, timers, logging, progress, and cancellation — and returns `PromptSubmitResult` with optional hook output, session record, skip reason/notice, decisions, and panels. Also exported are `savePlanRecord`, `completePendingComposition` returning `PendingCompositionOutcome`, `queuePendingInput`, `cancelPending`, `isErrorToolResult`, and the types `TodoWriteTodo`, `ToolResultInput`, `ToolResultRecall`, `ToolResultDeps`, and `CompactionInput`. Callers outside this file are not shown in the given source; internally `runPromptSubmit` calls `savePlanRecord` and, after todo sync, `completePendingComposition`.

## Contracts

Deterministic skips return before any planning work: a non-`uplift` decision yields `{skipped, reason?}`, with an over-max-chars notice when applicable, and the armed skip-once flag is cleared only when the decision reason is exactly `skip-once`. A Jev gate refusal returns `skipped: JEV_PLAN_SKIP` with the gate record. Caller cancellation is checked at stage boundaries via `throwIfCancelled`; `rethrowCancellation` converts completer aborts into an `AbortError` unless only the hook budget expired, in which case partial work continues. Lookups run through `bounded`, which returns the fallback immediately on a pre-aborted parent, aborts the lookup signal at `timeoutMs`, stops waiting at `timeoutMs + 150`, and maps rejections to a fallback carrying only an error name. Pending composition requires a matching `invocationId`+`epoch`, then proceeds in order: bind prompt and todos, `PlanReady`, inject, `Injected`, `syncValidatedTodos`, force-stop, `HandedOff`; a missing injector fails the `inject` stage, a failed force-stop returns `ok: false` holding at `TODOsSynced`, and stage failures transition the pending to `Failed` and return rather than throwing from the wrapped stages. `savePlanRecord` holds the session file lock, captures the origin-seal anchor key once, drops carried ship/repo-mismatch provenance and late answers when a key is present and the prior seal does not verify, otherwise overlays late answered clarifications by normalized question, re-injects them into the spec XML, stamps or strips `originSeal` on the final object, and writes spec XML plus session JSON. Tracker rows are built only for `result.source === "llm"` with a non-fallback graph, the record is persisted before tracking, and each created row is checkpointed under the same lock. `isErrorToolResult` is true for `PostToolUseFailure` or a response record with `is_error`/`isError === true`.

## Connections

State, locking, sealing, gating, and formatting come from `src/claude/state.ts`, `src/claude/atomic.ts`, `src/claude/origin-seal.ts`, `src/claude/plan-gate.ts`, and `src/claude/output.ts`. Planning stages depend on `src/uplift/detect.ts`, `src/uplift/run.ts`, `src/think/pipeline.ts`, `src/think/graph.ts`, `src/think/double-uplift.ts`, `src/hitl/pipeline.ts`, and `src/decisions/gate.ts`. External evidence comes from `src/substrate/brief.ts`, `src/gateway/loop-recall.ts`, `src/gateway/prior-graphs.ts`, `src/gateway/reconcile-resume.ts`, `src/kb/local-knowledge.ts`, `src/ragflow/ground.ts`, `src/teach/recall.ts`, `src/teach/skills.ts`, `src/recall/engine.ts`, and `src/stack/realm.ts`. Tracking uses `src/track/plan.ts`, `src/track/pending.ts`, `src/track/sync-todos.ts`, and `src/track/render.ts`; the fleet roster uses `src/pstack/subagents.ts`, `src/pstack/dispatcher.ts`, `src/pstack/brief.ts`, and `src/pstack/contract.ts`.

## Review notes

Check that every new stage boundary calls `throwIfCancelled(cancellation)` and that budget expiry alone retains the partial-plan path. Check pending writes always carry the armed identity so superseded epochs are rejected, and that a still-`SwarmGated` pending is failed rather than left holding. In `savePlanRecord`, verify the single captured anchor key governs both the prune decision and the final stamp, and that unverified priors contribute neither answers nor provenance. Verify `deterministicGraphId` still hashes every field tracker rows are built from, since byte-identical resends adopt prior rows by that id. Confirm lookup queries remain the truncated original prompt only, causes pass through `causeText` redaction and the 200-char cap, and recall/closeout handlers thread planner state under `HOOK_LOCK` with ambiguous sub-issue matches closing nothing.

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
- `services/ultrathink/engine/render.ts`
- `services/ultrathink/obs/audit.ts`
- `services/ultrathink/routes/router.ts`

## Files

- `src/claude/hook.ts`
