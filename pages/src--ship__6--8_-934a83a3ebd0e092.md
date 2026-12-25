<!-- openwiki:v1 {"module":"src/ship (6/8)","sourcesHash":"e7e5479e93ba8abe9c9185d8f9622d0c00573763d8f25c8581f05bd968a448af","sourceSha":"c33dec7bab793eda6d4739bba6530903e78a9b49","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the CI driver in `src/ship/muse-ci.ts` that reviews a pull request, optionally drives a fix loop, publishes the verdict, and arms auto-merge only after the gates pass.

## Interface

- `MuseCiInput` / `MuseCiOutcome` — input carries `cwd`, `repo`, `prNumber`, optional `headRef`, `config`, `bot`, and many injectable seams (`run`, `github`, `review`, `postCheck`, `postVerdict`, `readVerdict`, `readDispositionComments`, `markerAuthorPermission`, `securityStages`, `ciSuites`, `armAutoMerge`, `sleepMs`, `inFlightReviewRuns`, `prHeadOid`, etc.); outcome is `merged | armed | blocked | failed`, each with `headSha` and `rounds`, plus `reason` except for `merged`.
- `runMuseCiReview(input)` — the main driver; called by `main` in this file.
- `main(env, seams?)` — env entry point reading `REPO` / `PR_NUMBER` / `HEAD_REF`; invoked directly when `import.meta.main` is true. Returns `0` for merged/armed, `1` for blocked/failed outcomes, `2` for missing inputs, missing credentials, or a bot token that cannot be minted.
- `failedCheckNamesWithGh(...)`, `parseConfigDriftNote(raw)`, `readReviewerSha(revParse?)` — exported helpers for failed-check names, validating the drift-note string against a fixed pattern, and reading a 40-hex reviewer SHA.

## Contracts

- If the initial `prStatus` cannot be read, or the verdict check cannot be posted, the outcome is `failed` and no merge is armed.
- Merge requires `mergeGate` to pass, the review to pass on the current head, the PR to be open and non-conflicting, and CI to be green via `waitForCiGreen`; a head pushed by this run gets no “no checks” grace (`allowNoChecks: false`), while an untouched head needs a sustained 60 s absence.
- Disposition markers are honoured only from authors whose resolved permission is `admin` or `maintain`; unresolved permission yields no authorisation. Imported ledger closures are re-derived against live comments and reopened on failure.
- The fix loop is skipped for workflow-file PRs and for the `muse:no-fix` label, escalates via a work order instead, and is quiesced after 3 deferred or 3 unobservable cycles; budgets reset only after a successful push.
- Push is guarded by TREX tree/git-surface/thread checks and a secret-content audit of every commit in `base..tip`; any mismatch, binary patch, forbidden path, or audit deadline sets `ciSuitesBlocked` and refuses collection or push. Push uses `--force-with-lease` against the exact validated commit.
- `postVerdict`, line comments, and the CP02 summary are best-effort after the check is posted; their failures are logged and do not change the outcome.

## Connections

Depends on `src/github-app/oauth-store.ts`, `src/redact.ts`, and `src/wiki/context.ts`, plus siblings in `src/ship/` including `findings.ts`, `finding-evidence.ts`, `github.ts`, `merge.ts`, `muse-bot.ts`, `muse-check.ts`, `muse-fix-loop.ts`, `muse-review.ts`, `muse-verdict-comment.ts`, `muse-work-order.ts`, `ci-suites.ts`, `review-hierarchy.ts`, `security.ts`, `sca.ts`, `kb-context.ts`, `deep-decode.ts`, `git-safe-diff.ts`, `run.ts`, `types.ts`, and `trex/loop/loop.ts`. It shells out through the injected `Run` seam to `gh` and `git`.

## Review notes

- Check any change to the `git` argv wrapper: safe `-c` overrides must stay unconditional and caller-supplied dangerous config keys must still be stripped in every position.
- Verify baseline capture order stays early: git-surface, remote-URL, and native-thread baselines are taken before the ci-suites/TREX window and never re-adopted afterwards.
- Audit terminal paths for exactly-one publication: `finish` posts the check, then the verdict, then closes the ci-suites session; early returns such as the missing-`headRef` path bypass `finish`.
- Re-examine fail-closed branches in the secret audit and tiling checks: deadline or incomplete decode must still read as a leak, and before-text suppression must use the base tree, not the pushed range.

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
