<!-- openwiki:v1 {"module":"services/review-app (2/3)","sourcesHash":"1a9f89d2a19d6ffd52bca0f921699a4275eb38dacbfb61febf94c4eda18be8ec","sourceSha":"c33dec7bab793eda6d4739bba6530903e78a9b49","sources":["services/review-app/kb-packs.ts","services/review-app/manifest.ts","services/review-app/merge.ts","services/review-app/patch-policy.ts","services/review-app/publish.ts","services/review-app/reconcile.ts","services/review-app/repo-config.ts","services/review-app/review-pipeline.ts","services/review-app/review-worker.ts","services/review-app/sandbox.ts"]} -->
# services/review-app (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `services/review-app` handles KB context packs, GitHub App registration, merge gating, patch guardrails, check/review publication, reconciliation, per-repo config, the review pipeline, its worker entrypoint, and sandboxed witness execution.

## Interface (exported names and what calls them)

- `services/review-app/kb-packs.ts`: `parseKbRequestMarker`, `buildKbPackHeaderBlock`, `parseLedgerFindings`, and `KB_PACK_MARKER` implement the marker/ledger formats; `createKbPackService(deps).runOnce(limit?)` scans stored deliveries internally via `detectCandidates`, `assembleAndPost`, `writeBackFindings`, and `emitEvent`.
- `services/review-app/manifest.ts`: `loadManifest`, `operatorManifestProfile`, `museBotManifestProfile`, `manifestProfileForAppParam`, `manifestStartResponse`, `manifestCallbackResponse`, and `setupResponse`; no caller is shown in the provided source.
- `services/review-app/merge.ts`: pure `appMergeGate`, `hasWaiverShape`, and `headLabelAttachment` are used by `createMergeService(deps)`, which exposes `runOnce(limit?)` and `verifyMergeMode()`.
- `services/review-app/patch-policy.ts`: `patchHash`, `parsePatch`, and `evaluatePatch`; no caller is shown in the provided source.
- `services/review-app/publish.ts`: pure `extractFindingKey`, `demotionNotice`, `toCheckRunOutput`, `parseDiffHunks`, `toReviewComments`, and `planThreadReconciliation` feed `createPublisher(deps)` (`startCheck`, `failCheck`, `publishScored`); `artifactHashOf` wraps `wrapArtifact`.
- `services/review-app/repo-config.ts`: `REPO_CONFIG_PATH`, `SERVER_BUDGET_DEFAULTS`, `DEFAULT_REPO_CONFIG`, `RepoConfigError`, `parseRepoConfig`, `effectiveMode`, `assertRepoBudgetsTighten`, and `loadRepoConfigFromBase`; `parseRepoConfig`/`effectiveMode` are called from `services/review-app/merge.ts`.
- `services/review-app/review-pipeline.ts`: `runReviewPipeline(input, deps)` returns a discriminated scored/failed outcome; called by `services/review-app/review-worker.ts`, an `import.meta.main` script also serving `runFixPipeline`.
- `services/review-app/reconcile.ts`: `import.meta.main` script only; builds config, broker, store, GitHub client, and `createIngestionService(...).reconcileOnce()`.
- `services/review-app/sandbox.ts`: `buildSandboxArgs` and `createSandboxRunner`, the latter returning a `ProverRunner` used by `services/review-app/review-worker.ts`.

## Contracts (invariants and failure behaviour the code enforces)

- `services/review-app/kb-packs.ts`: `parseKbRequestMarker` returns `undefined` for malformed JSON, bad repo/`pull_request` ref, non-positive PR number, bad 7–64-char hex SHA, empty parts, or empty file lists; `parseLedgerFindings` returns `undefined` on any unusable ledger entry or severity outside blocker/major/minor/nit. `runOnce` baselines unscanned deliveries once, records each scan in a `finally`, logs and continues on per-delivery errors, and resolves emissions through `store.claimKbPackEmission` with 10-minute pending reclaim, 15-minute failed retry, and 24-hour give-up. Per-part Substrate calls time out at 60s; assembly stops querying after 240s; if every part is transport-unreachable the candidate fails for retry instead of posting. Write-back stores emitted finding ids under `writeback:<​repo>:<​pr>` after each successful `events_emit`, with 90/90/30/7-day expiries by severity.
- `services/review-app/merge.ts`: `appMergeGate` returns `ok` only with no reasons; it adds reasons for waiver-shaped truthy keys, missing/invalid artifact, stale head, non-5 score, failed clauses, incomplete coverage, deducting findings, blocking questions, failed deterministic gates, open threads, missing/non-successful latest-per-head required checks, closed/draft/non-mergeable/fork/changes-requested PR, stale lease, and unapproved sensitive-path or >0.5 bot-line-share cases. `createMergeService.runOnce` is a no-op outside `merge` mode or when already running, claims at most `limit` `gate_ready` jobs under a 5-minute lease, and requeues below 240 attempts.
- `services/review-app/patch-policy.ts`: `evaluatePatch` rejects unparseable non-empty patches, denied paths (`.github/`, `CODEOWNERS`, review/security config, `package.json`, lockfiles, migrations, `.env*`), out-of-PR-scope files, deletions, renames, binary/mode changes, new non-test files, test-line removal, skip/todo/only markers in test files, and caps of 10 files/400 lines/2 new test files per round and 25 files/1000 lines cumulative.
- `services/review-app/publish.ts`: output text is truncated at 65,535 chars; annotations are sent in batches of 50; check adoption matches name, `external_id=job:<​id>`, and app id when known; advisory conclusion is never `success`/`failure`, non-advisory is `success` only for a 5/5 result; the fix action requires non-advisory `fix`/`merge` mode, `fork===false`, and score <​5.
- `services/review-app/repo-config.ts`: `parseRepoConfig` throws `RepoConfigError` for non-JSON/non-object input, unknown keys, or bounds above ceilings; defaults are enabled with `maxRounds` 3 and server-ceiling invocation budgets. `effectiveMode` returns `off` when disabled and otherwise the lower of server mode and `modeCeiling`. `loadRepoConfigFromBase` throws on an empty base ref.
- `services/review-app/review-pipeline.ts`: empty diff, oversize diff, Ember throw, or grounding failure returns `{status:"failed"}` with no artifact; a scored outcome builds its artifact from the computed score, coverage, and gauntlet result.
- `services/review-app/manifest.ts`: callbacks return 400 for missing/invalid/expired state or missing code, 502 for failed/malformed conversion, and 503 when the manifest file cannot load; state hash is domain-separated by profile for the Muse Bot profile only.
- `services/review-app/sandbox.ts`: `buildSandboxArgs` always emits the listed bwrap isolation flags, cleared environment, `/work` bind (read-only unless `writableWork`), and `--chdir /work`; output is capped at 64 KiB and timeout/abort sends `SIGKILL`.

## Connections (what it depends on)

- Shared review core: `../../src/review/artifact-store.ts`, `confidence-score.ts`, `calibration.ts`, `finding-card.ts`, `muse-ember.ts`, `routing.ts`, `prover.ts`, `adversary.ts`, plus `../../src/muse/complete.ts`, `types.ts`, `coder.ts`, `../../src/review/openrouter.ts`, and `../../src/redact.ts`.
- Sibling services: `services/review-app/config.ts`, `store.ts`, `github-client.ts`, `app-auth.ts`, `http.ts`, `work-orders.ts`, `jobs.ts`, `fix-pipeline.ts`, and `worker-protocol.ts`.
- External surfaces: GitHub REST via injected `GitHubClient`/`fetch`, Substrate MCP tools `corpus_status`, `docs_search`, `docs_lightrag_query`, `memory_search`, and `events_emit` via `fetch`, and `bwrap` via `node:child_process.spawn`.

## Review notes (what to check when it changes)

- Marker, header, and ledger formats in `services/review-app/kb-packs.ts` against their named twins, dedupe keys, claim/retry timing, and exactly-once state updates after each event emission.
- Any new gate clause or waiver-shaped key in `services/review-app/merge.ts`, required-check selection from `.github/security-policy.json`, and head re-reads before arming or merging.
- Deny-list, test-file detection, weakening patterns, and cap arithmetic in `services/review-app/patch-policy.ts`.
- Conclusion mapping, annotation batching, thread reconciliation, and review adoption in `services/review-app/publish.ts`.
- Tighten-only bounds, allowlisted models, and base-ref pinning in `services/review-app/repo-config.ts`.
- Manifest state consumption order, profile file separation, and file modes (`0o700` dir, `0o600` files) in `services/review-app/manifest.ts`.
- Sandbox argv, environment clearing, and output/timeout handling in `services/review-app/sandbox.ts`.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/kb-packs.ts`
- `services/review-app/manifest.ts`
- `services/review-app/merge.ts`
- `services/review-app/patch-policy.ts`
- `services/review-app/publish.ts`
- `services/review-app/reconcile.ts`
- `services/review-app/repo-config.ts`
- `services/review-app/review-pipeline.ts`
- `services/review-app/review-worker.ts`
- `services/review-app/sandbox.ts`
