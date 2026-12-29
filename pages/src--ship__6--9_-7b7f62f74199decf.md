<!-- openwiki:v1 {"module":"src/ship (6/9)","sourcesHash":"a8aea895351f693647f365d3bbdb7537f96feb66d3af0ec84987195127da3a56","sourceSha":"3d76ff9657f9b1028cff2b62e805eb04b8089f62","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/ship/muse-ci.ts` is the CI driver that reviews a pull request over one or more rounds, reconciles its findings into a persistent ledger, publishes the verdict, and either arms auto-merge or returns a blocked or failed outcome.

## Interface

- `MuseCiInput` — the input record for one run: `cwd`, `repo` (`owner/repo`), and `prNumber` are required; `headRef`, `config`, `maxRounds`, `timeoutMs`, `now`, `bot` (token plus fix-commit author), `configDriftNote`, and `reviewerSha` are optional. The remaining fields are injectable seams with real-module defaults: `run`, `github`, `review`, `postCheck`, `postVerdict`, `postComment`, `readVerdict`, `readDispositionComments`, `syncWaveLabels`, `markerAuthorPermission`, `readjudicationSnapshot`, `readKbPack`, `postLineComments`, `hostSecretValues`, `securityStages`, `env`, `ciSuites`, `cp02Summary`, `armAutoMerge`, `sleepMs`, `failedChecks`, `inFlightReviewRuns`, `prHeadOid`, and `ownRunId`.
- `MuseCiOutcome` — a discriminated union of `merged`, `armed`, `blocked`, and `failed`, each carrying `headSha` and the accumulated `rounds`; all but `merged` also carry a `reason`.
- `runMuseCiReview(input)` — the exported async entry point shown in this part; no external caller appears in the excerpt.
- `failedCheckNamesWithGh(input)` — runs `gh pr view --json statusCheckRollup` and maps the result through `failedCheckNames`; used in-file as the default `failedChecks` seam.

## Contracts

- `runMuseCiReview` calls `resolveFixLoopMaxRoundsInput(input.maxRounds)` before anything else, captures a native-thread baseline and a git-surface digest, and returns `failed` with an empty `headSha` when the initial `prStatus` read returns nothing.
- Every `git` argv passing through the wrapped `run` is rebuilt: caller-supplied `-c`/`--config`/`--config-env` entries (in separated, joined, and combined-short forms, in any position before `--`) are dropped when their key is in the driver's override set or matches the `dangerousKey` pattern, then the full override set from `trexGitConfigOverrideArgs` and the flags from `withSafeDiffFlags` are inserted. Non-git argv passes through unchanged, optionally wrapped by `botRun` when `input.bot` is set.
- `reconcile` returns immediately for a non-`completed` result, drops comments whose path `isReviewArtifactPath` accepts, normalises severity and kind, and folds security-stage raw findings into the same `reconcileRound` call as the incumbent's.
- In `finishOutcome`, the verdict check is posted first: a failed `postCheck` returns `failed` and nothing is armed. A non-completed `latest`, or a failed re-read of PR status, also returns `failed`; a set `ciSuitesBlocked` flag returns `blocked`. Arming happens only through `mergeGate` (with a findings-return exemption only when the recorded final score's head, the gated head, and a completed latest review head all match), and after a CI wait the status is re-read and the gate re-run before `armAndReport`.
- `waitForCiGreen` returns `held` if the head moves, the PR leaves `OPEN`, or conflicts appear; `failing` on failing checks; `green` only on `passing` plus `MERGEABLE`, or — when `allowNoChecks` is not `false` — on a `none` rollup sustained for 60,000 ms; otherwise `timeout` at `config.mergeTimeoutMs`. A head pushed by this run passes `allowNoChecks: !pushedThisRun`.
- Disposition markers are authorised only for authors whose resolved collaborator permission is exactly `admin` or `maintain`; the resolver returns `undefined` for malformed repo/author segments, non-zero exits without a 404, and thrown errors. If re-deriving imported dispositions throws, every non-open imported finding is reopened and its cited comment ids are removed from `appliedDispositionCommentIds`.
- A prior ledger is adopted only when its `repo` and `pr` match the input; ledger-derived heads reach `git` operations only after matching `/^[0-9a-f]{40}$/i` and lowercasing.

## Connections

This part imports from `src/continuum/policy.ts`, `src/continuum/session.ts`, `src/continuum/waves.ts`, and `src/continuum/log.ts` (wave triggers, continuum sessions, fork/wave access); `src/github-app/oauth-store.ts`; `src/redact.ts`; `src/wiki/context.ts`; and within `src/ship/`: `deep-decode.ts`, `finding-comments.ts`, `findings.ts`, `findings-return.ts`, `finding-evidence.ts`, `git-safe-diff.ts`, `github.ts`, `kb-context.ts`, `merge.ts`, `muse-bot.ts`, `muse-check.ts`, `muse-fix-loop.ts`, `muse-review.ts`, `review-memory.ts`, `ci-suites.ts`, `trex/loop/loop.ts`, `review-hierarchy.ts`, `muse-work-order.ts`, `muse-verdict-comment.ts`, `cp02/export.ts` (type only), `run.ts`, `sca.ts`, `security.ts`, and `types.ts`. Several of these imports are not exercised in the portion shown.

## Review notes

- Changes to the git-argv rewriting are the highest-risk surface: check the `dangerousKey` pattern, the pre-subcommand tracking, the `--` passthrough, and that non-dangerous subcommand-position `-c` operands (such as `git log -c`) still pass through verbatim.
- Check that any new head-consuming path validates full SHAs the way `buildSnapshot`, `fileContent`, and `changedSince` do, and that new caches (`treeCache`, `changedCache`, `addedCache`, `prFilesCache`, `prDiffCache`) cannot serve stale data across heads — note `finishOutcome` explicitly resets `prFilesCache` before deriving KB parts.
- Check ordering in `finishOutcome`: verdict check before any merge step, gate re-evaluated after the CI wait, and the no-checks grace disabled for self-pushed heads.
- Check that marker permission resolution stays restricted to authors of marker-carrying comments and that any new closure path re-derives imported dispositions rather than trusting the embedded ledger.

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
