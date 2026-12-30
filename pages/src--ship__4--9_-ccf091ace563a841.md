<!-- openwiki:v1 {"module":"src/ship (4/9)","sourcesHash":"e7e24af847f0f8c318a64d1b2ad1babe029fd3551823f3a5fcd9a3b089706a17","sourceSha":"1101a8227b64fd3315a3615bbee8f240d4cfd9b2","sources":["src/ship/deep-decode.ts","src/ship/enforcement.ts","src/ship/finding-comments.ts","src/ship/finding-evidence.ts","src/ship/findings-return.ts","src/ship/findings.ts","src/ship/fix-loop-record.ts","src/ship/fix-loop-rules.ts","src/ship/git-safe-diff.ts"]} -->
# src/ship (4/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the ship pipeline's review findings, scoring, enforcement decisions, fix-loop state, and credential-leak detection.

## Interface

`src/ship/deep-decode.ts` exports `rot13`, `base32Decode`, `escapeDecode`, `hexDecode`, `base64Decode`, `reverseText`, and `findDeepSecret(text, secrets, deadline, charBudget?)`, which returns a `DeepSecretVerdict`. `src/ship/enforcement.ts` exports `decideEnforcement`, `stageEnforcement`, `isStageEnforcing`, `PILOT_EVIDENCE_SCHEMA`, `DEFAULT_PILOT_MAX_AGE_MS`, and the pilot, reason, and decision types. `src/ship/finding-comments.ts` exports `findingCommentBody` and `postFindingLineComments`; `src/ship/finding-evidence.ts` exports `changedRangesFromDiff`, `locationChanged`, `addedLinesFromDiff`, `addedCodeLine`, and `ChangedRanges`. `src/ship/findings-return.ts` exports `sanitiseCommitAuthor`, `resolveReturnAddressee`, `buildFindingsReturnBundle`, and `postFindingsReturnComment`. `src/ship/findings.ts` exports the finding and ledger types, `RUBRIC_VERSION`, `RUBRIC_V2`, severity and kind lists and defaults, `isOpenForScoring`, `computeDriverScore`, `normaliseSeverity`, `normaliseKind`, `findingTitle`, `findingMatchKey`, `createLedger`, `reconcileRound`, `normaliseFindingPath`, `evidenceToken`, `readjudicateLedger`, `reverifyLedger`, `commentHasVisibleDispositionMarker`, `applyDispositionMarkers`, `rederiveImportedDispositions`, `serialiseLedger`, `ledgerCommentBlock`, `parseLedgerFromComment`, and `FINDINGS_LEDGER_MARKER`. `src/ship/fix-loop-record.ts` exports `FIX_LOOP_RECORD_MARKER`, `fixLoopRecordBlock`, `parseFixLoopRecord`, and `resumePoint`. `src/ship/fix-loop-rules.ts` exports `openFixLoop`, `withRound`, `latestRound`, `settle`, `judgeReview`, and `judgeFix`. `src/ship/git-safe-diff.ts` exports `SAFE_DIFF_FLAGS` and `withSafeDiffFlags`. Callers outside these files are not shown, except where one file below imports another.

## Contracts

`findDeepSecret` in `src/ship/deep-decode.ts` splits text on whitespace, closes each distinct word under the six decoders, and returns `"unfinished"` when the deadline or decoded-character budget is exceeded; pieces shorter than four characters are excluded from its piece matching, and literal matching is case-insensitive on the lowercased form. `decideEnforcement` in `src/ship/enforcement.ts` returns `enforcing` for a stage only when no global or per-stage reasons were collected; missing, malformed, stale, future-dated, duplicated, or certificate-mismatched inputs produce typed reasons and `advisory`. `postFindingLineComments` in `src/ship/finding-comments.ts` skips findings that are not open for scoring, already have `lineCommentId`, or lack a path or starting line, counts non-zero exits and non-positive non-integer ids as failures, and sets `lineCommentId` only on success. `changedRangesFromDiff` in `src/ship/finding-evidence.ts` records only old-side hunk ranges with count greater than zero, and `locationChanged` returns false for missing ranges or an undefined line; `addedCodeLine` rejects trimmed lines under 12 non-space characters and comment-only lines. `postFindingsReturnComment` in `src/ship/findings-return.ts` returns `{ ok: false }` for a repo not matching `owner/repo` shape, a non-positive non-integer PR number, a non-zero exit, or a non-positive non-integer returned id. In `src/ship/findings.ts`, `isOpenForScoring` treats `waived` and `false-positive` as resolved only with a non-empty reason; `computeDriverScore` deducts 1 per open major and 0.5 per open minor capped at 2, caps at 2 with any open blocker and at 4 when a required stage has no `ran` record, and rounds to half steps at a floor of 0. `reconcileRound` re-raises matched findings without allocating a new id, addresses an unseen open finding only via a verified reviewer claim through `addedCodeLine` or a changed cited line, and never auto-addresses findings without a line. `applyDispositionMarkers` honours only markers outside fences, blockquotes, indented code, and HTML comments from allowlisted authors, requires a reason of at least 10 characters and two words for `waived` and `false-positive`, and records a comment id only when a marker applied or was already satisfied and none in that comment was ignored. `parseLedgerFromComment` uses only the last ledger block, validates every finding field, evidence shape, and the findings-return record, recomputes `nextId` and `lastRound` from the records, prunes applied comment ids to those cited by marker closures, and drops imported `priorPaths`. `parseFixLoopRecord` in `src/ship/fix-loop-record.ts` returns undefined for a missing or malformed block, a repo or PR mismatch, or a round count below the ledger's `lastRound`. `withSafeDiffFlags` in `src/ship/git-safe-diff.ts` inserts the two flags after a listed patch-rendering subcommand, removes caller spellings of the ext-diff and textconv switches before any `--`, and returns other argv unchanged.

## Connections

`src/ship/enforcement.ts` imports `eligibility` and `CalibrationRecord` from `../review/calibration.ts`, certificate helpers and types from `./calibration/certificate.ts`, `SHIP_STAGE_KEYS` from `./stage-toggles.ts`, and `isRecord` from `../shared.ts`. `src/ship/finding-comments.ts` and `src/ship/findings-return.ts` use `Finding` from `./findings.ts` and `defaultRun` and `Run` from `./run.ts` and `./types.ts`; the latter also imports `redactSecrets` from `../redact.ts`. `src/ship/findings.ts` uses `addedCodeLine`, `locationChanged`, and `ChangedRanges` from `./finding-evidence.ts`, `GREPTILE_MAX_SCORE` from `./types.ts`, and `gzipSync` and `gunzipSync` from `node:zlib`. `src/ship/fix-loop-record.ts` imports `isRecord` from `../shared.ts`, finding types from `./findings.ts`, `ReviewedRound` from `./fix-loop-rules.ts`, review types from `./types.ts`, and zlib functions. `src/ship/fix-loop-rules.ts` imports types from `./muse-fix-loop.ts`, `./review-continuum.machine.ts`, `FIX_LOOP_MAX_ROUNDS_ENV` from `./round-cap.ts`, and types from `./types.ts`, and fingerprints heads through an injected `Run`. `src/ship/deep-decode.ts` and `src/ship/git-safe-diff.ts` show no project imports; `deep-decode.ts` uses `Buffer` and yields with `setImmediate`.

## Review notes

Check decoder changes in `src/ship/deep-decode.ts` for termination, printable-output rejection, and budget and deadline exits, since the search expands a growing set of forms. Check any change to thresholds, caps, or required stages in `src/ship/findings.ts` against `computeDriverScore`, and any change to matching, relocation, or closure evidence against duplicate allocation and silence-based addressing in `reconcileRound`, `readjudicateLedger`, and `reverifyLedger`. Check validation changes in `src/ship/enforcement.ts`, `src/ship/findings.ts`, and `src/ship/fix-loop-record.ts` for inputs that previously returned `advisory` or `undefined` becoming accepted. Check path handling across `normaliseFindingPath`, diff parsing in `src/ship/finding-evidence.ts`, and `withSafeDiffFlags` for case, separator, and `--` boundary handling.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/escalation.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/review-nodes.ts`
- `services/review-app/watchdog.ts`
- `src/claude/hook.ts`
- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/ship.ts`
- `src/continuum/actor-system.ts`
- `src/continuum/cli.ts`
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`

## Files

- `src/ship/deep-decode.ts`
- `src/ship/enforcement.ts`
- `src/ship/finding-comments.ts`
- `src/ship/finding-evidence.ts`
- `src/ship/findings-return.ts`
- `src/ship/findings.ts`
- `src/ship/fix-loop-record.ts`
- `src/ship/fix-loop-rules.ts`
- `src/ship/git-safe-diff.ts`
