<!-- openwiki:v1 {"module":"src/ship (6/9)","sourcesHash":"7ee11727dbba96965b1edf96057043371b28da84cab291c6f2c732ba20f001ff","sourceSha":"95dad6d8ad49c77d64761bc780ffd250491ae115","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/muse-ci.ts` implements a per-PR driver that runs reviews, reconciles findings into a ledger, publishes a verdict outcome, and decides whether to arm auto-merge.

## Interface

- `MuseCiInput` in `src/ship/muse-ci.ts`: required `cwd`, `repo`, `prNumber`; optional `run`, `headRef`, `config`, `maxRounds`, `timeoutMs`, `now`, `bot`, `configDriftNote`, `reviewerSha`, plus injectable seams for GitHub, review, check/verdict posting, ledger/disposition/KB reads, security stages, CI suites, CP02, auto-merge arming, sleeping, failed-check lookup, in-flight runs, and head-OID reads.
- `MuseCiOutcome` in `src/ship/muse-ci.ts`: discriminated union with `status` of `merged`, `armed`, `blocked`, or `failed`, always carrying `headSha` and `rounds`; `armed`, `blocked`, and `failed` also carry `reason`.
- `failedCheckNamesWithGh` in `src/ship/muse-ci.ts`: takes `run`, `cwd`, optional `timeoutMs`, and `prNumber`; used inside this part as the default `failedChecks` implementation.
- `runMuseCiReview` in `src/ship/muse-ci.ts`: `async (input: MuseCiInput) => Promise<​MuseCiOutcome>`; no external caller is shown in this part.
- Non-exported helpers shown include `waitForCiGreen`, `armAutoMergeWithGh`, `exitDegradedUncredentialed`, `markerAuthorPermissionWithGh`, `readDispositionCommentsWithGh`, `syncWaveLabelsWithGh`, `fixLoopSuspended`, `short`, and `wikiLogLine`.

## Contracts

- `runMuseCiReview` calls `resolveFixLoopMaxRoundsInput(input.maxRounds)` before other work in the shown body.
- If `github.prStatus` returns a falsy value at entry, it returns `{status: "failed", headSha: "", rounds: []}` without running a review.
- A wrapped `run` rewrites only `git` argv: it removes caller `-c`/`--config`/`--config-env` entries whose keys match driver overrides or its dangerous-key pattern, inserts `trexGitConfigOverrideArgs(input.cwd)`, and passes the result through `withSafeDiffFlags`; non-`git` argv and bot wrapping via `botRun` are applied as coded.
- Prior ledger state is adopted only when `parseLedgerFromComment` returns a record with matching `repo` and `pr`; `findings`, `nextId`, `lastRound`, `appliedDispositionCommentIds`, and optional `findingsReturn` are copied to a fresh ledger.
- Re-derivation failure reopens every non-`open` imported finding, clears `roundResolved`, and filters cited disposition comment IDs out of `appliedDispositionCommentIds`.
- Marker authors are resolved only for comments where `commentHasVisibleDispositionMarker` returns true or throws; only resolved permissions exactly `admin` or `maintain` enter `allowedMarkerAuthors`. `markerAuthorPermissionWithGh` returns `undefined` for invalid repo/author segments, non-404 failures, empty output, or exceptions, and `"none"` for HTTP 404.
- `readDispositionCommentsWithGh` returns `undefined` on non-zero exit, unparseable lines, or non-conforming `id`/`author`/`body` types.
- `reconcile` returns immediately unless `result.status === "completed"`; it drops review-artifact paths, normalises severity and kind, folds security raws into the same round, applies SCA waivers before `computeDriverScore`, and records `findingsReturn.finalScore` only for a completed round whose reviewed head differs from the return head.
- `changedSince` and snapshot `fileContent` only fetch or diff full 40-hex SHAs after `canonicalSha`; failed diffs yield `undefined` cached ranges for that head pair.
- `waitForCiGreen` returns `held` on head movement, non-`OPEN` state, or `CONFLICTING`; `failing` on failing checks; `green` on passing plus `MERGEABLE`, or on a sustained 60,000 ms `none` only when `allowNoChecks !== false`; otherwise `timeout` at `mergeTimeoutMs`.
- In `finishOutcome`, a failed `postCheck` returns `failed` before any merge step; a non-completed latest review returns `failed`; a missing fresh `prStatus` returns `failed`; `ciSuitesBlocked` returns `blocked`; arming goes through `armAndReport`, which maps arming errors to `failed`, an already-merged result to `merged`, and success to `armed`.

## Connections

- Continuum and wave logic: `src/continuum/policy.ts`, `src/continuum/session.ts`, `src/continuum/waves.ts`, `src/continuum/log.ts`.
- Findings and scoring flow: `src/ship/findings.ts`, `src/ship/findings-return.ts`, `src/ship/finding-comments.ts`, `src/ship/finding-evidence.ts`, `src/ship/fix-loop-record.ts`, `src/ship/fix-loop-rules.ts`, `src/ship/sca.ts`, `src/ship/security.ts`, `src/ship/merge.ts`.
- Review and fixing: `src/ship/muse-review.ts`, `src/ship/review-hierarchy.ts`, `src/ship/muse-fix-loop.ts`, `src/ship/review-memory.ts`, `src/ship/muse-work-order.ts`.
- GitHub and verdict surfaces: `src/ship/github.ts`, `src/ship/muse-check.ts`, `src/ship/muse-verdict-comment.ts`, `src/ship/muse-bot.ts`, `src/ship/git-safe-diff.ts`, `src/ship/run.ts`, `src/github-app/oauth-store.ts`.
- Context, suites, and utilities: `src/ship/kb-context.ts`, `src/ship/ci-suites.ts`, `src/ship/cp02/export.ts`, `src/ship/trex/loop/loop.ts`, `src/ship/deep-decode.ts`, `src/ship/types.ts`, `src/redact.ts`, `src/wiki/context.ts`, plus Node `child_process`, `fs`, and `path` imports declared at the top.

## Review notes

- Check any change to the `git` argv rewriting for pre-subcommand handling, combined short flags, `--` handling, and which config keys are dropped versus preserved.
- Check SHA handling: `FULL_SHA` gating, lower-casing, `priorHeads` seeding, and fetch retries must stay aligned in snapshot, diff, and `fileContent` paths.
- Check ledger import and re-derivation together: matching repo/PR, applied-ID filtering, deferred marker application at first reconcile, and the continuum `blocked` callback supplied to `applyDispositionMarkers`.
- Check ordering in `finishOutcome` and `finish`: verdict check before merge decisions, fresh status re-reads, CI waiting with `allowNoChecks: !pushedThisRun`, re-gating after the wait, and verdict-comment posting that logs failures without replacing the outcome.
- Check seam defaults: injected `securityStages`, `ciSuites`, `cp02Summary`, `readVerdict`, `readKbPack`, `postLineComments`, and permission resolvers all have local defaults or fallback behaviour defined in this part; changes should preserve which errors return `undefined`, `[]`, swallowed catches, or explicit outcome values.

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
