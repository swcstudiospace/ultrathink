<!-- openwiki:v1 {"module":"src/claude (2/3)","sourcesHash":"ddbf2346c06aad0ebe7cb87a24fc005981891bbad3db06c66496386c135a3f1c","sourceSha":"a701a36dc242aabdc0cba1cc66c63d0cd358ec4b","sources":["src/claude/hook.ts"]} -->
# src/claude (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `src/claude/hook.ts` orchestrates one `UserPromptSubmit` planning flight and the related post-tool recall, closeout, compaction, and skills-command handlers.

Interface (exported names and what calls them)

- `runPromptSubmit(input: PromptSubmitInput, deps: HookDeps): Promise<​PromptSubmitResult>` is the main entry; it returns `output`, `record`, `skipped`/`reason`/`notice`, `decisions`, or `panels`. `planTurn` is its internal planning implementation, invoked through `runResumablePlanning`.
- `HookDeps` injects `config`, `control`, `complete`, `engine`, `stateDir` and optional seams for `think`, `clarify`, `brief`, `emit`, `loopRecall`, `graphHealth`, `realmProbe`, `track`, `closeSubIssue`, knowledge/recall/ground/skills lookups, `pendingStore`, `pendingInjector`, `pendingForceStopSeam`, git, conversation, progress, timers, logging, `signal`, and `stateLock`.
- `completePendingComposition`, `queuePendingInput`, and `cancelPending` operate on a `PendingStore`; `completePendingComposition` is called by `planTurn` after `syncTodos` succeeds.
- `savePlanRecord(stateDir, sessionId, record, log?, lock?)` writes the session JSON and spec XML and returns the saved record plus paths; `planTurn` calls it through its local `persist`.
- `isErrorToolResult`, `runToolResultRecall`, `runTodoWriteRecall`, `runCompactionReset`, and `runSkillsPrompt` handle `ToolResultInput`/`CompactionInput`; their dependency surface is the narrower `ToolResultDeps`.
- Exported types include `PromptSubmitInput`, `PromptSubmitResult`, `PendingCompositionOutcome`, `TodoWriteTodo`, `ToolResultRecall`, and `ToolResultDeps`.

Contracts (invariants and failure behaviour the code enforces)

- If `decideUplift` does not return `uplift`, `runPromptSubmit` returns a skip result without planning; an armed skip-once flag is cleared only when the skip reason is `skip-once`.
- Caller/provider cancellation is converted by `throwIfCancelled`/`rethrowCancellation` to an `AbortError`; budget expiry uses a separate `budgetController` so a partial plan can still be delivered by `runResumablePlanning` when `finished` accepts it.
- `bounded` gives each lookup its own abort signal, a timeout plus `LOOKUP_GRACE_MS` (150 ms), parent-abort release, and a fallback value on rejection or timeout; lookup query text is truncated to `LOOKUP_QUERY_CHARS` (1,500) and derived from the original prompt.
- Tracking rows are built only when `result.source === "llm"` and the graph is neither a fallback graph nor absent after a throwing think stage; `deterministicGraphId` hashes session, original prompt digest, repository, and ordered node fields into `ut-<​10 hex>-<​8 hex>`.
- `savePlanRecord` runs under `withFileLock`; late answered clarifications are overlaid only when the prior record is not `priorUnverified`, repo/ship provenance from an unverified prior is dropped, and `originSeal` is stamped on the final merged object or removed when no stamp is produced.
- `completePendingComposition` checks invocation id and epoch, then proceeds in order: bind prompt/TODOs, `PlanReady`, inject, `Injected`, `syncValidatedTodos`, `forceStopFinishOff`, `HandedOff`. A missing injector, non-`injected` result, failed sync, or missing force-stop primitive returns a stage-tagged non-`ok` outcome without throwing; mismatched identity returns `stage: "pass-through"`.
- `runToolResultRecall` and `runTodoWriteRecall` return empty audit/reasons when recall is disabled or the session id is absent; `runTodoWriteRecall` still computes closeout context before that gate, matches finished steps only on `in_progress` → `completed`, and returns an HTIL hold line when one finished todo matches more than one Sub Issue.

Connections (what it depends on)

- Decisions and gating: `../decisions/gate.ts`, `../decisions/health.ts`, `./plan-gate.ts`, `./resumable-planning.ts`.
- Planning stages: `../uplift/detect.ts`, `../uplift/run.ts`, `../think/pipeline.ts`, `../think/graph.ts`, `../think/double-uplift.ts`, `../hitl/pipeline.ts`, `../hitl/format.ts`.
- State and persistence: `./state.ts`, `./atomic.ts`, `./origin-seal.ts`, `../workflow/phase-loop.ts`, `../workflow/phase-loop-store.ts`, `../retention/prune.ts`.
- External evidence and tracking: `../substrate/brief.ts`, `../substrate/dataplane-lifecycle.ts`, `../gateway/loop-recall.ts`, `../gateway/prior-graphs.ts`, `../track/plan.ts`, `../track/gateway.ts`, `../track/sync-todos.ts`, `../track/pending.ts`, `../kb/local-knowledge.ts`, `../ragflow/ground.ts`, `../teach/*`, `../recall/*`, `../pstack/*`, `../host/*`.

Review notes (what to check when it changes)

- Check every new `await` after `decide` for cancellation handling: `throwIfCancelled(cancellation)` placement, `rethrowCancellation` on catches, and no state/tracker/delivery writes after an abort.
- Check any change to `deterministicGraphId` inputs, since changing the hash changes tracker-row adoption for resubmitted prompts.
- Check `savePlanRecord` seal logic against all prior-record cases: key present/absent, seal valid/invalid/absent, and late-answer overlay; the anchor key must remain a single captured read.
- Check pending changes for legal state transitions, epoch checks on every write, and that failures leave the session out of `SwarmGated`.
- Check recall updates under `updateRecall` preserve unrelated fields (`lastScope`, `lastTodos`, `lastFailure`) and that snapshot diffing still keys step identity on todo `content`.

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
