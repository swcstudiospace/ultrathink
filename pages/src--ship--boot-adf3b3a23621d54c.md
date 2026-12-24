<!-- openwiki:v1 {"module":"src/ship/boot","sourcesHash":"cd3b2819ebb6d4435ef0b88b5b61053f2cc0a884f0dc65c9736e0f6aab55e89f","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/ship/boot/config.ts","src/ship/boot/index.ts","src/ship/boot/pipeline.ts","src/ship/boot/variants.ts"]} -->
# src/ship/boot

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module validates boot configuration and runs a shared, staged boot pipeline that assembles a review prompt, spawns it through a leg-specific channel, and records a boot manifest.

## Interface

`src/ship/boot/index.ts` re-exports `src/ship/boot/config.ts`, `src/ship/boot/pipeline.ts`, and `src/ship/boot/variants.ts`.

From `src/ship/boot/config.ts`: `BootLeg`, `BootToolConfig`, `BootConfig`, `ResolveBootConfigOptions`, `BootConfigError`, `TOOL_TRANSPORTS`, `MAX_SNAPSHOT_BYTES`, `resolveBootConfig`, `parseBootConfig`, `resolveSnapshotPath`, `readContainedSnapshotFile`, and `readResolvedSnapshotFile`. Within the given source, `src/ship/boot/pipeline.ts` calls `resolveBootConfig` and `readResolvedSnapshotFile`.

From `src/ship/boot/pipeline.ts`: `BootManifest`, `BootPipelineInput`, `BootPipelineResult`, `runBootPipeline`, and `attachBootManifest`. `BootPipelineInput` supplies the raw config, leg, repository metadata, diff, and optional seams for spawn, KB packing, snapshot reading, base directory, and clock.

From `src/ship/boot/variants.ts`: `SwarmVariant` and `SWARM_VARIANTS`, keyed by `BootLeg`; `src/ship/boot/pipeline.ts` selects `SWARM_VARIANTS[leg]`.

## Contracts

`resolveBootConfig` requires a root object with exactly `configVersion`, `legs`, and `tools`; `legs` contains exactly `muse`, `qwen`, `openrouter`, and `tools` contains exactly `uplift`, `swarm`, `kb`, `substrate`, `core`. Unknown keys, symbol keys, missing own properties, and throwing accessors raise `BootConfigError` naming the key. Entries require boolean `enabled`, positive-integer `order`, known `transport` and `failure`, and a `promptVariant` matching a single-line identifier pattern; leg and tool orders must each be unique.

Each leg's `spawnChannel` must equal its fixed value in `LEG_SPAWN_CHANNELS`. Tool transports must be in `TOOL_TRANSPORTS`; only `substrate` may use `snapshot`. `uplift` and `swarm` must not both be disabled or `off`.

For an enabled `substrate` with `snapshot` transport, `snapshotPath` must be a non-empty string without NUL bytes or `placeholder`, and `maxAgeSeconds` must be a positive finite integer; otherwise the resolved `snapshotPath` is `null` and `maxAgeSeconds` is `0`. `resolveSnapshotPath`, `readContainedSnapshotFile`, and `readResolvedSnapshotFile` require an explicit `snapshotBaseDir`, reject NUL bytes, symlinked final components, dangling symlinks, non-`.json` targets, intermediate `.json` segments, and paths whose realpath escapes the resolved base. Snapshot reads reject non-regular files and content over `MAX_SNAPSHOT_BYTES` (65,536), open with `O_NOFOLLOW`/`O_NONBLOCK` where available, and bind the opened fd to the pre-open inode and, where obtainable, the `/proc/self/fd` or `/dev/fd` realpath. When a snapshot path is resolved, `resolveBootConfig` pins the canonical base on the result as a non-enumerable `snapshotBaseDir`.

`parseBootConfig` rejects non-string input and JSON parse failures with `BootConfigError` at `(root)`.

`runBootPipeline` rejects non-object input, non-function `now`/`readSnapshot`/`spawn`/`kbPack` seams, an unconfigured or disabled leg, a leg with `off` or `snapshot` transport, unsupported tool transports, and unsupported live tool `promptVariant` values. When swarm is live, both `tools.swarm.promptVariant` (unless `per-leg`) and the leg's `promptVariant` must name that leg's variant. Stage failures with `failure: "abort"` throw `BootStageError` carrying cloned, ordered stage records; with `degrade-loud` they append a `degraded` record. Spawn failures, a missing spawn seam, and empty spawn output always abort. KB packs are accepted only with a string `buildSha` of at most 128 chars and 1–50 chunks of `{path: string ≤1024, score: finite}`, with the rendered extract capped at 65,536 bytes. Substrate `live` records `live-unreachable` via the stage-failure path; Core records `off` when disabled/off and `live-unreachable` otherwise. Snapshot mode validates repo match, ISO-8601 UTC `generatedAt` that round-trips as a real calendar instant, non-negative age not exceeding `maxAgeSeconds`, and bounded `decisions`, `conventions`, and `priorReviewOutcomes` arrays; snapshot string values are not inserted into the prompt. `attachBootManifest` replaces any existing `bootManifest` wholesale with a cloned fresh manifest and throws on a cyclic or unclonable fresh manifest.

## Connections

`src/ship/boot/config.ts` depends only on `node:fs` and `node:path`. `src/ship/boot/pipeline.ts` depends on `buildKbPack` and its types from `src/review/kb-context.ts`, `buildCiUpliftPrefix` from `src/ship/ci-uplift.ts`, and the config and variant exports above. `src/ship/boot/variants.ts` depends only on the `BootLeg` type from `src/ship/boot/config.ts`.

## Review notes

Check that new config keys are added to the exact-key lists, per-tool transport allowlists, and order-uniqueness checks together. Check that any new snapshot-read path keeps the explicit base requirement, final-symlink rejection, fd-to-inode binding, and bounded read, and does not re-resolve a path separately from the read that binds it. Check that supplied `readSnapshot`, `kbPack`, and `spawn` seams are still read once, type-checked, and not treated as contained or successful by default. Check that new manifest or summary fields pass through the single-line/escaping helpers, and that stage ordering still pins `resolve-config` first and `spawn` last.

<!-- openwiki:generated -->

## Files

- `src/ship/boot/config.ts`
- `src/ship/boot/index.ts`
- `src/ship/boot/pipeline.ts`
- `src/ship/boot/variants.ts`
