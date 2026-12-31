<!-- openwiki:v1 {"module":"src/ship (6/9)","sourcesHash":"61e9bfc56b101b54e9e722bd1c6c36102cbdb2638d59d1e78e47be7b34f1398f","sourceSha":"7aa74311fae6a61dd29570281cc5f705ee0cd73c","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/9)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/ship/muse-ci.ts` drives one pull request through review, findings reconciliation, verdict publication, and conditional auto-merge arming.

## Interface

- `MuseCiInput` in `src/ship/muse-ci.ts`: required `cwd`, `repo`, `prNumber`; optional `headRef`, `config`, `maxRounds`, `timeoutMs`, `now`, `bot`, `configDriftNote`, `reviewerSha`, and injectable seams for GitHub, review, checks, verdict comments, disposition comments, marker permissions, snapshots, KB packs, line comments, secrets, security stages, CI suites, CP02, auto-merge, sleeping, failed checks, in-flight runs, and head reads.
- `MuseCiOutcome`: discriminated `merged`, `armed`, `blocked`, or `failed`, each carrying `headSha` and `rounds`; all except `merged` carry `reason`.
- `runMuseCiReview(input)`: the main exported driver in this part. No caller is shown in this part.
- `failedCheckNamesWithGh`, `prFileStatsWithGh`, `ciReadinessWithGh`: exported `gh`-backed helpers. The first two are used internally as defaults and for diff statistics; no internal call to `ciReadinessWithGh` is shown.

## Contracts

- `runMuseCiReview` first calls `resolveFixLoopMaxRoundsInput(input.maxRounds)`, then captures native-thread and git-surface baselines before session creation.
- Every `git` argv passed through its internal `run` wrapper has dangerous or overridden `-c`/`--config`/`--config-env` forms stripped, `trexGitConfigOverrideArgs` inserted, and `withSafeDiffFlags` applied. Non-`git` argv passes through the bot-token wrapper when `bot` is present, otherwise the base runner.
- If the initial `github.prStatus` returns nothing, the outcome is `failed` with empty `headSha` and no rounds.
- In `finishOutcome`, a failed `postCheck` returns `failed` before any merge step. A non-`completed` latest review, or a failed fresh `prStatus` re-read, also returns `failed`. A set `ciSuitesBlocked` flag returns `blocked` before gating.
- `mergeGate` is evaluated against fresh status, re-evaluated after `waitForCiGreen` succeeds, and arming occurs only through `armAutoMerge`; `armed.merged` maps to `merged`, otherwise `armed`.
- `waitForCiGreen` returns `held` if the head moves, the PR leaves `OPEN`, or conflicts appear; `failing` on failing checks; `green` immediately only for `passing` plus `MERGEABLE`; a `none` rollup counts as green only after 60,000 ms when `allowNoChecks` is not `false`; otherwise it returns `timeout` at `config.mergeTimeoutMs`.
- A head differing from `startHead` disables the immediate green path and passes `allowNoChecks: !pushedThisRun` to the wait.
- The imported ledger from a prior verdict is accepted only when `repo` and `pr` match. `rederiveImportedDispositions` failure reopens non-open dispositions, deletes `roundResolved`, and drops cited applied comment ids.
- Disposition authors are authorised only when resolved permission trims/lowercases to `admin` or `maintain`; resolution failures cache as `undefined`. `markerAuthorPermissionWithGh` returns `undefined` for invalid repo/author segments, `"none"` on a 404 response, and `undefined` on other failures.
- `readDispositionCommentsWithGh` returns `undefined` on non-zero exit or on any line that fails to parse or lacks numeric `id`, string `author`, or string `body`.
- Snapshot and diff-evidence paths accept only full 40-hex SHAs after lowercasing; `fileContent` returns `undefined` for empty, `..`-rooted, or control-character paths.
- `reconcile` returns without changes when `result.status` is not `completed`, drops review-artifact paths before ledger ingestion, and wraps marker application, re-adjudication, and re-verification in catches that let the round continue.

## Connections

This part imports from `src/continuum/policy.ts`, `src/continuum/session.ts`, `src/continuum/waves.ts`, `src/continuum/log.ts`, `src/github-app/oauth-store.ts`, `src/redact.ts`, `src/wiki/context.ts`, and sibling modules in `src/ship/` covering findings, adjudication, findings return, fix-loop records and rules, evidence, git diff flags, GitHub, KB context, merge gating, the Muse bot, checks, fix loop, review, review memory, CI suites, TREX loop guards, review hierarchy, work orders, verdict comments, CP02 export types, diff risk, readiness, the default runner, SCA waivers, security stages, and shared ship types. It also imports Node `child_process`, `fs`, and `path` modules.

## Review notes

- Check any change to the internal `run` wrapper against all `-c` forms: separate, attached, `--config=`, and `--config-env`, before and after the subcommand, and against the value-taking git globals that affect position tracking.
- Check head binding: `startHead`, `resume` heads, `reviewedHead`, and `finalHead` must not be interchanged, especially the `pushedThisRun` and findings-return comparisons.
- Check that `postCheck` failure, non-completed reviews, stale status, and re-gate failure still precede any `arm` call.
- Check ledger import changes for the reopen-on-rederive-failure path and for pruning of applied disposition ids.
- Check seam defaults: most defaults shell out through the wrapped `run` to `gh` or `git`; injected seams bypass those paths but not the permission, SHA, or parsing guards implemented in this file.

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
