<!-- openwiki:v1 {"module":"src/ship (6/9)","sourcesHash":"f2904f3bc94beb2e7ff04aed72afdffed16fb2f57757de525afea108fde1d504","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This file implements the CI review driver in `src/ship/muse-ci.ts`, which reviews a pull request, reconciles findings across rounds, publishes a verdict check, and arms auto-merge only after the review and CI gates pass.

## Interface

- `MuseCiInput` is the input contract for `runMuseCiReview`: it requires `cwd`, `repo`, and `prNumber`, and accepts optional `headRef`, `config`, `timeoutMs`, `now`, `bot`, `configDriftNote`, `reviewerSha`, and a large set of test seams (`run`, `github`, `review`, `postCheck`, `postVerdict`, `readVerdict`, `readDispositionComments`, `markerAuthorPermission`, `readjudicationSnapshot`, `readKbPack`, `postLineComments`, `securityStages`, `ciSuites`, `cp02Summary`, `armAutoMerge`, `sleepMs`, `failedChecks`, `inFlightReviewRuns`, `prHeadOid`, `ownRunId`, `hostSecretValues`, and `env`).
- `MuseCiOutcome` is a discriminated union with `status` of `"merged"`, `"armed"`, `"blocked"`, or `"failed"`, always carrying `headSha` and `rounds`; `"armed"`, `"blocked"`, and `"failed"` also carry a `reason`.
- `runMuseCiReview(input)` is the main exported entry point: it reads PR status, runs an initial review, reconciles it into the findings ledger, and defines the terminal `finish`/`finishOutcome` path that posts the verdict check and decides the merge hand-off.
- `failedCheckNamesWithGh({ run, cwd, timeoutMs, prNumber })` is exported and derives failed check names from `gh pr view --json statusCheckRollup` via `failedCheckNames` from `src/ship/github.ts`, returning `[]` on command failure or unparseable output.
- Non-exported helpers include `fixLoopSuspended`, `waitForCiGreen`, `armAutoMergeWithGh`, `markerAuthorPermissionWithGh`, `readDispositionCommentsWithGh`, `syncWaveLabelsWithGh`, `exitDegradedUncredentialed`, `uncredentialedReason`, and `workflowCommandData`.

## Contracts

- Every `git` invocation through the driver `run` wrapper is rewritten: caller `-c`, `--config`, and `--config-env` arguments in all syntactic forms are stripped when their key is in the driver's override set or matches the dangerous-key pattern, the full safe override set from `trexGitConfigOverrideArgs` is inserted, and the result passes through `withSafeDiffFlags`; when `input.bot` is present, all commands run through `botRun` with the bot token.
- The verdict check is posted before any merge step in `finishOutcome`; if `postCheck` returns not-ok, the outcome is `failed` and nothing is armed. A non-`completed` latest review, or a failed re-read of PR status, also yields `failed`.
- Auto-merge is armed only when `mergeGate` passes. If the review passes but checks are pending, `waitForCiGreen` polls until checks are `passing` with `MERGEABLE`, state changes, head movement, conflict, failure, or `config.mergeTimeoutMs` expiry; a `"none"` check rollup counts as green only after a sustained 60 s absence and only when `allowNoChecks` is not `false`. A head pushed during the run (`finalHead !== startHead`) disables that no-checks grace and skips the direct-arm shortcut, and the gate is re-run against a fresh PR status after the wait before arming.
- Disposition markers are honoured only from authors whose resolved collaborator permission is exactly `"admin"` or `"maintain"`; the resolver validates repo path segments and author strings, URL-encodes them, maps HTTP 404 to `"none"`, and returns `undefined` on any other failure, which excludes the author. Permissions are resolved once per distinct author of a comment carrying a visible marker and cached for the run.
- The prior findings ledger is imported from the previous verdict comment only when the parsed `repo` and `pr` match the input; imported closures are re-derived against live marker comments, and if re-derivation throws, every non-open disposition is reopened, its cited comment ids are dropped from `appliedDispositionCommentIds`, and `roundResolved` is cleared.
- Re-adjudication and diff evidence accept only full 40-hex SHAs (canonicalised to lowercase) as git revisions; non-SHA heads produce no tree, content, or diff evidence, so affected findings stay open. A corrupt or partial disposition-comment page makes the whole read `undefined` rather than a partial list.
- `reconcile` is a no-op for non-`completed` results, drops findings on review-artifact paths before ledger ingestion, removes comments that repeat maintainer-closed findings while recording their ids in `repeatedClosed`, and computes the driver score from the reconciled ledger.
- `ciSuitesBlocked` (set when the five-suite session reports `blocked`) forces a `blocked` outcome in `finishOutcome` before the merge gate is consulted. Continuum, CI-suites, re-adjudication, and disposition-marker steps are individually wrapped so their exceptions are logged and skipped rather than failing the round.
- `exitDegradedUncredentialed` always returns exit code 2, emits a workflow-command error annotation, and posts the skipped verdict check only when a head SHA can be resolved.

## Connections

- Findings and scoring: `src/ship/findings.ts`, `src/ship/finding-evidence.ts`, `src/ship/finding-comments.ts`, `src/ship/sca.ts`.
- Review execution: `src/ship/muse-review.ts`, `src/ship/review-hierarchy.ts`, `src/ship/review-memory.ts`, `src/ship/muse-fix-loop.ts`, `src/ship/muse-work-order.ts`.
- Merge and verdict publication: `src/ship/merge.ts`, `src/ship/muse-check.ts`, `src/ship/muse-verdict-comment.ts`, `src/ship/github.ts`, `src/ship/run.ts`, `src/ship/types.ts`.
- Bot identity and git safety: `src/ship/muse-bot.ts`, `src/ship/git-safe-diff.ts`, `src/ship/deep-decode.ts`, `src/github-app/oauth-store.ts`, `src/redact.ts`.
- TREX loop guards: `src/ship/trex/loop/loop.ts` (thread counts, tree and git-surface digests, persistent-layer checks, remote-URL validation, host secret values, fixer-file and process checks).
- Continuum, KB, security, CI suites, and wiki: `src/continuum/policy.ts`, `src/continuum/session.ts`, `src/continuum/waves.ts`, `src/continuum/log.ts`, `src/ship/kb-context.ts`, `src/ship/security.ts`, `src/ship/ci-suites.ts`, `src/ship/cp02/export.ts`, `src/wiki/context.ts`.

## Review notes

- Check any change to the `run` wrapper against every config-injection form (`-c k=v`, `-ck=v`, `--config k=v`, `--config=k=v`, `--config-env`, combined short globals ending in `-C`) both before and after the git subcommand, and confirm tokens after `--` pass through untouched.
- Verify SHA handling stays fail-closed: only full 40-hex, lowercased SHAs may reach `git ls-tree`, `git show`, `git fetch`, or `git diff`, and failures must leave findings open rather than closing them.
- Confirm marker-author authorisation still admits only `admin`/`maintain`, that `undefined` resolution excludes the author, and that permission lookups remain limited to authors of visible-marker comments.
- Test the CI-wait boundaries: the 60 s no-checks grace, its suppression for heads pushed this run, head-movement and conflict holds, and the post-wait gate re-check.
- Confirm the verdict check is still posted before any arming decision, that a posting failure yields `failed` with no arm, and that `ciSuitesBlocked` still blocks before the gate.
- Check ledger-import changes for the repo/PR match, the reopen-on-rederive-failure path, and pruning of cited applied comment ids.
- Distinguish gating artefacts from best-effort ones when editing: the check run gates the outcome, while the verdict comment, line comments, wave labels, and CP02 summary are logged-and-continue on failure.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/escalation.ts`
- `services/review-app/fix-pipeline.ts`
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
- `src/review/omp-openrouter.ts`

## Files

- `src/ship/muse-ci.ts`
