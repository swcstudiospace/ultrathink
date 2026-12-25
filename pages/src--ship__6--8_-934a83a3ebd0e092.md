<!-- openwiki:v1 {"module":"src/ship (6/8)","sourcesHash":"1345c45a4d429a55630b1e55d9f63ec4a5991734a610f972fa01f9fd52254165","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/ship/muse-ci.ts","src/ship/muse-fix-loop.ts","src/ship/muse-review.ts","src/ship/muse-verdict-comment.ts","src/ship/muse-work-order.ts","src/ship/nudge.ts"]} -->
# src/ship (6/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` runs Muse-based PR review, applies fixes in a convergence-bounded loop, escalates stalled PRs to the Session Lane, maintains the single verdict comment, and nudges finished local sessions to ship.

## Interface

- `src/ship/muse-review.ts`: exports `MUSE_REVIEW_MODEL`, `MUSE_REVIEW_EFFORT`, `MUSE_REVIEW_MAX_MODEL_STEPS`, `MUSE_REVIEW_TIMEOUT_MS`, `reviewWithMuse`, `usesMuseReviewer`, and `usesLocalReviewer`.
- `src/ship/muse-fix-loop.ts`: exports `MUSE_FIX_BOT_AUTHOR`, `MuseFixAuthor`, `MuseFixResult`, `isReviewArtifactPath`, `museFixPrompt`, `fixMuseFindings`, `MuseFixLoopInput`, `MuseFixLoopOutcome`, and `runMuseFixLoop`.
- `src/ship/muse-ci.ts` (part 2 only): exports `parseConfigDriftNote`, `readReviewerSha`, and `main`, the env-driven entry invoked when the module is main; `main` calls `runMuseCiReview`, which drives `runMuseFixLoop` with custom review and fix callbacks.
- `src/ship/muse-verdict-comment.ts`: exports `MUSE_VERDICT_MARKER`, `VerdictOutcome`, `buildVerdictComment`, `readVerdictCommentBody`, and `upsertVerdictComment`.
- `src/ship/muse-work-order.ts`: exports `WorkOrderTriggerKind`, `WorkOrder`, `buildWorkOrderMarker`, `parseWorkOrderMarker`, `buildWorkOrderCheckText`, `isWorkflowFile`, `workflowFilesIn`, `detectCycling`, and `buildEscalationTask`.
- `src/ship/nudge.ts`: exports `SHIP_CLI`, `ShipNudge`, and `shipNudge`.

## Contracts

- `reviewWithMuse` in `src/ship/muse-review.ts` returns a `failed` `ReviewResult` with no spawn when no OAuth token resolves, and also on `gh`/`git` failure, empty diff, diff over `MAX_DIFF_BYTES`, child non-zero exit, or a score inconsistent with comments (5 with comments, or below 5 with none). The diff is `origin/<​base>...headSha` from `SAFE_DIFF_FLAGS`.
- `runMuseFixLoop` in `src/ship/muse-fix-loop.ts` has no round-count check in the loop; it stops as `passed`, `blocked`, or `needs-fixes` when a round passes, is blocked or non-completed, has no comments, `stop()` returns a reason, the fixer fails or commits nothing, or a new head repeats a seen SHA or a seen tree fingerprint.
- `fixMuseFindings` tries `muse`, then `omp`, then `qwen`, advancing only on throw or non-zero exit, and returns `{ ok: false }` if all fail or git operations fail. When the verified-code freeze is active it reverts porcelain paths outside the allowed set, fails if any survive, stages only the allowed set, and creates one commit; it contains no push call.
- The fix callback in `src/ship/muse-ci.ts` (part 2) pushes only after `awaitReviewQuiescent` confirms no foreign in-flight review run and an unchanged PR head, after `trexSafeToCollectPatch` post checks and a secret-content audit of every commit in `base..tip`; failures in those checks set `ciSuitesBlocked` and return `{ ok: false }` instead of pushing. The push uses `--force-with-lease` against the recorded head and the exact `fixed.headSha` refspec.
- `markEscalation` in `src/ship/muse-ci.ts` builds a `WorkOrder` with `engine: "wonder"` and `requester: "system"`, but returns without setting it when another assignee holds the wave, when the suspend label blocks queueing, or when `forkedBranch()` is not `false`.
- `parseWorkOrderMarker` in `src/ship/muse-work-order.ts` returns `undefined` unless engine, repo shape, ref, non-empty task, trigger kind, requester, and optional `head_sha` all type-check; `buildWorkOrderMarker` escapes `-->` in the JSON. `buildVerdictComment` in `src/ship/muse-verdict-comment.ts` renders `reviewerSha` only if it matches 40-hex, renders the CP02 figure only for a decimal string with complete billing and at least one accepted task, and neutralises `review-continuum:` outside the continuum block. `upsertVerdictComment` PATCHes the first marker comment from an allowed bot login, else POSTs, returning `ok: false` on `gh` failure.

## Connections

- `src/ship/muse-review.ts` depends on `../muse/complete.ts`, `../redact.ts`, `./claude-review.ts`, `./git-safe-diff.ts`, `./run.ts`, and `./types.ts`; `src/ship/muse-fix-loop.ts` depends on `../muse/types.ts`, `../redact.ts`, `../review/qwen.ts`, `./findings.ts`, `./git-safe-diff.ts`, `./muse-review.ts`, `./run.ts`, and `./types.ts`.
- `src/ship/muse-verdict-comment.ts` depends on `./findings.ts`, `./kb-context.ts`, `./cp02/export.ts`, `./ci-suites.ts`, `./run.ts`, and `./types.ts`; `src/ship/nudge.ts` depends on `../claude/state.ts`, `./policy.ts`, `../track/gateway.ts`, and `./types.ts`.
- Child processes invoked across these files include `gh`, `git`, `muse exec`, `omp`, `qwen`, and `node_modules/.bin/biome`.

## Review notes

- Check any change to marker framing in `src/ship/muse-work-order.ts` against `parseWorkOrderMarker` round-tripping, including tasks containing `-->`.
- Check path handling in `src/ship/muse-fix-loop.ts` preserves the root-anchored artifact exclusion, `-z` porcelain parsing of renames, and revert-survivor failure.
- Check edits to `src/ship/muse-ci.ts` keep every push preceded by the quiescence, expected-head, tree-digest, forbidden-file, and secret-audit checks returning false on missing data, binary patches, or deadline expiry.
- Check rendering changes in `src/ship/muse-verdict-comment.ts` keep untrusted fields passing through `safeVerdictText`/`kbToken`/`evidenceToken` and keep the ledger block last when a ledger is present.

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
- `src/continuum/cli.ts`
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`
- `src/kb/lifecycle.ts`
- `src/review/muse-ember.ts`
- `src/review/omp-openrouter.ts`
- `src/review/qwen.ts`

## Files

- `src/ship/muse-ci.ts`
- `src/ship/muse-fix-loop.ts`
- `src/ship/muse-review.ts`
- `src/ship/muse-verdict-comment.ts`
- `src/ship/muse-work-order.ts`
- `src/ship/nudge.ts`
