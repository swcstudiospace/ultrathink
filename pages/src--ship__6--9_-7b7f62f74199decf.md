<!-- openwiki:v1 {"module":"src/ship (6/9)","sourcesHash":"f6afe2847e8c082151160b250c79ccdbbeb6bb224539bd7859f97ce4e2c1b83d","sourceSha":"1deae099d0bb6ad239f44ef696925855eabc8798","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the CI driver in `src/ship/muse-ci.ts` that reviews a pull request, reconciles findings across rounds, publishes a verdict check and comment, and arms auto-merge only after its gates pass; this page describes only part 1 of 2.

## Interface

Exported names in the visible part of `src/ship/muse-ci.ts`:

- `MuseCiInput`: run configuration requiring `cwd`, `repo`, and `prNumber`, with optional `headRef`, `config`, `maxRounds`, `timeoutMs`, `now`, `bot`, `configDriftNote`, and `reviewerSha`. Most behaviour is injectable through seams: `run`, `github`, `review`, `postCheck`, `postVerdict`, `saveProgress`, `postComment`, `readVerdict`, `readDispositionComments`, `syncWaveLabels`, `markerAuthorPermission`, `readjudicationSnapshot`, `readKbPack`, `postLineComments`, `hostSecretValues`, `securityStages`, `env`, `ciSuites`, `cp02Summary`, `armAutoMerge`, `sleepMs`, `failedChecks`, `inFlightReviewRuns`, and `prHeadOid`.
- `MuseCiOutcome`: a discriminated union of `merged`, `armed`, `blocked`, and `failed`, each carrying `headSha` and `rounds`, with `reason` on all but `merged`.
- `failedCheckNamesWithGh`: reads `statusCheckRollup` via `gh pr view` and delegates classification to `failedCheckNames` from `src/ship/github.ts`; returns `[]` on command failure or unparseable output.
- `runMuseCiReview`: the main async entry visible here; it wires defaults for every seam, performs the initial review, reconciles rounds, and defines the terminal publication path. Its body continues beyond the provided part.

Internal helpers visible here include `fixLoopSuspended`, `exitDegradedUncredentialed`, `armAutoMergeWithGh`, `waitForCiGreen`, `markerAuthorPermissionWithGh`, `readDispositionCommentsWithGh`, and `syncWaveLabelsWithGh`.

## Contracts

- `runMuseCiReview` calls `resolveFixLoopMaxRoundsInput` on `input.maxRounds` before any review work.
- Every `git` argv passing through the wrapped `run` is rebuilt: driver overrides from `trexGitConfigOverrideArgs` are inserted, caller `-c`/`--config`/`--config-env` entries whose keys match an override key or the coded dangerous-key pattern are dropped in all token forms, and `withSafeDiffFlags` is applied. Non-dangerous config tokens are passed through.
- TREX baselines (`trexNativeTaskCount`, `trexGitSurfaceDigest`, persisted-layer setup) are captured before the CI-suites session is created. The validated origin URL is derived from `trexExpectedRemoteUrl(input.repo)` rather than adopted from on-disk remote configuration when it mismatches.
- Ledger import requires `prior.repo === input.repo && prior.pr === input.prNumber`. Imported closures are re-derived via `rederiveImportedDispositions`; if that throws, non-open dispositions are reset to `open`, `roundResolved` is deleted, and cited comment ids are removed from `appliedDispositionCommentIds`.
- Disposition markers are authorised only when the resolved collaborator permission is exactly `admin` or `maintain`; unresolved or other values exclude the author. Permission resolution is attempted only for authors of comments containing a visible marker, and segment validation failure in `markerAuthorPermissionWithGh` returns `undefined`.
- Git revisions derived from ledger or model data are gated by a full-SHA pattern (`FULL_SHA`) and lowercased before use in `git ls-tree`, `git show`, `git fetch`, or `git diff`; non-matching heads produce no tree or diff evidence, leaving findings open.
- `waitForCiGreen` returns `green` immediately only for `passing` plus `MERGEABLE`; a `none` rollup counts as green only after 60 s of sustained absence and never when `allowNoChecks` is `false`. Head movement, non-`OPEN` state, `CONFLICTING`, `failing`, and deadline expiry each return a distinct non-green result.
- In `finishOutcome`, failure to post the verdict check returns `failed` before any merge step. A non-`completed` latest review, an unreadable fresh PR status, or `ciSuitesBlocked` also prevents arming. After a green CI wait, PR status is re-read and `mergeGate` is re-run before `armAndReport`.
- `exitDegradedUncredentialed` always returns `2`; it emits an `::error` workflow-command line with `%`, CR, and LF escaped, and posts the skipped check only when a head SHA can be resolved.

## Connections

`src/ship/muse-ci.ts` depends on `src/ship/findings.ts`, `src/ship/merge.ts`, `src/ship/github.ts`, `src/ship/muse-review.ts`, `src/ship/muse-fix-loop.ts`, `src/ship/muse-check.ts`, `src/ship/muse-verdict-comment.ts`, `src/ship/muse-work-order.ts`, `src/ship/muse-bot.ts`, `src/ship/security.ts`, `src/ship/ci-suites.ts`, `src/ship/review-hierarchy.ts`, `src/ship/kb-context.ts`, `src/ship/finding-evidence.ts`, `src/ship/finding-comments.ts`, `src/ship/findings-return.ts`, `src/ship/fix-loop-record.ts`, `src/ship/adjudication.ts`, `src/ship/sca.ts`, `src/ship/deep-decode.ts`, `src/ship/git-safe-diff.ts`, `src/ship/run.ts`, `src/ship/types.ts`, `src/ship/cp02/export.ts`, and `src/ship/trex/loop/loop.ts`, plus `src/continuum/policy.ts`, `src/continuum/session.ts`, `src/continuum/waves.ts`, `src/continuum/log.ts`, `src/wiki/context.ts`, `src/redact.ts`, and `src/github-app/oauth-store.ts`. Child processes are reached through the injected `Run` seam, defaulting to `defaultRun`.

## Review notes

- Check any change to the git-config stripping loop against combined short flags, `--config=` forms, `--` boundaries, and subcommand-position `-c` uses such as `git log -c`.
- Check that new ledger-import paths cannot carry a closure forward without re-derivation, and that failure still reopens rather than preserves dispositions.
- Check that heads reaching git commands still pass the full-SHA gate and that fetched heads remain restricted to `priorHeads`.
- Check that a head pushed by this run still gets `allowNoChecks: false` and that the post-wait gate re-check is not bypassed.
- Check that verdict-comment or line-comment failures remain logging-only while check-posting failure stays outcome-changing.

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

- `src/ship/muse-ci.ts`
