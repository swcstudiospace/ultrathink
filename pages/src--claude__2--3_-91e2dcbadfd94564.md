<!-- openwiki:v1 {"module":"src/claude (2/3)","sourcesHash":"643779db4d1756117b3db56b3c0bc24570452c6b0336b678f4c42b82ca5ee83f","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/claude/hook.ts"]} -->
# src/claude (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module orchestrates one `UserPromptSubmit` event in `src/claude/hook.ts`, from the uplift decision through planning, tracking, persistence, recall triggers, and hook-context output.

## Interface

- `runPromptSubmit(input: PromptSubmitInput, deps: HookDeps): Promise<​PromptSubmitResult>` is the main entry point in `src/claude/hook.ts`; no external caller is shown in the given source. It consumes injected `HookDeps` seams for completion, thinking, clarification, brief, tracking, git, progress, knowledge, recall, grounding, skills, pending injection, and cancellation.
- `savePlanRecord(stateDir, sessionId, record, log?, lock?)` is exported and called internally by `runPromptSubmit` through its `persist` closure before tracking and again at the state stage.
- `completePendingComposition(...)`, `queuePendingInput(...)`, and `cancelPending(...)` are exported pending-invocation operations. Within this file, `completePendingComposition` is called after a successful `syncTodos`, and `cancelPending` is called when the outer flight is cancelled.
- `runToolResultRecall(...)`, `runTodoWriteRecall(...)`, `runCompactionReset(...)`, `isErrorToolResult(...)`, and `runSkillsPrompt(...)` are exported handlers for tool-result, todo, compaction, and skills-command events; their callers are not shown.
- Exported types include `PromptSubmitInput`, `HookDeps`, `PromptSubmitResult`, `PendingCompositionOutcome`, `TodoWriteTodo`, `ToolResultInput`, `ToolResultRecall`, `ToolResultDeps`, and `CompactionInput`.

## Contracts

- If `decideUplift` does not return `uplift`, `runPromptSubmit` returns a skipped result before gate, engine, brief, lookup, tracker, or state work. An armed skip-once flag is cleared only when the decision is `skip` with reason `skip-once`; clear failures are caught and ignored.
- Caller cancellation is converted by `throwIfCancelled` to an `Error` named `AbortError` and re-thrown at stage boundaries. The hook-budget signal is kept separate: budget expiry can produce degraded or partial output, while caller/provider cancellation aborts the flight.
- Uplift failure returns `{skipped: "uplift-failed"}`. Think failure retains a partial graph when the thrown value carries one, marks degraded fills, and continues. Clarify, track-plan, tracking, second-uplift, knowledge, and state-write failures are logged and recorded as degraded or failed stage outcomes rather than replacing the whole result.
- `bounded` races each lookup against its timeout plus `LOOKUP_GRACE_MS` (150 ms), returns the fallback on parent abort, timeout, or rejection, and uses an error name rather than an error message as the fallback reason. Lookup queries are the original prompt trimmed and truncated to `LOOKUP_QUERY_CHARS` (1,500).
- `deterministicGraphId` builds `ut-<​10 hex>-<​8 hex>` from SHA-256 over the session id, original prompt, repository, and ordered graph node fields, so tracker-row adoption depends on identical graph content for the same repository.
- `savePlanRecord` runs under `withFileLock`, re-reads the prior session, overlays late answered clarifications whose source is not `knowledge`, and drops carried `ship`/`repoMismatch` provenance when a prior record is unverified under a non-null anchor key. It writes the spec XML and session JSON from the final merged record.
- `completePendingComposition` is a pass-through when no pending matches the invocation id and epoch. Otherwise it requires validated prompt/TODO binding, `PlanReady`, injector state `injected`, successful `syncValidatedTodos`, and successful `forceStopFinishOff` before `HandedOff`; stage failures transition the pending to `Failed` and return `ok: false`.
- `runToolResultRecall` counts failure occurrences from restored recall state: occurrence 1 may fetch lessons, occurrence 2 may fetch moments, and skills may be fetched on the first two occurrences. `runTodoWriteRecall` treats only `pending → in_progress` and `in_progress → completed` matched-todo transitions as boundaries, and only `in_progress → completed` as finished steps for closeout.

## Connections

- Decision and uplift: `src/decisions/gate.ts`, `src/decisions/health.ts`, `src/uplift/detect.ts`, `src/uplift/run.ts`, `src/uplift/skill.ts`, and `src/claude/plan-gate.ts`.
- Thinking and clarification: `src/think/pipeline.ts`, `src/think/graph.ts`, `src/think/double-uplift.ts`, `src/hitl/pipeline.ts`, and `src/hitl/format.ts`.
- Substrate, gateway, and tracking: `src/substrate/brief.ts`, `src/substrate/inject.ts`, `src/gateway/loop-recall.ts`, `src/gateway/prior-graphs.ts`, `src/gateway/reconcile-resume.ts`, `src/track/plan.ts`, `src/track/gateway.ts`, `src/track/pending.ts`, and `src/track/sync-todos.ts`.
- Session state and locking: `src/claude/state.ts`, `src/claude/atomic.ts`, `src/claude/origin-seal.ts`, `src/claude/output.ts`, and `src/claude/complete.ts`.
- Recall, teach, grounding, and knowledge: `src/recall/engine.ts`, `src/recall/gates.ts`, `src/teach/context.ts`, `src/teach/recall.ts`, `src/teach/skills.ts`, `src/ragflow/ground.ts`, and `src/kb/local-knowledge.ts`.

## Review notes

- Check every new stage for a `throwIfCancelled(cancellation)` boundary and for whether its catch block should continue, return a skip, or re-throw cancellation.
- Check that no lookup query gains spec XML, conversation history, engine output, secrets, URLs, or error-message text; several paths explicitly redact, truncate, or reduce errors to names.
- Check pending changes against invocation id plus epoch matching, queued-input handling, and the strict `PlanReady → Injecting → Injected → TODOsSynced → HandedOff` order.
- Check `savePlanRecord` changes for lock scope, late-answer overlay by normalized question, origin-seal handling for key-present and key-less state dirs, and atomic spec/state writes.
- Check tracking changes for the pre-tracking persist, checkpoint merging, same-graph adoption, the no-rows rule for fallback or boilerplate graphs, and the second-uplift re-injection of graph and tracking XML.
- Check recall changes for trigger/source gating, snapshot persistence even when no boundary fires, closeout behaviour when recall is disabled, and ambiguous Sub-Issue matches producing a hold line instead of a closure.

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
