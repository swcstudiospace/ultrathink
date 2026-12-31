<!-- openwiki:v1 {"module":"src/ship (6/9)","sourcesHash":"edd7807820d43bc0260354389af37e3ce3b073e7ba9718388b5e4895e558272b","sourceSha":"fc72c0139a146129196093daef715d8de2f4b9a3","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/ship/muse-ci.ts` drives one pull-request review run, reconciles its findings into a ledger, publishes a verdict, and arms auto-merge when the merge conditions are met.

## Interface

The visible part of `src/ship/muse-ci.ts` exports `MuseCiInput`, `MuseCiOutcome`, `failedCheckNamesWithGh`, and `runMuseCiReview`.

`MuseCiInput` requires `cwd`, `repo`, and `prNumber`. Optional inputs include `headRef`, `config`, `maxRounds`, `timeoutMs`, `now`, `bot`, `configDriftNote`, `reviewerSha`, `env`, and injectable seams for GitHub access, review, verdict and check posting, disposition-comment reading, marker-author permission resolution, re-adjudication snapshots, KB-pack reading, line comments, host secrets, security stages, CI suites, CP02 summary, auto-merge arming, sleeping, failed-check lookup, in-flight review runs, PR head lookup, and file operations through `run`.

`MuseCiOutcome` is a discriminated union with `merged`, `armed`, `blocked`, or `failed`, carrying `headSha` and `rounds`; the last three also carry `reason`.

`failedCheckNamesWithGh` runs `gh pr view --json statusCheckRollup` and returns `failedCheckNames` for the parsed rollup, or `[]` on command or parse failure. `runMuseCiReview` uses it as the default `failedChecks` seam. No caller of `runMuseCiReview` is shown in this part.

## Contracts

`runMuseCiReview` calls `resolveFixLoopMaxRoundsInput(input.maxRounds)` before reading PR status. If `github.prStatus` returns no status, it returns `failed` with an empty head SHA and no rounds.

Every `git` invocation passing through the constructed `run` wrapper is rewritten before execution: caller configuration entries for override and enumerated dangerous keys are removed in `-c`, `--config`, joined, and `--config-env` forms, then `trexGitConfigOverrideArgs` and `withSafeDiffFlags` are applied. Non-`git` commands pass through the bot-token wrapper when `input.bot` is present, otherwise through the base runner.

A prior verdict comment is parsed with `parseLedgerFromComment`; its findings, `nextId`, `lastRound`, applied disposition IDs, and `findingsReturn` are copied only when the parsed repo and PR match the input. `rederiveImportedDispositions` is then attempted; on exception, non-open dispositions are reset to `open`, `roundResolved` is deleted, and cited applied-comment IDs are removed.

Disposition-marker authors are authorised only when the resolved permission, lower-cased, is `admin` or `maintain`. Permission results are cached per lower-cased author, resolution exceptions become `undefined`, and only authors of comments where `commentHasVisibleDispositionMarker` returns true (or throws) are resolved.

In `reconcile`, comments whose path satisfies `isReviewArtifactPath` are excluded before raw findings are built. Restored rounds reuse supplied stage runs and skip security stages; other rounds call `input.securityStages ?? runSecurityStages`. Marker application, re-adjudication, and re-verification are each wrapped so a throw does not stop the round. `computeDriverScore` is assigned to `result.driverScore`, and comments are bound to raised finding IDs by match key or by an incumbent `priorId`.

In `finishOutcome`, `postCheck` is called before any arming; a non-ok result returns `failed`. A non-`completed` latest review also returns `failed`. PR status is re-read before gating, `ciSuitesBlocked` or a blocked CI-suites verdict returns `blocked`, and `mergeGate` is evaluated through `gateFor`, which adds a findings-return exemption only when the recorded final-score head, the latest review head, and the gated head all match. After a CI wait returns green, status is re-read and the gate is re-evaluated before `armAndReport`.

`waitForCiGreen` returns `held` when the head moves, the PR is not `OPEN`, or mergeability becomes `CONFLICTING`; `failing` for failing checks; green only for `passing` with `MERGEABLE`, or for a sustained 60,000 ms `none` state when `allowNoChecks` is not `false`; otherwise `timeout` at `config.mergeTimeoutMs`.

## Connections

`src/ship/muse-ci.ts` depends on `src/continuum/policy.ts`, `src/continuum/session.ts`, `src/continuum/waves.ts`, and `src/continuum/log.ts`; on `src/github-app/oauth-store.ts`, `src/redact.ts`, and `src/wiki/context.ts`; and on sibling modules in `src/ship/` for findings, adjudication, findings return, fix-loop records and rules, finding evidence, GitHub access, KB context, merging, bot identity, checks, fixing, review, review memory, CI suites, security, SCA, types, verdict comments, work orders, hierarchy review, deep decoding, and TREX loop helpers.

## Review notes

Check that any new `MuseCiInput` seam has a default with the same failure behaviour as the seam it replaces, especially `undefined`-versus-empty distinctions in comment, permission, verdict, and KB reads. Check git-wrapper changes against attached, split, combined-short, post-subcommand, and `--` argument forms. Check head binding wherever scores, gates, snapshots, or diffs are computed: run-start head, reviewed head, raised head, and fresh PR head are kept distinct in the code. Check that check posting still precedes arming and that status and gate are re-evaluated after `waitForCiGreen`. Check marker changes for the permission allowlist, one-shot applied-ID handling, and the reset path when re-derivation throws.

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
