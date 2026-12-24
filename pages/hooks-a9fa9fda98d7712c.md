<!-- openwiki:v1 {"module":"hooks","sourcesHash":"0aa59dc0cdec2ccf80296eeb8e7efd993f6176182a9074dfd377548e99cf8061","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["hooks/answers.ts","hooks/compact-reset.ts","hooks/discovery-manifest.helpers.ts","hooks/engine.ts","hooks/flow-eval.ts","hooks/pr-sync.ts","hooks/stop.ts","hooks/uplift.ts"]} -->
# hooks

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module contains executable host hooks and validation helpers that convert stdin/stdout host events into planning, clarification, recall, tracking, and evaluation effects.

## Interface

- `hooks/uplift.ts` has no exported hook runner; it exports `emit(text)`. When run as main it handles `UserPromptSubmit` envelopes or a `--ctl` control CLI via `runControl`.
- `hooks/engine.ts` exports `requestFrom(value)` and `emit(response)`. When run as main it reads one JSON object from stdin and writes one `PlanResponse` JSON line to stdout.
- `hooks/answers.ts`, `hooks/compact-reset.ts`, and `hooks/pr-sync.ts` export no names shown; each runs a top-level `main()` reading a hook envelope from stdin and optionally writing hook JSON to stdout.
- `hooks/flow-eval.ts` exports `HookInput`, `formatFlowNote(record)`, `FlowHookDeps`, and `evaluateFlowHook(input, deps)`; its main wires real dependencies into `evaluateFlowHook`.
- `hooks/stop.ts` exports `ObserveStopDeps`, `observeStop(input, deps)`, `StopDeps`, and `runStop(stdin, deps)`; its main prints the string returned by `runStop`.
- `hooks/discovery-manifest.helpers.ts` exports types `Descriptor`, `JsonObject`, `LoaderFile` and values including `approved`, `at`, `BAD_PATHS`, `CAPABILITIES`, `containmentFinding`, `declaredPaths`, `descriptorFindings`, `HOST_MAPPING`, `IDENTITY`, `loaderFindings`, `pathReferenceFindings`, `readLoaders`, `readResource`, `schemaFindings`, and size/file constants.

## Contracts

- Every executable hook shown reaches `process.exit(0)` after success or caught failure; `hooks/answers.ts`, `hooks/compact-reset.ts`, `hooks/flow-eval.ts`, `hooks/pr-sync.ts`, and `hooks/stop.ts` suppress main errors, and `hooks/engine.ts` emits `{context:"", skipped:"engine-error"}` on planner failure.
- Child invocations return before work in `hooks/answers.ts`, `hooks/compact-reset.ts`, `hooks/flow-eval.ts`, `hooks/pr-sync.ts`, and `hooks/uplift.ts`; `hooks/stop.ts` applies the same check inside `runStop`.
- `hooks/answers.ts` only acts for `tool_name === "AskUserQuestion"` with `session_id`; it performs the clarification update inside `updateSession(..., HOOK_LOCK)`, derives the XML path by replacing `.json` with `.xml`, writes it with `writeFileAtomic`, and emits a `systemMessage` only when `matched.length > 0`.
- In `hooks/answers.ts`, when the origin seal does not verify and an anchor key is present, prior `clarifications` and `record.result.xml` are pruned before `applyAnswers`; the tampered branch returns preserved record fields without `originSeal`, while the verified branch may return `sealForRecordWithKey`.
- `hooks/engine.ts` maps non-object input to `{}`; blank or non-string text fields become `undefined`; a non-blank host string that is not a valid `HostId` sets `invalidHost: true`, and `ULTRATHINK_HOST` only fills an absent, non-invalid host.
- `hooks/flow-eval.ts` returns without output or append when killed, when the command is not a GSD flow command, when `flowEvalActive` is false, or when `formatFlowNote` returns `undefined`; it appends only for an uncached record with a note.
- `hooks/pr-sync.ts` skips subagent envelopes and missing `session_id`; `prNotice` requires a PR-creation tool, a session record with `plan`, and only formats `pr.url` directly when it matches `SAFE_PR_URL_RE`.
- `hooks/stop.ts` returns `undefined` for subagent envelopes, `stop_hook_active`, or missing `session_id`; the sync nudge requires `record.plan`, and `shipCheck` returns `undefined` once `record.ship.nudgedAt` is set or when `writeShip` fails.
- `hooks/uplift.ts` clears the current session plan carrier on kill-switch, quick-command, control-command, target-skip, and pre-planning paths shown; deterministic `decideUplift` skips are evaluated before `selectEngine`.
- `hooks/discovery-manifest.helpers.ts` rejects declared paths by lexical rules in `pathFindings`, checks containment by lexical resolution then `realpathSync` and regular-file status, bounds reads to `limit + 1` bytes, requires strict UTF-8 JSON, and caps declared path references at `MAX_PATH_REFERENCES`.

## Connections

- `hooks/answers.ts` depends on `src/claude/atomic.ts`, `src/claude/complete.ts`, `src/claude/state.ts`, `src/claude/origin-seal.ts`, `src/host/envelope.ts`, `src/hitl/answers.ts`, `src/hitl/format.ts`, and `src/resilience/child.ts`.
- `hooks/uplift.ts` and `hooks/engine.ts` depend on planning and host layers including `src/claude/hook.ts`, `src/host/plan.ts`, `src/host/detect.ts`, `src/host/engine.ts`, `src/host/carrier.ts`, `src/host/claim.ts`, and `src/uplift/*`.
- `hooks/flow-eval.ts`, `hooks/pr-sync.ts`, `hooks/stop.ts`, and `hooks/compact-reset.ts` depend on `src/config.ts`, `src/claude/state.ts`, `src/host/envelope.ts`, plus decisions, track, ship, teach, or compaction modules under `src/decisions`, `src/track`, `src/ship`, `src/teach`, and `src/claude/hook.ts`.
- `hooks/discovery-manifest.helpers.ts` depends only on Node `fs`/`path`, `isPlainObject` from `src/decisions/client.ts`, and `HostId` from `src/host/types.ts` in the source shown.

## Review notes

- Check seal, prune, and lock behaviour together in `hooks/answers.ts`: one key value is reused for prune and re-stamp decisions, the XML companion is written inside the locked update, and tampered records must not regain `originSeal`.
- Check that stdout writes remain awaited before `process.exit(0)`, especially `Bun.write` in `hooks/engine.ts` and `emit` in `hooks/uplift.ts`, because truncated hook JSON changes host behaviour.
- Check envelope filtering order: child invocation, subagent envelope, event name, kill switches, and session-id presence differ by file and are not interchangeable.
- Check skip ordering in `hooks/uplift.ts` so deterministic skips and armed skip-once consumption still happen before engine selection, and that carrier clearing only targets `hostSessionId(raw.session_id)`.
- Check `hooks/discovery-manifest.helpers.ts` for path-rule drift between `pathFindings`, `containmentFinding`, `relativeFileFindings`, loader graft checks, and the fixed host/interface constants.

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
