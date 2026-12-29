<!-- openwiki:v1 {"module":"hooks","sourcesHash":"11685ac71ea101c45fcd5fb533a51b0dbcff2027f2e653d1a979491713cfa7fb","sourceSha":"ffc033a0b263dde8463c3c3e4c04c56f5cd8e699","sources":["hooks/answers.ts","hooks/compact-reset.ts","hooks/discovery-manifest.helpers.ts","hooks/engine.ts","hooks/flow-eval.ts","hooks/pr-sync.ts","hooks/stop.ts","hooks/uplift.ts"]} -->
# hooks

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

Hooks are executable host entrypoints that translate stdin envelopes into planning, clarification, evaluation and sync side-effects, emitting hook JSON on stdout where applicable.

## Interface

- `hooks/uplift.ts` is a `UserPromptSubmit` entrypoint and `--ctl` control CLI; it exports `emit(text)`. `hooks/engine.ts` is a host-neutral JSON planner entrypoint and exports `requestFrom(value)` and `emit(response)`. Both run only under `import.meta.main`.
- `hooks/answers.ts`, `hooks/compact-reset.ts`, and `hooks/pr-sync.ts` export nothing and invoke `main()` on load. `hooks/flow-eval.ts` exports `HookInput`, `FlowHookDeps`, `formatFlowNote(record)`, and `evaluateFlowHook(input, deps)`, with its executable path under `import.meta.main`. `hooks/stop.ts` exports `ObserveStopDeps`, `StopDeps`, `observeStop(input, deps)`, `runStop(stdin, deps)`, and `reportStopSpec(stdin, deps)`, also under `import.meta.main`.
- `hooks/discovery-manifest.helpers.ts` exports types `Descriptor`, `JsonObject`, `LoaderFile`, constants including `DESCRIPTOR_FILE`, `SCHEMA_FILE`, `HOST_MAPPING`, `NORMATIVE_PATHS`, `BAD_PATHS`, and functions `approved`, `at`, `descriptorFindings`, `schemaFindings`, `pathReferenceFindings`, `containmentFinding`, `readResource`, `readLoaders`, and `loaderFindings`. No caller for these exports is shown in the given sources.

## Contracts

- Most entrypoints return immediately when `isChildInvocation()` is true, install a child reaper, catch failures from `main()`, and execute `process.exit(0)` in a `finally` block.
- `hooks/answers.ts` acts only for `tool_name === "AskUserQuestion"` with a `session_id`. Inside one `updateSession(..., HOOK_LOCK)` call it derives the companion XML path from the record path, verifies the origin seal, and when verification fails while an anchor key exists it makes no record change and reports `UNVERIFIED_ANSWERS_NOTICE`. When unverified without a key it drops `originSeal`; when verified it writes the regenerated XML with `writeFileAtomic` and returns a resealed record.
- `hooks/compact-reset.ts` ignores subagent envelopes and calls `runCompactionReset` with config and state directory, using trimmed `cwd` or `process.cwd()`.
- `hooks/engine.ts` maps only string fields through `requestFrom`: a declared but unsupported `host` sets `invalidHost: true` and suppresses environment host filling; blank `model` and `provider` become `undefined`. Unreadable or unparsable stdin becomes an empty request object.
- `hooks/flow-eval.ts` returns without output or append when decisions are killed, the command is not a GSD flow command, or `flowEvalActive` is false. It reuses a cached record by output hash, otherwise evaluates, appends only uncached records with a defined note, and awaits the log write. `formatFlowNote` returns `undefined` for `state: "inactive"`.
- `hooks/pr-sync.ts` returns for subagent envelopes or missing `session_id`. Its PR notice requires `isPrCreationTool`, an existing session record with `plan`, a URL matching `SAFE_PR_URL_RE`, and includes `graphId` text only when it matches `GRAPH_ID_PATTERN`. Failure recall, TodoWrite recall, and dataplane reporting each catch their own errors and return or continue without preventing the PR notice.
- `hooks/stop.ts` returns no output for child invocations, subagent envelopes, `stop_hook_active`, or a missing string `session_id`. It runs `observeStop` before the tracked-session check; `observeStop` returns `false` for non-string or empty transcript paths, disabled or `explicit` capture, missing digest, or any thrown error. `shipCheck` suppresses a nudge when `shipApplies` is false or `record.ship?.nudgedAt` is already set, and records `nudgedAt` before returning the nudge.
- `hooks/uplift.ts` with `ULTRATHINK_UPLIFT=0` records the skip, clears the current session carrier, and returns. It returns for non-`UserPromptSubmit` event names, records and returns for subagents, handles `/ultrathink-` commands before planning including a `block` decision for non-`quick` verbs, runs `decideUplift` before `selectEngine`, spends an armed skip only on `skip-once`, clears the carrier at the start of an owned turn, emits stdout before attempting the carrier write, and treats carrier failures as logged errors only.
- `hooks/discovery-manifest.helpers.ts` rejects descriptors whose `schemaVersion` or `$schema` differ before other checks, enforces exact key sets and literal values, applies lexical path rules in `pathFindings`, checks realpath containment and regular-file status in `containmentFinding`, caps path references at `MAX_PATH_REFERENCES`, reads at most `limit + 1` bytes in `readResource` before UTF-8 and JSON parsing, and flags descriptor keys grafted onto loader files.

## Connections

These files depend on `src/claude/state.ts`, `src/claude/complete.ts`, and `src/host/envelope.ts` for session storage, child detection, and envelope parsing. Planning-related paths also use `src/claude/hook.ts`, `src/host/plan.ts`, `src/uplift/*`, `src/host/engine.ts`, and `src/host/detect.ts`. Answers use `src/hitl/answers.ts`, `src/hitl/format.ts`, and `src/claude/origin-seal.ts`. Discovery helpers use only `node:fs`, `node:path`, `isPlainObject` from `src/decisions/client.ts`, and `HostId` from `src/host/types.ts` beyond the standard library.

## Review notes

Check that any new early return still preserves the exit-0, child-invocation, and subagent behaviour for that hook. Check that stdout writes remain awaited through `Bun.write` before exit, that `hooks/answers.ts` keeps its read-apply-write inside the single locked `updateSession` call, and that seal handling still distinguishes keyed-unverified, unkeyed-unverified, and verified records. Check that path, size, and key-set limits in `hooks/discovery-manifest.helpers.ts` stay aligned between `descriptorFindings`, `schemaFindings`, and `pathFindings`.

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
