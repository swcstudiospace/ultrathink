<!-- openwiki:v1 {"module":"services/review-app (2/3)","sourcesHash":"5cc71ffda80e28737d94c7eb63fd528a7a22e97b8ef9d84f0c204c6026a58fa7","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["services/review-app/kb-packs.ts","services/review-app/manifest.ts","services/review-app/merge.ts","services/review-app/patch-policy.ts","services/review-app/publish.ts","services/review-app/reconcile.ts","services/review-app/repo-config.ts","services/review-app/review-pipeline.ts","services/review-app/review-worker.ts","services/review-app/sandbox.ts"]} -->
# services/review-app (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `services/review-app` implements KB context packs and write-back, GitHub App registration, the merge gate and controller, patch guardrails, check/review publication, reconciliation, per-repo configuration, the review pipeline, its worker entrypoint, and sandboxed witness execution.

## Interface

- `services/review-app/kb-packs.ts`: `KB_PACK_MARKER`, `parseKbRequestMarker(text)`, `buildKbPackHeaderBlock(header)`, `parseLedgerFindings(body)`, and `createKbPackService(deps)` returning `{runOnce(limit?)}`, plus request/header/coverage/summary types. Only `createKbPackService` calls the others internally among the shown files.
- `services/review-app/manifest.ts`: `loadManifest(path)`, `operatorManifestProfile(config)`, `museBotManifestProfile(config)`, `manifestProfileForAppParam(config, app)`, `manifestStartResponse(deps, profile?)`, `manifestCallbackResponse(url, deps)`, `setupResponse()`.
- `services/review-app/merge.ts`: `hasWaiverShape(value)`, `headLabelAttachment(input)`, `appMergeGate(input)`, `createMergeService(deps)` returning `{runOnce(limit?), verifyMergeMode()}`.
- `services/review-app/patch-policy.ts`: `patchHash(patch)`, `parsePatch(patch)`, `evaluatePatch(input)`.
- `services/review-app/publish.ts`: `extractFindingKey(body)`, `demotionNotice(result)`, `toCheckRunOutput(result, opts)`, `parseDiffHunks(diff)`, `toReviewComments(result, diff, excludeKeys?)`, `planThreadReconciliation(input)`, `createPublisher(deps)` returning `{startCheck, failCheck, publishScored}`, `artifactHashOf(artifact)`.
- `services/review-app/repo-config.ts`: `REPO_CONFIG_PATH`, `SERVER_BUDGET_DEFAULTS`, `DEFAULT_REPO_CONFIG`, `RepoConfigError`, `parseRepoConfig(text, ceilings?)`, `effectiveMode(serverMode, repoConfig)`, `assertRepoBudgetsTighten(repo, ceilings)`, `loadRepoConfigFromBase(reader, baseRef, ceilings?)`.
- `services/review-app/review-pipeline.ts`: `runReviewPipeline(input, deps)`.
- `services/review-app/sandbox.ts`: `buildSandboxArgs(command, opts)`, `createSandboxRunner(opts?)`.
- `services/review-app/reconcile.ts` and `services/review-app/review-worker.ts` export nothing; both run only under `import.meta.main`. The latter wires `runReviewPipeline` and a fix pipeline into `createWorkerServer`.

## Contracts

- Parsers fail closed to `undefined` or thrown `RepoConfigError`: `parseKbRequestMarker` in `services/review-app/kb-packs.ts` validates repo form, PR ref, SHA hex, and non-empty parts/files; `parseLedgerFindings` returns `undefined` unless every finding has id/title/kind/provenance and severity in `blocker|major|minor|nit`; `parseRepoConfig` rejects unknown keys, wrong types, and bounds above ceilings.
- `createKbPackService.runOnce` baselines unscanned deliveries once via store state `baselined`, claims emissions through `claimKbPackEmission` (pending reclaim 10m, failed retry 15m, give-up 24h), records scans in `finally`, and catches per-delivery scan/retry errors. Pack assembly uses 60s per Substrate call and a 240s deadline; parts after the deadline are marked `notQueried`, and if every part has three transport failures it returns failure instead of posting. Write-back persists emitted finding ids after each `events_emit` and sets `expires_at` by severity (90/90/30/7 days).
- `appMergeGate` in `services/review-app/merge.ts` accumulates deduplicated reason codes; `ok` requires empty reasons, including 5/5 for the current head, hash-valid artifact, full coverage, no deducting/blocking/deterministic-gate failures, latest required checks for that head successful (or skipped/neutral only when `allowSkipped`), open non-draft mergeable non-fork PR, current lease, and human approval when sensitive paths match or bot line share exceeds 0.5. Any truthy waiver-shaped key adds `waiver_present`. `createMergeService.runOnce` no-ops unless `config.mode==="merge"`, guards re-entry, disarms auto-merge before marking head-moved jobs superseded, and routes terminal versus waiting outcomes via `TERMINAL_GATE_REASONS` and `MAX_MERGE_ATTEMPTS=240`.
- `evaluatePatch` in `services/review-app/patch-policy.ts` rejects unparseable non-empty patches, denied paths (`.github/`, `CODEOWNERS`, review/security config, `package.json`, lockfiles, `migrations/`, `.env*`), out-of-scope files, deletions, renames, binary and mode changes, new non-test files, any removed test lines, added skip/todo/only markers, and caps of 10 files/400 lines/2 new test files per round and 25 files/1000 lines cumulatively. Scope is `prFiles` plus test files whose derived source file is in `prFiles`.
- `createPublisher` in `services/review-app/publish.ts` adopts a check run by name plus `external_id=job:<​jobId>`, truncates text at 65535 chars, sends annotations in batches of 50, adopts a prior review by commit and summary marker, retries a 422 review with no inline comments, and offers the Fix-with-Muse action only when non-advisory, mode is `fix|merge`, `fork===false`, and score is below 5.
- `runReviewPipeline` in `services/review-app/review-pipeline.ts` returns `{status:"failed"}` with no artifact for empty or oversize diffs, Ember errors, or grounding failure; a scored outcome is produced only after grounding, gauntlet, and `computeConfidenceScore`.
- `manifestCallbackResponse` in `services/review-app/manifest.ts` requires `code` and `state`, consumes a hashed state (domain-separated for the muse-bot profile) for exactly one of the two profiles, requires positive integer conversion `id` plus `pem` and `webhook_secret`, writes files with mode `0600` under a `0700` state dir, and writes only id/clientId/slug/htmlUrl to the credentials JSON. `loadRepoConfigFromBase` throws on an empty base ref.

## Connections

- `services/review-app/kb-packs.ts` depends on `./app-auth.ts`, `./config.ts`, `./github-client.ts`, `./store.ts`, `./work-orders.ts`, GitHub REST via `fetch`, and Substrate MCP tools `corpus_status`, `docs_search`, `docs_lightrag_query`, `memory_search`, and `events_emit`.
- `services/review-app/merge.ts`, `services/review-app/publish.ts`, and `services/review-app/review-pipeline.ts` depend on `../../src/review/artifact-store.ts`, `../../src/review/calibration.ts`, `../../src/review/confidence-score.ts`, and `../../src/redact.ts`; the pipeline also uses `../../src/review/finding-card.ts`, `../../src/review/muse-ember.ts`, `../../src/review/routing.ts`, `../../src/review/prover.ts`, and `../../src/review/adversary.ts`.
- `services/review-app/repo-config.ts` depends on `../../src/muse/types.ts` and `./types.ts`; `services/review-app/manifest.ts` on `./config.ts`, `./http.ts`, `./store.ts`; `services/review-app/reconcile.ts` on `./app-auth.ts`, `./config.ts`, `./github-client.ts`, `./jobs.ts`, `./store.ts`; `services/review-app/review-worker.ts` on `../../src/muse/complete.ts`, `../../src/muse/coder.ts`, `../../src/muse/types.ts`, `../../src/review/openrouter.ts`, `./fix-pipeline.ts`, `./sandbox.ts`, `./worker-protocol.ts`.

## Review notes

- Check marker strings, dedupe-key construction, and state keys in `services/review-app/kb-packs.ts` together; changing coverage thresholds changes both `coverageOf` and rendered text.
- Check reason-code strings in `services/review-app/merge.ts` against `TERMINAL_GATE_REASONS` and job-state transitions, and required-check normalization against `.github/security-policy.json` parsing.
- Check `TEST_FILE`, `TEST_WEAKENING`, and deny-list ordering in `services/review-app/patch-policy.ts`; `parsePatch` and `changedLinesFor` must agree on the current file.
- Check profile file names and state-hash domains in `services/review-app/manifest.ts` as a pair; operator hashes use an empty domain.
- Check sandbox argv in `services/review-app/sandbox.ts` as a whole, especially `--clearenv`, the four `--setenv` entries, bind flags, and the 64KiB output cap in `createSandboxRunner`.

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
