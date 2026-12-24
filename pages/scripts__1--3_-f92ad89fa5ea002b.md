<!-- openwiki:v1 {"module":"scripts (1/3)","sourcesHash":"544a772f171d385d232c30b1d1f8ff052f075716406aa8e8194162ece8837af4","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["scripts/build-task-matrix.ts","scripts/check-coverage.ts","scripts/check-deslop.ts","scripts/check-loop-contract.ts","scripts/check-standards.ts","scripts/check-state.ts","scripts/check-substrate-contract.ts","scripts/cursor-hooks.ts","scripts/cursor-plugin.ts","scripts/gen-conformance-corpus.ts","scripts/gen-guard-catalogue.ts","scripts/gen-loop-contract.ts","scripts/gen-program-closeout.ts","scripts/generate-state.ts","scripts/grep-gate.ts","scripts/hosted-swarm-experiment.ts"]} -->
# scripts (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase contains Bun scripts that generate planning and contract artefacts and run CI-style checks over coverage, prose, standards, state, and installed Cursor hooks.

## Interface

- `scripts/build-task-matrix.ts` exports `buildTaskMatrix(input)`, which takes roadmap, state, and inventory text and returns Markdown; its CLI reads three files, creates the output directory, writes the result, exits `0` on success, `1` on read/build/write failure, and `2` on bad flags.
- `scripts/check-coverage.ts` exports `parseLcov`, `withoutDocKeys`, and `checkCoverage`, plus `Floors`, `FileLineHits`, and `CoverageResult` types; its CLI loads floors JSON, spawns `bun test --coverage`, and reads lcov output.
- `scripts/check-deslop.ts` exports `checkDeslop`, `parseAddedLines`, `DESLOP_RULES`, `TEXT_EXTENSIONS`, `ALLOWLISTED_PATHS`, and `ALLOWLISTED_PREFIXES`; its CLI derives changed files from `git diff -U0` and checks only parsed added lines.
- `scripts/check-standards.ts` exports `checkStandards` and `REQUIRED_DOCS`; `scripts/check-state.ts` exports `checkStateText` and `checkStateRoot`; `scripts/grep-gate.ts` exports `checkForForbiddenWrites`. Each also has a CLI guarded by `import.meta.main`.
- `scripts/check-loop-contract.ts` exports nothing; it runs at top level, rebuilds five artefacts in memory, compares each with files under `contracts/loop-contract/`, prints diffs, and exits `1` on any mismatch.
- `scripts/check-substrate-contract.ts` exports `checkContract(siblingRoot)` and `main(argv, io)`; `scripts/generate-state.ts` exports `validateRecord`, `parseMergedPrs`, `collectInputs`, and `renderState`.
- `scripts/cursor-hooks.ts` exports `nodeCandidates`, `resolveNode`, `shellQuote`, `hookCommand`, `isOwned`, `upsertHook`, `removeHook`, `readHooksFile`, `writeHooksFile`, `acquireHookLock`, and `main`, plus hook constants. `scripts/cursor-plugin.ts` exports `renderGsdCommand`, `isPlanOwned`, `upsertPlanHook`, `removePlanHook`, `externalSteps`, `installGsdCommands`, `removeGsdCommands`, `runExternal`, and `main`.
- `scripts/gen-conformance-corpus.ts`, `scripts/gen-guard-catalogue.ts`, `scripts/gen-loop-contract.ts`, and `scripts/gen-program-closeout.ts` export nothing and write one artefact each on execution.
- `scripts/hosted-swarm-experiment.ts` exports `buildTaskEnvelope`, `softSteeringBlock`, `estimateTokens`, `parseHostedFindings`, `readBaselineShadow`, `scoreHosted`, `runExperiment`, `renderArtifact`, `makeHttpClient`, `waitForHealth`, and `parseArgs`, plus cap and variant constants.

## Contracts

- `buildTaskMatrix` throws on duplicate phases, missing `Status:` or `**Depends on:**` lines, unknown dependencies, dependency cycles, malformed deferred tables, unrecognised deferred states, and an empty phase list.
- `parseLcov` skips malformed `DA:` rows and records without a current `SF:` file; `checkCoverage` treats a floored file with zero found lines as `100` and fails missing or below-floor files. `withoutDocKeys` drops keys starting with `_` and throws when another value is not a finite number.
- `checkDeslop` emits one violation per matched line and rule, skipping exact allowlisted paths and allowlisted prefixes. `checkStandards` returns failure on the first missing, empty, or incorrectly headed required document.
- `checkStateText` reports fresh only on byte equality; a missing committed file is not fresh. `validateRecord` in `scripts/generate-state.ts` throws on missing milestone fields, non-array phases, or phase entries without non-empty `phase` and `state`.
- `scripts/cursor-hooks.ts` and `scripts/cursor-plugin.ts` return a reason instead of a new value when `hooks.json` is not an object, `hooks` is not an object, or `hooks.beforeSubmitPrompt` is not an array. `writeHooksFile` returns `false` when current bytes differ from the bytes supplied as expected.
- `scripts/hosted-swarm-experiment.ts` records statuses `ran`, `blocked-on-server-unavailable`, `failed-budget-tokens`, `failed-budget-wall`, and `failed-call`; token estimates use `Math.ceil(text.length / 4)`.

## Connections

- These scripts depend on `node:fs`, `node:path`, `node:child_process`, `node:crypto`, `node:os`, and `node:url`, and on Bun globals `Bun.file`, `Bun.spawnSync`, `Bun.write`, and `Bun.argv` where shown.
- `scripts/check-state.ts` imports `collectInputs` and `renderState` from `scripts/generate-state.ts`, which imports `publishSnapshot` from `src/workflow/snapshot-bus.ts`.
- `scripts/check-loop-contract.ts` and the `scripts/gen-*.ts` files import builders from `src/workflow/conformance-corpus.ts`, `src/workflow/guard-catalogue.ts`, `src/workflow/loop-contract.ts`, and `src/workflow/program-closeout.ts`.
- `scripts/check-substrate-contract.ts` imports pinned lists and field specs from `src/substrate/fixtures/substrate-schema.ts` and reads a sibling directory resolved as `../agent-substrate` by default.
- `scripts/cursor-plugin.ts` imports hook helpers and constants from `scripts/cursor-hooks.ts`, stage helpers from `src/cursor/pstack.ts`, and `isRecord` from `src/shared.ts`; `scripts/cursor-hooks.ts` imports `errorCode` and `withLockMutation` from `src/claude/atomic.ts`.
- `scripts/hosted-swarm-experiment.ts` imports redaction helpers from `src/redact.ts` and finding and shadow-scoring helpers from `src/ship/findings.ts` and `src/ship/panel/shadow.ts`.

## Review notes

- Check that pure exported predicates remain callable with in-memory text or records, separate from CLI file, git, process, and network access.
- Check changes to regexes, word lists, floor handling, allowlists, prefixes, required headings, and table headers, since these directly change what passes or fails.
- Check Cursor changes around marker ownership, duplicate collapse, foreign-entry preservation, symlink handling, lock payload comparison, compare-before-write behaviour, and restore paths after failed commits.
- Check generator changes against both the artefact writer and the corresponding drift check, so output format, tab-indented JSON serialization, trailing newline, and digest fields stay in step.
- Check exit-code changes: several CLIs distinguish usage errors (`2`), check failures (`1`), and success (`0`), while `scripts/hosted-swarm-experiment.ts` also returns `3` when its rendered artefact is flagged as leaking.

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
