<!-- openwiki:v1 {"module":"src/ship (6/10)","sourcesHash":"61e9bfc56b101b54e9e722bd1c6c36102cbdb2638d59d1e78e47be7b34f1398f","sourceSha":"20409a333a1d9791b7cbeb67b79ccc87210765c9","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/10)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/ship/muse-ci.ts` (part 1 of 2) drives one pull-request review run, reconciles its findings into a persistent ledger, and hands a passing PR to auto-merge only after posting its verdict check and verifying CI.

## Interface

- `MuseCiInput` and `MuseCiOutcome` define the driver's input and its `merged` / `armed` / `blocked` / `failed` result union, with many optional seams (`run`, `github`, `review`, `postCheck`, `securityStages`, `ciSuites`, token/bot identity, and others) that default to real `gh`/`git`-backed implementations.
- `runMuseCiReview` is the main entry point in this part; nothing in the visible code calls it.
- `failedCheckNamesWithGh` supplies the default `failedChecks` seam and derives names from the PR `statusCheckRollup` via `failedCheckNames` in `src/ship/github.ts`.
- `prFileStatsWithGh` supplies per-file additions/deletions used internally for diff-risk routing at run start and per round.
- `ciReadinessWithGh` classifies the rollup as `green` / `red` / `pending` / `unknown`; it is not called in the visible part.

## Contracts

- An injected `maxRounds` is validated by `resolveFixLoopMaxRoundsInput` before the PR status is read, even if the fix loop is never reached.
- Every `git` argv passing through the wrapped `run` is rewritten: caller `-c`/`--config`/`--config-env` pairs for overridden or dangerous keys are dropped before `--`, `trexGitConfigOverrideArgs` are prepended, and `withSafeDiffFlags` is applied.
- If `github.prStatus` returns nothing, the outcome is `failed` with an empty `headSha` and no rounds.
- A prior ledger is adopted only when the parsed verdict-comment ledger's `repo` and `pr` match the input; otherwise a fresh ledger from `createLedger` is kept.
- Marker authors are authorised only when their resolved collaborator permission is exactly `admin` or `maintain`; unresolved, missing, or other permissions exclude the author. `markerAuthorPermissionWithGh` returns `undefined` on invalid path segments or request failure, and `"none"` only on an HTTP 404.
- `readDispositionCommentsWithGh` returns `undefined` for a failed request or for any line that is unparseable or missing a numeric `id`, string `author`, or string `body`, rather than a partial list.
- In `finishOutcome`, a failed verdict-check post returns `failed` before any merge step; a non-`completed` latest review, an unreadable fresh PR status, or a blocked CI-suites flag each stop the flow without arming.
- `waitForCiGreen` returns green instantly only for `passing` checks with `MERGEABLE`; a `none` rollup counts as green only after 60 s of sustained absence and only when `allowNoChecks` is not `false`; a moved head, a non-`OPEN` state, or `CONFLICTING` returns `held`, and the deadline returns `timeout`. After a green wait the PR is re-read and the gate re-run before arming.
- `armAutoMergeWithGh` succeeds only when the follow-up view shows `MERGED` or a truthy `autoMergeRequest`.
- The `gh`-backed readers `failedCheckNamesWithGh` and `prFileStatsWithGh` return `[]` on non-zero exit or unparseable output, and `ciReadinessWithGh` returns `unknown` in those cases and for unclassified rollups.

## Connections

- Review and scoring: `src/ship/muse-review.ts`, `src/ship/review-hierarchy.ts`, `src/ship/security.ts`, `src/ship/merge.ts`, and the ledger in `src/ship/findings.ts`, with adjudication, SCA waivers, and re-adjudication snapshots built from `git ls-tree`/`git show` at the reviewed SHA.
- GitHub surface: `src/ship/github.ts`, `src/ship/muse-check.ts`, `src/ship/muse-verdict-comment.ts`, `src/ship/finding-comments.ts`, and direct `gh` calls for labels, files, comments, and the check rollup.
- Advisory subsystems wired around the round loop: `src/continuum/` sessions and wave labels, `src/ship/ci-suites.ts`, `src/ship/kb-context.ts`, `src/wiki/context.ts`, and TREX helpers from `src/ship/trex/loop/loop.ts` whose baselines are captured before the CI-suites session is created.
- Resumption depends on `src/ship/fix-loop-record.ts` and the prior verdict comment; a resumed passing round is discarded as a resume point and reviewed again.

## Review notes

- Check any change to the `git` argv rewriting against combined short flags, `--config=`/`--config-env=` forms, and tokens after the subcommand, since the pre-subcommand tracking is position-sensitive.
- Check that new seams keep their defaults identical to the injected behaviour, especially around the verdict check, which is posted exactly once per `finishOutcome` call.
- Check SHA handling: heads reaching `git diff`/`show`/`fetch` must pass the full-SHA test and the `priorHeads` restriction.
- Check failure paths in the `gh` readers: a change that returns partial data instead of `[]`/`undefined`/`unknown` alters pruning, routing, and gating decisions downstream.
- Check that `checkScore`, `gatingScoreSource`, and `driverScoreGateMode` stay consistent between the posted check and the merge gate, and that the findings-return exemption still requires the recorded head to match both the gated head and the latest completed review.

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
