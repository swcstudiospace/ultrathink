<!-- openwiki:v1 {"module":"hooks","sourcesHash":"a80b3d6a52a82f37f5ae228edb7faaec2411a16c59b20e89fc105a0d574e59ca","sourceSha":"576221551a42296649ed18c35072f6e06c8b0818","sources":["hooks/answers.ts","hooks/compact-reset.ts","hooks/discovery-manifest.helpers.ts","hooks/engine.ts","hooks/flow-eval.ts","hooks/pr-sync.ts","hooks/stop.ts","hooks/uplift.ts"]} -->
# hooks

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module contains the host-invoked hook entrypoints and test helpers that translate stdin envelopes into session updates, plan requests, or stdout hook responses.

## Interface

- `hooks/answers.ts`: no exports; runs as a `PostToolUse` process for `AskUserQuestion`. Emits a JSON `systemMessage` line only on refusal or when answers matched.
- `hooks/compact-reset.ts`: no exports; runs as a `PostCompact` process and calls `runCompactionReset`.
- `hooks/discovery-manifest.helpers.ts`: test-only support exporting `approved`, `descriptorFindings`, `schemaFindings`, `loaderFindings`, `pathReferenceFindings`, `containmentFinding`, `pathFindings` is not exported, `readResource`, `readLoaders`, `declaredPaths`, `at`, plus constants such as `HOST_MAPPING`, `NORMATIVE_PATHS`, `BAD_PATHS`, `DESCRIPTOR_FILE`, `SCHEMA_FILE`, and types `Descriptor`, `JsonObject`, `LoaderFile`.
- `hooks/engine.ts`: exports `requestFrom(value)` and `emit(response)`; when `import.meta.main`, reads one JSON object from stdin and emits one `PlanResponse` JSON line.
- `hooks/flow-eval.ts`: exports `HookInput`, `FlowHookDeps`, `formatFlowNote(record)`, and `evaluateFlowHook(input, deps)`; when `import.meta.main`, runs as a `PostToolUse` process.
- `hooks/pr-sync.ts`: no exports; runs as a `PostToolUse` process and emits at most one JSON object combining PR notice and recalled context.
- `hooks/stop.ts`: exports `ObserveStopDeps`, `StopDeps`, `observeStop(input, deps)`, `runStop(stdin, deps)`, and `reportStopSpec(stdin, deps)`; when `import.meta.main`, runs as a `Stop` process.
- `hooks/uplift.ts`: exports `emit(text)`; when `import.meta.main`, runs as a `UserPromptSubmit` process, or as a control CLI when `argv[0] === "--ctl"`.

## Contracts

- Most entrypoints return early on `isChildInvocation()`, install `installChildReaper({ signals: true })`, catch failures, and `finally` call `process.exit(0)`. `hooks/stop.ts` main catches stdin read errors and returns; `hooks/uplift.ts` logs fatal errors, then still exits via `finally`.
- `hooks/answers.ts` returns unless `tool_name` is `AskUserQuestion` and `session_id` is present. It performs one `updateSession` call with `HOOK_LOCK`. If a non-null anchor key exists and `verifyOriginSealWithKey` fails, it sets `refused`, returns `undefined` from the updater, and emits `UNVERIFIED_ANSWERS_NOTICE`. If unverified with no key, it drops `originSeal`; if verified, it reseals with `sealForRecordWithKey`. It writes the companion XML via `writeFileAtomic` inside the same updater.
- `hooks/compact-reset.ts` skips subagent envelopes via `isSubagentEnvelope`, and uses trimmed `cwd` or `process.cwd()`.
- `hooks/engine.ts` `requestFrom` accepts only non-array objects, keeps only whitelisted string fields and aliases, trims `model`/`provider` and omits blank values, and sets `invalidHost: true` when a declared non-blank host is not a `HostId`. `ULTRATHINK_HOST` fills only an absent, valid host and does not override `invalidHost`.
- `hooks/flow-eval.ts` `evaluateFlowHook` returns silently when `decisionsKilled`, the command is not a GSD flow command, or `flowEvalActive` is false. It looks up `flowHash(output)` before evaluating, appends only uncached records, and `formatFlowNote` returns `undefined` for `inactive`.
- `hooks/pr-sync.ts` skips subagent envelopes and missing `session_id`. A PR notice requires a planned record, `isPrCreationTool`, and a URL matching `SAFE_PR_URL_RE`; `graphId` is included only when it matches `GRAPH_ID_PATTERN`. Recall and dataplane helpers return `undefined` on error or when disabled.
- `hooks/stop.ts` `runStop` returns `undefined` for child invocations, subagents, `stop_hook_active`, or missing `session_id`. `observeStop` returns `false` on non-string/empty transcript path, disabled/explicit teach config, missing digest, or any thrown error.
- `hooks/uplift.ts` handles `--ctl` before the child check. In hook mode it handles `ULTRATHINK_UPLIFT=0`, non-`UserPromptSubmit` events, subagents, `quick` and other `/ultrathink-*` commands, `planningTarget` skips, Grok duplicate `claimTurn`, and `decideUplift` precheck before `selectEngine`. A `skip-once` reason clears the skip-once flag for the hook session when an armed skip exists.

## Connections

- Session state and locking: `../src/claude/state.ts` (`defaultStateDir`, `updateSession`, `readSession`, `HOOK_LOCK`, carrier and skip helpers).
- Envelope, host and planning: `../src/host/envelope.ts`, `../src/host/detect.ts`, `../src/host/types.ts`, `../src/host/plan.ts`, `../src/claude/hook.ts`.
- HITL and origin sealing: `../src/hitl/answers.ts`, `../src/hitl/format.ts`, `../src/claude/origin-seal.ts`, `../src/claude/atomic.ts`.
- Config, decisions, tracking, substrate, ship and teach: `../src/config.ts`, `../src/decisions/*`, `../src/track/*`, `../src/substrate/dataplane-lifecycle.ts`, `../src/ship/*`, `../src/teach/*`.
- Discovery helpers depend only on `node:fs`, `node:path`, `../src/decisions/client.ts` (`isPlainObject`), and `../src/host/types.ts` (`HostId`).

## Review notes

- Check that any new early return in `hooks/uplift.ts` still clears the plan carrier for the hook session where the surrounding paths do, and that Grok duplicate handling does not clear a carrier written by the claimed turn.
- In `hooks/answers.ts`, keep XML path derivation, seal verification, and the record update inside the single `updateSession` callback; re-check behaviour for unverified records with and without a key.
- In `hooks/discovery-manifest.helpers.ts`, keep reader rules, `relativeFileFindings`, and `schemaFindings` in agreement for path bounds, host deliveries, capabilities, railed providers, and external integrations; `readResource` bounds bytes before UTF-8 decode and JSON parse.
- For `hooks/pr-sync.ts` and `hooks/stop.ts`, verify new model-visible text is gated by the existing regex checks and that recall, dataplane, and ship side effects remain fail-open.
- Note that `hooks/answers.ts`, `hooks/compact-reset.ts`, and `hooks/pr-sync.ts` invoke `main()` unguarded at module bottom, unlike the `import.meta.main`-guarded entrypoints.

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
