<!-- openwiki:v1 {"module":"src/review (1/2)","sourcesHash":"6c9f31c0768caa6c6e986d76f01f155897e23f1f5778cbf6d33ce94622f53618","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["src/review/adversary.ts","src/review/api-providers.ts","src/review/artifact-cli.ts","src/review/artifact-store.ts","src/review/attempts.ts","src/review/calibration.ts","src/review/cascade.ts","src/review/cli.ts","src/review/confidence-score.ts","src/review/finding-card.ts","src/review/json-object.ts","src/review/kb-context.ts"]} -->
# src/review (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the review pipeline: finding refutation, provider completers, artifact storage, calibration gating, cascade orchestration, CLI surfaces, canonical scoring, finding-card verification, reply extraction, and knowledge-base context.

## Interface

- `src/review/adversary.ts` exports `AdversaryCompleter`, `FindingTier`, `AdversaryFinding`, `ParsedAdversaryReply`, `AdversaryTranscript`, `AdversaryResult`, `AdversaryError`, `buildAdversarySystemPrompt`, `buildAdversaryUserPrompt`, `buildAdversaryPrompt`, `parseAdversaryReply`, and `runAdversary`; `runAdversary` calls the prompt builders, the injected completer, and the parser.
- `src/review/api-providers.ts` exports endpoint/version/model constants, `resolveClaudeReviewModel`, `resolveDeepseekReviewModel`, `createClaudeReviewCompleter`, and `createDeepseekReviewCompleter`; both factories return a `MuseCompleter` invoked as `(system, user, signal)`.
- `src/review/artifact-cli.ts` exports `runReviewCommand`, dispatching `show`, `list`, and `metrics`. `src/review/artifact-store.ts` exports `reviewsDir`, `canonicalJson`, `diffHashFor`, `promptHashFor`, `artifactHashFor`, `wrapArtifact`, `serializeStored`, `validateArtifact`, `validateStoredText`, `parseStoredText`, `writeArtifact`, `readArtifact`, `listArtifacts`, and artifact types.
- `src/review/attempts.ts` exports `REVIEW_ATTEMPT_MARKER`, `countAttempts`, and `nextAttempt`. `src/review/calibration.ts` exports eligibility and metric functions (`isGateEligibleRecord`, `precisionAtThreshold`, `expectedCalibrationError`, `brierScore`, `eligibility`, `isGateEligible`, `gateMode`, `evaluateConfidenceGate`, `calibrationReport`, `renderCalibrationReport`, `evaluateAutoDemotion`), label parsing/appending (`parseReviewLabelArgs`, `readLedger`, `appendLabel`, `appendHeadScoreLabel`, `headScoreLabelsForHead`), `CALIBRATION_FLOORS`, and related types.
- `src/review/cascade.ts` exports `loadGsdContext`, `toHitlClarifications`, `runCascade`, `createCountingProvider`, and cascade input/result types. `src/review/cli.ts` exports `REVIEW_COMMENT_MARKER`, `parseArgs`, `diffHash`, `severityCounts`, `normalizeResult`, `buildSummary`, `buildCommentBody`, `fetchViaGh`, and `runReviewCli`.
- `src/review/confidence-score.ts` exports `CONFIDENCE_SCORE_VERSION`, `ULTRATHINK_CHECK_NAME`, `shameSeverityForCard`, `proofStatusForCard`, `adversaryTierForCard`, `computeConfidenceScore`, and `renderConfidenceSummary`. `src/review/finding-card.ts` exports `deriveSeverity`, `snippetHash`, `stableFindingKey`, `verifyFindingCard`, `groundFindingCard`, `groundFindingCards`, and `parseFindingCards`.
- `src/review/json-object.ts` exports `balancedObjectEnd` and `lastScoredJsonObject`. `src/review/kb-context.ts` exports `KB_PACK_MAX_CHUNKS`, `buildKbPackQuery`, `buildKbPack`, and pack dependency/result types.

## Contracts

- `src/review/adversary.ts`: `runAdversary` throws `AdversaryError` for an empty claim, completer failure, or unparsable reply. `parseAdversaryReply` accepts one JSON object, optionally in a single fence; `refuted` requires a non-empty `counterexample`, `survived` requires a non-empty string `refutationLog`. Claims are wrapped in nonce-delimited fences with embedded fence prefixes escaped.
- `src/review/api-providers.ts`: model ids must match `/^[A-Za-z0-9._:-]+$/` or resolution throws; missing API keys throw before any request. HTTP failures are classified by status and passed through `redactSecrets` with the API key. The DeepSeek leg retries once only when `finish_reason` is `"length"`, text is absent with reasoning present or present without a complete scored object, and the configured cap is below its retry ceiling.
- `src/review/artifact-store.ts`: `validateArtifact` enforces SHA/hash formats, `score` 0–100, `confidence` 0–1, non-empty `model`/`policyVersion`, closed verdict set, parseable `at`, and finding/hitl shapes. `validateStoredText` additionally recomputes the content hash. `writeArtifact` validates, then writes with flag `wx` and returns `written: false` on `EEXIST`. `listArtifacts` skips invalid files and sorts by `at` descending.
- `src/review/calibration.ts`: gate eligibility requires at least 20 eligible labelled samples, precision at 0.8 of at least 0.8, and ECE at most 0.1. Records without `predictedConfidence`, with `labelKind: "auto"`, or labelled by the PR author (case-insensitive) are ineligible. `appendLabel` and `appendHeadScoreLabel` throw on duplicate keys. `evaluateAutoDemotion` demotes only with enough samples plus a precision or ECE breach.
- `src/review/cascade.ts`: any deterministic gate failure yields `fail`. Skipping the LLM requires clean deterministic results, no risky paths, and a test-only or very small diff. With no provider after escalation the verdict is `fail`; blocking questions yield `needs-hitl`; an LLM score below `policy.minPassScore` yields `fail`.
- `src/review/cli.ts`: argument errors return code 2; unreadable diff, unavailable `gh`, empty diff, missing/unusable core, and core failure return code 0 skip outcomes. Only `--strict` with score below 5 returns code 1. `normalizeResult` rejects non-integer scores outside 0–5 and invalid confidence.
- `src/review/confidence-score.ts`: `computeConfidenceScore` dedupes by stable key keeping highest severity then proof rank, maps speculative cards to `speculative` proof, and sets `isFive` only when all seven clauses pass and the derived shame score is 5.
- `src/review/finding-card.ts`: categories, severities, impacts, and evidence types are closed sets. Severity is derived from the policy table, with `llm_assertion` downgraded one step. Verification recomputes `snippetHash` and re-derives severity; grounding requires the snippet to equal the file lines exactly. `parseFindingCards` rejects unknown envelope/entry keys and separates speculative cards.
- `src/review/json-object.ts`: extraction scans backwards over at most 1000 `{` candidates and returns the last balanced object parsing to a numeric `score`.
- `src/review/kb-context.ts`: `buildKbPack` throws `TypeError` only for a non-string diff; missing state, embed failure, empty query, no hits, and budget exhaustion return explicit `no-pack` results with codes.

## Connections

Code in these files imports `node:crypto`, `node:fs`, and `node:path`; `../decisions/client.ts`, `../muse/complete.ts`, and `../redact.ts` (`src/review/api-providers.ts`); `./artifact-store.ts` and `./routing.ts` (`src/review/artifact-cli.ts`); `./shame-score.ts` and `./confidence-score.ts` types (`src/review/artifact-store.ts`); `../hitl/types.ts` and `./policy.ts` (`src/review/cascade.ts`); `../mcp/redirect.ts`, `../muse/types.ts`, and `./openrouter.ts` (`src/review/cli.ts`); `./adversary.ts`, `./calibration.ts`, `./finding-card.ts`, `./muse-ember.ts`, and `./shame-score.ts` (`src/review/confidence-score.ts`); and `../kb/code-index.ts`, `../kb/embed.ts`, `../kb/lifecycle.ts`, `../kb/local-knowledge.ts`, and `./muse-ember.ts` (`src/review/kb-context.ts`).

## Review notes

Check that strict parsers still reject rather than repair malformed replies, that transport/parse failures never become passing verdicts, and that hash inputs in `canonicalJson`, `snippetHash`, and `stableFindingKey` are unchanged. Verify secret-bearing error paths in `src/review/api-providers.ts` still pass through `redactSecrets`, DeepSeek retry triggers remain narrow, and `writeArtifact` retains `wx` semantics. Confirm calibration thresholds, eligibility exclusions, append-only duplicate rules, cascade fail precedence, CLI exit-code mapping, and KB no-pack codes are preserved.

<!-- openwiki:generated -->

## Used by

- `scripts/run-calibration.ts`
- `scripts/validate-reviews.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/dispatch.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/merge.ts`
- `services/review-app/publish.ts`
- `services/review-app/review-pipeline.ts`
- `services/review-app/review-worker.ts`
- `services/review-app/sandbox.ts`
- `services/review-app/server.ts`
- `src/ship/app-review.ts`
- `src/ship/boot/pipeline.ts`
- `src/ship/calibration/certificate.ts`
- `src/ship/ci-suites.ts`
- `src/ship/enforcement.ts`
- `src/ship/muse-fix-loop.ts`
- `src/ship/panel/adapters.ts`
- `src/ship/panel/brief.ts`
- `src/ship/panel/threshold.ts`

## Files

- `src/review/adversary.ts`
- `src/review/api-providers.ts`
- `src/review/artifact-cli.ts`
- `src/review/artifact-store.ts`
- `src/review/attempts.ts`
- `src/review/calibration.ts`
- `src/review/cascade.ts`
- `src/review/cli.ts`
- `src/review/confidence-score.ts`
- `src/review/finding-card.ts`
- `src/review/json-object.ts`
- `src/review/kb-context.ts`
