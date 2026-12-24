<!-- openwiki:v1 {"module":"src/ship (6/8)","sourcesHash":"3be1ac3edabe6cd6bea0fcfc444c5d5fe6bfb36ba2569d58939f6fc4f5934bac","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/muse-ci.ts"]} -->
# src/ship (6/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/ship/muse-ci.ts` drives one pull-request review run by reviewing the head, optionally looping automated fixes, publishing the verdict, and handing a passing PR to GitHub auto-merge.

## Interface

- `MuseCiInput` and `MuseCiOutcome` define the driver input and its `merged`/`armed`/`blocked`/`failed` results, including test seams for GitHub, review, verdict posting, ledger reads, security stages, CI suites, secret sources, and auto-merge.
- `runMuseCiReview(input)` performs the full review, reconciliation, fix-loop, and merge hand-off; `main(env, seams?)` is invoked under `import.meta.main`, reads `REPO`, `PR_NUMBER`, and `HEAD_REF`, and returns `0` for merged/armed, `1` for other outcomes, and `2` for missing input or credential/identity refusal.
- `failedCheckNamesWithGh(...)` derives failed checks from `statusCheckRollup` and returns `[]` on query or parse failure. `parseConfigDriftNote(...)` accepts only two fixed note shapes. `readReviewerSha(...)` returns only a 40-character lowercase hex SHA.

## Contracts

- Every `git` invocation is rewritten through the TREX config overrides and safe diff flags; caller-supplied dangerous or overridden `-c`/`--config`/`--config-env` forms before `--` are stripped, and a configured bot token wraps the underlying runner.
- An unreadable initial PR status returns `failed` with an empty head. The verdict check is posted before any merge step; if posting fails, the outcome is `failed` and auto-merge is not armed. The verdict comment and line comments are best-effort and only log failures.
- Prior ledger data is imported only when repo and PR match, then marker closures are re-derived against live comments; failure reopens imported closures and drops their applied comment ids. Disposition markers are honoured only for authors resolving to `admin` or `maintain`; unresolved permission fails closed.
- Reconciliation drops findings on review-artifact paths, folds security-stage findings into the same ledger, applies SCA waivers, and stamps the driver score. A TREX quarantine flag blocks patch collection, pushing, and merging.
- Before any fix push, the driver checks TREX tree/git-surface digests, driver thread state, forbidden paths, binary patches, and secret-shaped or host-secret content across every commit in the pushed range, including decoded, reversed, fragmented, XOR, and filename forms; incomplete audits, deadline expiry, digest drift, head drift, or remote drift refuse the push. Pushes use the exact validated commit with `--force-with-lease`.
- The in-flight-review guard polls other runs, defers under separate three-cycle deferral and observation-failure budgets, resets both after a landed push, and abandons a push if the PR head moved.
- CI is re-verified before arming: a pushed head gets no “no checks” grace, a `none` rollup needs a sustained 60-second absence otherwise, and the merge gate is re-run after the wait.

## Connections

Depends on `src/ship/github.ts`, `src/ship/merge.ts`, `src/ship/muse-review.ts`, `src/ship/review-hierarchy.ts`, `src/ship/muse-fix-loop.ts`, `src/ship/muse-bot.ts`, `src/ship/muse-check.ts`, and `src/ship/muse-verdict-comment.ts` for review and publication; on `src/ship/findings.ts`, `src/ship/finding-evidence.ts`, `src/ship/finding-comments.ts`, `src/ship/security.ts`, `src/ship/sca.ts`, and `src/ship/ci-suites.ts` for evidence and scoring; on `src/ship/trex/loop/loop.ts`, `src/ship/deep-decode.ts`, `src/ship/git-safe-diff.ts`, `src/redact.ts`, `src/github-app/oauth-store.ts`, `src/ship/kb-context.ts`, `src/ship/muse-work-order.ts`, `src/ship/cp02/export.ts`, `src/ship/run.ts`, and `src/ship/types.ts` for guarded execution and reporting.

## Review notes

- Check that any new seam cannot bypass the verdict check, TREX quarantine, secret audit, quiescence guard, or post-wait merge-gate recheck.
- Check git-argument rewriting against attached, split, combined, and post-subcommand config forms, and confirm baselines are captured before untrusted windows and never recaptured afterward.
- Check ledger-import and marker changes so imported state cannot close findings without live evidence, and confirm pushed heads remain bound to their own CI rather than the starting head’s.
- Check degraded paths: unreadable status, uncredentialed legs, bot mint failure, malformed drift notes, failed check posting, and timeout or failing CI must not produce exit `0` or an armed merge.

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
