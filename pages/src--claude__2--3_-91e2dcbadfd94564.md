<!-- openwiki:v1 {"module":"src/claude (2/3)","sourcesHash":"24f9e8c3f6fef256ecac21da5d318162dd616edc1168c20cd238b320f990e89b","sourceSha":"ffc033a0b263dde8463c3c3e4c04c56f5cd8e699","sources":["src/claude/hook.ts"]} -->
# src/claude (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `src/claude/hook.ts` orchestrates a `UserPromptSubmit` planning pipeline and related `PostToolUse` recall, closeout, compaction, and skills-command handlers.

## Interface

Exported entry points are `runPromptSubmit(input, deps)`, `runToolResultRecall(input, deps)`, `runTodoWriteRecall(input, deps)`, `runCompactionReset(input, deps)`, and `runSkillsPrompt(prompt, deps)`. Exported helpers are `queuePendingInput`, `cancelPending`, `completePendingComposition`, and `savePlanRecord`. Exported types include `PromptSubmitInput`, `HookDeps`, `PromptSubmitResult`, `PendingCompositionOutcome`, `TodoWriteTodo`, `ToolResultInput`, `ToolResultRecall`, `ToolResultDeps`, `CompactionInput`, and `isErrorToolResult`. `runPromptSubmit` is driven entirely through `HookDeps` seams for completion, clarification, thinking, tracking, brief, loop recall, graph health, knowledge, lessons, docs, skills, pending injection, and progress. Within the file, `runPromptSubmit` calls `savePlanRecord` and, after `syncTodos` succeeds, `completePendingComposition`.

## Contracts

`runPromptSubmit` returns a deterministic skip before starting later work when `decideUplift` does not return `uplift`; only a `skip-once` decision consumes an armed skip stamp. It throws an `AbortError` named `Planning cancelled` at stage boundaries when the caller signal is cancelled, while an expired `claude.budgetMs` timer is separated so partial results can be produced. Most stage failures are caught, logged with redacted bounded causes, marked in `degraded`/`degradedCauses`, and planning continues; uplift failure returns `skipped: "uplift-failed"`. Tracker rows are built only when `result.source === "llm"` and the graph is not a fallback graph. `deterministicGraphId` hashes session, original prompt, repository, and ordered graph node fields into a `ut-<​10 hex>-<​8 hex>` id. `savePlanRecord` runs under `withFileLock`, re-reads the session, drops carried provenance when the prior origin seal does not verify for the captured anchor key, overlays only verified late answers, stamps the final record, and writes spec XML and session JSON. `completePendingComposition` is a pass-through when the pending identity does not match the current invocation and epoch; otherwise it validates, injects, syncs TODOs, then attempts force-stop before `HandedOff`, returning stage-specific failures without throwing. Lookup helpers bound each seam by timeout plus a grace period and convert rejection or timeout into fallback values.

## Connections

`src/claude/hook.ts` depends on `src/claude/state.ts`, `src/claude/atomic.ts`, `src/claude/origin-seal.ts`, and `src/claude/plan-gate.ts` for session state, locking, sealing, and gating. It calls `src/uplift/detect.ts`, `src/uplift/run.ts`, `src/think/pipeline.ts`, `src/think/graph.ts`, and `src/think/double-uplift.ts` for uplift and graph work; `src/hitl/pipeline.ts` for clarification; `src/track/plan.ts`, `src/track/sync-todos.ts`, `src/track/pending.ts`, and `src/track/gateway.ts` for tracking; `src/substrate/brief.ts` and `src/substrate/dataplane-lifecycle.ts` for substrate events; `src/recall/engine.ts`, `src/teach/recall.ts`, `src/ragflow/ground.ts`, and `src/kb/local-knowledge.ts` for evidence lookups; and `src/pstack/dispatcher.ts` for fleet dispatch.

## Review notes

Check that every new await in `runPromptSubmit` is followed by the intended cancellation check and that caller cancellation is not converted into a partial plan. Check that lookup queries still use only the truncated original prompt, not spec XML, history, or engine output. Check that `savePlanRecord` still captures the anchor key once and stamps the final merged record. Check that pending writes always carry the current invocation id and epoch. Check that tracking, double uplift, and Sub-Issue closeout still require the same graph identity they claim to adopt or close.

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
