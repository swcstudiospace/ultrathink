<!-- openwiki:v1 {"module":"src/ship (8/8)","sourcesHash":"da7cbea9cfe1cd55e80694843b1f7f38f3625e1e3e5e7457daa0595f1cd9649d","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/ship/state.ts","src/ship/types.ts","src/ship/verdict-artifact.ts"]} -->
# src/ship (8/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase persists per-session ship state, defines the shared ship types and configuration, and builds the machine-readable review verdict artifact.

## Interface

- `src/ship/state.ts` exports `readShip`, `writeShip`, `archiveShip`, and `appendAttempts` for reading and locked read-modify-write updates of the `ship` section in a session state file; `bindShip` (returning `BindShipResult`) and `markShipMerged` (returning `MarkShipMergedResult`) for PR binding and merge recording; and the validators/predicates `isFinished`, `sameHead`, `isValidHead`, `headsCompatible`, `isValidRepo`, and `isValidPrRef`. Internal helpers `updateShip`, `readRecordBound`, `writeRecordConfined`, and `stampRecord` are called only by these exported writers within the same file.
- `src/ship/types.ts` exports the shared types (`ShipConfig`, `ShipState`, `ShipAttempt`, `ShipHistoryEntry`, `PrRef`, `PrStatus`, `ReviewResult`, `ReviewComment`, `Assessment`, `GitSignals`, `GsdSignals`, `ShipSignals`, `JudgeVerdict`, `ReviewWaiver`, `ShipStageToggles`, `Run`, `RunResult`, and related unions) and the constants `GREPTILE_MAX_SCORE`, `MAX_ATTEMPTS`, `MAX_SHIP_HISTORY`, `REVIEWERS`, `JUDGE_MODES`, `MERGE_METHODS`, and `DEFAULT_SHIP_CONFIG`. No external callers are shown in the given source.
- `src/ship/verdict-artifact.ts` exports `parseVerdictArtifact`, `buildVerdictArtifact`, `buildNoVerdictArtifact`, `renderVerdictArtifactJson`, `VerdictArtifactError`, `NO_VERDICT_DETAIL_MAX`, and the `VerdictArtifact`, `ScoredVerdictArtifact`, and `NoVerdictArtifact` types.

## Contracts

- In `src/ship/state.ts`, `readRecord` and `readRecordBound` return `undefined` on any read, parse, non-object, symlink, non-regular-file, or size/dev/ino/mtime/ctime instability check failure; `readRecordBound` additionally requires two byte-identical reads and returns a SHA-256 of the verified bytes plus parent-directory dev/ino. `updateShip` returns `undefined` when no record is read or the write fails, and `writeShip` merges the prior ship under the patch with `phase: "not-done"` and a fresh `updatedAt`.
- `archiveShip` replaces the live ship with a fresh `not-done` ship, moving an enumerated-field copy of the prior ship (excluding `history` and `assessment`) to the end of `history` truncated to `MAX_SHIP_HISTORY`. `appendAttempts` normalises each detail to one whitespace-collapsed line of at most 200 characters and keeps only the newest `MAX_ATTEMPTS` entries.
- `stampRecord` in `src/ship/state.ts` drops `originSeal` when a captured key is present but the prior was not verified under it, and drops it when no seal can be produced; `updateShip` builds from a ship- and seal-pruned record when the prior is unverified and a key is present. `writeRecordConfined` returns `false` when a bound prior carries a seal that does not verify under the captured key, when confinement or bound dev/ino (or parent dev/ino, or the bound content hash immediately before rename) no longer match, and rolls back a landed rename that fails post-rename validation using a hardlink backup held outside the sessions directory.
- `isFinished` is true only for phases `merged` and `blocked`. `sameHead` requires non-empty strings equal case-insensitively; `isValidHead` requires 7–64 hex characters; `headsCompatible` additionally allows the shorter valid head to be a prefix of the longer. `isValidRepo` requires exactly two segments with the stated character rules. `isValidPrRef` requires a positive integer number, a valid head, a non-empty base, an optional valid author login, and a canonical `[link removed]` URL whose number (and `repo`, when present) match.
- `bindShip` returns `missing`, `invalid`, `mismatch`, `refused`, `unavailable`, `bound`, or `updated`. A confined call without `expectedOrigins`, any mismatch of expected dev/ino/hash, origins, or expected prior PR, or an unproven incoming repo yields `mismatch`; a different in-flight PR without `replace` yields `refused`. Same-PR/same-head and head-changed rebinds, finished-PR archival, and fresh binds all write through `writeRecordConfined` with provenance fields (`rounds`, `attempts`, `reviewWaiver`, `pending`, `waiting`, `mergedAt`, `blockedReason`) stripped via `cleanPriorShip`/`cleanPriorEntry`; a head change also drops same-PR history entries whose repo is unproven or matches.
- `markShipMerged` returns `mismatch` for invalid supplied `mergedAt`, `mergeSha`, or `githubHeadSha`, for expected dev/ino/hash, origin, or expected-PR mismatch, and when the confined path lacks `expectedOrigins`; `unbound` when no PR is bound. A `merged` phase with a recorded passed merge attempt compatible with the bound head returns `already-merged` without writing unless `mergedAt` or the merge SHA needs correction, in which case it writes a single fresh merge attempt. Otherwise it stamps phase `merged`, records only that one merge attempt (using `githubHeadSha` when valid, else the recorded head), clears `blockedReason`, `pending`, and `waiting`, and omits `mergedAt` when none was supplied.
- In `src/ship/verdict-artifact.ts`, `parseVerdictArtifact` throws `VerdictArtifactError` naming the failing field for a wrong `schemaVersion` (must be 1), a non-`owner/name` repo, a non-positive-integer `pr`, a non-40-hex `headSha`/`reviewerSha`, scores outside 0–5 or not on a half-point, unknown disposition keys or negative/non-integer counts, malformed stages, unknown legs or run conclusions, and a `no-verdict` carrying scores or a `detail` over `NO_VERDICT_DETAIL_MAX`. `buildVerdictArtifact` fills missing disposition counts with zero; `buildNoVerdictArtifact` redacts `detail` before capping it; `renderVerdictArtifactJson` re-parses so equal artifacts serialise identically.

## Connections

- `src/ship/state.ts` depends on `node:crypto`, `node:fs`, and `node:path`; on `withFileLock`, `writeFileAtomic`, and `LockOptions` from `../claude/atomic.ts`; on `HOOK_LOCK` from `../claude/state.ts`; on the origin-seal helpers from `../claude/origin-seal.ts`; and on the types and limits from `./types.ts`.
- `src/ship/types.ts` depends on types from `../decisions/types.ts`, `OPENROUTER_REVIEW_MODEL` from `../muse/types.ts`, and `DriverScore` from `./findings.ts`.
- `src/ship/verdict-artifact.ts` depends on `redactSecrets` from `../redact.ts` and on types from `./findings.ts` and `./review-hierarchy.ts`.

## Review notes

- When changing `src/ship/state.ts`, check that every public writer still performs its read, decision, and write in one `withFileLock` cycle, that seal handling never reseals an unverified prior under a present key, and that confinement, inode, parent, and hash revalidation still happen before and after the rename.
- Check that provenance stripping stays aligned across the bind, head-change, archive, and mark-merged paths, and that exact `sameHead` (not prefix `headsCompatible`) remains the comparison on review-state paths.
- When changing `src/ship/types.ts`, check `DEFAULT_SHIP_CONFIG` and the `MAX_ATTEMPTS`/`MAX_SHIP_HISTORY` limits against the truncation code in `src/ship/state.ts` that consumes them.
- When changing `src/ship/verdict-artifact.ts`, check that the disposition and leg tables still match their upstream types, that `no-verdict` artifacts still cannot carry a score, and that redaction still precedes the detail cap.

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
- `src/continuum/cli.ts`
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`
- `src/kb/lifecycle.ts`
- `src/review/muse-ember.ts`
- `src/review/omp-openrouter.ts`
- `src/review/qwen.ts`

## Files

- `src/ship/state.ts`
- `src/ship/types.ts`
- `src/ship/verdict-artifact.ts`
