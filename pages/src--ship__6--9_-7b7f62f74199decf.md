<!-- openwiki:v1 {"module":"src/ship (6/9)","sourcesHash":"725660e1e576347806adf4acf84e09e5ef565a6d39c05488f86d670518a8060f","sourceSha":"52f3d1eaf5d85a527cca0baea68f0a54923036e1","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship/muse-ci.ts` defines the injected interfaces, failure handling, CI waiting, and first portion of the PR review driver, ending inside `markEscalation`.

## Interface

Exported names in the visible source are:

- `MuseCiInput`: requires `cwd`, `repo`, and `prNumber`; optionally supplies `headRef`, configuration, timing, bot identity, drift/reviewer metadata, and test seams for GitHub, review, checks, comments, ledger reading, disposition handling, wave labels, permissions, re-adjudication, KB lookup, line comments, secret values, security stages, CI suites, CP02 summary, auto-merge, sleeping, failed checks, in-flight runs, PR head lookup, and run identity.
- `MuseCiOutcome`: one of `merged`, `armed`, `blocked`, or `failed`, carrying `headSha` and all `ReviewResult` rounds; all except `merged` also carry a `reason`.
- `failedCheckNamesWithGh`: derives failed check names from `statusCheckRollup`; used as the default `failedChecks` seam in `runMuseCiReview`.
- `runMuseCiReview`: the main driver entry visible here; no caller for it appears in this part.

Non-exported helpers include `fixLoopSuspended`, `exitDegradedUncredentialed`, `armAutoMergeWithGh`, `waitForCiGreen`, `markerAuthorPermissionWithGh`, `readDispositionCommentsWithGh`, and `syncWaveLabelsWithGh`.

## Contracts

`runMuseCiReview` validates `maxRounds` before any review. If the initial `github.prStatus` returns no value, it returns `failed` with an empty head SHA and no rounds. For `git` commands, its `run` wrapper drops caller-supplied dangerous or overridden `-c`/`--config`/`--config-env` forms before the subcommand and inserts values from `trexGitConfigOverrideArgs`, then applies `withSafeDiffFlags`; non-`git` commands pass through the bot-wrapped runner.

A prior verdict ledger is imported only when its `repo` and `pr` match the input; imported closures are re-derived against live comments, and a re-derivation exception reopens non-open dispositions and removes cited comment IDs. Disposition-marker authors are allowed only when the resolved permission is exactly `admin` or `maintain`; unresolved values exclude the author. `readDispositionCommentsWithGh` returns `undefined` on command failure or any malformed comment line, distinct from an empty list. `markerAuthorPermissionWithGh` returns `"none"` only for a 404 response and `undefined` for other failures.

`waitForCiGreen` returns `held` if the head moves, the PR is not open, or conflicts appear; `failing` if checks fail; `green` only for passing checks with `MERGEABLE`, or for a sustained 60-second `none` state when `allowNoChecks` is not `false`; otherwise it polls until `mergeTimeoutMs` expires. `exitDegradedUncredentialed` always returns `2`, emitting a workflow-command error and attempting a skipped check only when a head SHA can be read. In `finishOutcome`, a failed verdict check returns `failed` before any merge step, an incomplete latest review returns `failed`, and `ciSuitesBlocked` returns `blocked`.

## Connections

This part imports from `src/continuum/policy.ts`, `src/continuum/session.ts`, `src/continuum/waves.ts`, `src/continuum/log.ts`, `src/github-app/oauth-store.ts`, `src/redact.ts`, `src/wiki/context.ts`, and many modules under `src/ship/`, including `findings.ts`, `findings-return.ts`, `github.ts`, `merge.ts`, `muse-bot.ts`, `muse-check.ts`, `muse-fix-loop.ts`, `muse-review.ts`, `ci-suites.ts`, `security.ts`, `kb-context.ts`, `git-safe-diff.ts`, `finding-evidence.ts`, and `trex/loop/loop.ts`. Several imported names, such as the deep-decode decoders and fix-loop entry points, are not referenced in the visible portion.

## Review notes

Check the `git` argument-stripping loop for new global-option forms that could hide a `-c` value or misidentify the subcommand. Verify that `undefined` remains distinct from empty results for disposition comments, permissions, PR files, tree listings, and diff evidence. Check the 60-second no-checks path and the separate `allowNoChecks: false` path after pushes. Verify ledger import cannot retain a closure without live evidence, that `postCheck` failure still prevents arming, and that advisory calls wrapped by `advisory` cannot alter the merge outcome except through the explicit `ciSuitesBlocked` and gate paths.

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

- `src/ship/muse-ci.ts`
