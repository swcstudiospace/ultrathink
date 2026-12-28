<!-- openwiki:v1 {"module":"services/review-app (2/4)","sourcesHash":"ef28d6dc6b51b787bf704b7a0d4ddd0271196492c3b3523630030adc6e9670e5","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["services/review-app/github-client.ts","services/review-app/http.ts","services/review-app/jobs.ts","services/review-app/kb-packs.ts","services/review-app/manifest.ts","services/review-app/merge.ts","services/review-app/patch-policy.ts"]} -->
# services/review-app (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase is the `services/review-app` control plane that talks to GitHub, verifies pull requests for review, publishes KB context, and gates merges.

## Interface

`services/review-app/github-client.ts` exports `GitHubApiError`, data types (`GitHubPullRequest`, `CheckRunRecord`, `CheckRunOutput`, `ReviewCommentInput`, `PullRequestReviewRecord`, and others), the `GitHubClient` interface, and `createGitHubClient(deps)` with injectable `fetch`, `apiBaseUrl`, and `now`. Its methods cover PR reads, files/diff, installation repositories, check runs, reviews/threads (REST plus GraphQL), branch commits, branch-rule checks, auto-merge, merges, issues, labels, collaborator permission, and issue comments. `services/review-app/jobs.ts` exports `createIngestionService` (`runOnce`, `reconcileOnce`); `services/review-app/merge.ts` exports `appMergeGate`, `hasWaiverShape`, `headLabelAttachment`, and `createMergeService` (`runOnce`, `verifyMergeMode`); `services/review-app/patch-policy.ts` exports `patchHash`, `parsePatch`, and `evaluatePatch`. `services/review-app/kb-packs.ts` exports `parseKbRequestMarker`, `buildKbPackHeaderBlock`, `parseLedgerFindings`, `KB_PACK_MARKER`, and `createKbPackService`. `services/review-app/manifest.ts` exports `loadManifest`, both manifest profiles, `manifestProfileForAppParam`, `manifestStartResponse`, `manifestCallbackResponse`, and `setupResponse`; `services/review-app/http.ts` exports `jsonResponse` and `htmlResponse`, used by the manifest handlers.

## Contracts

In `services/review-app/github-client.ts`, `splitOwnerRepo` rejects names that are not exactly `owner/repo` without whitespace; `request` uses `redirect: "error"`, rejects bodies over 5 MiB, and converts non-OK, transport, and non-JSON failures into `GitHubApiError` with a status and optional `retryAfterMs` derived from `retry-after` or, for 403/429, `x-ratelimit-reset`. Pagination follows `rel="next"` only when the URL starts with the configured API base and stops at 20 pages. `toPullRequest` and `toCheckRun` throw on malformed payloads; several list methods silently drop malformed entries instead. `getRepoFileText` and `getCollaboratorPermission` map 404 to `null`; `branchRequiresCheck` maps 404 to `false` and throws on a non-array rules response.

`services/review-app/jobs.ts` re-reads the PR, then checks installation status, open state, head SHA equality, draft state, and effective mode before transitioning to `reviewing`; config is fetched at `pr.baseSha` and cached per repo/base. Retryable `GitHubApiError`/`AppAuthError` failures requeue with `retryHoldMs` while `attempts <​ 5`; other failures end in named terminal states.

`services/review-app/merge.ts`'s `appMergeGate` returns `ok` only with no reasons: it requires a hash-valid 5/5 artifact for the current head, complete coverage, no deducting findings or blocking questions, passing deterministic gates, zero unresolved threads, every required check (latest per name for this head) completed successfully (or skipped/neutral when allowed), an open non-draft mergeable non-fork PR, no outstanding changes-requested, a current lease, and human approval when sensitive paths are touched or bot lines exceed half the diff. Any waiver-shaped truthy key adds `waiver_present`.

`services/review-app/patch-policy.ts` rejects unparsable non-empty patches, out-of-scope files (except test files of PR files), denied paths (`.github/`, `CODEOWNERS`, review/security config, `package.json`, lockfiles, migrations, `.env*`), deletions, renames, binaries, mode changes, new non-test files, test-line removal, and skip/todo/only markers, and enforces caps of 10 files/400 lines/2 new test files per round and 25 files/1000 lines cumulatively.

`services/review-app/kb-packs.ts` parses markers and ledgers strictly and returns `undefined` on malformed input; pack assembly bounds excerpts, records per-source degradation, and fails the candidate when every part is transport-unreachable. `services/review-app/manifest.ts` stores SHA-256 state hashes (domain-separated for the Muse Bot profile) with a one-hour TTL, consumes state before exchanging the code, requires a positive integer App id plus `pem` and `webhook_secret`, writes credentials with mode `0600` in a `0700` directory, and omits the client secret. `services/review-app/http.ts` applies one fixed security-header set to every response.

## Connections

`services/review-app/jobs.ts` and `services/review-app/merge.ts` depend on `TokenBroker`, `ReviewStore`, `GitHubClient`, repo-config parsing, and redaction helpers; merge also reads artifacts and confidence scores from `src/review/`. `services/review-app/kb-packs.ts` depends on the store, the GitHub client, App auth, and a Substrate MCP endpoint over `fetch`, emitting `note` events via `events_emit`. `services/review-app/manifest.ts` depends on `node:fs`/`node:crypto`, config file constants, the store, and the HTTP helpers.

## Review notes

Check that new GitHub endpoints keep origin-pinned pagination, bounded responses, and body-free errors; that gate changes preserve the fail-closed reason set and the final head/lease re-reads before `enableAutoMerge` or the `mergePullRequest` fallback; that patch-policy regexes and caps are not widened asymmetrically between worker and control-plane use; that KB dedupe keys, emission reclaim/retry windows, and marker formats stay in sync with their contract twins; and that manifest profile changes cannot cross-write operator and Muse Bot credential files.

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
