<!-- openwiki:v1 {"module":"src/ship (6/9)","sourcesHash":"3275469d27d118c5b80f464f2a208ca5e46db93ec288ba746a05761b4d49fc20","sourceSha":"1101a8227b64fd3315a3615bbee8f240d4cfd9b2","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This portion of `src/ship/muse-ci.ts` implements the driver that reviews a pull request, reconciles findings into a persistent ledger, publishes a verdict check, and arms auto-merge only after the merge gate and CI checks pass.

## Interface

Exported names in this portion are `MuseCiInput`, `MuseCiOutcome`, `failedCheckNamesWithGh`, and `runMuseCiReview` in `src/ship/muse-ci.ts`. `runMuseCiReview(input: MuseCiInput)` returns `Promise<​MuseCiOutcome>`, where the outcome is one of `merged`, `armed`, `blocked`, or `failed`, each carrying `headSha` and `rounds`. `MuseCiInput` carries `cwd`, `repo`, `prNumber`, optional `headRef`, `config`, `maxRounds`, `timeoutMs`, `now`, and `bot`, plus injection seams for GitHub access, review, check/verdict posting, auto-merge arming, sleeping, failed-check lookup, disposition-comment reading, marker-author permission resolution, re-adjudication snapshots, KB pack reading, line comments, host secrets, security stages, CI suites, and CP02 summary. No external call site is shown in this portion; defaults inside the file wire the seams to `gh`, git, and the imported modules.

## Contracts

`runMuseCiReview` calls `resolveFixLoopMaxRoundsInput(input.maxRounds)` unconditionally at entry. If `github.prStatus` returns no status, it returns `failed` with an empty `headSha` and no rounds. In `finishOutcome`, the verdict check is posted via `postCheck` before any merge step, and a failed post returns `failed` without arming. A non-`completed` latest review also returns `failed`. If `ciSuitesBlocked` or `lastCiSuitesInfo.blocked` is true, the outcome is `blocked` with a TREX quarantine reason before gate evaluation. `waitForCiGreen` returns `held` if the head moves, the PR leaves `OPEN`, or mergeability becomes `CONFLICTING`; `failing` checks return `failing`; `passing` plus `MERGEABLE` returns green; a `none` rollup counts as green only after 60 seconds of sustained absence and only when `allowNoChecks` is not `false`; deadline expiry returns `timeout`. After a green wait, the code re-reads PR status and re-runs the gate before arming.

The git `run` wrapper intercepts `git` argv, strips caller `-c`/`--config`/`--config-env` entries whose keys are in the safe-override set or match the dangerous-key pattern, then prepends `trexGitConfigOverrideArgs(cwd)` and applies `withSafeDiffFlags`. When `input.bot` is present, commands run through `botRun`. `markerAuthorPermissionWithGh` validates repo and author segments, URL-encodes them, returns `"none"` only on an HTTP 404 stderr match, and returns `undefined` on other failures; callers allow only `admin` or `maintain`. `readDispositionCommentsWithGh` returns `undefined` if any non-empty line fails to parse or lacks numeric `id`, string `author`, or string `body`. Prior-ledger import copies findings only when the parsed ledger matches `repo` and `prNumber`; if `rederiveImportedDispositions` throws, non-open dispositions are reset to `open` and cited applied comment ids are removed. In `reconcile`, findings whose path satisfies `isReviewArtifactPath` are excluded before ledger reconciliation. In `finish`, verdict-comment and line-comment failures are logged with `console.error` and do not replace the outcome returned by `finishOutcome`.

## Connections

This portion imports from `src/continuum/policy.ts`, `src/continuum/session.ts`, `src/continuum/waves.ts`, and `src/continuum/log.ts` for wave and continuum handling; from `src/ship/findings.ts`, `src/ship/findings-return.ts`, `src/ship/fix-loop-record.ts`, `src/ship/finding-evidence.ts`, and `src/ship/finding-comments.ts` for the ledger and evidence; from `src/ship/github.ts`, `src/ship/merge.ts`, `src/ship/muse-check.ts`, `src/ship/muse-verdict-comment.ts`, and `src/ship/muse-bot.ts` for GitHub, gating, checks, and bot identity; from `src/ship/muse-review.ts`, `src/ship/review-hierarchy.ts`, `src/ship/security.ts`, `src/ship/ci-suites.ts`, `src/ship/kb-context.ts`, `src/ship/sca.ts`, and `src/ship/trex/loop/loop.ts` for review, security, suites, KB, and TREX checks; and from `src/wiki/context.ts`, `src/redact.ts`, `src/ship/deep-decode.ts`, `src/ship/git-safe-diff.ts`, `src/ship/run.ts`, and `src/ship/types.ts`.

## Review notes

Check any change to the git argv sanitizer against combined short flags, `--config=` forms, `--config-env`, and tokens after `--`. Check that `postCheck` failure still precedes and prevents arming, and that the post-wait gate re-check is not bypassed. Check the `allowNoChecks: !pushedThisRun` path so a pushed head cannot pass on absence of checks. Check marker permission caching, the admin/maintain-only rule, and the `undefined`-means-failed-read distinction for disposition comments. Check ledger import so imported closures are re-derived or reopened, and check that advisory continuum, wiki, KB, CP02, and CI-suite failures remain logged rather than silently changing the outcome, except for the explicit TREX quarantine block.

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
