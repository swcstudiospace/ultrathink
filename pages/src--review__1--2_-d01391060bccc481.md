<!-- openwiki:v1 {"module":"src/review (1/2)","sourcesHash":"ab1a2dd815b0ce5504a2ae795d90e5bcb8b325b667a5be30d17af77aa425b652","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/review/adversary.ts","src/review/api-providers.ts","src/review/artifact-cli.ts","src/review/artifact-store.ts","src/review/attempts.ts","src/review/calibration.ts","src/review/cascade.ts","src/review/cli.ts","src/review/confidence-score.ts","src/review/finding-card.ts","src/review/json-object.ts","src/review/kb-context.ts"]} -->
# src/review (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the automated review pipeline, from model completers and finding validation to scoring, calibration, persistence, and CLI reporting.

## Interface

`src/review/adversary.ts` exports `runAdversary`, `buildAdversarySystemPrompt`, `buildAdversaryUserPrompt`, `buildAdversaryPrompt`, `parseAdversaryReply`, `AdversaryError`, and types including `AdversaryCompleter`, `AdversaryFinding`, and `FindingTier`; `src/review/confidence-score.ts` consumes `FindingTier`.

`src/review/api-providers.ts` exports `createClaudeReviewCompleter`, `createDeepseekReviewCompleter`, `resolveClaudeReviewModel`, `resolveDeepseekReviewModel`, endpoint/version constants, and model/env-name constants.

`src/review/artifact-store.ts` exports `reviewsDir`, `canonicalJson`, `diffHashFor`, `promptHashFor`, `artifactHashFor`, `wrapArtifact`, `serializeStored`, `validateArtifact`, `validateStoredText`, `parseStoredText`, `writeArtifact`, `readArtifact`, and `listArtifacts`; `src/review/artifact-cli.ts` calls the filesystem-facing subset and exports `runReviewCommand`.

`src/review/attempts.ts` exports `REVIEW_ATTEMPT_MARKER`, `countAttempts`, and `nextAttempt`. `src/review/calibration.ts` exports metrics (`precisionAtThreshold`, `expectedCalibrationError`, `brierScore`), gate functions (`eligibility`, `isGateEligible`, `gateMode`, `evaluateConfidenceGate`), label handling (`parseReviewLabelArgs`, `readLedger`, `appendLabel`, `appendHeadScoreLabel`, `headScoreLabelsForHead`), and reporting/demotion (`calibrationReport`, `renderCalibrationReport`, `evaluateAutoDemotion`, `CALIBRATION_FLOORS`).

`src/review/cascade.ts` exports `loadGsdContext`, `toHitlClarifications`, `runCascade`, and `createCountingProvider`. `src/review/cli.ts` exports `parseArgs`, `diffHash`, `severityCounts`, `normalizeResult`, `buildSummary`, `buildCommentBody`, `fetchViaGh`, `runReviewCli`, and `REVIEW_COMMENT_MARKER`.

`src/review/confidence-score.ts` exports severity/proof/tier mappings, `computeConfidenceScore`, and `renderConfidenceSummary`. `src/review/finding-card.ts` exports `deriveSeverity`, `snippetHash`, `stableFindingKey`, `verifyFindingCard`, `groundFindingCard`, `groundFindingCards`, and `parseFindingCards`. `src/review/json-object.ts` exports `balancedObjectEnd` and `lastScoredJsonObject`. `src/review/kb-context.ts` exports `KB_PACK_MAX_CHUNKS`, `buildKbPackQuery`, and `buildKbPack`.

## Contracts

`src/review/adversary.ts` rejects empty claims, transport errors, and unparseable replies by throwing `AdversaryError`; parsed `refuted` requires a non-empty counterexample and `survived` requires a non-empty string log after filtering.

`src/review/api-providers.ts` rejects invalid model IDs, missing API keys, non-2xx responses, malformed or textless replies, and fetch failures with `Error`; the DeepSeek path retries once only when `inspectOpenAiReply` shows `finish_reason: "length"` with the coded reasoning/cut-off signatures and no complete scored object is already present. `classifyStatus` maps 401/403, 400/404, 429, and 5xx to distinct labels. Errors pass through `redactSecrets` with the API key.

`src/review/artifact-store.ts` validates SHA/hash formats, score `0..100`, confidence `0..1`, verdict, date, findings, and optional shame/confidence objects; `validateStoredText` also recomputes the content hash. `writeArtifact` validates first and uses `wx`, returning `written: false` on `EEXIST`. `listArtifacts` skips invalid files and sorts by `at` descending.

`src/review/calibration.ts` counts only records with `predictedConfidence`, excluding `labelKind: "auto"` and same-login author/labeler pairs when both are present. `eligibility` requires at least 20 labelled samples, precision at 0.8 of at least 0.8, and ECE at most 0.1. `appendLabel` and `appendHeadScoreLabel` throw on duplicate keys.

`src/review/cascade.ts` returns `fail` when any deterministic gate fails, `pass` without a provider call only for the coded skip case, `fail` when escalation has no provider, `needs-hitl` for non-empty blocking questions, and `fail` below `policy.minPassScore`.

`src/review/cli.ts` returns code 2 for parse errors, code 1 only for `--strict` with score below 5, and otherwise code 0 including skip outcomes. `normalizeResult` rejects non-integer scores outside `0..5` and invalid confidence values.

`src/review/finding-card.ts` rejects unknown keys/categories/impacts/evidence types, empty claims/snippets, invalid line ranges, bad witnesses/confidence, hash mismatches, and severity inconsistent with `deriveSeverity`. `groundFindingCard` additionally requires exact snippet equality with file lines. `parseFindingCards` separates speculative cards from scored findings.

`src/review/json-object.ts` returns the last balanced JSON object with numeric `score`, trying at most 1,000 candidates. `src/review/kb-context.ts` returns an explicit no-pack result for empty diffs, missing build state, embed errors, no hits, or budget exhaustion; it throws `TypeError` only for a non-string diff.

## Connections

These files depend on `node:crypto`, `node:fs`, `node:path`, and `node:url`. Internal imports shown include `../decisions/client.ts`, `../muse/complete.ts`, `../redact.ts`, `../muse/types.ts`, `../mcp/redirect.ts`, `../hitl/types.ts`, and `../kb/*` modules, plus sibling review modules for policy, shame scoring, finding cards, calibration, the Ember core, and routing.

## Review notes

Check strict parsers for added permissiveness, hashing/canonicalization changes in `src/review/artifact-store.ts` and `src/review/finding-card.ts`, duplicate/append-only behavior in `src/review/calibration.ts`, and any change to gate thresholds or verdict precedence in `src/review/cascade.ts` and `src/review/confidence-score.ts`. For `src/review/api-providers.ts`, verify retry remains single and signature-gated and that new error paths still redact keys. For `src/review/adversary.ts`, verify nonce fencing, escaping, and that failures cannot become `survived`.

<!-- openwiki:generated -->

## Used by

- `scripts/run-calibration.ts`
- `scripts/validate-reviews.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/dispatch-resume.worker.ts`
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
