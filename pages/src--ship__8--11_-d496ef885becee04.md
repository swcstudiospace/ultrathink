<!-- openwiki:v1 {"module":"src/ship (8/11)","sourcesHash":"4d87b60625e3a7c9528dc219e59a47e460c3560a0e326cbeb6079ce3e2431a87","sourceSha":"03c3395cca880c88371c38875c5f37dcea3c69bc","sources":["src/ship/muse-ci.ts","src/ship/muse-fix-loop.ts","src/ship/muse-review.ts"]} -->
# src/ship (8/11)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` runs the Muse review gate in CI: it reviews a pull-request head, optionally fixes findings in bounded rounds, pushes fixes through guarded checks, and posts the verdict or an escalation.

## Interface

- `src/ship/muse-review.ts` exports `MUSE_REVIEW_MODEL`, `MUSE_REVIEW_EFFORT`, `MUSE_REVIEW_MAX_MODEL_STEPS`, `MUSE_REVIEW_TIMEOUT_MS`, `reviewWithMuse`, `usesMuseReviewer`, and `usesLocalReviewer`. `reviewWithMuse` returns a `ReviewResult` with status `completed` or `failed`.
- `src/ship/muse-fix-loop.ts` exports `MUSE_FIX_BOT_AUTHOR`, `MuseFixAuthor`, `MuseFixResult`, `isReviewArtifactPath`, `museFixPrompt`, `fixMuseFindings`, `runMuseFixLoop`, `MuseFixLoopInput`, `MuseFixLoopOutcome`, and re-exports round-cap helpers from `src/ship/round-cap.ts`.
- `src/ship/muse-ci.ts` (part 2 only) exports `parseConfigDriftNote`, `readReviewerSha`, and `main`. `main` validates `REPO` and `PR_NUMBER`, resolves credentials and bot identity, calls `runMuseCiReview`, logs each round, and returns 0 for `merged`/`armed`, 1 for other outcomes, and 2 for missing inputs or unmintable bot identity. The internal fix callback calls `runMuseFixLoop` and `fixMuseFindings`.

## Contracts

- `reviewWithMuse` returns `failed` without spawning a review when no Muse OAuth token resolves, when `gh pr view`, `git fetch`, or `git diff` fails, when the diff is empty, or when it exceeds `MAX_DIFF_BYTES`. A score of `GREPTILE_MAX_SCORE` with comments, or a lower score with no comments, is also `failed`.
- `fixMuseFindings` tries `muse`, then `omp`, then `qwen`; all failing returns `{ ok: false }`. No worktree change returns `{ ok: true, committed: false }`. When the freeze is active, out-of-set paths are restored and cleaned, survivors after re-read fail the round, and only allowed paths are staged. A fixer that exposes previously ignored files fails before staging.
- `runMuseFixLoop` throws on a negative or non-integer `priorRounds`. A failing `save` callback stops further fixing. A throwing `onEvent` observer is swallowed.
- In `src/ship/muse-ci.ts`, `trexSafeToCollectPatch` returns `false` on blocked CI suites, surviving fixer processes, digest or HEAD mismatches, forbidden paths in the fix range, thread-count increases, missing baselines, or unavailable finish digests. The pre-push secret audit returns failure on binary patches, forbidden files, or detected host-secret/secret-shaped content in added and context lines, commit objects, or changed paths. Push uses `--force-with-lease` against the verified head and the exact `fixed.headSha`.
- `parseConfigDriftNote` returns the input only when it matches `CONFIG_DRIFT_NOTE_PATTERN`; otherwise `undefined`. `readReviewerSha` returns only a 40-hex string; any error or other output yields `undefined`.

## Connections

- `src/ship/muse-review.ts` depends on `src/muse/complete.ts` for the token and JSONL parsing, `src/ship/claude-review.ts` for the prompt, diff fence, and response parsing, `src/ship/git-safe-diff.ts`, `src/ship/run.ts`, and `src/redact.ts`.
- `src/ship/muse-fix-loop.ts` depends on `src/ship/fix-loop-rules.ts`, `src/ship/review-continuum.machine.ts`, `src/ship/review-run.machine.ts`, `src/ship/findings.ts`, `src/ship/muse-review.ts`, and `src/review/qwen.ts`.
- `src/ship/muse-ci.ts` (part 2) calls `assessReadiness`, `ciReadinessWithGh`, `buildVerdictComment`, `postVerdict`, `buildEscalationTask`, `runMuseFixLoop`, `fixMuseFindings`, ledger helpers, and `gh`/`git` via the injected `run`.

## Review notes

- Check that any new failure path in `reviewWithMuse` still returns `failed` with `headSha` set and does not spawn the child.
- Check that changes to `fixMuseFindings` preserve the single-commit result, the `-z` porcelain parsing for renames, and the revert-then-re-read sequence before staging.
- Check that changes to the `muse-ci.ts` fix callback keep the pre-fix, post-fix, pre-push, and post-audit `trexSafeToCollectPatch` calls in order, and that the lease still pins the reviewed head.
- Check that new audit decoders in `muse-ci.ts` share the single deadline and fail closed (returning a leak verdict) on timeout or incomplete decoding rather than passing.
- Check that cap, cycling, and silent-round exits in `muse-ci.ts` still set `stopNote` or call `markEscalation` before `finish`.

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
- `src/ship/muse-fix-loop.ts`
- `src/ship/muse-review.ts`
