<!-- openwiki:v1 {"module":"src/runtime-install","sourcesHash":"a48a37059fe236557304694eddf5e4f0dcdaef45bd1d4646dbc94b6d750ea945","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/runtime-install/cli.ts","src/runtime-install/codex.ts","src/runtime-install/connections.ts","src/runtime-install/convert.ts","src/runtime-install/edits.ts","src/runtime-install/engine.ts","src/runtime-install/manifest.ts","src/runtime-install/plan.ts","src/runtime-install/runtimes.ts","src/runtime-install/test.fixtures.ts","src/runtime-install/types.ts"]} -->
# src/runtime-install

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module installs, uninstalls, and lists Ultrathink skills and commands in registered CLI agents, converting each artifact to the agent's layout and recording every write for reversal.

## Interface

- `src/runtime-install/cli.ts` exports `CliDeps` and `runRuntimeInstallCli(argv, deps)`, which returns `{exitCode, stdout, stderr}` without writing to the process; its `main` guard wires `RUNTIMES`, `homedir()`, `process.cwd()`, and `process.env`. It calls `installRuntime`, `uninstallRuntime`, and `listRuntimes` from `src/runtime-install/engine.ts`.
- `src/runtime-install/engine.ts` exports `EngineOptions`, `InstallOptions`, `RuntimeReport`, `RuntimeListing`, `installRuntime`, `uninstallRuntime`, and `listRuntimes`.
- `src/runtime-install/plan.ts` exports `planInstall`, `isManagedName`, `MANAGED_PREFIX`, `BACKUP_DIR`, `SKILL_SOURCE_DIR`, `COMMAND_SOURCE_DIR`, `SKILL_FILE`, and the `InstallPlan`, `FileOp`, `PlanContext`, `SourceInventory`, and `ArtifactForm` types.
- `src/runtime-install/convert.ts` exports `convertArtifact` and `isManaged`; `src/runtime-install/edits.ts` exports `applyEdit`, `revertEdit`, `isEmptyConfig`, `KeyedEdit`, `EditRecord`, and `JsonValue`; `src/runtime-install/manifest.ts` exports `parseManifest`, `serializeManifest`, `isSafeRelative`, `isManagedPath`, `isBackupPath`, `MANIFEST_FILE`, and `Manifest` types.
- `src/runtime-install/runtimes.ts` exports `RUNTIMES` (15 descriptors) and `findRuntime`; `src/runtime-install/types.ts` defines `RuntimeDescriptor`; `src/runtime-install/codex.ts` exports `codexHookCommand`, `codexHookEdits`, and `CODEX_HOOK_TIMEOUT_SECONDS`; `src/runtime-install/connections.ts` exports `CONNECTION_RUNTIME_IDS` (18 ids), `REQUIRED_CONNECTION_COUNT`, `listConnections`, and `requestConnection`.
- `src/runtime-install/test.fixtures.ts` exports `runtime`, `SKILLS`, `REGISTRY`, `PLAN_SOURCE`, `put`, and `scratchTree` for tests.

## Contracts

- `src/runtime-install/cli.ts` returns exit code 2 for missing or unknown commands, duplicate or valueless `--runtime`, conflicting `--global`/`--local`, and unknown arguments; 1 when any report status is `failed` or an exception escapes the engine; otherwise 0. `--runtime` is required except for `list`, which defaults to `all`.
- `src/runtime-install/plan.ts` rejects non-`ultrathink-*` source names, duplicate destination paths, unsupported or escaping config roots, and scope mismatches (`global`-only versus `--local`, `workspace`-only versus global). Every planned destination carries the `ultrathink-` prefix.
- `src/runtime-install/engine.ts` skips under `all` a runtime whose plan fails or whose config root is not a directory, but reports `failed` when it was named directly. With no operations it throws. Writes, removals, restores, and edits run as registrations through one transactional call; on failure, already-applied steps revert and the previous manifest is restored. Displaced non-owned or user-modified content is copied under `ultrathink-backups/` first. Symbolic links, non-regular files, invalid UTF-8, and files over 16 MiB at managed paths are refused or left alone. `dryRun` computes changes without writing.
- `src/runtime-install/manifest.ts` rejects manifests that are not schema 1, have unsafe or non-managed file paths, non-backup `original`/`backup` paths, malformed hashes, or out-of-range edit fields, before any deletion.
- `src/runtime-install/edits.ts` throws on non-plain-JSON objects, non-object traversal, empty or `__proto__` key paths, numbers JSON cannot round-trip exactly, non-array append targets, and unterminated blocks. `revertEdit` returns `undefined` when the recorded value no longer matches, leaving current text untouched.
- `src/runtime-install/convert.ts` always emits an `ultrathink-managed` marker after Markdown frontmatter or as the first TOML comment; TOML output lifts only a single-line `description` and uses literal multiline strings unless the body contains `'''` or control characters.
- `src/runtime-install/connections.ts` is pure: `listConnections` emits one line per registry id in order, connected only when the caller-supplied count is at least 1; `requestConnection` returns `retired` for `gemini` and `excluded` for any other non-registry id.

## Connections

- `src/runtime-install/engine.ts` depends on `../../adapters/install.ts` (`installPlugin`) for the transactional write, `../shared.ts` (`isDirectory`, `errorMessage`), and Node `node:fs`, `node:fs/promises`, `node:crypto`, and `node:path`.
- `src/runtime-install/plan.ts`, `src/runtime-install/convert.ts`, and `src/runtime-install/manifest.ts` perform no filesystem access; existence, source inventory, and environment are injected via `PlanContext` and `EngineOptions`.
- `src/runtime-install/edits.ts` and `src/runtime-install/manifest.ts` depend on `../shared.ts` (`isRecord`); `src/runtime-install/runtimes.ts` is data only; `src/runtime-install/codex.ts` is used by the engine only when neither caller edits nor descriptor edits are present and the runtime is `codex`.

## Review notes

- Check that any new path still passes `isManagedName`, `isManagedPath`, and `isSafeRelative`, and that manifest parsing in `src/runtime-install/manifest.ts` validates any new field before uninstall acts on it.
- Check scope and root resolution in `src/runtime-install/plan.ts` for both branches: env precedence and first-existing default globally, workspace-relative default only locally.
- Check that changes to `src/runtime-install/engine.ts` keep backup, `spent`, and directory-pruning bookkeeping paired with each step, and that `expectText` guards still bracket apply and revert.
- Check edits in `src/runtime-install/edits.ts` for the created-file and pre-existing cases: records with `added: false` or an unchanged value must survive reinstall yet not be removed on uninstall.
- Do not conflate the two registries: `RUNTIMES` in `src/runtime-install/runtimes.ts` has 15 installable descriptors, while `CONNECTION_RUNTIME_IDS` in `src/runtime-install/connections.ts` has 18 ids including ones absent from `RUNTIMES`.
- Check `src/runtime-install/convert.ts` frontmatter and TOML escaping against bodies with leading blank lines, quoted descriptions, and control characters, since loaders require frontmatter on the first line.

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
