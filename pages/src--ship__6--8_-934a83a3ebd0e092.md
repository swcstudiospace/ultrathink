<!-- openwiki:v1 {"module":"src/ship (6/8)","sourcesHash":"198e18536315e3745339fdbdc564b65815bf8af7f9899ccb85fb5369e8c4b604","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the CI driver in `src/ship/muse-ci.ts` that reviews a pull request, optionally drives a fix loop, publishes the verdict, and arms auto-merge only after its gates pass.

Interface

- `MuseCiInput` and `MuseCiOutcome` define the driver inputs and the four terminal outcomes: `merged`, `armed`, `blocked`, and `failed`, each carrying the final head SHA and all review rounds.
- `runMuseCiReview(input)` is the main orchestration function, called by `main` with cwd, repo, PR number, optional head ref, bot identity, config-drift note, and reviewer SHA.
- `main(env, seams?)` is the env-driven entry point, invoked when `import.meta.main` is true. It requires `REPO` and a positive integer `PR_NUMBER`, reads `HEAD_REF`, and returns 0 for `merged`/`armed`, 1 for other outcomes, and 2 for missing input, missing credentials, or bot-token mint failure.
- `failedCheckNamesWithGh(...)` queries the PR `statusCheckRollup` via `gh` and delegates classification to `failedCheckNames`; it is the default `failedChecks` seam.
- `parseConfigDriftNote(raw)` returns the note only if it matches `CONFIG_DRIFT_NOTE_PATTERN`, otherwise `undefined`; `main` logs and drops malformed values.
- `readReviewerSha(revParse?)` returns the driver checkout HEAD only when it is exactly 40 lowercase hex characters.

Contracts

- If the initial PR status cannot be read, `runMuseCiReview` returns `failed` with an empty head SHA and no rounds.
- Verdict publication precedes merging: if `postCheck` fails, the outcome is `failed` and auto-merge is not armed. A non-`completed` final review also returns `failed`.
- If the five-suite session reports blocked, or `ciSuitesBlocked` was set by TREX quarantine checks, the outcome is `blocked` before `mergeGate` is consulted.
- A passing review on the starting head with passing checks arms immediately. Otherwise the driver re-checks that the review passes, the reviewed head equals the current head, the PR is open, and it is not conflicting, then polls via `waitForCiGreen`. Failing checks, timeout, head movement, closure, or conflicts produce `blocked`; after a green wait it re-reads status and re-runs `mergeGate` before arming.
- `waitForCiGreen` treats `passing` plus `MERGEABLE` as green. A `none` check state counts as green only after 60 seconds of sustained absence, and never when `allowNoChecks` is false for a head pushed by this run. `failing` returns immediately.
- Disposition markers are deferred to the first reconcile and honoured only for authors whose resolved collaborator permission is `admin` or `maintain`; unresolved permission yields no authorisation. Prior ledger data is imported only when repo and PR match, then re-derived; on failure, imported non-open dispositions are reopened and their cited comment ids removed from the applied set.
- The fix loop is skipped when `HEAD_REF` is absent (returning `failed`), when the PR touches workflow files, when it carries the `muse:no-fix` label, when there are no findings, or when every finding targets review artifacts. Before pushing, it requires TREX patch-collection checks, review quiescence, and an expected-head lease; pushes use `--force-with-lease` against the exact fixed SHA. Deferred and unknown-observation cycles are separately budgeted at `FIX_LOOP_MAX_DEFERRED_CYCLES` (3), reset after a successful push.
- Fix pushes are refused when TREX digests, thread counts, remote URLs, HEAD, tree state, forbidden files, binary patches, or the secret-content audit (verbatim, decoded, fragmented, XOR, and host-secret forms, with deadline or incomplete decode treated as failure) do not pass. In `main`, no credentialed hierarchy leg, or no Muse token with the hierarchy off, exits via the degraded path returning 2; a configured bot that cannot mint also returns 2.

Connections

- Review and fixing: `src/ship/muse-review.ts`, `src/ship/review-hierarchy.ts`, `src/ship/muse-fix-loop.ts`, `src/ship/muse-work-order.ts`, and `../wiki/context.ts`.
- Findings and scoring: `src/ship/findings.ts`, `src/ship/finding-evidence.ts`, `src/ship/finding-comments.ts`, `src/ship/security.ts`, `src/ship/sca.ts`, and `src/ship/deep-decode.ts` with `../redact.ts`.
- GitHub and verdict surfaces: `src/ship/github.ts`, `src/ship/muse-check.ts`, `src/ship/muse-verdict-comment.ts`, `src/ship/muse-bot.ts`, `../github-app/oauth-store.ts`, and `src/ship/merge.ts`.
- Guard and context subsystems: `src/ship/trex/loop/loop.ts`, `src/ship/ci-suites.ts`, `src/ship/kb-context.ts`, `src/ship/git-safe-diff.ts`, `src/ship/run.ts`, `src/ship/types.ts`, and `src/ship/cp02/export.ts` (type only).

Review notes

- Check any change to the wrapped `run` function: every `git` argv must keep the safe-config injection and the stripping of caller `-c`/`--config`/`--config-env` forms, and non-git argv must pass through the bot-aware runner unchanged.
- Verify SHA handling stays strict: only full SHAs reach fetch, diff, snapshot, and audit paths, with canonical lowercasing and per-pair caching in `changedSince`.
- Confirm publication order is preserved — check run first and gating, verdict comment and line comments best-effort afterwards — and that `ciSuites` results remain recorded without altering the gate except for the explicit blocked check.
- Re-check the pushed-head rule: heads pushed by this run must not gain the 60-second no-checks grace.
- When touching markers, confirm permission resolution still only considers authors of marker-carrying comments, caches per author, and fails closed on any error.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/fix-pipeline.ts`
- `src/claude/hook.ts`
- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/ship.ts`
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`
- `src/kb/lifecycle.ts`
- `src/review/muse-ember.ts`
- `src/review/omp-openrouter.ts`
- `src/review/qwen.ts`
- `src/ship/boot/pipeline.ts`

## Files

- `src/ship/muse-ci.ts`
