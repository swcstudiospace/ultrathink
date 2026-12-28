<!-- openwiki:v1 {"module":"hooks","sourcesHash":"5467411762b611cdfe266f185aa5888983cb4991dd156397df076ed28c38e453","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["hooks/answers.ts","hooks/compact-reset.ts","hooks/discovery-manifest.helpers.ts","hooks/engine.ts","hooks/flow-eval.ts","hooks/pr-sync.ts","hooks/stop.ts","hooks/uplift.ts"]} -->
# hooks

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module contains the executable host hook entrypoints that translate stdin envelopes into session-state updates and stdout JSON, plus test-only validation helpers for the discovery manifest.

## Interface (exported names and what calls them)

- `hooks/answers.ts`, `hooks/compact-reset.ts`, and `hooks/pr-sync.ts` export nothing; each installs `installChildReaper({ signals: true })` and runs `main()` at top level, reading `Bun.stdin`.
- `hooks/engine.ts` exports `requestFrom(value)` and `emit(response)`; its `main()` runs only under `import.meta.main`, reading stdin and writing one JSON line via `emit`.
- `hooks/flow-eval.ts` exports `HookInput`, `FlowHookDeps`, `formatFlowNote(record)`, and `evaluateFlowHook(input, deps)`; its `main()` runs only under `import.meta.main`.
- `hooks/stop.ts` exports `ObserveStopDeps`, `StopDeps`, `observeStop(input, deps)`, and `runStop(stdin, deps)`; its `main()` runs only under `import.meta.main`.
- `hooks/uplift.ts` exports only `emit(text)`; its `main()` runs only under `import.meta.main` and also handles a `--ctl` argv branch calling `runControl`.
- `hooks/discovery-manifest.helpers.ts` exports types `Descriptor`, `JsonObject`, `LoaderFile` and values/functions `approved`, `at`, `BAD_PATHS`, `CAPABILITIES`, `containmentFinding`, `declaredPaths`, `DESCRIPTOR_FILE`, `DESCRIPTOR_LIMIT`, `descriptorFindings`, `DRAFT_2020_12`, `HOST_MAPPING`, `IDENTITY`, `loaderFindings`, `MAX_PATH_REFERENCES`, `NORMATIVE_PATHS`, `pathReferenceFindings`, `readLoaders`, `readResource`, `SCHEMA_FILE`, `SCHEMA_LIMIT`, `SCHEMA_POINTER`, `SCHEMA_VERSION`, `schemaFindings`. No caller is shown in the given source.

## Contracts (invariants and failure behaviour the code enforces)

- All hook entrypoints shown end in `.catch(() => {}).finally(() => process.exit(0))` or equivalent, and return early when `isChildInvocation()` is true. `hooks/compact-reset.ts`, `hooks/pr-sync.ts`, and `hooks/stop.ts` also return when `isSubagentEnvelope(...)` is true.
- `hooks/answers.ts` returns unless `tool_name === "AskUserQuestion"` and `session_id` is present. It performs one `updateSession(..., HOOK_LOCK)` callback; when `verifyOriginSealWithKey` fails and an anchor key exists it sets `refused`, returns `undefined` from the callback, and later emits `UNVERIFIED_ANSWERS_NOTICE`. Otherwise it writes the companion XML with `writeFileAtomic`, drops `originSeal` when unverified with no key, or reseals with `sealForRecordWithKey` when verified. It emits a `systemMessage` only when refused or `matched.length > 0`.
- `hooks/engine.ts`: `requestFrom` copies only string fields, trims `model`/`provider` to `undefined` when blank, sets `invalidHost: true` for a non-blank declared host that is not a valid `HostId`, and `main` lets `ULTRATHINK_HOST` fill only an absent, non-invalid host. Unreadable or unparseable stdin becomes `{}`. `main` errors are converted to `emit({ context: "", skipped: "engine-error" })`, then exit 0.
- `hooks/flow-eval.ts`: `evaluateFlowHook` returns without output or append when `decisionsKilled`, when `isGsdFlowCommand` is false, or when `flowEvalActive` is false. It reuses `lookup(logPath, flowHash(output))` before calling `evaluate`, appends only on a cache miss, and `formatFlowNote` returns `undefined` for `state === "inactive"`.
- `hooks/pr-sync.ts`: `prNotice` returns `undefined` unless `isPrCreationTool` matches and `readSession` returns a record with `plan`. A PR URL is interpolated only if it matches `SAFE_PR_URL_RE`; `graphId` is interpolated only if it matches `GRAPH_ID_PATTERN`. Recall paths return `undefined` when `ULTRATHINK_UPLIFT === "0"` and swallow recall errors.
- `hooks/stop.ts`: `runStop` returns `undefined` for child invocations, subagent envelopes, `stop_hook_active`, or a missing/non-string `session_id`. `observeStop` runs before the tracked-session check and returns `false` on any thrown error, missing transcript path, disabled teach config, `capture === "explicit"`, or missing digest. `shipCheck` returns `undefined` after `record.ship?.nudgedAt` is set, and writes the nudge timestamp via `writeShip` before returning the nudge.
- `hooks/uplift.ts`: `ULTRATHINK_UPLIFT=0`, `quick` commands, deterministic `decideUplift` skips, and engine `skipped` results return before `runPromptSubmit`. Non-`quick` commands emit `{ decision: "block", reason }`. A `skip-once` reason clears the armed flag via `clearSkipOnce`. `correlationId` reuses a valid prior `readSession(...).correlationId` or calls `mintCorrelationId()` once. Stdout is emitted before `writePlanCarrier` is attempted, and carrier errors are only logged.
- `hooks/discovery-manifest.helpers.ts`: `descriptorFindings` gates on `schemaVersion` and `$schema` before other checks; `pathFindings` rejects paths outside 1–160 chars with control characters, absolutes, colons, backslashes, interpolation syntax, empty/traversal/`.`/`.planning` segments, or characters outside `A-Z a-z 0-9 . _ - /`. `readResource` throws on containment failure, size over `limit`, non-UTF-8, or invalid JSON; `containmentFinding` checks lexical containment, `realpathSync` containment, `.planning`, and regular-file status.

## Connections (what it depends on)

- Shared: `src/resilience/child.ts` (`installChildReaper`), `src/host/envelope.ts` (`parseEnvelope`, `isSubagentEnvelope`, `responseText`), `src/claude/state.ts` (state dir, session records, locks), `src/config.ts` (`loadConfig`, `claudeConfigPaths`), `src/claude/complete.ts` (`isChildInvocation`).
- `hooks/answers.ts` depends on `src/claude/atomic.ts`, `src/claude/origin-seal.ts`, `src/hitl/answers.ts`, and `src/hitl/format.ts`. `hooks/compact-reset.ts` and `hooks/pr-sync.ts` depend on `src/claude/hook.ts`. `hooks/engine.ts` depends on `src/host/plan.ts`, `src/host/progress.ts`, and `src/host/types.ts`.
- `hooks/flow-eval.ts` depends on `src/decisions/flow.ts`, `src/decisions/gate.ts`, and `src/mcp/store.ts`. `hooks/stop.ts` depends on `src/ship/nudge.ts`, `src/ship/policy.ts`, `src/ship/precheck.ts`, `src/ship/state.ts`, `src/teach/context.ts`, `src/teach/digest.ts`, and `src/teach/spawn.ts`. `hooks/uplift.ts` depends on `src/claude/transcript.ts`, `src/uplift/commands.ts`, `src/uplift/detect.ts`, `src/uplift/skip.ts`, `src/uplift/skill.ts`, `src/host/carrier.ts`, `src/host/claim.ts`, `src/host/detect.ts`, `src/host/engine.ts`, `src/track/gateway.ts`, and `src/workflow/correlation.ts`.
- `hooks/discovery-manifest.helpers.ts` depends only on `node:fs`, `node:path`, `src/decisions/client.ts` (`isPlainObject`), and the `HostId` type from `src/host/types.ts`.

## Review notes (what to check when it changes)

- Preserve the exit-0, stdin-parse-failure, child-invocation, and subagent early-return behaviour in every entrypoint; check that new branches cannot throw past the top-level catch or block on stdout, since `emit`/`Bun.write` is awaited specifically before `process.exit(0)`.
- In `hooks/answers.ts`, re-check the seal branches together: refusal must not mutate the record, the no-key path must drop `originSeal`, the verified path must reseal over the new clarifications, and the XML file write stays inside the same `updateSession` lock callback.
- In `hooks/uplift.ts`, verify any new skip is decided before `selectEngine`, that `clearPlanCarrier` still runs on every non-planning exit for the hook session, that Grok duplicate handling via `claimTurn`/`markClaimedTurnsDone` is unchanged, and that `writePlanCarrier` remains after stdout emission.
- In `hooks/discovery-manifest.helpers.ts`, keep reader findings, `schemaFindings`, `BAD_PATHS`, and `NORMATIVE_PATHS` in agreement; any new declared path must satisfy `pathFindings`, stay within `MAX_PATH_REFERENCES` and the byte limits, and not add a `GRAFT_KEYS` key to loader files.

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
