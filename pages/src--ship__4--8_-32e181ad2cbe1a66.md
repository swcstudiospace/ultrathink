<!-- openwiki:v1 {"module":"src/ship (4/8)","sourcesHash":"5b3c82ff755a524fbc11c740d8942f007da144f90fb3b2be1dc3a36004622aaf","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/ship/enforcement.ts","src/ship/finding-comments.ts","src/ship/finding-evidence.ts","src/ship/findings.ts","src/ship/git-safe-diff.ts","src/ship/github.ts"]} -->
# src/ship (4/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the ship-stage enforcement gate, the per-PR findings ledger and scoring, and the Git and GitHub operations used around posting and merging reviewed changes.

## Interface

- `src/ship/enforcement.ts` exports `PILOT_EVIDENCE_SCHEMA`, `DEFAULT_PILOT_MAX_AGE_MS`, the `PilotStageEvidence`, `PilotEvidenceRecord`, `EnforcementInput`, `EnforcementDecision`, `StageEnforcement`, `EnforcementReason`, `EnforcementReasonCode`, and `EnforcementMode` types, and the functions `decideEnforcement`, `stageEnforcement`, and `isStageEnforcing`; no caller of these functions is shown in the given source.
- `src/ship/finding-comments.ts` exports `findingCommentBody`, `PostFindingCommentsResult`, and `postFindingLineComments`, which posts through an injected `Run` or `defaultRun`.
- `src/ship/finding-evidence.ts` exports the `ChangedRanges` type and `changedRangesFromDiff`, `locationChanged`, `addedLinesFromDiff`, and `addedCodeLine`; `src/ship/findings.ts` calls `locationChanged` and `addedCodeLine` from `reconcileRound`.
- `src/ship/findings.ts` exports severity and kind constants, `RUBRIC_VERSION` and `RUBRIC_V2`, the `Finding`, `RawFinding`, `ResolvedClaim`, `StageRun`, `DriverScore`, and `FindingLedger` types, and `isOpenForScoring`, `computeDriverScore`, `normaliseSeverity`, `normaliseKind`, `findingTitle`, `findingMatchKey`, `createLedger`, `reconcileRound`, `normaliseFindingPath`, `evidenceToken`, `readjudicateLedger`, `commentHasVisibleDispositionMarker`, `applyDispositionMarkers`, `rederiveImportedDispositions`, `serialiseLedger`, `ledgerCommentBlock`, and `parseLedgerFromComment`.
- `src/ship/git-safe-diff.ts` exports `SAFE_DIFF_FLAGS` and `withSafeDiffFlags`.
- `src/ship/github.ts` exports the `Github` interface, `ReviewThread`, `ReviewThreads`, `LocalBranchDelete`, and `ReviewThreadsOptions` types, `CODERABBIT_BOT_LOGINS`, `classifyChecks`, `failedCheckNames`, `parseThreadsPage`, and `createGithub`.

## Contracts

- `decideEnforcement` in `src/ship/enforcement.ts` returns every stage in `SHIP_STAGE_KEYS` order and marks a stage `enforcing` only when its combined global and per-stage reason list is empty; otherwise it returns `advisory` with copied reason objects. A non-object input, a non-finite or negative `now`, or a non-positive or non-finite `maxPilotAgeMs` returns `malformed-input` for all stages. Missing, malformed, or non-eligible certificate stages, missing or malformed ledger records, missing or malformed pilot records, a pilot hash that differs from the computed certificate hash, a missing pilot stage, malformed pilot stage fields, stale pilot evidence, and future-dated pilot evidence each add their coded reasons.
- Certificate validation in `src/ship/enforcement.ts` requires the `CERTIFICATE_SCHEMA` value, a boolean `certified` flag equal to harness eligibility, exactly one each of the `harness`, `greptile-replay`, and `ledger-gate` stages with known verdicts and string reasons, a boolean ledger flag equal to the `ledger-gate` verdict, and a successful `calibrationCertificateHash` call. Ledger validation requires an array whose records have a non-empty `headSha`, a known outcome, an optional finite confidence in `[0, 1]`, string optional fields, a known optional `labelKind`, and a parseable optional `labelledAt`.
- `isOpenForScoring` in `src/ship/findings.ts` counts `open` and `disputed` findings, counts `waived` and `false-positive` findings only when the disposition reason is absent or blank, and does not count `addressed` or `superseded` findings. `computeDriverScore` subtracts 1 per open major and 0.5 per open minor capped at 2 total, caps at 2 when any blocker is open, caps at 4 when any of `incumbent`, `sca`, `opengrep`, or `ai-security` lacks a `ran` stage record, floors at 0, and rounds to the nearest 0.5.
- `reconcileRound` in `src/ship/findings.ts` matches re-raises by normalised path, kind, and the first 120 whitespace-normalised body characters, excluding line number; it also matches `priorPaths` aliases and reviewer-named records only when provenance, path, kind, proximity within 20 lines, and non-increasing severity all hold. It allocates new ids as `F-<​nextId>`, skips a second raise of the same record in one round, and marks an unseen open finding `addressed` only when its cited line changed, or when a reviewer claim for a closable minor or nit names the cited file and quotes a line that `addedCodeLine` accepts. Unlocated and line-less findings are not auto-addressed on silence.
- `readjudicateLedger` in `src/ship/findings.ts` returns no closures when `snapshot.treeFiles` is absent; it retargets confirmed renames, supersedes an absent path only when that path is also in `deletedFiles` and no same-basename added file exists, and leaves the finding open with candidate paths added to `priorPaths` when such added files exist. `applyDispositionMarkers` honours `muse-disposition:` lines outside fences, blockquotes, indented code, and HTML-comment-hidden text only from allowlisted authors, requires a reason of at least 10 characters and two words for `waived` and `false-positive`, records a comment id only when a marker from it applied or was already satisfied and no marker from it was ignored, and skips verdict comments. `rederiveImportedDispositions` reopens imported `addressed` and `superseded` findings, and reopens `waived`, `false-positive`, and `disputed` findings unless the cited comment is present, allowlisted, recorded applied, non-verdict, and carries the matching marker.
- `parseLedgerFromComment` in `src/ship/findings.ts` reads only the last ledger block, rejects unusable payloads by returning `undefined`, validates finding shape and closure evidence patterns, recomputes `nextId` and `lastRound` from the records, prunes applied comment ids to ids cited by marker closures, normalises stored location paths, and drops imported `priorPaths`. `serialiseLedger` emits plain base64 up to 100,000 characters, gzipped `gz:` base64 up to 200,000 characters, then gzipped output with closed-finding bodies trimmed, then with all bodies trimmed; inflation is capped at 32 MiB in `decodeLedger`.
- `changedRangesFromDiff` in `src/ship/finding-evidence.ts` reads old-side hunk ranges from `git diff -U0 --no-renames` output and records nothing for a zero-count old side; `locationChanged` returns false for absent ranges or an undefined line. `addedCodeLine` requires an exact trimmed match in the added-line set for the path, at least 12 non-whitespace characters, and a line that does not match the comment-only pattern.
- `postFindingLineComments` in `src/ship/finding-comments.ts` skips findings that are not open for scoring, already have `lineCommentId`, or lack a path or starting line; on a zero or negative or non-integer parsed comment id or a non-zero exit code it increments `failed` and continues, and on success it sets `finding.lineCommentId` and increments `posted`.
- `withSafeDiffFlags` in `src/ship/git-safe-diff.ts` inserts `--no-ext-diff` and `--no-textconv` after a listed patch-rendering subcommand, removes caller-supplied `--ext-diff`, `--no-ext-diff`, `--textconv`, and `--no-textconv` before any `--` separator, and returns other argv arrays unchanged.
- `createGithub` in `src/ship/github.ts` returns `undefined` from lookup methods on non-zero exits or unparseable required fields, verifies a merge by re-reading PR state and reporting success only when it is `MERGED`, and bounds `reviewThreads` to 20 pages of 100 with cursor-reuse and deadline failures returned as `{ ok: false, error }`.

## Connections

- `src/ship/enforcement.ts` depends on `eligibility` and `CalibrationRecord` from `src/review/calibration.ts`, on `calibrationCertificateHash`, `CERTIFICATE_SCHEMA`, and certificate types from `src/ship/calibration/certificate.ts`, on `SHIP_STAGE_KEYS` from `src/ship/stage-toggles.ts`, and on `isRecord` from `src/shared.ts`.
- `src/ship/findings.ts` depends on `gzipSync` and `gunzipSync` from `node:zlib`, on the diff-evidence helpers from `src/ship/finding-evidence.ts`, and on `GREPTILE_MAX_SCORE` from `src/ship/types.ts`.
- `src/ship/finding-comments.ts` depends on `isOpenForScoring` and `Finding` from `src/ship/findings.ts`, on `defaultRun` from `src/ship/run.ts`, and on `Run` from `src/ship/types.ts`.
- `src/ship/github.ts` depends on `node:fs` and `node:path`, on `redactSecrets` from `src/redact.ts`, on `asObj` and `parseJson` from `src/shared.ts`, on `MUSE_CHECK_NAME` from `src/ship/muse-check.ts`, and on `defaultRun`, `PrRef`, `PrStatus`, `Run`, and `ShipConfig` from `src/ship/run.ts` and `src/ship/types.ts`.

## Review notes

- Check changes to `decideEnforcement` in `src/ship/enforcement.ts` for any path that can reach `enforcing` with a non-empty reason list, any new `EnforcementReasonCode` that callers must handle, and any change to certificate, ledger, pilot-hash, or freshness validation that accepts a record the previous code rejected.
- Check changes to `reconcileRound`, `readjudicateLedger`, `applyDispositionMarkers`, and `rederiveImportedDispositions` in `src/ship/findings.ts` for matching, closure, and reopening rules, since these determine whether a finding keeps counting in `computeDriverScore`; pay attention to path normalisation, `priorPaths` handling, severity and kind checks, and the exact evidence strings that `parseLedgerFromComment` later requires.
- Check changes to `src/ship/finding-evidence.ts` against the old-side-only hunk parsing and the insertion case, and changes to `src/ship/git-safe-diff.ts` against subcommand detection with git-global options that consume the following argument.
- Check changes to `src/ship/github.ts` for the field-drop retry loop in `prStatus`, the gate-check exclusion in `classifyChecks` and `failedCheckNames`, the bot-login filtering in `parseThreadsPage`, and the keep-versus-delete branches in `syncBase` and `deleteLocalBranch`, including worktree, dirty-state, operation-marker, and tip-equality checks.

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

- `src/ship/enforcement.ts`
- `src/ship/finding-comments.ts`
- `src/ship/finding-evidence.ts`
- `src/ship/findings.ts`
- `src/ship/git-safe-diff.ts`
- `src/ship/github.ts`
