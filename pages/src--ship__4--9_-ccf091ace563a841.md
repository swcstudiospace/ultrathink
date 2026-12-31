<!-- openwiki:v1 {"module":"src/ship (4/9)","sourcesHash":"7d545cd1942b88c2b3137f3eaf13bcaf6ba7932e5c2ddbeeeb6835ab0c19b308","sourceSha":"7aa74311fae6a61dd29570281cc5f705ee0cd73c","sources":["src/ship/deep-decode.ts","src/ship/diff-risk.ts","src/ship/enforcement.ts","src/ship/finding-clusters.ts","src/ship/finding-comments.ts","src/ship/finding-evidence.ts","src/ship/findings-return.ts","src/ship/findings.ts"]} -->
# src/ship (4/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` implements review findings, scoring, risk routing, enforcement decisions, and secret-leak detection for the ship pipeline.

## Interface

Exports are grouped by file. `src/ship/findings.ts` exports the ledger model (`Finding`, `FindingLedger`, `FindingsReturnRecord`, `createLedger`), scoring (`RUBRIC_VERSION`, `RUBRIC_V2`, `computeDriverScore`, `isOpenForScoring`, `normaliseSeverity`, `normaliseKind`), reconciliation (`reconcileRound`, `readjudicateLedger`, `reverifyLedger`, `applyDispositionMarkers`, `rederiveImportedDispositions`), and serialisation (`serialiseLedger`, `ledgerCommentBlock`, `parseLedgerFromComment`, `FINDINGS_LEDGER_MARKER`). `src/ship/finding-evidence.ts` exports `changedRangesFromDiff`, `locationChanged`, `addedLinesFromDiff`, and `addedCodeLine`, called by `reconcileRound` in `src/ship/findings.ts`. `src/ship/finding-clusters.ts` exports `clusterFindings`, `variantClusters`, `clusterSummaryLines`, `escapeInlineText`, `titleSignature`, `rootCauseKey`, and `severityRank`; `escapeInlineText` is called by `renderReviewRoute` in `src/ship/diff-risk.ts`. That file also exports `isSensitivePath`, `assessDiffRisk`, `routeReview`, and `renderReviewRoute`. `src/ship/enforcement.ts` exports `decideEnforcement`, `stageEnforcement`, and `isStageEnforcing`. `src/ship/deep-decode.ts` exports `rot13`, `base32Decode`, `escapeDecode`, `hexDecode`, `base64Decode`, `reverseText`, and `findDeepSecret`. `src/ship/finding-comments.ts` exports `findingCommentBody` and `postFindingLineComments`; `src/ship/findings-return.ts` exports `sanitiseCommitAuthor`, `resolveReturnAddressee`, `buildFindingsReturnBundle`, and `postFindingsReturnComment`. No callers outside these files are shown in the given sources.

## Contracts

`findDeepSecret` in `src/ship/deep-decode.ts` returns `"clean"`, `"leak"`, or `"unfinished"`; it returns `"unfinished"` when the deadline passes or `decodedChars` exceeds `charBudget`, and `"clean"` only after every unique word is expanded through `WORD_STEPS` and the tiled-secret check in both word orders runs. Pieces shorter than `MIN_PIECE` (4) are ignored for tiling. `assessDiffRisk` in `src/ship/diff-risk.ts` computes `tier` from points and overrides: any open blocker, at least two sensitive paths, or one sensitive path with at least three prior open findings yields `"critical"`; a truncated file list floors `"low"`/`"standard"` at `"high"`. `decideEnforcement` in `src/ship/enforcement.ts` returns every stage in `SHIP_STAGE_KEYS` as `"advisory"` with typed `EnforcementReason` entries on any missing, malformed, stale, future-dated, or certificate-mismatched input; a stage is `"enforcing"` only when its reason list is empty. `computeDriverScore` in `src/ship/findings.ts` deducts 1 per open major and 0.5 per open minor capped at 2, caps at 2 with any open blocker, and caps at 4 when a stage in `RUBRIC_V2.requiredStages` has no `"ran"` record. `isOpenForScoring` treats `"waived"`/`"false-positive"` as resolved only with a non-empty `reason`. `reconcileRound` marks a finding `"addressed"` only when its cited line appears in changed ranges or a reviewer claim matches an added code line; absence alone does not close it. `parseLedgerFromComment` returns `undefined` on any shape, evidence-format, or `findingsReturn` validation failure. `postFindingLineComments` in `src/ship/finding-comments.ts` counts failures instead of throwing and mutates `lineCommentId` on success. `postFindingsReturnComment` in `src/ship/findings-return.ts` returns `{ ok: false }` on bad repo/PR shape or non-zero `gh` exit.

## Connections

`src/ship/findings.ts` depends on `src/ship/finding-evidence.ts` and `GREPTILE_MAX_SCORE` from `src/ship/types.ts`, plus `node:zlib`. `src/ship/diff-risk.ts` depends on `src/ship/finding-clusters.ts`, `src/ship/findings.ts`, and `PANEL_LENSES` from `src/ship/panel/brief.ts`. `src/ship/enforcement.ts` depends on `eligibility` from `src/review/calibration.ts`, certificate helpers from `src/ship/calibration/certificate.ts`, `SHIP_STAGE_KEYS` from `src/ship/stage-toggles.ts`, and `isRecord` from `src/shared.ts`. `src/ship/finding-comments.ts` and `src/ship/findings-return.ts` depend on `defaultRun`/`Run` from `src/ship/run.ts` and `src/ship/types.ts`; the latter also uses `redactSecrets` from `src/redact.ts`. `src/ship/deep-decode.ts` uses `Buffer` and `setImmediate` only.

## Review notes

Check threshold and cap changes in `src/ship/diff-risk.ts` and `RUBRIC_V2` in `src/ship/findings.ts` against every tier/score branch. In `src/ship/findings.ts`, verify any change to `reconcileRound`, `readjudicateLedger`, or `reverifyLedger` preserves the anchor-pinning and unverified-relocation branches, and that `parseLedgerFromComment` validation stays aligned with what `serialiseLedger` and the disposition writers emit. In `src/ship/finding-clusters.ts`, confirm `severityRank` still follows `FINDING_SEVERITIES` order and `clusterSummaryLines` budget fallbacks still name every variant cluster. In `src/ship/enforcement.ts`, confirm new reason codes are added to `EnforcementReasonCode` and every gate still appends rather than throws. In `src/ship/deep-decode.ts`, check any new entry in `WORD_STEPS` for termination and its effect on `decodedChars` accounting.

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
- `src/ship/diff-risk.ts`
- `src/ship/enforcement.ts`
- `src/ship/finding-clusters.ts`
- `src/ship/finding-comments.ts`
- `src/ship/finding-evidence.ts`
- `src/ship/findings-return.ts`
- `src/ship/findings.ts`
