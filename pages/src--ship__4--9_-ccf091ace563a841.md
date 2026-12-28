<!-- openwiki:v1 {"module":"src/ship (4/9)","sourcesHash":"fa8fd661ab5ed58b91ba4b68897810f27e8c97298626ad0de09dd1cd08559ecb","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/ship/deep-decode.ts","src/ship/enforcement.ts","src/ship/finding-comments.ts","src/ship/finding-evidence.ts","src/ship/findings.ts","src/ship/git-safe-diff.ts"]} -->
# src/ship (4/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements review findings, their ledger and scoring, and supporting credential-leak, enforcement, and safe-diff checks for shipping.

## Interface

- `src/ship/deep-decode.ts` exports `rot13`, `base32Decode`, `escapeDecode`, `hexDecode`, `base64Decode`, `reverseText`, `findDeepSecret`, and `DeepSecretVerdict`.
- `src/ship/enforcement.ts` exports `PILOT_EVIDENCE_SCHEMA`, `DEFAULT_PILOT_MAX_AGE_MS`, `decideEnforcement`, `stageEnforcement`, `isStageEnforcing`, and the `PilotEvidenceRecord`, `EnforcementInput`, `EnforcementDecision`, `StageEnforcement`, `EnforcementReason`, and related types.
- `src/ship/finding-comments.ts` exports `findingCommentBody` and `postFindingLineComments`, returning `PostFindingCommentsResult`.
- `src/ship/finding-evidence.ts` exports `ChangedRanges`, `changedRangesFromDiff`, `locationChanged`, `addedLinesFromDiff`, and `addedCodeLine`.
- `src/ship/findings.ts` exports finding and ledger types, `RUBRIC_VERSION`, `RUBRIC_V2`, `FINDING_SEVERITIES`, `FINDING_KINDS`, `isOpenForScoring`, `computeDriverScore`, `normaliseSeverity`, `normaliseKind`, `findingTitle`, `findingMatchKey`, `createLedger`, `reconcileRound`, `normaliseFindingPath`, `evidenceToken`, `readjudicateLedger`, `commentHasVisibleDispositionMarker`, `applyDispositionMarkers`, `rederiveImportedDispositions`, `serialiseLedger`, `ledgerCommentBlock`, `parseLedgerFromComment`, and `FINDINGS_LEDGER_MARKER`.
- `src/ship/git-safe-diff.ts` exports `SAFE_DIFF_FLAGS` and `withSafeDiffFlags`.
- No callers outside these files are shown. Internally, `src/ship/findings.ts` calls `addedCodeLine` and `locationChanged`, `src/ship/finding-comments.ts` calls `isOpenForScoring`, and `src/ship/enforcement.ts` calls `eligibility`, `calibrationCertificateHash`, and `isRecord`.

## Contracts

- `findDeepSecret` in `src/ship/deep-decode.ts` splits text on whitespace, applies its decoder steps repeatedly until no new form appears, and returns `"leak"`, `"clean"`, or `"unfinished"`. It returns `"unfinished"` when the injected deadline passes or decoded characters exceed the budget. Individual decoders return the original run when output is non-printable, has invalid length, or has non-zero leftover base32 bits.
- `decideEnforcement` in `src/ship/enforcement.ts` returns stages in `SHIP_STAGE_KEYS` order. A stage is `"enforcing"` only when its accumulated reasons list is empty; missing, malformed, stale, future-dated, duplicate, or certificate-mismatched inputs add typed reasons and produce `"advisory"`. Invalid `now` or `maxPilotAgeMs` makes every stage advisory with `malformed-input`.
- `postFindingLineComments` in `src/ship/finding-comments.ts` skips findings that are not open for scoring, already have `lineCommentId`, or lack a path or starting line. It sets `lineCommentId` only when the runner returns exit code 0 and a positive integer ID; otherwise it increments `failed` and continues.
- `changedRangesFromDiff` in `src/ship/finding-evidence.ts` records only old-side line ranges with count greater than zero. `locationChanged` returns false for missing ranges or an undefined line, and `addedCodeLine` returns false for short or comment-only quoted lines.
- `isOpenForScoring` in `src/ship/findings.ts` counts `open` and `disputed` findings, counts `waived` and `false-positive` findings without a non-empty reason, and excludes `addressed` and `superseded` findings. `computeDriverScore` deducts for open majors and minors, applies blocker and missing-stage caps, rounds to the nearest 0.5, and floors the result at 0.
- `parseLedgerFromComment` in `src/ship/findings.ts` returns `undefined` for missing or invalid ledger data, validates finding fields, recomputes `nextId` and `lastRound`, canonicalises location paths, clears imported `priorPaths`, and prunes applied comment IDs to IDs cited by eligible disposition evidence.
- `withSafeDiffFlags` in `src/ship/git-safe-diff.ts` inserts `--no-ext-diff` and `--no-textconv` after recognised patch-rendering subcommands, removes caller-supplied ext-diff or textconv switches before `--`, and otherwise returns a copy of the input.

## Connections

- `src/ship/deep-decode.ts` uses the global `Buffer` for hex and base64 decoding.
- `src/ship/enforcement.ts` depends on `eligibility` from `../review/calibration.ts`, certificate helpers from `./calibration/certificate.ts`, stage keys from `./stage-toggles.ts`, and `isRecord` from `../shared.ts`.
- `src/ship/finding-comments.ts` depends on finding types and `isOpenForScoring` from `./findings.ts`, a runner from `./run.ts`, and `Run` from `./types.ts`; it invokes `gh api` through that runner.
- `src/ship/findings.ts` depends on `node:zlib`, evidence helpers from `./finding-evidence.ts`, and `GREPTILE_MAX_SCORE` from `./types.ts`.
- `src/ship/finding-evidence.ts` and `src/ship/git-safe-diff.ts` have no imports in the shown source; they operate on supplied diff text and argument arrays respectively.

## Review notes

- Check decoder changes for printable-output checks, invalid-run fallback, termination of repeated word decoding, deadline yielding, and character-budget handling in `src/ship/deep-decode.ts`.
- Check changes to validation order, duplicate handling, freshness comparisons, certificate-hash binding, and reason accumulation in `src/ship/enforcement.ts`, since any added reason prevents enforcement.
- Check diff-parser changes in `src/ship/finding-evidence.ts` for old-side versus new-side lines, pure insertions, file-header handling, and quoted or otherwise unmatched paths.
- Check ledger changes in `src/ship/findings.ts` for matching keys, path normalisation, closure evidence, marker visibility outside fences and comments, imported-disposition verification, serialisation limits, and strict parsing.
- Check subcommand and global-option parsing in `src/ship/git-safe-diff.ts` so flags are inserted only for patch-rendering commands and arguments after `--` remain unchanged.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/escalation.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/review-nodes.ts`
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

## Files

- `src/ship/deep-decode.ts`
- `src/ship/enforcement.ts`
- `src/ship/finding-comments.ts`
- `src/ship/finding-evidence.ts`
- `src/ship/findings.ts`
- `src/ship/git-safe-diff.ts`
