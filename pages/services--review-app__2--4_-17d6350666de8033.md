<!-- openwiki:v1 {"module":"services/review-app (2/4)","sourcesHash":"905b5026f70e596f9c76d4780e8b9899a9e76f686d0cddfe775e10e097ab751c","sourceSha":"78da6cd8e891621f651c80746b4d4dffc36b0343","sources":["services/review-app/github-client.ts","services/review-app/http.ts","services/review-app/jobs.ts","services/review-app/kb-packs.ts","services/review-app/manifest.ts","services/review-app/merge.ts","services/review-app/patch-policy.ts"]} -->
# services/review-app (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `services/review-app` implements the GitHub control plane: API access, job ingestion and reconciliation, KB context packs, App registration, merge gating, patch guardrails, and HTTP response helpers.

## Interface

- `services/review-app/github-client.ts` exports `GitHubApiError`, the `GitHubClient` interface with its record/input types, and `createGitHubClient(deps?)`; `services/review-app/jobs.ts`, `services/review-app/kb-packs.ts`, and `services/review-app/merge.ts` consume it as `deps.github`.
- `services/review-app/http.ts` exports `jsonResponse(body, status?)` and `htmlResponse(body, status?, csp?)`; `services/review-app/manifest.ts` uses both.
- `services/review-app/jobs.ts` exports `createIngestionService(deps)` returning `runOnce(limit?)` and `reconcileOnce()`, plus `IngestionDeps`, `IngestionSummary`, and `ReconcileSummary`.
- `services/review-app/kb-packs.ts` exports `createKbPackService(deps)` returning `runOnce(limit?)`, plus `KB_PACK_MARKER`, `parseKbRequestMarker`, `buildKbPackHeaderBlock`, `parseLedgerFindings`, and request/header/coverage/summary types.
- `services/review-app/manifest.ts` exports `loadManifest`, `operatorManifestProfile`, `museBotManifestProfile`, `manifestProfileForAppParam`, `manifestStartResponse`, `manifestCallbackResponse`, and `setupResponse`.
- `services/review-app/merge.ts` exports `appMergeGate`, `hasWaiverShape`, `headLabelAttachment`, `createMergeService(deps)` returning `runOnce(limit?)` and `verifyMergeMode()`, and gate/deps/summary types.
- `services/review-app/patch-policy.ts` exports `patchHash`, `parsePatch`, `evaluatePatch`, `PatchFileChange`, and `PatchEvaluation`.

## Contracts

- In `services/review-app/github-client.ts`, requests use `redirect: "error"`, cap bodies at 5 MiB, follow at most 20 pages, and only follow `Link: next` URLs under the configured API base. Non-OK responses throw `GitHubApiError` with status and derived `retryAfterMs` but no body; malformed PR/check-run payloads throw status `0`. `splitOwnerRepo` rejects names that are not exactly `owner/repo` without whitespace. `getRepoFileText` and `getCollaboratorPermission` map 404 to `null`; `branchRequiresCheck` maps 404 to `false`.
- In `services/review-app/jobs.ts`, ingestion claims with a 15-minute lease, re-reads the PR, and moves jobs to `reviewing` only when the PR is open, non-draft, head-matched, and mode-enabled; otherwise it writes `cancelled`, `superseded`, or `needs_human`. Retryable `GitHubApiError`/`AppAuthError` failures requeue with `retryHoldMs` while `attempts <​ 5`.
- In `services/review-app/kb-packs.ts`, pack candidates require `repository.private === true`, matching repo/PR, and prefix-compatible head SHAs. Emissions are claimed by dedupe key, stale `pending` claims are reclaimable after 10 minutes, `failed` emissions retry after 15 minutes and stop after 24 hours, and the first `runOnce` baselines stored deliveries without acting. Write-back tracks emitted finding IDs in the store before counting a finding written.
- In `services/review-app/manifest.ts`, manifest state is SHA-256 hashed (with a `muse-bot` domain separator for that profile), expires after one hour, and is consumed on callback; credential files are written with mode `0600` under a `0700` state directory, and the stored credentials JSON contains only `id` and optional `clientId`, `slug`, and `htmlUrl`.
- In `services/review-app/merge.ts`, `appMergeGate` returns `ok` only with no reasons: it fails on any waiver-shaped truthy key, missing/invalid artifact, non-5/5 or clause-failing result, incomplete coverage, deducting findings, blocking questions, failed deterministic gates, open threads, missing/unsuccessful required checks, closed/draft/non-mergeable/fork PRs, stale lease, and unapproved sensitive-path or majority-bot changes.
- In `services/review-app/patch-policy.ts`, `evaluatePatch` rejects unparseable non-empty patches, out-of-scope files, denied paths, deletions, renames, binary or mode changes, new non-test files, test-line removals or skip markers, and caps of 10 files, 400 lines, and 2 new test files per round, and 25 files and 1000 lines cumulatively.

## Connections

`services/review-app/jobs.ts` depends on `../../src/redact.ts`, `./app-auth.ts`, `./config.ts`, `./repo-config.ts`, `./scheduler.ts`, `./store.ts`, `./watchdog.ts`, and `./types.ts`. `services/review-app/kb-packs.ts` depends on `node:zlib`, `node:fs`, `./app-auth.ts`, `./config.ts`, `./store.ts`, and `MUSE_VERDICT_CHECK_NAME` from `./work-orders.ts`, and calls Substrate MCP tools and the GitHub API. `services/review-app/merge.ts` depends on `../../src/review/artifact-store.ts`, `../../src/review/calibration.ts`, `../../src/review/confidence-score.ts`, `../../src/redact.ts`, and the local config, repo-config, store, and types modules. `services/review-app/manifest.ts` depends on `node:crypto`, `node:fs`, `node:path`, `./config.ts`, `./http.ts`, and `./store.ts`. `services/review-app/patch-policy.ts` depends only on `node:crypto`.

## Review notes

- Check changes to status-to-`null`/`false` mappings, pagination bounds, and error construction in `services/review-app/github-client.ts`, since callers branch on `GitHubApiError.status` and `retryAfterMs`.
- Check state-transition names, terminal-reason strings, and attempt/lease constants in `services/review-app/jobs.ts` and `services/review-app/merge.ts`, since summaries and store state depend on them.
- Check marker parsing, dedupe keys, and claim/retry timing in `services/review-app/kb-packs.ts` when delivery shapes or store methods change.
- Check profile file names and state-hash domains in `services/review-app/manifest.ts` so operator and muse-bot callbacks cannot consume each other's state.
- Check gate reason strings against `TERMINAL_GATE_REASONS` in `services/review-app/merge.ts` and denied-path/cap constants in `services/review-app/patch-policy.ts` when adding new cases.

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
