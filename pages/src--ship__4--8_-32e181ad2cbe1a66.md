<!-- openwiki:v1 {"module":"src/ship (4/8)","sourcesHash":"73ad1a073d1e796926f0071059556ea24c26ef5f446de5a4437cd56fc1efc693","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["src/ship/enforcement.ts","src/ship/finding-comments.ts","src/ship/finding-evidence.ts","src/ship/findings.ts","src/ship/git-safe-diff.ts","src/ship/github.ts","src/ship/greptile.ts"]} -->
# src/ship (4/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the ship workflow's finding ledger, driver scoring, stage-enforcement decisions, and GitHub and Greptile integrations for pull requests.

## Interface

- `src/ship/enforcement.ts` exports `decideEnforcement`, `stageEnforcement`, `isStageEnforcing`, constants `PILOT_EVIDENCE_SCHEMA` and `DEFAULT_PILOT_MAX_AGE_MS`, and types including `PilotEvidenceRecord`, `PilotStageEvidence`, `EnforcementInput`, `EnforcementDecision`, `StageEnforcement`, `EnforcementMode`, and `EnforcementReasonCode`. No caller is shown in the provided sources.
- `src/ship/findings.ts` exports the ledger model and operations: `Finding`, `FindingLedger`, `RawFinding`, `createLedger`, `reconcileRound`, `readjudicateLedger`, `applyDispositionMarkers`, `rederiveImportedDispositions`, `commentHasVisibleDispositionMarker`, `serialiseLedger`, `ledgerCommentBlock`, `parseLedgerFromComment`, `computeDriverScore`, `isOpenForScoring`, `normaliseSeverity`, `normaliseKind`, `findingTitle`, `findingMatchKey`, `normaliseFindingPath`, and `evidenceToken`, plus rubric and severity constants. Within the provided sources, `src/ship/finding-comments.ts` calls `isOpenForScoring`.
- `src/ship/finding-evidence.ts` exports `ChangedRanges`, `changedRangesFromDiff`, and `locationChanged`; `reconcileRound` in `src/ship/findings.ts` uses `locationChanged`.
- `src/ship/finding-comments.ts` exports `findingCommentBody`, `PostFindingCommentsResult`, and `postFindingLineComments`.
- `src/ship/git-safe-diff.ts` exports `SAFE_DIFF_FLAGS` and `withSafeDiffFlags`. No caller is shown in the provided sources.
- `src/ship/github.ts` exports `Github`, `ReviewThread`, `ReviewThreads`, `LocalBranchDelete`, `ReviewThreadsOptions`, `CODERABBIT_BOT_LOGINS`, `classifyChecks`, `failedCheckNames`, `parseThreadsPage`, and `createGithub`. Within the provided sources, `src/ship/greptile.ts` imports its `ReviewThread` and `ReviewThreads` types.
- `src/ship/greptile.ts` exports `GreptileRepo`, `GreptileLookup`, `findGreptileRepo`, `parseScore`, `openThreadComments`, `reviewPr`, `reviewCli`, `GREPTILE_SETUP`, and `runReview`.

## Contracts

- `decideEnforcement` returns stages in `SHIP_STAGE_KEYS` order. A stage is `enforcing` only when its accumulated reasons list is empty; otherwise it is `advisory`. Structurally invalid `now` or `maxPilotAgeMs` makes every stage advisory. Missing or invalid certificates, ledgers, or pilot records add global typed reasons; non-eligible certificate stages and live-ledger ineligibility also add reasons. Pilot checks add per-stage reasons for missing, duplicate, malformed, future, or stale evidence, and pilot evidence is checked against the validated certificate hash when that hash is available.
- `changedRangesFromDiff` records old-side ranges only when the old-side count is greater than zero; `locationChanged` returns `false` for missing ranges, a missing file entry, or an undefined line.
- `isOpenForScoring` treats `open` and `disputed` as open, treats `waived` and `false-positive` as open when no non-empty reason is present, and treats `addressed` and `superseded` as resolved. `computeDriverScore` deducts for open majors, deducts for open minors subject to `RUBRIC_V2.minorDeductionCap`, applies blocker and missing-required-stage caps in that order, and clamps the result to a minimum of zero after rounding to half-points.
- `reconcileRound` mutates the supplied ledger: matching open findings are re-raised, unmatched raw findings receive sequential `F-<​n>` ids, and unseen open findings become `addressed` only when the head differs and the cited line falls inside the changed ranges for their raising head. `ledger.lastRound` is raised to at least the supplied round.
- `readjudicateLedger` returns no closures when `snapshot.treeFiles` is undefined. It mutates only findings whose disposition is `open` and which have a location path, applying the rename, relocation-candidate, and confirmed-deletion branches shown in the source; it does not close a finding solely from file content.
- `applyDispositionMarkers` mutates matching findings and `ledger.appliedDispositionCommentIds` according to the visible-marker, author, reason, comment-id, and prior-disposition checks in the code. `rederiveImportedDispositions` reopens imported closures that its checks do not verify and rewrites `ledger.appliedDispositionCommentIds` from the retained set.
- `parseLedgerFromComment` returns `undefined` for missing, malformed, or invalid ledger blocks; when it succeeds, it recomputes `nextId` and `lastRound`, normalises stored location paths, prunes applied comment ids to those cited by marker closures, and omits imported `priorPaths`.
- `postFindingLineComments` skips findings that are not open for scoring, already have `lineCommentId`, or lack a path or starting line; it counts a posting as failed when the runner result has a non-zero exit code or does not yield a positive integer id, and otherwise assigns that id to the finding.
- `withSafeDiffFlags` returns an unchanged copy for non-`git` argv or non-patch subcommands; for listed patch subcommands it inserts both flags after the subcommand, removes existing ext-diff or textconv switches before any `--`, and leaves arguments from `--` onward unchanged.
- `classifyChecks` returns `"none"` for a non-array or empty rollup and when only gate checks are present, `"failing"` on the first failed non-gate entry, otherwise `"pending"` or `"passing"`. `failedCheckNames` collects names only from failed non-gate entries.
- `reviewPr` and `reviewCli` return `ReviewResult` values with statuses including `completed`, `failed`, `pending`, `unverified`, and `blocked` according to the branches shown; `runReview` selects the PR or CLI path based on the supplied client, lookup result, and CLI setup check.

## Connections

- `src/ship/enforcement.ts` depends on `eligibility` and `CalibrationRecord` from `src/review/calibration.ts`, certificate helpers from `src/ship/calibration/certificate.ts`, `SHIP_STAGE_KEYS` from `src/ship/stage-toggles.ts`, and `isRecord` from `src/shared.ts`.
- `src/ship/findings.ts` depends on `src/ship/finding-evidence.ts` and `GREPTILE_MAX_SCORE` from `src/ship/types.ts`.
- `src/ship/finding-comments.ts` depends on `src/ship/findings.ts`, `defaultRun` from `src/ship/run.ts`, and types from `src/ship/types.ts`.
- `src/ship/github.ts` depends on Node `fs` and `path`, `src/redact.ts`, `src/shared.ts`, `src/ship/muse-check.ts`, `src/ship/run.ts`, and `src/ship/types.ts`; its methods invoke the injected runner with `git` and `gh` argument arrays.
- `src/ship/greptile.ts` depends on `src/ship/github.ts` types, `defaultRun`, `src/ship/types.ts`, `src/greptile/tenant.ts`, `src/redact.ts`, `src/resilience/sleep.ts`, `src/shared.ts`, and `ToolCaller` from `src/track/create.ts`; it calls Greptile through that client or through the injected runner.

## Review notes

- Check that any new enforcement reason uses the closed `EnforcementReasonCode` vocabulary and reaches the correct global or per-stage list, and that roster order and `SHIP_STAGE_KEYS` membership remain consistent across certificate, pilot, and decision code.
- Check changes to matching, path normalisation, relocation aliases, or disposition-marker parsing against duplicate allocation, stale closures, replayed comments, and the imported-ledger validation and re-derivation paths.
- Check scoring changes against the caps' application order, rounding, required-stage roster, and the waived or false-positive reason requirement in both `isOpenForScoring` and ledger parsing.
- Check GitHub changes for the gate-check exclusion in both `classifyChecks` and `failedCheckNames`, the `prStatus` field-dropping retries, pagination and deadline exits in `reviewThreads`, and the worktree, dirty-state, operation-marker, and tip checks before local branch deletion.
- Check Greptile changes for stale-review handling, restart behaviour, thread-scan failure handling, score parsing bounds, and the distinction between statuses returned for listing failures, review failures, timeout, and setup problems.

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

- `src/ship/enforcement.ts`
- `src/ship/finding-comments.ts`
- `src/ship/finding-evidence.ts`
- `src/ship/findings.ts`
- `src/ship/git-safe-diff.ts`
- `src/ship/github.ts`
- `src/ship/greptile.ts`
