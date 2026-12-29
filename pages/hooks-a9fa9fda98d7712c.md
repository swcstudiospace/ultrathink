<!-- openwiki:v1 {"module":"hooks","sourcesHash":"c02320a6c786c92bc3687fca88dda4d765a169277801ca600dea5753442c309e","sourceSha":"c35adc598beac0845766766f453b00d9076ca3b7","sources":["hooks/answers.ts","hooks/compact-reset.ts","hooks/discovery-manifest.helpers.ts","hooks/engine.ts","hooks/flow-eval.ts","hooks/pr-sync.ts","hooks/stop.ts","hooks/uplift.ts"]} -->
# hooks

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

The `hooks/` module contains executable host-hook entrypoints that read a JSON envelope on stdin, optionally update session or discovery state, and emit at most one JSON object on stdout.

## Interface

- `hooks/uplift.ts`, `hooks/engine.ts`, `hooks/answers.ts`, `hooks/compact-reset.ts`, `hooks/flow-eval.ts`, `hooks/pr-sync.ts`, and `hooks/stop.ts` are Bun scripts run as hook processes; several guard execution with `import.meta.main`. `hooks/uplift.ts` also handles `--ctl` by calling `runControl`.
- `hooks/engine.ts` exports `requestFrom(value)` and `emit(response)`; `requestFrom` normalises string fields, aliases such as `sessionId`/`userPrompt`/`workspaceRoot`, and sets `invalidHost` for a non-blank unsupported `host`.
- `hooks/flow-eval.ts` exports `HookInput`, `FlowHookDeps`, `formatFlowNote(record)`, and `evaluateFlowHook(input, deps)`.
- `hooks/stop.ts` exports `ObserveStopDeps`, `StopDeps`, `observeStop(input, deps)`, `runStop(stdin, deps)`, and `reportStopSpec(stdin, deps)`.
- `hooks/discovery-manifest.helpers.ts` exports `approved()`, `descriptorFindings()`, `schemaFindings()`, `loaderFindings()`, `pathReferenceFindings()`, `readLoaders()`, `readResource()`, `containmentFinding()`, `declaredPaths()`, `at()`, and descriptor constants and types including `Descriptor` and `LoaderFile`. No caller for these exports is shown in the given sources.

## Contracts

- Hook mains catch errors and end through `process.exit(0)`; `hooks/engine.ts` emits `{context:"", skipped:"engine-error"}` before that fallback. Unreadable or unparseable stdin becomes `{}` or an early return in the entrypoints that parse it.
- `hooks/answers.ts` acts only for `tool_name === "AskUserQuestion"` with `session_id`. Inside one `updateSession(..., HOOK_LOCK)` call it verifies the origin seal: unverified with a non-null key sets `refused` and returns `undefined`; unverified without a key drops `originSeal`; verified records are resealed over the updated clarifications. It writes the companion `.xml` with `writeFileAtomic` before returning the record.
- `hooks/compact-reset.ts`, `hooks/pr-sync.ts`, and `hooks/stop.ts` return early for child or subagent envelopes where coded; `hooks/stop.ts` also returns for `stop_hook_active` or missing `session_id`.
- `hooks/uplift.ts` checks `ULTRATHINK_UPLIFT=0`, `hook_event_name`, subagent and headless-completion cases, `/ultrathink-<​verb>` commands, `planningTarget`, and `decideUplift` before `selectEngine`. A Grok duplicate `prompt_id` claim returns without planning. Stdout emission is awaited through `Bun.write` in `emit`, `hooks/engine.ts:emit`, and `hooks/answers.ts`.
- `hooks/flow-eval.ts:evaluateFlowHook` returns when `decisionsKilled`, when `isGsdFlowCommand` is false, or when `flowEvalActive` is false; a cached record is not appended again.
- `hooks/pr-sync.ts` emits one object combining PR, failure-recall, and TodoWrite contexts; the PR URL is used only when it matches `SAFE_PR_URL_RE`.
- `hooks/discovery-manifest.helpers.ts:descriptorFindings` gates on `schemaVersion` and `$schema` before other checks, then enforces exact key sets, literals, label sets, host entrypoints, and `pathFindings` lexical rules. `readResource` refuses files over `limit`, non-UTF-8, and invalid JSON; `containmentFinding` applies lexical then `realpathSync` containment and requires a regular file.

## Connections

- State and seals: `src/claude/state.ts`, `src/claude/origin-seal.ts`, `src/claude/atomic.ts`, `src/hitl/answers.ts`, `src/hitl/format.ts`.
- Planning and hosts: `src/claude/hook.ts`, `src/host/plan.ts`, `src/host/envelope.ts`, `src/host/detect.ts`, `src/host/engine.ts`, `src/host/carrier.ts`, `src/host/claim.ts`, `src/uplift/commands.ts`, `src/uplift/detect.ts`.
- Decisions, tracking, substrate, ship, and teach: `src/decisions/flow.ts`, `src/track/pr-detect.ts`, `src/substrate/dataplane-lifecycle.ts`, `src/ship/nudge.ts`, `src/teach/spawn.ts`.
- Shared setup: `src/config.ts` and `src/resilience/child.ts` (`installChildReaper({signals:true})`).

## Review notes

- Check any new early return still clears or preserves the plan carrier and session state exactly as neighbouring branches in `hooks/uplift.ts` do.
- Check seal, lock, and companion-XML changes in `hooks/answers.ts` together; do not split the JSON and `.xml` writes across different locks.
- Check stdout changes keep the awaited `Bun.write` pattern and single-object-per-event shape.
- For `hooks/discovery-manifest.helpers.ts`, keep reader findings, schema findings, normative path lists, and loader checks consistent; re-run `BAD_PATHS`, approved-path, limit, and symlink cases when path rules change.

<!-- openwiki:generated -->

## Files

- `hooks/answers.ts`
- `hooks/compact-reset.ts`
- `hooks/discovery-manifest.helpers.ts`
- `hooks/engine.ts`
- `hooks/flow-eval.ts`
- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `hooks/uplift.ts`
