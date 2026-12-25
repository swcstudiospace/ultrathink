<!-- openwiki:v1 {"module":"src/runtime-install","sourcesHash":"290e02d6ec25029a25a868a64a7b6ecbee084158deefc7fa13623f4019746bd8","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["src/runtime-install/cli.ts","src/runtime-install/codex.ts","src/runtime-install/connections.ts","src/runtime-install/convert.ts","src/runtime-install/edits.ts","src/runtime-install/engine.ts","src/runtime-install/manifest.ts","src/runtime-install/plan.ts","src/runtime-install/runtimes.ts","src/runtime-install/test.fixtures.ts","src/runtime-install/types.ts"]} -->
# src/runtime-install

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module installs, lists, and uninstalls Ultrathink skills and commands across multiple CLI-agent runtimes, converting sources to each runtime's layout and recording writes for reversal.

## Interface

`src/runtime-install/cli.ts` exports `CliDeps` and `runRuntimeInstallCli(argv, deps)`, which parses `install|uninstall|list`, `--runtime`, `--dry-run`, and `--global|--local`, returns `{exitCode, stdout, stderr}` without writing to the process, and delegates to the engine; its `main` wires `RUNTIMES`, `homedir()`, `process.cwd()`, and `process.env` when run as `import.meta.main`. `src/runtime-install/engine.ts` exports `EngineOptions`, `InstallOptions`, `RuntimeReport`, `RuntimeListing`, and `installRuntime`, `uninstallRuntime`, and `listRuntimes`, each returning `{kind:"done", items}` or `{kind:"unknown-runtime", message}`. `src/runtime-install/plan.ts` exports `planInstall`, `isManagedName`, and constants `MANAGED_PREFIX`, `BACKUP_DIR`, `SKILL_SOURCE_DIR`, `COMMAND_SOURCE_DIR`, and `SKILL_FILE`. `src/runtime-install/convert.ts` exports `convertArtifact` and `isManaged`. `src/runtime-install/edits.ts` exports `applyEdit`, `revertEdit`, `isEmptyConfig`, and the `KeyedEdit`/`EditRecord`/`JsonValue` types. `src/runtime-install/manifest.ts` exports `parseManifest`, `serializeManifest`, `isSafeRelative`, `isManagedPath`, `isBackupPath`, and `MANIFEST_FILE`. `src/runtime-install/runtimes.ts` exports `RUNTIMES` (15 descriptors) and `findRuntime`; `src/runtime-install/types.ts` defines `RuntimeDescriptor`. `src/runtime-install/codex.ts` exports `codexHookCommand`, `codexHookEdits`, and `CODEX_HOOK_TIMEOUT_SECONDS`. `src/runtime-install/connections.ts` exports `CONNECTION_RUNTIME_IDS` (18 ids), `REQUIRED_CONNECTION_COUNT`, `listConnections`, and `requestConnection`. `src/runtime-install/test.fixtures.ts` exports `runtime`, `SKILLS`, `REGISTRY`, `PLAN_SOURCE`, `put`, and `scratchTree` for tests.

## Contracts

`src/runtime-install/cli.ts` returns exit `2` for missing/unknown commands, unknown arguments, duplicate or valueless `--runtime`, conflicting `--global`/`--local`, missing `--runtime` on install/uninstall, and unknown runtimes; `1` when any report status is `failed` or the engine throws; `0` otherwise, including `--help`/`-h`. `src/runtime-install/plan.ts` rejects non-`ultrathink-*` source names, duplicate destination paths, invalid config-root defaults, scope mismatches (global-only vs `--local`, workspace-only vs global), and layout directories that are absolute, empty, or escape the config root. `src/runtime-install/manifest.ts` rejects non-JSON, non-schema-1, malformed headers, file paths without a managed segment, non-64-hex hashes, backup paths outside `BACKUP_DIR`, and malformed edit records. `src/runtime-install/edits.ts` throws on non-object JSON, comments in JSON, non-round-trippable numbers, `__proto__` keys, non-array append targets, invalid block ids, and hooks without a positive finite timeout; `revertEdit` returns `undefined` when the recorded value no longer matches. `src/runtime-install/engine.ts` refuses symbolic links at managed paths, non-regular/non-UTF-8/over-16-MiB files, and files that change between inspection and write; it backs up displaced content that is not hash- or marker-matched to the manifest, reports `unchanged` when the serialized manifest is byte-identical, supports `dryRun` without writing, and under `--runtime all` reports `skipped` instead of `failed` for unplannable or undetected runtimes. `src/runtime-install/convert.ts` inserts an `ultrathink-managed` marker after Markdown frontmatter or as a `#` line for TOML, extracts only single-line `description` scalars, and leaves body placeholders untouched. `src/runtime-install/connections.ts` marks `gemini` as `retired`, non-registry ids as `excluded`, and registry ids as `connected` only when the supplied count is at least 1.

## Connections

All files depend only on Node built-ins (`node:fs`, `node:path`, `node:crypto`, `node:os`) plus internal modules: `src/runtime-install/engine.ts` imports `installPlugin` from `adapters/install.ts` and `errorMessage`/`isDirectory` from `src/shared.ts`; `src/runtime-install/edits.ts` and `src/runtime-install/manifest.ts` import `isRecord` from `src/shared.ts`. Internally, `src/runtime-install/cli.ts` calls the engine; the engine calls `plan.ts`, `convert.ts`, `edits.ts`, `manifest.ts`, and `codex.ts`; `plan.ts` and `manifest.ts` share path constants and the `KeyedEdit` type.

## Review notes

Check CLI exit-code mapping and formatting against new report statuses; verify `plan.ts` config-root resolution order (env, installed, existing, first default) and collision detection when layouts change; confirm `convert.ts` TOML escaping and marker placement for frontmatter edge cases; exercise `edits.ts` apply/revert symmetry for `json`, `json-append`, `block`, and `hook` kinds, especially `existing`/`added` bookkeeping; confirm `manifest.ts` canonical serialization stays byte-stable so `unchanged` detection holds; audit `engine.ts` backup, `spent`, and `pruneDirs` paths so uninstall restores originals and never follows links; and reconcile the 18-id registry in `connections.ts` with the 15 descriptors in `runtimes.ts` when runtimes are added or removed.

<!-- openwiki:generated -->

## Used by

- `scripts/onboard.ts`

## Files

- `src/runtime-install/cli.ts`
- `src/runtime-install/codex.ts`
- `src/runtime-install/connections.ts`
- `src/runtime-install/convert.ts`
- `src/runtime-install/edits.ts`
- `src/runtime-install/engine.ts`
- `src/runtime-install/manifest.ts`
- `src/runtime-install/plan.ts`
- `src/runtime-install/runtimes.ts`
- `src/runtime-install/test.fixtures.ts`
- `src/runtime-install/types.ts`
