<!-- openwiki:v1 {"module":"src/ship (8/12)","sourcesHash":"63deef6fe857286fe1afb331eebb99117e27ca904fd996777f0cbcd93820bfd8","sourceSha":"cf1de382ae17b3efdff6ec9850ba6787084ec681","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (8/12)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/ship/muse-ci.ts` (part 1 of 2) implements the per-PR review driver that reviews a head, maintains a findings ledger across rounds, and publishes a verdict check before any merge hand-off.

## Interface

- `runMuseCiReview(input: MuseCiInput): Promise<​MuseCiOutcome>` is the main entry shown. `MuseCiOutcome` is a discriminated union: `merged`, `armed`, `blocked`, or `failed`, each carrying `headSha` and `rounds`, with `reason` on all but `merged`.
- `MuseCiInput` requires `cwd`, `repo`, and `prNumber`; optional fields include `headRef`, `config`, `maxRounds`, `timeoutMs`, `now`, `bot` (token plus author), `configDriftNote`, and `reviewerSha`. It also exposes many injectable seams: `run`, `github`, `review`, `postCheck`, `postVerdict`, `saveProgress`, `postComment`, `readVerdict`, `readDispositionComments`, `syncWaveLabels`, `markerAuthorPermission`, `readjudicationSnapshot`, `readKbPack`, `postLineComments`, `hostSecretValues`, `securityStages`, `env`, `ciSuites`, `cp02Summary`, `armAutoMerge`, `sleepMs`, `failedChecks`, `inFlightReviewRuns`, and `prHeadOid`. No external caller is shown in this part; internally, unset seams default to the real `gh`-/module-backed implementations.
- `failedCheckNamesWithGh(...)` returns failed check names from the PR `statusCheckRollup`, or `[]` on query or parse failure.
- `prFileStatsWithGh(...)` returns `{path, additions, deletions}` per file, defaulting non-numeric counts to `0`, or `[]` on failure.
- `ciReadinessWithGh(...)` maps the rollup to `green`/`red`/`pending`/`unknown`, returning `unknown` on query or parse failure.

## Contracts

- `runMuseCiReview` validates `input.maxRounds` via `resolveFixLoopMaxRoundsInput` before anything else, so an invalid injected cap throws even if no fix loop runs.
- If the initial `github.prStatus` read returns nothing, the outcome is `failed` with empty `headSha` and no rounds.
- Every `git` invocation through the driver's wrapped `run` has caller-supplied `-c`/`--config`/`--config-env` entries for overridden or dangerous keys stripped, then receives `trexGitConfigOverrideArgs` and `withSafeDiffFlags`; when `bot` is present, children run through `botRun` with the bot token.
- The ledger starts fresh via `createLedger`; a parsed prior ledger is copied in only when its `repo` and `pr` match the input. Imported closures are re-derived against live disposition comments, and if that throws, every non-open disposition is reset to `open` and its cited comment ids are dropped from `appliedDispositionCommentIds`.
- Disposition-marker authors are authorised only when their resolved collaborator permission is exactly `admin` or `maintain`; a resolver exception or `undefined` result leaves the author unauthorised. Permission is resolved only for authors of comments carrying a visible marker.
- `reconcile` returns immediately for a non-`completed` result, drops findings on review-artifact paths, folds incumbent and security-stage findings into one `reconcileRound`, and stamps `findingId` back onto comments.
- In `finishOutcome`, the verdict check is posted first: a failed post returns `failed` and nothing is armed. A non-completed latest review returns `failed`; an unreadable fresh PR status returns `failed`; a set `ciSuitesBlocked` flag returns `blocked` before any gate or arm step.
- The findings-return exemption and the Candidate B acceptance each apply only when their recorded `headSha` exactly equals the gated head and the latest review is `completed` for that head. Candidate B additionally waits for CI to settle, re-evaluates the absolute check, re-reads the PR head, and re-runs the gate before arming.
- On the ordinary passing path, CI is waited on via `waitForCiGreen`, then the PR is re-read and the gate re-run before `armAutoMerge` is called. A `none` check rollup counts as green only after 60 s of sustained absence, and never when `allowNoChecks` is false. `waitForCiSettled` likewise requires a non-pending label to sustain for 60 s. Both waits return `held` if the head moves, the PR leaves `OPEN`, or conflicts appear.
- `armAutoMergeWithGh` reports failure unless the PR is confirmed `MERGED` or has a non-null `autoMergeRequest` after arming.

## Connections

This part imports from `src/ship/findings.ts`, `src/ship/merge.ts`, `src/ship/github.ts`, `src/ship/muse-review.ts`, `src/ship/muse-fix-loop.ts`, `src/ship/muse-bot.ts`, `src/ship/muse-check.ts`, `src/ship/muse-verdict-comment.ts`, `src/ship/security.ts`, `src/ship/ci-suites.ts`, `src/ship/absolute-check.ts`, `src/ship/kb-context.ts`, `src/ship/diff-risk.ts`, `src/ship/trex/loop/loop.ts`, `src/ship/review-hierarchy.ts`, and `src/ship/types.ts`, plus `src/continuum/*`, `src/wiki/context.ts`, `src/redact.ts`, and `src/github-app/oauth-store.ts`. It also uses Node `child_process`, `fs`, and `path`.

## Review notes

- Check that any new seam in `MuseCiInput` has a real default and that tests injecting it cannot silently change the merge decision through the advisory `ciSuites`, continuum, KB, or CP02 paths.
- Check head binding everywhere: exemptions, Candidate B, CI waits, and the final gate must all compare against the same exact `headSha`, and any head movement must end in `blocked`/`held`, never an arm.
- Check the git-argv rewriting in the wrapped `run` against new flag forms (`--config=`, combined short flags, tokens after `--`); a missed form can let caller config survive beside the safe overrides.
- Check that failure paths stay fail-closed: unreadable status, unposted verdict check, unresolvable marker permission, and unevaluable absolute check must produce `failed`/`blocked`, never `armed` or `merged`.
- Check cache behaviour: `prFilesCache` is invalidated before the final KB request, failed diff listings are not cached as empty, and per-pair diff failures in `changedSince` do not poison later head pairs.
- Check that the score posted to the verdict check (`checkScore`/`gatingScoreSource`/`driverScoreGateMode`) stays identical to the score the merge gate judges.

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
