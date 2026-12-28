<!-- openwiki:v1 {"module":"services/review-app (2/4)","sourcesHash":"8946d43b693743bc0b57e565eccbeba68e56ed499449d6c2ad6f417ce574e7e4","sourceSha":"34de59224a137c3b3bc8447a4563657fcf06365a","sources":["services/review-app/github-client.ts","services/review-app/http.ts","services/review-app/jobs.ts","services/review-app/kb-packs.ts","services/review-app/manifest.ts","services/review-app/merge.ts","services/review-app/patch-policy.ts"]} -->
# services/review-app (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `services/review-app` implements the review control plane's GitHub access, job ingestion and reconciliation, KB context packs, GitHub App registration, merge gating, and deterministic patch guardrails.

## Interface

- `services/review-app/github-client.ts` exports `GitHubApiError`, `GitHubClient`, `createGitHubClient`, and record types `GitHubPullRequest`, `PullRequestCommitRecord`, `CheckRunRecord`, `CheckAnnotation`, `CheckRunOutput`, `CheckRunAction`, `ReviewCommentInput`, `PullRequestReviewRecord`. `jobs.ts`, `kb-packs.ts`, and `merge.ts` consume it only via the `GitHubClient` interface.
- `services/review-app/http.ts` exports `jsonResponse` and `htmlResponse`; `manifest.ts` uses both.
- `services/review-app/jobs.ts` exports `IngestionDeps`, `IngestionSummary`, `ReconcileSummary`, and `createIngestionService` returning `runOnce` and `reconcileOnce`.
- `services/review-app/kb-packs.ts` exports `KbPartRequest`, `KbContextRequest`, `KbPartCoverage`, `KbPackHeader`, `LedgerFindingLite`, `KB_PACK_MARKER`, `parseKbRequestMarker`, `buildKbPackHeaderBlock`, `parseLedgerFindings`, and `createKbPackService` returning `runOnce`.
- `services/review-app/manifest.ts` exports `loadManifest`, `operatorManifestProfile`, `museBotManifestProfile`, `manifestProfileForAppParam`, `manifestStartResponse`, `manifestCallbackResponse`, and `setupResponse`.
- `services/review-app/merge.ts` exports `MergeGateInput`, `MergeGateResult`, `hasWaiverShape`, `headLabelAttachment`, `appMergeGate`, and `createMergeService` returning `runOnce` and `verifyMergeMode`.
- `services/review-app/patch-policy.ts` exports `PatchFileChange`, `PatchEvaluation`, `patchHash`, `parsePatch`, and `evaluatePatch`. No external callers are shown in the supplied sources.

## Contracts

- `github-client.ts` rejects repository names not exactly `owner/repo` with `GitHubApiError(status 0)`, sends `redirect: "error"`, rejects bodies over 5 MiB, caps REST and GraphQL thread pagination at 20 pages, and follows `next` links only under the configured API origin. Non-OK errors carry status and optionally `retryAfterMs` parsed from `retry-after` or, for 403/429, `x-ratelimit-reset`; messages are fixed strings. `toPullRequest` throws when `number`, head SHA, or base SHA is absent; `fork` is true when head repo is null or differs from base repo. `getRepoFileText` and `getCollaboratorPermission` return `null` on 404, `branchRequiresCheck` returns `false` on 404, and file text throws when encoding is not `base64`. GraphQL errors or missing `data` throw status 422.
- `jobs.ts` leases claims for 15 minutes, retries at most 5 attempts only for status 0, 429, ≥500, or a retry hint, holds retries by `retryHoldMs`, caches repo config per repo/base SHA, and moves unverifiable jobs to `cancelled`, `superseded`, `needs_human`, or `terminal_failed`. `RepoConfigError` is terminal; other failures become `needs_human` after retries.
- `kb-packs.ts` parses KB markers strictly, requires `repository.private === true` plus matching repo, PR, and head prefix for packs, dedupes via store emission claims with 10-minute pending reclaim, 15-minute failed retry, and 24-hour give-up, and records scans even after errors. Write-back dedupes finding ids in store state and assigns 90/90/30/7-day expiries for blocker/major/minor/nit.
- `manifest.ts` hashes state with SHA-256 (domain-separated for the Muse Bot profile), expires it after 1 hour via single-use store consumption, writes credential files at mode `0600` in a `0700` directory, and returns 400 for missing/invalid state and 502 for failed conversions.
- `merge.ts` `appMergeGate` requires a hash-valid 5/5 artifact for the current head, complete coverage, no deducting or blocking items, passing deterministic gates, zero unresolved threads, latest-per-head required checks successful, open non-draft mergeable non-fork PR, current lease, and human approval for sensitive paths or bot line share >0.5; any waiver-shaped truthy key adds `waiver_present`.
- `patch-policy.ts` caps rounds at 10 files, 400 lines, 2 new test files and cumulatively 25 files and 1000 lines; denies out-of-scope, deleted, renamed, binary, mode-change, and new non-test files, denied paths including `.github/`, `CODEOWNERS`, review configs, `package.json`, lockfiles, migrations, and `.env*`, plus test-line removal or skip/todo/only markers.

## Connections

`jobs.ts` depends on `../../src/redact.ts`, `app-auth.ts`, `config.ts`, `repo-config.ts`, `scheduler.ts`, `store.ts`, and `types.ts`. `kb-packs.ts` depends on Node `zlib`/`fs`, `app-auth.ts`, `store.ts`, `work-orders.ts` for the verdict check name, and `config.substrate` via injected `fetch`. `merge.ts` depends on `../../src/review/artifact-store.ts`, `calibration.ts`, `confidence-score.ts`, `../../src/redact.ts`, `repo-config.ts`, and `store.ts`. `manifest.ts` depends on Node `crypto`/`fs`/`path`, `config.ts` file-name constants, and `store.ts`. `github-client.ts` and `patch-policy.ts` take injected `fetch`/`now` or none beyond Node built-ins.

## Review notes

Check pagination-origin and response-size changes, that error paths never interpolate response bodies, token-role minting per operation, KB private-repo and marker-matching gates, emission claim/retry timing, manifest state domain separation and file modes, merge terminal-versus-waiting reason classification and disarm-before-supersede ordering, and patch parser handling of renames, binary hunks, and test-file scope derivation.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/github-client.ts`
- `services/review-app/http.ts`
- `services/review-app/jobs.ts`
- `services/review-app/kb-packs.ts`
- `services/review-app/manifest.ts`
- `services/review-app/merge.ts`
- `services/review-app/patch-policy.ts`
