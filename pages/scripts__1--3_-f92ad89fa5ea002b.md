<!-- openwiki:v1 {"module":"scripts (1/3)","sourcesHash":"46d1fa3c4d196ed73ee0536de191112a1a1ae79146e44711245ab8e4fda28062","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["scripts/build-task-matrix.ts","scripts/check-coverage.ts","scripts/check-deslop.ts","scripts/check-loop-contract.ts","scripts/check-standards.ts","scripts/check-state.ts","scripts/check-substrate-contract.ts","scripts/cursor-hooks.ts","scripts/cursor-plugin.ts","scripts/gen-conformance-corpus.ts","scripts/gen-guard-catalogue.ts","scripts/gen-loop-contract.ts","scripts/gen-program-closeout.ts","scripts/generate-state.ts","scripts/grep-gate.ts","scripts/hosted-swarm-experiment.ts"]} -->
# scripts (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides Bun-executed generators, drift and quality gates, Cursor hook installers, and a hosted experiment harness under `scripts/`.

## Interface

- `scripts/build-task-matrix.ts` exports `buildTaskMatrix(input)` returning Markdown; its CLI reads roadmap, state, and inventory files, creates the output directory, and writes the result. `scripts/generate-state.ts` exports `validateRecord`, `parseMergedPrs`, `collectInputs`, and `renderState`, and its CLI publishes through `publishSnapshot`.
- Pure predicates and parsers are exported for direct calls: `parseLcov`, `withoutDocKeys`, and `checkCoverage` in `scripts/check-coverage.ts`; `DESLOP_RULES`, `checkDeslop`, and `parseAddedLines` in `scripts/check-deslop.ts`; `REQUIRED_DOCS` and `checkStandards` in `scripts/check-standards.ts`; `checkStateText` and `checkStateRoot` in `scripts/check-state.ts`; `checkContract` and `main` in `scripts/check-substrate-contract.ts`; and `checkForForbiddenWrites` in `scripts/grep-gate.ts`.
- `scripts/cursor-hooks.ts` exports hook constants, `nodeCandidates`, `resolveNode`, `shellQuote`, `hookCommand`, `isOwned`, `upsertHook`, `removeHook`, `readHooksFile`, `writeHooksFile`, `acquireHookLock`, and `main`. `scripts/cursor-plugin.ts` reuses some of these and exports its own `renderGsdCommand`, `isPlanOwned`, `upsertPlanHook`, `removePlanHook`, `externalSteps`, `installGsdCommands`, `removeGsdCommands`, `runExternal`, and `main`.
- `scripts/gen-conformance-corpus.ts`, `scripts/gen-guard-catalogue.ts`, `scripts/gen-loop-contract.ts`, and `scripts/gen-program-closeout.ts` export nothing; running each builds one or more artefacts and writes them under `contracts/loop-contract/`. `scripts/check-loop-contract.ts` also exports nothing and compares regenerated artefacts with committed files. `scripts/hosted-swarm-experiment.ts` exports constants including `SWARM_VARIANT`, plus `softSteeringBlock`, `buildTaskEnvelope`, `estimateTokens`, `parseHostedFindings`, `readBaselineShadow`, `scoreHosted`, `runExperiment`, `renderArtifact`, `makeHttpClient`, `waitForHealth`, and `parseArgs`.

## Contracts

- `buildTaskMatrix` throws on duplicate or incomplete phases, undefined dependencies, dependency cycles, malformed deferred tables, duplicate deferred phases, and unrecognised deferred states; its CLI returns 2 for flag errors and 1 for read or build failures. `checkCoverage` fails floored files absent from lcov and files below floor, treating zero found lines as 100%; `withoutDocKeys` throws on non-numeric non-`_`-prefixed floor values, while `parseLcov` skips malformed `DA` rows.
- `checkDeslop` emits one violation per matched line and rule, skipping exact allowlisted paths and prefixes. `checkStandards` returns only the first missing or empty document or missing section. `checkStateText` returns `ok: false` when committed bytes differ or are `null`. `checkContract` collects every list, field, and pinned-fact difference rather than stopping at the first.
- `scripts/cursor-hooks.ts` and `scripts/cursor-plugin.ts` return 2 for usage errors and 1 for operational failures; malformed `hooks.json` shapes produce a reason and no `next` value. Their write paths re-read current bytes and retry at most three times. `scripts/hosted-swarm-experiment.ts` encodes statuses `ran`, `blocked-on-server-unavailable`, `failed-budget-tokens`, `failed-budget-wall`, and `failed-call`; malformed hosted or baseline JSON yields empty findings with `parseComplete: false` or an empty baseline.

## Connections

- Generators and the drift check depend on builders in `src/workflow/conformance-corpus.ts`, `src/workflow/guard-catalogue.ts`, `src/workflow/loop-contract.ts`, and `src/workflow/program-closeout.ts`. `scripts/check-state.ts` depends on `scripts/generate-state.ts`, which depends on `src/workflow/snapshot-bus.ts`.
- `scripts/cursor-hooks.ts` depends on `src/claude/atomic.ts` and `src/shared.ts`; `scripts/cursor-plugin.ts` depends on that file, `src/cursor/pstack.ts`, and `src/shared.ts`. `scripts/check-substrate-contract.ts` reads pinned data from `src/substrate/fixtures/substrate-schema.ts` and files from a sibling checkout. `scripts/hosted-swarm-experiment.ts` depends on `src/redact.ts`, `src/ship/findings.ts`, and `src/ship/panel/shadow.ts`.
- CLI code uses Node filesystem, path, process, crypto, and child-process APIs, Bun file and process APIs, `git`, and in the hosted harness, `fetch` and a spawned server binary.

## Review notes

- Check that exported predicates remain free of filesystem and process access, and that IO, exit codes, and error wrapping stay in CLI or `main` code. Check flag parsing against each usage string, including missing values, unknown flags, and paired-argument stepping.
- For coverage, deslop, standards, and grep gates, test absent inputs, empty inputs, malformed rows or headings, allowlist boundaries, and first-failure versus collected-failure behaviour. For the matrix, test open and closed word mixtures, multi-ID lines, group levels, and every bucket transition.
- For Cursor changes, test foreign hook entries, duplicate owned entries, changed-on-disk `hooks.json`, lock contention and stale locks, symlinked or non-regular command files, and restore paths after failed commits. For the hosted harness, test token and wall caps before and after polling, every poll outcome, and redaction of the exact bytes written.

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
