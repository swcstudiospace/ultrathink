<!-- openwiki:v1 {"module":"src/ship (6/9)","sourcesHash":"f0df93056d3adfadbdfd296c4f0270de741618a2c5577d14cabb789ffa14e324","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `src/ship/muse-ci.ts` drives one pull-request review run: reviewing the head, reconciling findings into a persistent ledger, publishing a verdict, waiting for CI, and arming auto-merge only after the gates pass.

## Interface

- `MuseCiInput` is the input and dependency-injection surface for `runMuseCiReview`: required `cwd`, `repo`, and `prNumber`, optional `headRef`, `config`, `maxRounds`, `timeoutMs`, `now`, and `bot`, plus injectable seams for command execution (`run`), GitHub access (`github`), review (`review`), check and verdict posting (`postCheck`, `postVerdict`), ledger/disposition/KB reads (`readVerdict`, `readDispositionComments`, `readKbPack`), marker-author permission resolution (`markerAuthorPermission`), re-adjudication snapshots (`readjudicationSnapshot`), wave-label sync (`syncWaveLabels`), line comments (`postLineComments`), host-secret lookup (`hostSecretValues`), security stages (`securityStages`), CI-suite seams (`ciSuites`), CP02 summary (`cp02Summary`), auto-merge arming (`armAutoMerge`), and CI-wait helpers (`sleepMs`, `failedChecks`, `inFlightReviewRuns`, `prHeadOid`, `ownRunId`).
- `MuseCiOutcome` is the terminal result of `runMuseCiReview`: `merged`, `armed`, `blocked`, or `failed`, each carrying `headSha` and the accumulated `rounds`, with a `reason` on all but `merged`.
- `runMuseCiReview` is the exported async entry point; no caller of it is shown in this part of the file.
- `failedCheckNamesWithGh` is exported and is also used internally as the default when `input.failedChecks` is absent; it shells out to `gh pr view --json statusCheckRollup` and returns `[]` on command failure or unparseable output.

## Contracts

- `runMuseCiReview` validates an injected round cap up front via `resolveFixLoopMaxRoundsInput(input.maxRounds)`, before any review runs, and returns `{status: "failed", headSha: "", rounds: []}` when the initial PR status cannot be read.
- Every `git` argv passing through the driver's wrapped `run` is rewritten: caller-supplied `-c`/`--config`/`--config-env` entries (separate, joined, and combined short forms) whose keys match the driver's override set or a broad dangerous-key pattern (credential helpers, `core.*` execution hooks, filters, protocol, proxy, include paths, and others) are dropped, and `trexGitConfigOverrideArgs` plus `withSafeDiffFlags` are then applied.
- Disposition-marker authors are authorised only when their resolved collaborator permission is exactly `admin` or `maintain`; `markerAuthorPermissionWithGh` returns `undefined` for malformed repo/author segments (wrong segment count, `.`/`..`, whitespace, `/`, `?`, `#`, backslash, or control characters) and for non-404 API failures, and callers treat `undefined` as not authorised.
- `readDispositionCommentsWithGh` returns `undefined`, not a partial list, if any paginated line fails to parse or lacks a numeric `id`, string `author`, or string `body`.
- Imported ledger state is not trusted verbatim: if `rederiveImportedDispositions` throws, every non-open imported disposition is reset to `open`, its `roundResolved` is deleted, and cited marker comment ids are removed from `ledger.appliedDispositionCommentIds`.
- Full-SHA gating is enforced before SHAs reach `git`: only strings matching `/^[0-9a-f]{40}$/i` (lowercased) seed `priorHeads`, are fetched, or are diffed/showed; `changedSince` returns no evidence for non-SHA heads or failed diffs, leaving findings open.
- In `finishOutcome`, a failed `postCheck` returns `failed` before any merge step, a non-`completed` latest review returns `failed`, an unreadable fresh PR status returns `failed`, and a set `ciSuitesBlocked` flag returns `blocked`.
- Arming is head-bound: the immediate arm path requires `fresh.checks === "passing"` and no push this run; otherwise `reviewOk` additionally requires the latest head to equal the fresh head, the PR to be `OPEN`, and mergeability not `CONFLICTING`. After `waitForCiGreen` reports green, the driver re-reads PR status and re-runs `mergeGate` before arming.
- `waitForCiGreen` returns `held` if the head moves, the PR leaves `OPEN`, or conflicts appear; `failing` on failing checks; `green` immediately only for `passing` plus `MERGEABLE`; and a `none` rollup counts as green only after 60 s of sustained absence, and never when `allowNoChecks` is false (the case for a head this run pushed).
- `exitDegradedUncredentialed` always returns `2`: it emits an escaped `::error` workflow-command line (escaping `%`, CR, LF via `workflowCommandData`), resolves the head SHA via `gh pr view`, and returns `2` without posting if the SHA cannot be resolved.

## Connections

- Findings and ledger: `findings.ts` (ledger creation, parsing, reconciliation, re-adjudication, disposition markers, scoring), `finding-evidence.ts` (diff ranges), `finding-comments.ts`, `sca.ts`, and `deep-decode.ts` decoding helpers.
- GitHub and verdict surfaces: `github.ts` (`createGithub`, `failedCheckNames`), `muse-check.ts`, `muse-verdict-comment.ts`, `muse-bot.ts`, `../github-app/oauth-store.ts`, and `run.ts` (`defaultRun`).
- Review producers: `muse-review.ts`, `review-hierarchy.ts`, `security.ts`, `review-memory.ts`, `ci-suites.ts`, and `../wiki/context.ts`.
- Merge and context policy: `merge.ts` (`mergeGate`, `reviewPasses`, driver-score gate helpers), `kb-context.ts`, `muse-work-order.ts`, `cp02/export.ts`, and `types.ts` (`DEFAULT_SHIP_CONFIG`, `ShipConfig`, `ReviewResult`).
- Continuum and TREX: `../continuum/policy.ts`, `../continuum/session.ts`, `../continuum/waves.ts`, `../continuum/log.ts`, `trex/loop/loop.ts` (tree/config digests, persistent-layer checks, secret values, process cleanup), plus `git-safe-diff.ts` and `../redact.ts`.

## Review notes

- Any change to the git-argv rewriting must be checked against all token forms it strips (`-c k=v`, `--config k=v`, `-ck=v`, `--config=k=v`, `--config-env`, and combined short globals ending in `C`) and against legitimate post-subcommand `-c` uses that must pass through verbatim.
- Check that new seams keep a real default and that a failing default fails in the intended direction: several readers are fail-open (`getPrFiles`, `buildSnapshot`, KB pack, disposition comments) while permission resolution, diff evidence, and check posting fail closed.
- Verify head binding end to end when touching the merge path: `startHead` versus the final head controls `allowNoChecks`, and the post-wait re-read plus second `mergeGate` call must not be bypassed.
- Confirm the verdict comment path stays non-gating relative to the check run: in the code shown, `finish` posts line comments and the verdict comment after `finishOutcome` has already decided the outcome, logging failures instead of changing them.
- When changing marker handling, preserve the deferred application at first reconcile (stamped with the reviewed head), the visible-marker pre-filter for permission lookups, and the one-shot applied-id pruning behaviour.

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
