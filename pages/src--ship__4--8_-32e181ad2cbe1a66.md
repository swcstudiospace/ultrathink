<!-- openwiki:v1 {"module":"src/ship (4/8)","sourcesHash":"009b68f9b81f08ad09db5136f4e029bd1deb8db12626376a8ba79ad31ee1cfa3","sourceSha":"c33dec7bab793eda6d4739bba6530903e78a9b49","sources":["src/ship/enforcement.ts","src/ship/finding-comments.ts","src/ship/finding-evidence.ts","src/ship/findings.ts","src/ship/git-safe-diff.ts","src/ship/github.ts"]} -->
# src/ship (4/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` decides whether ship stages may enforce, manages review findings and their ledger, derives change evidence from diffs, and wraps `git` and `gh` operations used by the driver.

## Interface

- `src/ship/enforcement.ts` exports `PILOT_EVIDENCE_SCHEMA`, `DEFAULT_PILOT_MAX_AGE_MS`, `PilotStageEvidence`, `PilotEvidenceRecord`, `EnforcementMode`, `EnforcementReasonCode`, `EnforcementReason`, `StageEnforcement`, `EnforcementDecision`, `EnforcementInput`, `decideEnforcement`, `stageEnforcement`, and `isStageEnforcing`.
- `src/ship/finding-comments.ts` exports `findingCommentBody`, `PostFindingCommentsResult`, and `postFindingLineComments`, which posts through an injected or default `Run`.
- `src/ship/finding-evidence.ts` exports `ChangedRanges`, `changedRangesFromDiff`, `locationChanged`, `addedLinesFromDiff`, and `addedCodeLine`.
- `src/ship/findings.ts` exports the finding and ledger types, `RUBRIC_VERSION`, `RUBRIC_V2`, severity and kind constants, `isOpenForScoring`, `computeDriverScore`, `normaliseSeverity`, `normaliseKind`, `findingTitle`, `findingMatchKey`, `createLedger`, `reconcileRound`, `normaliseFindingPath`, `evidenceToken`, `readjudicateLedger`, `commentHasVisibleDispositionMarker`, `applyDispositionMarkers`, `rederiveImportedDispositions`, `FINDINGS_LEDGER_MARKER`, `serialiseLedger`, `ledgerCommentBlock`, and `parseLedgerFromComment`.
- `src/ship/git-safe-diff.ts` exports `SAFE_DIFF_FLAGS` and `withSafeDiffFlags`.
- `src/ship/github.ts` exports `ReviewThread`, `ReviewThreads`, `LocalBranchDelete`, `Github`, `ReviewThreadsOptions`, `CODERABBIT_BOT_LOGINS`, `classifyChecks`, `failedCheckNames`, `parseThreadsPage`, and `createGithub`. External callers are not shown in the provided sources.

## Contracts

- `decideEnforcement` returns `advisory` for a stage whenever any collected reason applies; `enforcing` occurs only when certificate, live-ledger, and per-stage pilot checks produce no reasons. Invalid `now` or `maxPilotAgeMs`, missing or malformed certificate, ledger, or pilot data, certificate-stage ineligibility, pilot hash mismatch, and missing, malformed, duplicate, stale, or future pilot evidence each add typed reasons. Certificate validation rejects unknown or duplicate stages, missing required stages, inconsistent `certified` and ledger flags, and values whose hash computation throws.
- `isOpenForScoring` treats `open` and `disputed` findings as open; `waived` and `false-positive` findings count as resolved only with a non-empty reason; `addressed` and `superseded` do not score. `computeDriverScore` deducts for open majors and minors, caps the minor deduction, applies blocker and missing-required-stage caps, clamps below at zero, and rounds to half-point steps.
- `reconcileRound` allocates new IDs from `ledger.nextId`, reuses open or disputed records by match key or prior paths, and marks an unseen open finding `addressed` only when its head changed and either its cited line changed or a permitted reviewer claim matches an added code line. Findings without a line are not auto-addressed by that line check, and findings carrying unverified-relocation evidence are excluded from silence-based closure.
- `readjudicateLedger` returns no closures when `treeFiles` is absent. It supersedes an open located finding only when its path is absent from the tree and confirmed deleted, with no same-basename added relocation candidate; confirmed renames retarget the finding, while relocation candidates add aliases and leave it open.
- `applyDispositionMarkers` ignores markers inside the visibility rules implemented by `linesOutsideFences`, skips verdict comments, requires allowlisted authors, and requires waived or false-positive reasons of at least 10 characters and two words. Comment IDs are recorded only when a marker from that comment applied or was already satisfied and no marker in the comment was ignored.
- `parseLedgerFromComment` uses the last ledger block, rejects malformed records and closure evidence shapes, recomputes `nextId` and `lastRound`, prunes applied marker IDs to cited IDs, normalises locations, and drops imported `priorPaths`.
- `changedRangesFromDiff` records only old-side ranges with count greater than zero; pure insertions record none. `addedCodeLine` requires an exact added-line match, at least 12 non-whitespace characters, and a non-comment-only line.
- `withSafeDiffFlags` changes only listed patch-rendering subcommands, inserts the two flags after the subcommand, removes earlier ext-diff or textconv switches before `--`, and returns other argv arrays unchanged.
- `createGithub` methods generally return `undefined` or `{ ok: false, error }` on failed or unparseable commands rather than throwing in the shown code. `reviewThreads` fails on malformed pages, repeated cursors, deadline expiry, or more than 20 pages.

## Connections

- `src/ship/enforcement.ts` depends on `eligibility` and `CalibrationRecord` from `src/review/calibration.ts`, certificate hashing and schema from `src/ship/calibration/certificate.ts`, stage keys from `src/ship/stage-toggles.ts`, and `isRecord` from `src/shared.ts`.
- `src/ship/finding-comments.ts` depends on `src/ship/findings.ts`, `src/ship/run.ts`, and `src/ship/types.ts`.
- `src/ship/findings.ts` depends on `node:zlib`, `src/ship/finding-evidence.ts`, and `GREPTILE_MAX_SCORE` from `src/ship/types.ts`.
- `src/ship/github.ts` depends on `node:fs`, `node:path`, `src/redact.ts`, `src/shared.ts`, `src/ship/muse-check.ts`, `src/ship/run.ts`, and `src/ship/types.ts`, and invokes `git` and `gh` through `Run`.
- `src/ship/finding-evidence.ts` and `src/ship/git-safe-diff.ts` have no imports in the provided sources.

## Review notes

- Check that any new enforcement failure adds a closed-vocabulary reason and still yields `advisory`, and that pilot checks remain bound to stage, certificate hash, and freshness window.
- Check scoring changes against `RUBRIC_V2`, disposition-reason handling, and the distinction between disappearance and diff-backed closure in `reconcileRound`.
- Check path normalisation, case handling, prior-path aliases, and relocation-candidate handling together; they jointly determine identity and closure.
- Check marker visibility, author allowlisting, reason sufficiency, verdict-comment exclusion, and applied-ID recording together when changing disposition parsing.
- Check ledger serialisation size fallbacks and strict parse validation together so emitted ledgers remain readable and imported fields remain recomputed or pruned.
- Check `withSafeDiffFlags` against global git options, `--` separators, and non-patch subcommands; check `isGateCheck`, check classification, thread pagination, deadline handling, and branch-deletion guards when changing `src/ship/github.ts`.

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
