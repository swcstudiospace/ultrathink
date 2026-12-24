<!-- openwiki:v1 {"module":"src/doctor","sourcesHash":"6048dcc012eb2dac7761c018955bc8975ce472b2fae8a9a7047d3b1f8854cd4c","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/doctor/cli.ts","src/doctor/config-check.ts","src/doctor/env-check.ts","src/doctor/inference-check.ts","src/doctor/pstack-check.ts","src/doctor/report.ts","src/doctor/stack-check.ts","src/doctor/state-check.ts","src/doctor/teach-check.ts","src/doctor/types.ts"]} -->
# src/doctor

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the `ultrathink doctor` command, which collects diagnostic findings about configuration, runtime, credentials, inference, filesystem state, and service connections into a text or JSON report.

## Interface

- `src/doctor/cli.ts` exports `runDoctorCommand(args, overrides)` and `runClaude(bin, args, env)`. `runDoctorCommand` is the command entry point; it invokes all section checks and returns `{ output, exitCode }` without a trailing newline on `output`.
- `src/doctor/types.ts` exports `DOCTOR_SECTIONS`, `DoctorLevel`, `DoctorSection`, `Finding`, `DoctorReport`, `PYTHON_COMMANDS`, `PythonCommand`, and `DoctorDeps`. `DoctorDeps` is the injected seam (`env`, `cwd`, `now`, `which`, `bunVersion`, `runVersion`, optional `claudeVersion`/`claudeAuth`) passed to every check.
- Section checks, each returning `Finding[]` (or a promise of it): `checkConfig` in `src/doctor/config-check.ts`, `checkRuntime` and `checkCredentials` in `src/doctor/env-check.ts`, `checkRegisteredEnv` and `checkStackConnections` in `src/doctor/stack-check.ts`, `checkInference` in `src/doctor/inference-check.ts`, `checkState` and `formatAge` in `src/doctor/state-check.ts`, `checkTeach` in `src/doctor/teach-check.ts`, and `checkPstack` in `src/doctor/pstack-check.ts`. `checkConfig` also exports `suggestName`.
- `src/doctor/report.ts` exports `buildReport`, `formatReport`, and `reportJson`, called only by `runDoctorCommand` in the sources shown.

## Contracts

- `runDoctorCommand` never rejects. Any argument other than `--json` returns the usage string with exit code 2; exit code is 0 when no finding has level `error`, otherwise 1.
- Each synchronous check is wrapped by `guarded` and the asynchronous stack check by `guardedAsync` in `src/doctor/cli.ts`: a throw or rejection becomes one `<​section>.internal` error finding instead of aborting other sections. Synchronous checks run before `checkStackConnections` is awaited.
- `buildReport` reorders findings by `DOCTOR_SECTIONS` (stable within a section), counts levels, and sets `ok` exactly when the error count is zero. Findings whose section is not in `DOCTOR_SECTIONS` would be dropped by that construction.
- Output passes through `redactSecrets` in `src/doctor/report.ts`: `formatReport` redacts every emitted line; `reportJson` redacts `id`, `title`, `detail`, and `fix`. In `src/doctor/config-check.ts`, parse-error messages have quoted tokens replaced and are truncated, and effective values are redacted before truncation. In `src/doctor/stack-check.ts`, a thrown probe error is discarded and replaced with the fixed title `stack check failed`.
- Probes are bounded in code: `runVersion` uses a 3 s timeout, `runClaude` an 8 s timeout and truncates stdout to 64 KiB, and `checkStackConnections` passes `live: false` with a 3 s per-probe timeout.
- Several checks branch on precedence rules implemented locally: config layers are merged in `claudeConfigPaths` order with project-layer restrictions compared via a second non-project merge; the pstack availability probe in `src/doctor/pstack-check.ts` checks the `ULTRATHINK_PSTACK=0` force-off first and then calls `resolveSubagentFleet` with `enabled: true` regardless of the deciding file's `enabled` value.

## Connections

- Shared configuration and models: `../config.ts`, `../config/fields.ts`, `../config/pstack.ts`, `../route-defaults.ts`, `../host/types.ts`, `../host/detect.ts`, `../host/engine.ts`, and `../host/memory-chain.ts`.
- Credential and service resolution: `../decisions/gate.ts`, `../decisions/health.ts`, `../decisions/client.ts`, `../gateway/settings.ts`, `../gateway/types.ts`, `../hindsight/settings.ts`, `../ragflow/settings.ts`, `../mcp/client.ts`, `../mcp/providers.ts`, and `../mcp/store.ts`.
- State and teach data: `../claude/state.ts`, `../claude/complete.ts`, `../claude/output.ts`, `../grok/auth.ts`, `../teach/redact.ts`, `../teach/runlog.ts`, `../teach/store.ts`, `../teach/types.ts`, `../redact.ts`, and `../shared.ts`.
- Pstack and stack probing: `../cursor/pstack.ts`, `../pstack/subagents.ts`, `../pstack/outcome.ts`, `../env-registry.ts`, and `../stack/index.ts` with `../stack/types.ts`. `src/doctor/cli.ts` also uses `Bun.spawnSync` and `Bun.which` in its production dependencies.

## Review notes

- Check any new finding field for credential or file-content leakage before it reaches `src/doctor/report.ts`; redaction there covers the listed fields only, and `checkStackConnections` relies on discarding error text.
- Check that new sections are added to `DOCTOR_SECTIONS` in `src/doctor/types.ts` and wired through the guarded calls in `src/doctor/cli.ts`; otherwise findings are silently omitted from the report.
- Check precedence changes in `src/doctor/config-check.ts` and `src/doctor/pstack-check.ts` against both the user-layer and project-layer outcomes, and confirm the pstack availability probe still matches the fleet resolver inputs.
- Check timeout and ordering changes in `src/doctor/cli.ts`: new synchronous probes delay the start of the stack section's per-probe timers, and unguarded throws outside the wrappers would break the never-rejects contract.

<!-- openwiki:generated -->

## Used by

- `src/test.helpers.ts`
- `src/uplift/commands.ts`

## Files

- `src/doctor/cli.ts`
- `src/doctor/config-check.ts`
- `src/doctor/env-check.ts`
- `src/doctor/inference-check.ts`
- `src/doctor/pstack-check.ts`
- `src/doctor/report.ts`
- `src/doctor/stack-check.ts`
- `src/doctor/state-check.ts`
- `src/doctor/teach-check.ts`
- `src/doctor/types.ts`
