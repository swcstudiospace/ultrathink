<!-- openwiki:v1 {"module":"src/claude (2/3)","sourcesHash":"9979d6669d61faf335e3ccb8b34f2e17c291824bc715538212e56e962c02a09c","sourceSha":"5a8980a929343d841dada88acad7c51aab1a127b","sources":["src/claude/hook.ts"]} -->
# src/claude (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase, in `src/claude/hook.ts`, orchestrates a `UserPromptSubmit` planning turn and the recall and closeout handling for later tool-result events.

## Interface (exported names and what calls them)

- Types: `PromptSubmitInput`, `HookDeps`, `PromptSubmitResult`, `PendingCompositionOutcome`, `TodoWriteTodo`, `ToolResultInput`, `ToolResultRecall`, `ToolResultDeps`, and `CompactionInput`. `HookDeps` carries configuration, completer, state directory, and many optional test or host seams.
- `runPromptSubmit(input, deps)`: the prompt-planning entry point shown here. Within this file it calls `runResumablePlanning`, passing `planTurn` as the planning callback. External callers are not shown.
- `savePlanRecord(stateDir, sessionId, record, log?, lock?)`: called by `planTurn` through its local `persist` function to write the session record and spec XML.
- `completePendingComposition(input)`: called by `planTurn` after todos synchronize; `queuePendingInput` and `cancelPending` manage an armed pending invocation, with `cancelPending` also called when a flight is cancelled.
- `isErrorToolResult`, `runToolResultRecall`, `runTodoWriteRecall`, `runCompactionReset`, and `runSkillsPrompt`: exported handlers for tool-result, todo, compaction, and skills-command inputs. Their external callers are not shown in this file.

## Contracts (invariants and failure behaviour the code enforces)

- If `decideUplift` does not return `uplift`, planning stops and returns `skipped`. An armed skip-once flag is cleared only when the decision reason is `skip-once`.
- After the Jev plan gate, a gate skip returns `JEV_PLAN_SKIP` without invoking the planning callback.
- Caller or provider cancellation is converted by `throwIfCancelled` to an `AbortError`; several stages re-check `cancellation` and abort pending work. The separate budget signal can produce a partial-plan path in `runResumablePlanning` through the `finished` predicate rather than being treated as caller cancellation.
- `bounded` gives each evidence lookup a timeout signal and stops waiting after `timeoutMs + 150` ms; lookup rejection, timeout, or parent abort becomes a fallback value rather than a rejection with the prompt in its reason.
- `deterministicGraphId` derives `ut-<​10 hex>-<​8 hex>` from session ID, hashed original prompt, repository label, and ordered graph node fields, used when building a `TrackPlan`.
- `savePlanRecord` runs under `withFileLock`, re-reads the prior session, overlays late answered clarifications by normalized question, and drops carried provenance when a key is present and `verifyOriginSealWithKey` fails. It stamps `originSeal` on the final merged record when `sealForRecordWithKey` returns a stamp, then writes XML and session JSON.
- `completePendingComposition` requires the current pending to match the supplied invocation ID and epoch; it validates, injects, syncs todos, and runs force-stop in that order. Stage failures transition the pending to `Failed` and return `{ok: false, ...}`; missing injector and missing force-stop primitive are reported separately.
- Tracker rows are gated in `planTurn` on `result.source === "llm"`, a non-fallback graph, presence of `deps.track`, and `trackingOff` being false; a pre-tracking persist failure sets `trackBlocked`.
- Recall handlers return empty audit data when recall is disabled or the session ID is absent. `runTodoWriteRecall` computes boundary steps only from forward `pending → in_progress` and `in_progress → completed` transitions, and closeout matching returns an `HTIL` line when a finished todo names more than one Sub Issue.

## Connections (what it depends on)

`src/claude/hook.ts` imports configuration and shared helpers plus modules for decisions, uplift, thinking, HITL clarification, local knowledge, gateway loop recall and prior graphs, substrate brief and lifecycle events, tracking, workflow phase-loop state, recall, teachable moments, RAGFlow grounding, resilience throttling, pstack dispatch, host progress and activity, and local `src/claude/` state, atomic file, origin-seal, plan-gate, resumable-planning, and output helpers.

## Review notes (what to check when it changes)

- Check every new stage against both `cancellation` and `lifetime` handling, and confirm budget expiry is not conflated with caller cancellation.
- Check lookup additions use only the user's original prompt and remain bounded by `bounded`; verify fallbacks never reject into the main flow.
- Check changes to `deterministicGraphId` inputs, because changing them changes tracker-row adoption for repeated sends.
- Check `savePlanRecord` ordering: seal pruning, clarification overlay, seal stamping, and both file writes must stay inside the same lock callback.
- Check pending-composition transitions remain strictly validate → inject → todo-sync → force-stop → handed-off, with superseded identities rejected.
- Check recall triggers against `recallWants`, session-state restoration, snapshot persistence, and dedupe handling after compaction.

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
