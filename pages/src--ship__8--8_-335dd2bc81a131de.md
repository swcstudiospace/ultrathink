<!-- openwiki:v1 {"module":"src/ship (8/8)","sourcesHash":"31a2db41acfbd53e2b561b69a89ef29f7cbbb6e3ec33039b6967890e6d0bb4e9","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["src/ship/signals.ts","src/ship/stage-toggles.ts","src/ship/state.ts","src/ship/types.ts","src/ship/verdict-artifact.ts"]} -->
# src/ship (8/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` collects deterministic pre-ship signals, resolves per-stage toggles, persists the `ship` section of a session record under lock, defines shared ship types, and builds a validated machine-readable review verdict.

## Interface

`src/ship/signals.ts` exports `ShipDiff`, `verificationFileName`, `gsdToolsCandidates`, `GsdToolsLookup`, `GsdToolsInput`, `lookupGsdTools`, `resolveGsdTools`, `collectSignals`, and `gatherDiff`. `collectSignals` internally calls `collectGit`, `collectGsd`, `collectGraph`, and `lookupGsdTools` unless a `gsdTools` path is supplied; `resolveGsdTools` returns `lookupGsdTools(input).path`. No external callers are shown in the given sources.

`src/ship/stage-toggles.ts` exports `ShipStageKey`, `SHIP_STAGE_KEYS`, `parseStageToggleEnv`, `StageToggleEnvParse`, `StageToggleResolution`, `StageToggleEnv`, `resolveStageToggle`, `stageRunForResolution`, and `parseShipStageToggles`.

`src/ship/state.ts` exports `readShip`, `writeShip`, `archiveShip`, `appendAttempts`, `isFinished`, `sameHead`, `isValidHead`, `headsCompatible`, `isValidRepo`, `isValidPrRef`, `bindShip`, `BindShipResult`, `markShipMerged`, and `MarkShipMergedResult`. Its public writers route through the internal `updateShip`, `writeRecord`, `writeRecordConfined`, or `withFileLock` callbacks shown.

`src/ship/types.ts` exports the shared types and constants used by the other files, including `ShipConfig`, `DEFAULT_SHIP_CONFIG`, `ShipSignals`, `GsdSignals`, `GitSignals`, `Assessment`, `ReviewResult`, `PrRef`, `PrStatus`, `ShipState`, `ShipAttempt`, `MAX_ATTEMPTS`, `MAX_SHIP_HISTORY`, `ReviewWaiver`, `Run`, and `RunResult`.

`src/ship/verdict-artifact.ts` exports `ScoredVerdictArtifact`, `NoVerdictArtifact`, `VerdictArtifact`, `VerdictArtifactError`, `NO_VERDICT_DETAIL_MAX`, `parseVerdictArtifact`, `buildVerdictArtifact`, `buildNoVerdictArtifact`, and `renderVerdictArtifactJson`.

## Contracts

In `src/ship/signals.ts`, a non-zero `Run` result or empty stdout makes `out` return `undefined`; `collectGit` defaults `ahead` to `0` when no base or count is available, and treats detached `HEAD` as no branch. `collectGsd` returns `undefined` without `.planning/ROADMAP.md`, defaults phase counts to `0`, and sets `toolsMissing` or `nodeMissing` on the paths shown. `lookupGsdTools` returns `GSD_TOOLS` directly when set; otherwise it skips existing project-local candidates among the first four that `isTracked` reports as tracked and records them in `tracked`. `gatherDiff` caps `stat` and `log` at 8,000 chars, caps `patch` at 24,000 chars with `patchTruncated: true` when cut, and excludes lockfile pathspecs.

In `src/ship/stage-toggles.ts`, resolution order is config boolean, then env, then default enabled. Non-boolean config and unrecognised env values (outside `on/1/true/yes` and `off/0/false/no`, case-insensitive after trim) resolve disabled with `malformed-config` or `malformed-env`. `stageRunForResolution` returns `undefined` when enabled, a `failed` `StageRun` for malformed sources, and `skipped` otherwise. `parseShipStageToggles` throws on a non-object, unknown key, or non-boolean value.

In `src/ship/state.ts`, `readRecord` and `readRecordBound` return `undefined` on read, parse, non-object, symlink, non-regular-file, or dev/ino/size/mtime/ctime/hash instability checks failing. `updateShip`, `bindShip`, and `markShipMerged` run inside `withFileLock`; locked callbacks returning failure surface as `undefined` or an `unavailable`/`mismatch`/`missing` outcome rather than a shown throw. `bindShip` returns `invalid` for a failing `isValidPrRef`, `refused` for a different in-flight PR without `replace`, `updated` for the same PR, and `bound` otherwise when its confined write succeeds. `markShipMerged` returns `unbound` with no bound PR, `mismatch` for invalid `mergedAt`/`mergeSha`/`githubHeadSha` or snapshot/origin/head mismatches shown, and `already-merged` without a write when a recorded passed merge attempt matches by `headsCompatible`, `sameHead`, or the legacy-head branch shown. `sameHead` requires exact case-insensitive equality of non-empty strings; `headsCompatible` requires both `isValidHead` (7–64 hex) and a prefix relation. `appendAttempts` collapses whitespace and truncates detail to 200 chars, keeps the newest `MAX_ATTEMPTS`, and `archiveShip` keeps the newest `MAX_SHIP_HISTORY` entries filtered to `ARCHIVE_FIELDS`.

In `src/ship/verdict-artifact.ts`, `parseVerdictArtifact` throws `VerdictArtifactError` naming the field for wrong `schemaVersion` (must be `1`), bad `repo`, non-positive-integer `pr`, non-40-hex `headSha`/`reviewerSha`, unknown `leg`, `outcome`, `reason`, `runConclusion`, unknown or missing disposition counts, bad stages, scores outside 0–5 or not half-point, a `no-verdict` carrying scores, or `detail` over 500 chars. `buildVerdictArtifact` fills missing disposition counts with `0`; `buildNoVerdictArtifact` redacts then slices detail to 500; `renderVerdictArtifactJson` re-parses before `JSON.stringify`.

## Connections

`src/ship/signals.ts` depends on `node:fs`, `node:os`, `node:path`, `SessionRecord` from `src/claude/state.ts`, `SAFE_DIFF_FLAGS` from `src/ship/git-safe-diff.ts`, `defaultRun` from `src/ship/run.ts`, and types from `src/ship/types.ts`. `src/ship/stage-toggles.ts` depends on `StageRun` from `src/ship/findings.ts` and `ShipStageToggles` from `src/ship/types.ts`.

`src/ship/state.ts` depends on `node:crypto`, `node:fs`, `node:path`, `withFileLock`/`writeFileAtomic` and `LockOptions` from `src/claude/atomic.ts`, `HOOK_LOCK` from `src/claude/state.ts`, origin-seal helpers from `src/claude/origin-seal.ts`, and constants/types from `src/ship/types.ts`. `src/ship/types.ts` depends on `src/decisions/types.ts`, `OPENROUTER_REVIEW_MODEL` from `src/muse/types.ts`, and `DriverScore` from `src/ship/findings.ts`. `src/ship/verdict-artifact.ts` depends on `redactSecrets` from `src/redact.ts`, `FindingDispositionStatus`/`StageRun` from `src/ship/findings.ts`, and `HierarchyLeg` from `src/ship/review-hierarchy.ts`.

## Review notes

Check any change to the first-four candidate boundary or `isTracked` logic in `src/ship/signals.ts`, to caps and lockfile excludes in `gatherDiff`, and to precedence or accepted values in `src/ship/stage-toggles.ts`. In `src/ship/state.ts`, check every new writer still goes through one locked cycle, preserves the bound-record, confinement, origin, and seal checks shown before writing, and does not carry provenance fields across `bindShip`/`markShipMerged` paths. In `src/ship/verdict-artifact.ts`, check new fields are added to both builders and `parseVerdictArtifact`, and that `no-verdict` still carries no score fields.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/fix-pipeline.ts`
- `src/claude/hook.ts`
- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/ship.ts`
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`
- `src/kb/lifecycle.ts`
- `src/review/muse-ember.ts`
- `src/review/omp-openrouter.ts`
- `src/review/qwen.ts`
- `src/ship/boot/pipeline.ts`

## Files

- `src/ship/signals.ts`
- `src/ship/stage-toggles.ts`
- `src/ship/state.ts`
- `src/ship/types.ts`
- `src/ship/verdict-artifact.ts`
