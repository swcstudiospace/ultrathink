<!-- openwiki:v1 {"module":"src/runtime-install","sourcesHash":"164c49856800432ac03b1ed61a98a32553f088c76e6be592596051a5dda9c3eb","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/runtime-install/cli.ts","src/runtime-install/codex.ts","src/runtime-install/connections.ts","src/runtime-install/convert.ts","src/runtime-install/edits.ts","src/runtime-install/engine.ts","src/runtime-install/manifest.ts","src/runtime-install/plan.ts","src/runtime-install/runtimes.ts","src/runtime-install/test.fixtures.ts","src/runtime-install/types.ts"]} -->
# src/runtime-install

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module installs, uninstalls, and lists Ultrathink skills and commands in registered CLI-agent config roots, converting artifacts to each agent's layout and tracking writes for exact removal.

## Interface

`src/runtime-install/cli.ts` exports `CliDeps` and `runRuntimeInstallCli(argv, deps)`, returning `{exitCode, stdout, stderr}` without writing to process streams; its non-exported `main()` supplies `RUNTIMES`, the clone root, home, cwd, and environment when run as the entry point. `src/runtime-install/engine.ts` exports `EngineOptions`, `InstallOptions`, `RuntimeReport`, `RuntimeListing`, and `installRuntime`, `uninstallRuntime`, and `listRuntimes`, which `cli.ts` calls. `src/runtime-install/plan.ts` exports `planInstall`, `isManagedName`, path constants, and planning types; `engine.ts` calls it per descriptor. `src/runtime-install/convert.ts` exports `convertArtifact` and `isManaged`; `engine.ts` calls both. `src/runtime-install/edits.ts` exports `KeyedEdit`, `EditRecord`, `JsonValue`, `applyEdit`, `revertEdit`, and `isEmptyConfig`; `engine.ts`, `plan.ts`, `manifest.ts`, `types.ts`, and `codex.ts` use its types. `src/runtime-install/manifest.ts` exports `MANIFEST_FILE`, `Manifest` types, `serializeManifest`, `parseManifest`, `isSafeRelative`, `isManagedPath`, and `isBackupPath`; `engine.ts` uses them. `src/runtime-install/codex.ts` exports `CODEX_HOOK_TIMEOUT_SECONDS`, `codexHookCommand`, and `codexHookEdits`; `engine.ts` selects the latter for runtime `codex` unless edits are overridden. `src/runtime-install/runtimes.ts` exports the 15-entry `RUNTIMES` table and `findRuntime(id)`. `src/runtime-install/connections.ts` exports an independent 18-id registry: `CONNECTION_RUNTIME_IDS`, `REQUIRED_CONNECTION_COUNT`, `listConnections(loaded)`, and `requestConnection(runtime, loaded)`; no other shown file imports it. `src/runtime-install/types.ts` exports only `RuntimeDescriptor`. `src/runtime-install/test.fixtures.ts` exports `runtime`, `SKILLS`, `REGISTRY`, `PLAN_SOURCE`, `put`, and `scratchTree` for tests.

## Contracts

`cli.ts` accepts only `install|uninstall|list`, `--runtime <​id|all>`, `--dry-run`, and exclusive `--global|--local` (default `global`); invalid input yields exit 2 with usage on stderr, any `failed` report yields exit 1, and thrown errors yield exit 1. `list` does not require `--runtime` and defaults it to `all`. Unknown runtime ids in `engine.ts` return a `unknown-runtime` outcome listing known ids; under `all`, unplannable or undetected runtimes are `skipped`, while explicitly requested ones are `failed`. `plan.ts` rejects invalid source names, duplicate destination paths, unsupported config-root entries, scope mismatches, and layout directories escaping the config root; every destination carries an `ultrathink-` segment. `engine.ts` refuses symlinks, non-regular files, invalid UTF-8, and files over 16 MiB at inspected paths, backs up displaced non-owned content under `ultrathink-backups/`, and verifies expected content before apply and revert. `manifest.ts` rejects non-JSON, non-schema-1, unsafe, non-managed, or malformed manifest entries before use. `edits.ts` rejects empty or `__proto__` JSON key paths, non-plain-JSON objects, and numbers JSON cannot round-trip exactly; `revertEdit` returns `undefined` when the recorded edit is absent or changed. `convert.ts` inserts an `ultrathink-managed` marker, escapes marker values, and never rewrites body placeholders. `connections.ts` marks registry ids connected only with at least one loaded entry, `gemini` as `retired`, and other ids as `excluded`.

## Connections

Shown files depend on Node `node:os`, `node:path`, `node:fs`, `node:fs/promises`, and `node:crypto`. `engine.ts` additionally imports `installPlugin` from `../../adapters/install.ts` and `errorMessage` and `isDirectory` from `../shared.ts`; `edits.ts` and `manifest.ts` import `isRecord` from `../shared.ts`. Their implementations were not shown. Internally, `cli.ts` depends on `engine.ts`, `plan.ts` types, and `runtimes.ts`; `engine.ts` coordinates `plan.ts`, `convert.ts`, `edits.ts`, `manifest.ts`, and `codex.ts`.

## Review notes

Check that any new runtime field is threaded through `types.ts`, `runtimes.ts`, `plan.ts` layout and root resolution, and `engine.ts` reporting. Check that new artifact forms keep marker placement, frontmatter handling, and TOML escaping in `convert.ts` consistent with `isManaged`. Check that manifest schema changes update both `serializeManifest` and `parseManifest` validation and generation handling. Check that edit kinds update `applyEdit`, `revertEdit`, manifest serialization and parsing, and `engine.ts` edit matching together. Check that CLI changes preserve exit codes 0, 1, and 2 and the `all` detection and dry-run paths.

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
