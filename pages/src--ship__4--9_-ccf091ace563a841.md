<!-- openwiki:v1 {"module":"src/ship (4/9)","sourcesHash":"e51a44a9e99067a27565ac8301358f98c2ab9149944fa159e40153f9afcf53aa","sourceSha":"52f3d1eaf5d85a527cca0baea68f0a54923036e1","sources":["src/ship/deep-decode.ts","src/ship/enforcement.ts","src/ship/finding-comments.ts","src/ship/finding-evidence.ts","src/ship/findings-return.ts","src/ship/findings.ts","src/ship/git-safe-diff.ts"]} -->
# src/ship (4/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` implements deep-encoded secret detection, per-stage enforcement decisions, the review-findings ledger and scoring, diff-based closure evidence, and GitHub comment posting for findings.

## Interface

- `src/ship/deep-decode.ts` exports `rot13`, `base32Decode`, `escapeDecode`, `hexDecode`, `base64Decode`, `reverseText`, `findDeepSecret`, and `DeepSecretVerdict`. `findDeepSecret` internally drives the other decoders via `WORD_STEPS`; no external caller is shown in the given source.
- `src/ship/enforcement.ts` exports `PILOT_EVIDENCE_SCHEMA`, `DEFAULT_PILOT_MAX_AGE_MS`, `PilotStageEvidence`, `PilotEvidenceRecord`, `EnforcementMode`, `EnforcementReasonCode`, `EnforcementReason`, `StageEnforcement`, `EnforcementDecision`, `EnforcementInput`, `decideEnforcement`, `stageEnforcement`, and `isStageEnforcing`.
- `src/ship/finding-comments.ts` exports `findingCommentBody`, `PostFindingCommentsResult`, and `postFindingLineComments`, which posts through the injected or default `Run`.
- `src/ship/finding-evidence.ts` exports `ChangedRanges`, `changedRangesFromDiff`, `locationChanged`, `addedLinesFromDiff`, and `addedCodeLine`.
- `src/ship/findings-return.ts` exports `sanitiseCommitAuthor`, `resolveReturnAddressee`, `buildFindingsReturnBundle`, and `postFindingsReturnComment`.
- `src/ship/findings.ts` exports the finding and ledger types, `RUBRIC_VERSION`, `RUBRIC_V2`, severity/kind constants and normalisers, `isOpenForScoring`, `computeDriverScore`, `createLedger`, `reconcileRound`, `readjudicateLedger`, `applyDispositionMarkers`, `rederiveImportedDispositions`, `commentHasVisibleDispositionMarker`, `serialiseLedger`, `ledgerCommentBlock`, `parseLedgerFromComment`, and path/token helpers.
- `src/ship/git-safe-diff.ts` exports `SAFE_DIFF_FLAGS` and `withSafeDiffFlags`.

## Contracts

- `findDeepSecret` in `src/ship/deep-decode.ts` returns `leak`, `clean`, or `unfinished`; exceeding the injected deadline or `charBudget` returns `unfinished`. Short secrets use literal matching, longer normalised secrets use 4-character tiled pieces, and pieces below `MIN_PIECE` are not tiled except as a trailing tail in `isTiled`.
- `decideEnforcement` in `src/ship/enforcement.ts` returns all stages in `SHIP_STAGE_KEYS` order. Any global or per-stage reason makes that stage `advisory`; `enforcing` occurs only with zero reasons. Malformed `now` or `maxPilotAgeMs` makes every stage advisory.
- `postFindingLineComments` in `src/ship/finding-comments.ts` skips findings that are not open for scoring, already have `lineCommentId`, or lack `location.path`/`lineStart`; a failed `gh` call increments `failed` and does not set `lineCommentId`.
- `changedRangesFromDiff` in `src/ship/finding-evidence.ts` records only old-side ranges with count > 0; `locationChanged` returns `false` for missing ranges or undefined line. `addedCodeLine` rejects lines under 12 non-space characters or matching `COMMENT_ONLY`.
- `reconcileRound` in `src/ship/findings.ts` allocates `F-<​nextId>` only for unmatched raws, reuses open/disputed records by match key, prior-path alias, or `namesRecord`, and marks an unseen open finding `addressed` only via a qualifying reviewer claim verified by `addedCodeLine` or via `locationChanged` on its cited line.
- `parseLedgerFromComment` in `src/ship/findings.ts` uses only the last ledger block, returns `undefined` on invalid shape, recomputes `nextId` and `lastRound` from validated findings, drops imported `priorPaths`, and prunes `appliedDispositionCommentIds` to ids cited by marker closures.
- `withSafeDiffFlags` in `src/ship/git-safe-diff.ts` changes only `git` invocations whose subcommand is in `PATCH_SUBCOMMANDS`; it inserts `SAFE_DIFF_FLAGS` after the subcommand and removes caller `ext-diff`/`textconv` switches before `--`.

## Connections

- `src/ship/enforcement.ts` depends on `eligibility` from `../review/calibration.ts`, certificate helpers from `./calibration/certificate.ts`, stage keys from `./stage-toggles.ts`, and `isRecord` from `../shared.ts`.
- `src/ship/findings.ts` depends on `node:zlib`, `src/ship/finding-evidence.ts`, and `GREPTILE_MAX_SCORE` from `src/ship/types.ts`.
- `src/ship/finding-comments.ts` depends on `src/ship/findings.ts`, `src/ship/run.ts`, and `src/ship/types.ts`; `src/ship/findings-return.ts` depends on `../redact.ts`, `src/ship/findings.ts`, `src/ship/run.ts`, and `src/ship/types.ts`.
- `src/ship/deep-decode.ts` and `src/ship/git-safe-diff.ts` show no project imports in the given source; `deep-decode.ts` uses `Buffer` and `setImmediate`.

## Review notes

- Check decoder changes in `src/ship/deep-decode.ts` for termination, budget/deadline yields, and printable-output guards in `base32Decode` and `base64Decode`.
- Check any change to `RUBRIC_V2`, `isOpenForScoring`, or `computeDriverScore` in `src/ship/findings.ts` against caps, deductions, and required-stage handling.
- Check ledger import/export changes for strict validation in `parseLedgerFromComment`, evidence-shape requirements, and gzip size limits in `serialiseLedger`.
- Check marker handling in `applyDispositionMarkers` and `linesOutsideFences` for fence, HTML-comment, blockquote, author, and reason gates.
- Check `withSafeDiffFlags` argument parsing against value-taking git globals and `--` pathspecs.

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
- `src/ship/git-safe-diff.ts`
