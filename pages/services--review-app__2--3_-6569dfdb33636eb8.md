<!-- openwiki:v1 {"module":"services/review-app (2/3)","sourcesHash":"24f73bb012f09c608e09823be24693563eedc85b30e46a6f769ce4222eeda594","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["services/review-app/jobs.ts","services/review-app/kb-packs.ts","services/review-app/manifest.ts","services/review-app/merge.ts","services/review-app/patch-policy.ts","services/review-app/publish.ts","services/review-app/reconcile.ts","services/review-app/repo-config.ts","services/review-app/review-pipeline.ts","services/review-app/review-worker.ts"]} -->
# services/review-app (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase verifies queued pull requests, runs the canonical review pipeline, publishes results, guards patches and merges, and handles GitHub App registration and knowledge-base interop.

## Interface

- `services/review-app/jobs.ts` exports `createIngestionService` (`runOnce(limit=10)`, `reconcileOnce()`), `IngestionDeps`, `IngestionSummary`, and `ReconcileSummary`; `services/review-app/reconcile.ts` is its shown executable caller.
- `services/review-app/review-pipeline.ts` exports `runReviewPipeline`, `ReviewPipelineInput`, `ReviewPipelineDeps`, and `ReviewPipelineOutcome`; `services/review-app/review-worker.ts` invokes it and `runFixPipeline` over a Unix-socket worker server when run as main.
- `services/review-app/publish.ts` exports pure planners `toCheckRunOutput`, `toReviewComments`, `parseDiffHunks`, `planThreadReconciliation`, `extractFindingKey`, `demotionNotice`, plus `createPublisher` (`startCheck`, `failCheck`, `publishScored`) and `artifactHashOf`.
- `services/review-app/merge.ts` exports pure `appMergeGate`, `hasWaiverShape`, `headLabelAttachment`, and `createMergeService` (`runOnce(limit=5)`, `verifyMergeMode`).
- `services/review-app/patch-policy.ts` exports `patchHash`, `parsePatch`, and `evaluatePatch`.
- `services/review-app/repo-config.ts` exports `parseRepoConfig`, `effectiveMode`, `assertRepoBudgetsTighten`, `loadRepoConfigFromBase`, `RepoConfigError`, `DEFAULT_REPO_CONFIG`, `SERVER_BUDGET_DEFAULTS`, and `REPO_CONFIG_PATH`.
- `services/review-app/manifest.ts` exports `loadManifest`, `operatorManifestProfile`, `museBotManifestProfile`, `manifestProfileForAppParam`, `manifestStartResponse`, `manifestCallbackResponse`, and `setupResponse`.
- `services/review-app/kb-packs.ts` exports `parseKbRequestMarker`, `buildKbPackHeaderBlock`, `KB_PACK_MARKER`, `parseLedgerFindings`, and `createKbPackService` (`runOnce(limit=25)`).

## Contracts

- Ingestion in `services/review-app/jobs.ts` claims with a 15-minute lease, excludes already-processed ids in one run, re-reads the PR, and maps closed/draft/moved-head/disabled cases to `cancelled`/`superseded`; missing installation, inactive installation, and invalid repo config end in `terminal_failed`/`needs_human`. Retryable `AppAuthError`/`GitHubApiError` (status 0, 429, ≥500, or `retryAfterMs`) requeue with `retryHoldMs` while `attempts <​ 5`; other errors end in `needs_human`. Repo config is cached per shown cache key and read at `pr.baseSha` from `.ultrathink/review.json`.
- `services/review-app/repo-config.ts` returns defaults for `null`, throws `RepoConfigError` on non-JSON, non-object, unknown keys, wrong types, or bounds above ceilings; `effectiveMode` returns `off` when disabled, otherwise the lower of server mode and `modeCeiling`. `loadRepoConfigFromBase` throws on an empty base ref.
- `services/review-app/review-pipeline.ts` returns typed `failed` outcomes for empty diffs, oversize diffs, Ember errors, and grounding failure; a `scored` outcome carries the computed score, artifact, routing tier, and gauntlet summary.
- `services/review-app/patch-policy.ts` caps patches at 10 files/400 lines/2 new test files per round and 25 files/1000 lines cumulatively, denies listed paths, deletions, renames, binary and mode changes, new non-test files, out-of-scope files, and test-line removal or skip/todo/only markers, and rejects non-empty patches that parse to no files.
- `services/review-app/publish.ts` adopts check runs by name, `external_id=job:<​id>`, and optional app id, batches annotations at 50, truncates text at 65,535, anchors inline comments only inside diff hunks, adopts a prior summary review by commit plus marker, and retries review creation without comments once on a 422. Advisory mode maps to `neutral`/`action_required`; non-advisory maps 5/5 to `success`.
- `services/review-app/merge.ts`: `appMergeGate` accumulates named reasons and requires a hash-valid 5/5 result for the current head, complete coverage, no deducting findings or blocking questions, passing deterministic gates, zero open threads, latest-per-head required checks successful, open non-draft mergeable non-fork PR, current lease, and human approval for sensitive paths or bot line share >0.5; any waiver-shaped truthy key adds `waiver_present`. The service no-ops unless mode is `merge`, guards re-entry, disarms auto-merge before `superseded` on head moves, arms auto-merge after a fresh head re-read, and falls back to a merge call pinned to `job.headSha`.
- `services/review-app/manifest.ts` hashes state with SHA-256 (profile domain-separated), stores it for one hour, consumes it on callback, returns 400/502/503 JSON errors without echoing conversion bodies, and writes pem, webhook secret, and credentials with mode `0600` under a `0700` state dir; `client_secret` is not written.
- `services/review-app/kb-packs.ts` strictly parses markers and ledgers (returning `undefined` on malformed input), baselines unscanned deliveries on first run, claims emissions by dedupe key with 10-minute pending reclaim, 15-minute failed retry, and 24-hour give-up, bounds pack excerpts, fails a candidate when every part is transport-unreachable, and records scans in a `finally` block.

## Connections

All services depend on `ReviewStore`, `TokenBroker`, and `GitHubClient` interfaces from sibling files in `services/review-app/`. `services/review-app/review-pipeline.ts` wires `src/review/` Ember, grounding, routing, gauntlet, confidence-score, and artifact modules; `services/review-app/merge.ts` and `services/review-app/publish.ts` also read `src/review/` artifacts, calibration, and score rendering. `services/review-app/kb-packs.ts` calls a Substrate MCP endpoint and GitHub via injected `fetch`/`GitHubClient`, reading the bot private key from disk. `services/review-app/review-worker.ts` builds Muse/OpenRouter completers and sandbox runners from `src/muse/` and `src/review/`.

## Review notes

- Check that terminal versus retryable classification, lease-guarded transitions (`transitionJobIf`), and head re-reads before arming or merging are preserved together.
- Check that config, required checks, and security policy are still read at base refs, and that ceilings remain tighten-only.
- Check marker, ledger, check-name, and external-id formats against their counterparts in `src/ship/` and `src/review/` when either side changes.
- Check that KB-pack scanning stays exception-contained per delivery while ingestion, pipeline, patch, and merge paths keep their distinct failure outcomes.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/jobs.ts`
- `services/review-app/kb-packs.ts`
- `services/review-app/manifest.ts`
- `services/review-app/merge.ts`
- `services/review-app/patch-policy.ts`
- `services/review-app/publish.ts`
- `services/review-app/reconcile.ts`
- `services/review-app/repo-config.ts`
- `services/review-app/review-pipeline.ts`
- `services/review-app/review-worker.ts`
