<!-- openwiki:v1 {"module":"adapters","sourcesHash":"4d649b07bcb1b217271d682a160558b94502554d01ae245602ae56d7a4e757ef","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["adapters/capability-gate.ts","adapters/claude-code/index.ts","adapters/cli.ts","adapters/grok-build/index.ts","adapters/hermes/index.ts","adapters/install.ts","adapters/muse/index.ts","adapters/omp/commands.ts","adapters/omp/ports.ts","adapters/prime-agent/index.ts","adapters/prime-agent/install.ts","adapters/version-floor.ts"]} -->
# adapters

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module adapts the engine's command interface to each host, gating execution on declared capabilities, host version, and host entry-point presence, and provides host-neutral installation.

## Interface

- `adapters/capability-gate.ts` exports `DeclaredCapabilities`, `GatedCapability`, and `gateCapabilities(requested, declared)`. Every host adapter in this module calls `gateCapabilities`.
- `adapters/version-floor.ts` exports `HostId`, `HOST_VERSION_FLOORS`, `VersionFloorResult`, `extractVersionRun`, `checkVersionFloor`, and `floorRefusalMessage`. Every host adapter calls `floorRefusalMessage`; `adapters/cli.ts` calls `extractVersionRun`.
- `adapters/claude-code/index.ts` exports `createClaudeCodeAdapter` and `CLAUDE_CODE_DECLARED_FLAGS`; `adapters/grok-build/index.ts` exports `createGrokBuildAdapter` and `GROK_BUILD_DECLARED_FLAGS`; `adapters/hermes/index.ts` exports `createHermesAdapter` and `HERMES_ENTRY_PATH`; `adapters/muse/index.ts` exports `createMuseAdapter`, `MUSE_DECLARED_CAPABILITIES`, and `MUSE_RECORDED_VERSION`; `adapters/prime-agent/index.ts` exports `createPrimeAgentAdapter`, `PRIME_AGENT_DECLARED_CAPABILITIES`, `PRIME_AGENT_RECORDED_VERSION`, and `PRIME_AGENT_ENTRY_PATH`. Each also exports an `AdapterRunner`, an `AdapterEntry`, and an options type. Each factory returns a `CommandPort` with `list()` and `invoke(name)`.
- `adapters/omp/commands.ts` exports `createOmpCommandPort(handlers, options)`, `OmpCommandHandler`, `OmpCommandPortOptions`, and `OMP_DECLARED_FLAGS`. It dispatches to handlers from the caller-supplied map rather than to a runner.
- `adapters/omp/ports.ts` exports `createOmpFileSystem(root)`, `createOmpClock()`, and `createOmpProcess(allowlist, options)`, returning core filesystem, clock, and process ports.
- `adapters/cli.ts` exports `runAdapterCli(argv, deps)`, `renderResult`, `runInstallVerb`, `childEnvironment`, `AdapterCliDeps`, `AdapterCliResult`, and `InstallCliResult`. Its `HOSTS` map constructs the Claude Code, Grok Build, Muse, Hermes, and Prime-Agent adapters; its `main` wires real process, entry, and version dependencies when run as the entry point.
- `adapters/install.ts` exports `installPlugin`, `Registration`, `InstallOptions`, and `InstallResult`. `adapters/prime-agent/install.ts` exports `installPrimeAgentSkill` and `PrimeAgentSkillOptions`, and calls `installPlugin`. `adapters/cli.ts` calls `installPrimeAgentSkill` from `runInstallVerb`.

## Contracts

- `gateCapabilities` copies only declared flags that are not `undefined` into reports marked `source: "declared"`, passes them to `resolveCapabilities`, and maps over `requested` in request order, returning `flag`, `enabled`, and `fallback` from the resolved result. Absent flags are left out of the reports.
- `checkVersionFloor` accepts only versions matching `/^v?(\d+(?:\.\d+)*)$/` after the floor is looked up in `HOST_VERSION_FLOORS`; missing components compare as `0`. A null or unparseable observed version or an unparseable floor yields `unknown_version`, a lower version yields `below_floor`, and `floorRefusalMessage` returns `null` only when the check passes.
- All `bin/ultrathink`-backed adapters return `invalid_input` with `unknown command: <​name>` for names outside their command map, map a thrown runner error or non-zero exit to `internal` with the fixed message `command failed`, and declare every listed command `side-effecting` with a passthrough input schema. Gate ordering and categories differ per adapter: `adapters/claude-code/index.ts` checks capabilities, then version, then entry, returning `capability_missing` for all three; `adapters/grok-build/index.ts` checks entry, then version, then capabilities; `adapters/hermes/index.ts` checks version as `version_mismatch`, then per-verb capabilities as `capability_missing`, then entry; `adapters/muse/index.ts` checks version as `version_mismatch`, then entry, then runs; `adapters/prime-agent/index.ts` checks version as `version_mismatch`, then capabilities, then entry inside its `try`.
- Disabled-capability behaviour differs: Claude Code and Hermes return the first fallback as a `capability_missing` error; Grok Build returns `ok: true` with all fallbacks joined by `\n` as `stdout`; Muse still runs the verb and adds a `fallbacks` array to the success value when non-empty; Prime-Agent returns `CAPABILITY_FALLBACKS[blocked.flag]` directly rather than the gated fallback field; `adapters/omp/commands.ts` returns `ok: true` with joined fallbacks. In `adapters/omp/commands.ts`, a version refusal makes `list()` return `[]` and `invoke` return `internal`; non-object input yields `invalid_input`.
- `runAdapterCli` removes every `--raw` element, requires host and verb, rejects hosts that are not own properties of `HOSTS` and verbs outside its seven-verb list, reads the version through the injected reader, appends extra args after the adapter's argv, and passes the host's `env` where defined. It fails `internal` when the result value has no string `stdout`. `renderResult` truncates envelope-mode `stdout` to 4096 characters and leaves raw-mode `stdout` whole; raw failures use the child's exit code when non-zero, else `1`. `runInstallVerb` accepts only target `prime-agent`, requires `--source` and `--skills-dir` exactly once with absolute, non-flag values, and returns exit `2` for usage errors, `1` for `install_failed`, `0` otherwise.
- `installPlugin` rejects empty, absolute, `..`-containing, or reserved `.ultrathink-install.json` paths among files and required files before any filesystem write. It sorts entries by code unit, hashes `JSON.stringify(entry)` lines with SHA-256, returns `unchanged` when the existing record's `hash` matches, otherwise stages files in a sibling staging directory, validates required files, renames any existing target to a sibling backup, renames staging into place, applies registrations in order, and writes the record last. On any thrown error it reverts applied registrations in reverse order, removes a swapped-in target, restores the backup, and removes staging, collecting revert failures into the message. `childEnvironment` copies only allowlisted names or `ULTRATHINK_`-prefixed names with defined values, then overlays host entries.
- `createOmpFileSystem` resolves every path against the root and throws `permission_denied` when the resolved path escapes it; `atomicWrite` writes a sibling temp file then renames. `createOmpProcess` rejects commands whose `basename` differs from the command or that are not allowlisted, resolves allowlisted names to absolute paths once at construction, and spawns with a timeout (default 300000 ms) and 1 MiB output cap. Node errors map `ENOENT`/`ENOTDIR` to `invalid_input`, `EACCES`/`EPERM` to `permission_denied`, otherwise `internal`, with messages containing the error code only.

## Connections

- Core: `../core/src/capabilities/manifest.ts` (`CAPABILITY_FLAGS`, `CapabilityFlag`, `resolveCapabilities`, `CAPABILITY_FALLBACKS`), `../../core/src/ports/command.ts` (`CommandPort`, `CommandDefinition`, `CommandResult`, `ErrorCategory`, `Schema`), and `../../core/src/ports/injection.ts` (filesystem, clock, and process port types in `adapters/omp/ports.ts`).
- Internal: each host adapter depends on `adapters/capability-gate.ts` and `adapters/version-floor.ts`; `adapters/cli.ts` depends on all five adapter factories, `adapters/prime-agent/install.ts`, and `adapters/version-floor.ts`; `adapters/prime-agent/install.ts` depends on `adapters/install.ts`.
- Runtime: adapters receive process execution and entry-point existence through injected `AdapterRunner`/`AdapterEntry` values, except `adapters/omp/commands.ts`, which receives handlers, and `adapters/omp/ports.ts` and `adapters/cli.ts`, which import `node:child_process`, `node:fs`, `node:path`, and `node:crypto` directly. `adapters/cli.ts` spawns `bin/ultrathink` under the repo root and checks entry paths such as `hooks/hooks.json`, `hooks/muse-prompt`, `hosts/hermes/bridge.py`, and `hosts/prime-agent/SKILL.md` relative to it.

## Review notes

- Check gate ordering and error category when touching any adapter's `invoke`: the same condition (disabled flag, version refusal, missing entry) produces different categories and, for Grok Build, Muse, and Omp, a success result in some adapters and an error in others.
- Check verb sets against each other and against `adapters/cli.ts`: Claude Code lists seven verbs including `skills`, the CLI accepts seven, and Grok Build, Hermes, Muse, and Prime-Agent list six without `skills`, so CLI-level acceptance does not imply adapter-level acceptance.
- Check each adapter's recorded version constant against `HOST_VERSION_FLOORS` in `adapters/version-floor.ts` and each `entryPath` in `adapters/cli.ts` against the exported entry-path constants, since defaults pair values defined in different files.
- Check declared-flag literals (`CLAUDE_CODE_DECLARED_FLAGS`, `GROK_BUILD_DECLARED_FLAGS`, `HERMES_DECLARED_CAPABILITIES`, `MUSE_DECLARED_CAPABILITIES`, `PRIME_AGENT_DECLARED_CAPABILITIES`, `OMP_DECLARED_FLAGS`) whenever capability requirements change, because adapters request different flag subsets, including per-verb subsets in `adapters/hermes/index.ts`.
- Check Prime-Agent's output schema in `adapters/prime-agent/index.ts` separately: it validates `stdout`, while the other adapters use passthrough output schemas.
- Check `adapters/install.ts` rollback paths and `adapters/omp/ports.ts` path confinement and allowlist resolution when changing filesystem or process code, since both enforce their restrictions inline rather than through a shared helper.

<!-- openwiki:generated -->

## Used by

- `src/host/omp.ts`
- `src/runtime-install/engine.ts`

## Files

- `adapters/capability-gate.ts`
- `adapters/claude-code/index.ts`
- `adapters/cli.ts`
- `adapters/grok-build/index.ts`
- `adapters/hermes/index.ts`
- `adapters/install.ts`
- `adapters/muse/index.ts`
- `adapters/omp/commands.ts`
- `adapters/omp/ports.ts`
- `adapters/prime-agent/index.ts`
- `adapters/prime-agent/install.ts`
- `adapters/version-floor.ts`
