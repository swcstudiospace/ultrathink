<!-- openwiki:v1 {"module":"src/claude (2/3)","sourcesHash":"601e2f12fad25ed10952cf48654e14a72726da3092abf86f6c6116f098dcf81a","sourceSha":"3ddf5085b2915fb047011666b10783f2e987fd13","sources":["src/claude/hook.ts"]} -->
# src/claude (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module orchestrates one `UserPromptSubmit` planning flow and the related recall, todo-boundary, compaction, and skills-command hooks in `src/claude/hook.ts`.

## Interface

Exported entry points are `runPromptSubmit`, `runToolResultRecall`, `runTodoWriteRecall`, `runCompactionReset`, and `runSkillsPrompt`, plus the pending-invocation helpers `queuePendingInput`, `cancelPending`, and `completePendingComposition`, and `savePlanRecord` for persisting a plan. `runPromptSubmit` takes `PromptSubmitInput` and a large injected `HookDeps` bag (config, control state, completer, state directory, and many optional test seams for think, clarify, brief, track, git, recall, grounding, skills, and pending injection) and returns `PromptSubmitResult` with optional hook output, session record, skip reason, Jev notice, decision records, and turn panels. The tool-result path exports `TodoWriteTodo`, `ToolResultInput`, `ToolResultRecall`, `ToolResultDeps`, and `isErrorToolResult`; the compaction path exports `CompactionInput`. Internal helpers such as `armPending`, `planTurn`, `bounded`, `deterministicGraphId`, and `pstackRosterFor` are not exported.

## Contracts

`runPromptSubmit` first calls `decideUplift`; a non-uplift decision returns a skip result without planning, and only a `skip-once` skip consumes the armed flag via `clearSkipOnce`. Caller cancellation is distinguished from budget expiry: `throwIfCancelled` throws an `AbortError` for the caller signal, while a spent `claude.budgetMs` budget aborts a separate controller so a partial plan can still be delivered. After the Jev `planGate`, a non-plan gate result returns `JEV_PLAN_SKIP` with the gate record and an optional echo notice. Planning then runs uplift, brief/prior-graph fetch, think, knowledge, clarify, optional mid-session recall passes, track-plan build, second uplift, state persistence, todo sync, and hook-context formatting, with cancellation re-checked at stage boundaries. Most stage failures are recorded as degraded causes and logged rather than thrown: uplift failure returns `skipped: "uplift-failed"`, think failure keeps any partial graph carried on the error, clarify and tracking failures mark degraded tokens, and a failed state write adds a `state` degraded token while output is still produced. Evidence lookups go through `bounded`, which starts nothing on an already-aborted parent, aborts the lookup at its timeout, stops waiting after `LOOKUP_GRACE_MS`, and converts rejections to a fallback keyed by error name only. `deterministicGraphId` builds `ut-<​10 hex>-<​8 hex>` from `sha256(sessionId + "\n" + sha256(original))` and a JSON array of that hex, the repository, and ordered node id/kind/title/question/dependencies/thinking/conclusion, so identical row content for the same repository yields the same id. `savePlanRecord` runs under `withFileLock` on the session path, captures the origin-seal anchor key once, drops carried ship/repo-mismatch provenance and late answers when a prior record in a key-present directory fails `verifyOriginSealWithKey`, otherwise overlays late answered clarifications matched by `normalizeQuestion`, then stamps or strips `originSeal` on the final merged record before writing the spec XML and session JSON. `completePendingComposition` is a pass-through when no pending matches the invocation id and epoch; otherwise it binds prompt and todos, requires `checkCompletion`, then strictly sequences `PlanReady`, gated injection, `syncValidatedTodos`, `forceStopFinishOff`, and `HandedOff`, failing stage-specifically into `Failed` without throwing. Recall triggers enforce their gates in code: `runToolResultRecall` does nothing when recall is disabled or the session id is invalid, fetches lessons on failure occurrence 1, moments on occurrence 2, and skills on occurrences up to 2, and writes planner state under `updateRecall` with `HOOK_LOCK`; `runTodoWriteRecall` runs Sub-Issue closeout before the recall gate, treats only matched `pending → in_progress` and `in_progress → completed` transitions as boundaries, and closes nothing when more than one Sub Issue matches a finished todo; `runCompactionReset` only resets the dedupe epoch for an existing recall record when recall is enabled.

## Connections

`src/claude/hook.ts` depends on uplift and think stages in `../uplift/run.ts`, `../uplift/detect.ts`, `../think/pipeline.ts`, and `../think/graph.ts`; on HITL and knowledge in `../hitl/pipeline.ts`, `../hitl/format.ts`, and `../kb/local-knowledge.ts`; on tracking and substrate in `../track/plan.ts`, `../track/sync-todos.ts`, `../track/pending.ts`, `../substrate/brief.ts`, and `../substrate/dataplane-lifecycle.ts`; on recall and teach lookups in `../recall/engine.ts`, `../recall/gates.ts`, `../teach/recall.ts`, `../teach/skills.ts`, and `../ragflow/ground.ts`; on session state and locking in `./state.ts` and `./atomic.ts`; on the Jev gate in `./plan-gate.ts` and resumable planning in `./resumable-planning.ts`; and on pstack dispatch in `../pstack/dispatcher.ts`, `../pstack/brief.ts`, and `../pstack/contract.ts`.

## Review notes

Check that any new stage re-checks cancellation at its boundary and does not conflate caller abort with budget abort, since only the latter may deliver a partial plan. Verify pending-invocation writes always carry the armed invocation id and epoch, and that a superseded or absent pending stays a pass-through. Confirm `savePlanRecord` still uses a single captured anchor key for both the unverified-prior check and the final seal stamp, and that unverified priors cannot contribute late answers, work repos, or ship provenance. Review `deterministicGraphId` inputs before changing node fields or repository resolution, because tracker row adoption depends on it. For recall changes, confirm state mutations stay under `HOOK_LOCK`, snapshots persist even when no boundary fires, ambiguous Sub-Issue matches close none, and lookups remain bounded and fail-open.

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
