<!-- openwiki:v1 {"module":"src/doctor","sourcesHash":"c7b740ff63e12e1cd860a737ace7e064433f70101a879b3d659182672f107f34","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["src/doctor/cli.ts","src/doctor/config-check.ts","src/doctor/env-check.ts","src/doctor/inference-check.ts","src/doctor/pstack-check.ts","src/doctor/report.ts","src/doctor/stack-check.ts","src/doctor/state-check.ts","src/doctor/teach-check.ts","src/doctor/types.ts"]} -->
# src/doctor

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the `ultrathink doctor` diagnostic, aggregating per-section findings into a text or JSON report.

## Interface

- `src/doctor/types.ts` exports `DOCTOR_SECTIONS`, `DoctorLevel`, `DoctorSection`, `Finding`, `DoctorReport`, `PYTHON_COMMANDS`, `PythonCommand`, and `DoctorDeps`, the injected seam carrying `env`, `cwd`, `now`, `which`, `bunVersion`, `runVersion`, and optional `claudeVersion`/`claudeAuth`.
- `src/doctor/cli.ts` exports `runDoctorCommand(args, overrides)` and `runClaude(bin, args, env)`. `runDoctorCommand` synchronously runs `checkRuntime`, `checkConfig`, `checkCredentials`, `checkRegisteredEnv`, `checkInference`, `checkState`, `checkTeach`, and `checkPstack`, then awaits `checkStackConnections`.
- `src/doctor/config-check.ts` exports `checkConfig` and `suggestName`; `src/doctor/env-check.ts` exports `checkRuntime` and `checkCredentials`; `src/doctor/inference-check.ts` exports `checkInference`; `src/doctor/pstack-check.ts` exports `checkPstack`; `src/doctor/stack-check.ts` exports `checkRegisteredEnv` and `checkStackConnections`; `src/doctor/state-check.ts` exports `checkState` and `formatAge`; `src/doctor/teach-check.ts` exports `checkTeach`.
- `src/doctor/report.ts` exports `buildReport`, `formatReport`, and `reportJson`, called only from `src/doctor/cli.ts` in the shown code. `formatAge` is also imported by `src/doctor/inference-check.ts` and `src/doctor/teach-check.ts`.

## Contracts

- Any argument other than `--json` makes `runDoctorCommand` return the usage string with exit code 2; otherwise the exit code is 0 when the report has no `error` finding and 1 when it has one.
- A synchronous or asynchronous check that throws or rejects is replaced by one `error` finding with id `<​section>.internal` and the caught message, and the remaining sections still run.
- `buildReport` in `src/doctor/report.ts` reorders findings by `DOCTOR_SECTIONS`, preserves order within a section, counts each level, and sets `ok` exactly when the error count is zero. `formatReport` groups by section with level markers; `reportJson` emits keys `ok`, `summary`, `findings`. Both pass finding strings through `redactSecrets`; `detail` and `fix` are omitted from JSON when absent.
- `checkConfig` walks `claudeConfigPaths` layers in order, accumulating `mergeConfig` results: a missing file is `info`, an unreadable file, invalid JSON, or non-object top level is `error` for that layer, and a layer with no other findings gets one `ok` finding. Unknown sections, keys, hosts, wrong types, obsolete keys, and values that differ from the merged result become `warn` findings; project-restricted values that match the user-layer merge become `info`.
- In `src/doctor/env-check.ts`, Bun below 1.2 and missing `git` are `error`; missing `gh`, Python, or `muse` findings vary between `warn`, `info`, and `ok` according to whether the related config or environment enables the feature. `checkCredentials` emits `warn` for an unparsable credential store and for mode bits `0o044` being set.
- In `src/doctor/stack-check.ts`, only stack statuses `unavailable` and `misconfigured` map to `warn` and `degraded` to `info`; any throw collapses to a single fixed `stack.report` warning without the caught text. In `src/doctor/pstack-check.ts`, missing plugin, skill, workbook, and hook problems are `warn` only when the bridge is enabled, otherwise `info`.

## Connections

- Configuration and host logic: `../config.ts`, `../config/fields.ts`, `../config/pstack.ts`, `../host/types.ts`, `../host/detect.ts`, `../host/engine.ts`, and `../host/memory-chain.ts`.
- Credential and service resolution: `../decisions/gate.ts`, `../decisions/health.ts`, `../decisions/client.ts`, `../gateway/settings.ts`, `../gateway/types.ts`, `../hindsight/settings.ts`, `../ragflow/settings.ts`, `../plane/settings.ts`, `../mcp/client.ts`, `../mcp/providers.ts`, and `../mcp/store.ts`.
- Probes and state: `../stack/index.ts`, `../stack/types.ts`, `../env-registry.ts`, `../claude/state.ts`, `../claude/complete.ts`, `../claude/output.ts`, `../grok/auth.ts`, `../cursor/pstack.ts`, `../pstack/subagents.ts`, `../pstack/outcome.ts`, `../teach/runlog.ts`, `../teach/store.ts`, `../teach/types.ts`, `../teach/redact.ts`, `../net/safe-url.ts`, `../redact.ts`, `../route-defaults.ts`, and `../shared.ts`.

## Review notes

- Check that new findings use a section present in `DOCTOR_SECTIONS` and a stable dotted `id`, since `buildReport` drops findings whose section is not listed.
- Check every new title, detail, and fix string for credential material: several checks build detail from file contents, URLs, or error messages before `src/doctor/report.ts` redaction applies.
- Check changes to `DoctorDeps` against all checks, since locations derive from `env` and `cwd` and time derives from `now`.
- Check timeout constants in `src/doctor/cli.ts` (3000 ms version, 8000 ms Claude probes, 64 KiB output cap) and the 3000 ms stack timeout in `src/doctor/stack-check.ts` when changing probe behaviour.
- Check severity changes in `src/doctor/pstack-check.ts` and `src/doctor/env-check.ts` against the enabled/disabled config branches that select between `warn`, `info`, and `ok`.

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
