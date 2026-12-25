<!-- openwiki:v1 {"module":"src/ship (8/8)","sourcesHash":"00df5f906b62a70f541e473a0dea70e2aaa632aa8c010e2339e41680a51f5050","sourceSha":"c33dec7bab793eda6d4739bba6530903e78a9b49","sources":["src/ship/signals.ts","src/ship/stage-toggles.ts","src/ship/state.ts","src/ship/types.ts","src/ship/verdict-artifact.ts"]} -->
# src/ship (8/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase collects deterministic ship-assessment signals, per-stage toggles, locked ship state, shared ship types, and the machine-readable verdict artifact.

## Interface

- `src/ship/signals.ts` exports `ShipDiff`, `collectSignals`, `gatherDiff`, `verificationFileName`, `gsdToolsCandidates`, `lookupGsdTools`, `resolveGsdTools`, `GsdToolsLookup`, and `GsdToolsInput`. Within the supplied sources, `collectSignals` composes the internal git, GSD, and graph collectors; `resolveGsdTools` delegates to `lookupGsdTools`; `collectGsd` consumes a `GsdToolsLookup`.
- `src/ship/stage-toggles.ts` exports `ShipStageKey`, `SHIP_STAGE_KEYS` (`sca`, `opengrep`, `aiSecurity`, `trex`, `panel`), `parseStageToggleEnv`, `resolveStageToggle`, `stageRunForResolution`, and `parseShipStageToggles`.
- `src/ship/state.ts` exports `readShip`, `writeShip`, `archiveShip`, `appendAttempts`, `isFinished`, `sameHead`, `isValidHead`, `headsCompatible`, `isValidRepo`, `isValidPrRef`, `bindShip`, and `markShipMerged`, plus their result/outcome types.
- `src/ship/types.ts` exports `ShipConfig`, `ShipState`, `ShipSignals`, `GitSignals`, `GsdSignals`, `MilestoneEvidence`, `PrRef`, `PrStatus`, `ReviewResult`, `Assessment`, `Run`, `RunResult`, review/judge mode types, `DEFAULT_SHIP_CONFIG`, `GREPTILE_MAX_SCORE`, `MAX_ATTEMPTS`, and `MAX_SHIP_HISTORY`.
- `src/ship/verdict-artifact.ts` exports `VerdictArtifact`, `ScoredVerdictArtifact`, `NoVerdictArtifact`, `VerdictArtifactError`, `parseVerdictArtifact`, `buildVerdictArtifact`, `buildNoVerdictArtifact`, `renderVerdictArtifactJson`, and `NO_VERDICT_DETAIL_MAX`. No callers outside these files are shown.

## Contracts

- In `src/ship/signals.ts`, probes fail open: non-zero or empty command output becomes `undefined`, `ahead` defaults to `0`, and roadmap counts default to `0/0` on missing tools, missing `node` (exit 127/`ENOENT`), or unparseable output. `collectGsd` returns `undefined` without `.planning/ROADMAP.md`, and sets `toolsMissing`, `nodeMissing`, or `toolsTracked` instead of counts in those cases. `gatherDiff` caps stat/log at 8,000 chars and patch at 24,000 chars, setting `patchTruncated` only when the patch exceeds that cap, and excludes lockfile pathspecs from the patch.
- Project-local `gsd-tools.cjs` candidates are skipped when `git ls-files --error-unmatch` on the symlink-resolved repo-relative path succeeds; `GSD_TOOLS` bypasses the candidate search. Archived milestone evidence is used only when no active phase verification exists, and a phase without a status-bearing verification is recorded as `missing`.
- In `src/ship/stage-toggles.ts`, resolution is config boolean, then env (`on`/`1`/`true`/`yes` versus `off`/`0`/`false`/`no`, case-insensitive after trim), then default-on. Malformed config values and malformed env values resolve disabled; `stageRunForResolution` maps malformed to a `failed` `StageRun` and ordinary disables to `skipped`, returning `undefined` when enabled. `parseShipStageToggles` throws on non-object input, unknown stage keys, and non-boolean values.
- In `src/ship/state.ts`, public writers run one locked read-modify-write via `updateShip` and return `undefined` or a failure outcome rather than throwing on read/write failure. Records are read with `O_NOFOLLOW` or lstat/fstat stability checks, rejecting symlinks, non-files, and dev/ino/size/mtime/ctime changes. `stampRecord` drops `originSeal` when a captured key exists and the prior was not verified under that same key. Confined `bindShip`/`markShipMerged` require `expectedOrigins` when `confine` is set, and return `mismatch` on dev/ino/hash, origin, or prior-PR snapshot changes. `isFinished` is true only for phase `merged` or `blocked`; `sameHead` is exact case-insensitive equality, while prefix matching exists only in `headsCompatible` for valid 7–64 hex heads. `isValidPrRef` requires a positive integer number, valid head, non-empty base, canonical GitHub PR URL matching the number, and consistent repo/author when present. History is capped at `MAX_SHIP_HISTORY` and attempts at `MAX_ATTEMPTS`; attempt details are collapsed to one line of at most 200 chars. GitHub-verified bind/merge paths strip prior rounds, attempts, waiver, pending/waiting, merge/block stamps, `assessment`, and unenumerated fields via `cleanPriorShip`/`cleanPriorEntry`/`stripProvenance`.
- In `src/ship/verdict-artifact.ts`, an artifact is exactly `verdict` or `no-verdict`; `parseVerdictArtifact` rejects a `no-verdict` carrying `reviewerScore` or `driverScore`, requires 40-hex SHAs, `owner/name` repo, positive integer PR, scores in 0..5 at half-point steps, complete non-negative disposition counts, and known stage statuses, throwing `VerdictArtifactError` naming the field. `buildNoVerdictArtifact` redacts then caps `detail` at 500 chars; `renderVerdictArtifactJson` re-parses to fix key order.

## Connections

- `src/ship/signals.ts` depends on `node:fs`, `node:os`, `node:path`, `SessionRecord` from `src/claude/state.ts`, `SAFE_DIFF_FLAGS` from `src/ship/git-safe-diff.ts`, `defaultRun` from `src/ship/run.ts`, and types from `src/ship/types.ts`; it shells out through the `Run` seam to `git`, `gh`, and `node <​gsd-tools> query roadmap.analyze`.
- `src/ship/state.ts` depends on `node:crypto`, `node:fs`, `node:path`, `withFileLock`/`writeFileAtomic` from `src/claude/atomic.ts`, `HOOK_LOCK` from `src/claude/state.ts`, and origin-seal helpers from `src/claude/origin-seal.ts`.
- `src/ship/types.ts` imports from `src/decisions/types.ts`, `src/muse/types.ts`, and `src/ship/findings.ts`; `src/ship/stage-toggles.ts` imports `StageRun` from `src/ship/findings.ts`; `src/ship/verdict-artifact.ts` imports `redactSecrets` from `src/redact.ts` and types from `src/ship/findings.ts` and `src/ship/review-hierarchy.ts`.

## Review notes

- Check that fail-open signal probes stay separate from the fail-closed state paths: any change mixing them can either block shipping on a missing optional probe or seal unverified provenance.
- Check that new ship fields are added to `ARCHIVE_FIELDS`/`cleanPriorShip` deliberately, since unenumerated fields are dropped on verified stamps and spreads would persist them.
- Check toggle precedence and malformed handling together: config must win over env, and malformed values must produce a `failed` run, not a silent skip or default-on.
- Check that `gsd-tools.cjs` lookup order, the four project-local candidates, and the tracked-file rejection are unchanged together; reordering can execute repository-controlled code.
- Check verdict-artifact validation against `FindingDispositionStatus` and `HierarchyLeg`: the `satisfies` maps are intended to fail compilation when new values are not added.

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
