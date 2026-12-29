<!-- openwiki:v1 {"module":"scripts (1/3)","sourcesHash":"a4e52eefbf8d75dcbcb50dc4402c2743a4898b12b26c0d9854de9d8a9e7d9223","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["scripts/build-task-matrix.ts","scripts/check-coverage.ts","scripts/check-deslop.ts","scripts/check-loop-contract.ts","scripts/check-standards.ts","scripts/check-state.ts","scripts/check-substrate-contract.ts","scripts/cursor-hooks.ts","scripts/cursor-plugin.ts","scripts/gen-conformance-corpus.ts","scripts/gen-guard-catalogue.ts","scripts/gen-loop-contract.ts","scripts/gen-program-closeout.ts","scripts/generate-state.ts","scripts/grep-gate.ts","scripts/hosted-swarm-experiment.ts"]} -->
# scripts (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase is the `scripts/` collection of build, generation, checking, installer, and experiment command-line tools, most structured as pure exported predicates driven by a thin CLI entry point.

## Interface

- `scripts/build-task-matrix.ts`: exports `buildTaskMatrix(input)`; its `import.meta.main` CLI reads roadmap, state, and inventory files, then writes Markdown.
- `scripts/check-coverage.ts`: exports `Floors`, `FileLineHits`, `CoverageResult`, `parseLcov(lcovText)`, `withoutDocKeys(raw)`, and `checkCoverage(perFile, floors)`; its CLI spawns `bun test --coverage`.
- `scripts/check-deslop.ts`: exports `DeslopFile`, `DeslopRule`, `DESLOP_RULES`, `TEXT_EXTENSIONS`, `ALLOWLISTED_PATHS`, `ALLOWLISTED_PREFIXES`, `DeslopResult`, `checkDeslop(files)`, and `parseAddedLines(diffText)`; its CLI checks added lines from `git diff`.
- `scripts/check-loop-contract.ts`: exports nothing; top-level code rebuilds five artefacts and compares them with files under `contracts/loop-contract/`.
- `scripts/check-standards.ts`: exports `StandardsFile`, `RequiredDoc`, `REQUIRED_DOCS`, `StandardsCheckResult`, and `checkStandards(files)`; its CLI reads the listed documents.
- `scripts/check-state.ts`: exports `StateCheckResult`, `checkStateText(committed, generated)`, and `checkStateRoot(root, generatedAt?)`; its CLI regenerates and compares `.planning/STATE.md`.
- `scripts/check-substrate-contract.ts`: exports `DriftIo`, `checkContract(siblingRoot)`, and `main(argv, io)`; its CLI supplies console I/O and the repository root.
- `scripts/cursor-hooks.ts`: exports `HOOK_FILE`, `HOOK_LOCK_FILE`, `HOOK_LOCK_WAIT_MS`, `HOOK_LOCK_EMPTY_GRACE_MS`, `EVENT`, `nodeCandidates(env)`, `resolveNode(candidates)`, `shellQuote(value)`, `hookCommand(node, script)`, `isOwned(entry, staged?)`, `upsertHook(current, wanted, staged)`, `removeHook(current, staged)`, `readHooksFile(file)`, `writeHooksFile(file, value, expectedRaw?)`, `acquireHookLock(cursorDir, waitMs?)`, `MainDeps`, `HookChange`, and `main(argv, deps)`.
- `scripts/cursor-plugin.ts`: exports `PLAN_HOOK_FILE`, `PLAN_ROOT_FILE`, `PLAN_MARKER`, `GSD_MARKER`, `GSD_COMMAND_DIR`, `renderGsdCommand(name)`, `USAGE`, `isPlanOwned(entry)`, `upsertPlanHook(current, wanted)`, `removePlanHook(current)`, `externalSteps(env, target)`, `installGsdCommands(cursorDir, log)`, `removeGsdCommands(cursorDir, log)`, `runExternal(steps, log, run)`, `MainDeps`, `ExternalStep`, `HookAction`, and `main(argv, deps)`; it reuses exports from `scripts/cursor-hooks.ts`.
- `scripts/gen-conformance-corpus.ts`, `scripts/gen-guard-catalogue.ts`, `scripts/gen-loop-contract.ts`, and `scripts/gen-program-closeout.ts`: export nothing; each calls a builder from `src/workflow/` and writes one or two files under `contracts/loop-contract/`.
- `scripts/generate-state.ts`: exports `FsmRecord`, `MergedPr`, `StateInputs`, `validateRecord(record)`, `parseMergedPrs(logOutput)`, `collectInputs(root, options)`, and `renderState(inputs)`; its CLI publishes through `publishSnapshot`.
- `scripts/grep-gate.ts`: exports `GateFile`, `ForbiddenWritesResult`, and `checkForForbiddenWrites(files)`; its CLI obtains candidate files with `git grep`.
- `scripts/hosted-swarm-experiment.ts`: exports `TOKEN_CAP`, `WALL_CAP_MS`, `BOOT_CAP_MS`, `DIFF_MAX_BYTES`, `SWARM_VARIANT`, `softSteeringBlock()`, `buildTaskEnvelope(input)`, `estimateTokens(text)`, `parseHostedFindings(payload)`, `readBaselineShadow(text)`, `scoreHosted(hosted, baseline, lens?)`, `runExperiment(client, input, options)`, `renderArtifact(artifact, exactSecrets)`, `makeHttpClient(init)`, `waitForHealth(client, bootCapMs, now, sleep)`, `parseArgs(argv)`, and related types including `ServerClient`, `RunOptions`, and `HostedExperimentArtifact`.

## Contracts

- `buildTaskMatrix` throws on duplicate or malformed phases, missing `Status:` or `**Depends on:**` lines, undefined or cyclic dependencies, malformed deferred tables, duplicate deferred phases, and unrecognised deferred states; an empty phase list throws. Its CLI returns `2` for flag errors and `1` for read or build failures.
- `parseLcov` skips `DA:` records before an `SF:` record and skips malformed hit counts; `checkCoverage` fails floored files with no entry and files below floor, treating `found === 0` as `100`. `withoutDocKeys` drops keys starting with `_` and throws when another value is not a finite number.
- `checkDeslop` emits one violation per matching line and rule, skipping exact allowlisted paths and allowlisted prefixes, and resets each rule pattern's `lastIndex` before testing.
- `checkStandards` returns failure on the first missing or empty required document or the first numbered heading whose title does not contain the required keyword; unlisted files are ignored.
- `checkStateText` returns `ok: true` only for exact string equality, with `committed === null` treated as not equal; `scripts/check-loop-contract.ts` likewise uses byte equality per artefact and exits `1` after printing diffs when any differs.
- `checkContract` in `scripts/check-substrate-contract.ts` returns problem strings for unreadable cited ranges, list differences, field or requiredness differences, and missing pinned evidence text; `main` returns `0` when the sibling directory is absent, `1` on differences, and `2` on unrecognised arguments.
- `scripts/cursor-hooks.ts` and `scripts/cursor-plugin.ts`: `prepare`-style shaping returns a `reason` instead of a new value when the top level, `hooks`, or the event entry has an unexpected shape; upserts collapse owned duplicates at the first owned slot and leave other entries in place; removes delete only owned entries. `writeHooksFile` returns `false` without writing when current bytes differ from `expectedRaw`, and commit loops retry at most three times before returning failure.
- `validateRecord` in `scripts/generate-state.ts` throws on a non-object record, empty required string fields, a non-array `phases`, or phase entries without non-empty `phase` and `state`; `renderState` renders disk-only phases with state `unknown`.
- `checkForForbiddenWrites` returns the first file outside `src/workflow/guarded-write.ts` matching any write pattern, with that file's path and the matched pattern source in the reason.
- `runExperiment` returns status `failed-budget-tokens` before any server call when the envelope estimate exceeds the cap, `blocked-on-server-unavailable` when health fails, `failed-call` for open, submit, or non-payload results, `failed-budget-wall` on poll expiry, and `failed-budget-tokens` again when reserved plus settled estimates exceed the cap; otherwise it returns `ran`.

## Connections

- Node and Bun APIs: `node:fs`, `node:fs/promises`, `node:path`, `node:crypto`, `node:os`, `node:child_process`, `node:url`, plus `Bun.file`, `Bun.write`, `Bun.spawnSync`, `Bun.which`, and `Bun.argv`.
- Internal modules: `src/workflow/conformance-corpus.ts`, `src/workflow/guard-catalogue.ts`, `src/workflow/loop-contract.ts`, `src/workflow/program-closeout.ts`, `src/workflow/snapshot-bus.ts`, `src/substrate/fixtures/substrate-schema.ts`, `src/claude/atomic.ts`, `src/shared.ts`, `src/cursor/pstack.ts`, `src/redact.ts`, `src/ship/findings.ts`, and `src/ship/panel/shadow.ts`; `scripts/check-state.ts` also imports `collectInputs` and `renderState` from `scripts/generate-state.ts`.
- External processes and data: `git diff`, `git grep`, `git log --merges`, `git hash-object`, `bun test --coverage`, a spawned `gsd-server` process reached over `fetch`, and files under `.planning/`, `contracts/loop-contract/`, `docs/standards/`, `coverage/`, `hosts/cursor/`, and the Cursor settings directory.

## Review notes

- Check that exit codes stay distinct where coded: usage errors `2`, check failures `1`, success `0`, and the substrate checker's absent-sibling path `0`.
- Check regex and word-list changes in `scripts/build-task-matrix.ts`, `scripts/check-deslop.ts`, and `scripts/grep-gate.ts` against both matching and non-matching inputs, since classification is pattern-driven.
- Check ownership predicates and duplicate handling in both Cursor installers together, including entries identified by marker, by command text, and by neither.
- Check lock, compare-and-swap, restore, and retry paths in `scripts/cursor-hooks.ts` and `scripts/cursor-plugin.ts` for behaviour when files change or disappear mid-operation.
- Check path normalisation (`normalizeSfPath`, git path unquoting, sibling and root resolution) and the redaction and secret-shape handling in `scripts/hosted-swarm-experiment.ts` before any output-writing change.

<!-- openwiki:generated -->

## Used by

- `src/uplift/commands.ts`

## Files

- `scripts/build-task-matrix.ts`
- `scripts/check-coverage.ts`
- `scripts/check-deslop.ts`
- `scripts/check-loop-contract.ts`
- `scripts/check-standards.ts`
- `scripts/check-state.ts`
- `scripts/check-substrate-contract.ts`
- `scripts/cursor-hooks.ts`
- `scripts/cursor-plugin.ts`
- `scripts/gen-conformance-corpus.ts`
- `scripts/gen-guard-catalogue.ts`
- `scripts/gen-loop-contract.ts`
- `scripts/gen-program-closeout.ts`
- `scripts/generate-state.ts`
- `scripts/grep-gate.ts`
- `scripts/hosted-swarm-experiment.ts`
