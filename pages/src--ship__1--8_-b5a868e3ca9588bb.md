<!-- openwiki:v1 {"module":"src/ship (1/8)","sourcesHash":"008e6f8642eda4e06c2ce6a585770b05b2b54bdf96888c88341a0a609ca0b865","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/ai-security.ts","src/ship/app-review.ts","src/ship/assess.ts","src/ship/ci-substrate.ts","src/ship/ci-suites.ts","src/ship/ci-uplift.ts"]} -->
# src/ship (1/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/ship` implements the pull-request ship pipeline's readiness assessment, review-result ingestion, AI security pass, and advisory CI integrations.

## Interface

- `src/ship/ai-security.ts` exports `AI_SECURITY_STAGE`, `deterministicRefs`, `enforceAiCeiling`, `parseAiReply`, `aiSecurityPrompt`, and `runAiSecurityStage`, plus the types `AiClaimedFinding`, `DeterministicRef`, `CeilingOutcome`, and `AiSecurityStageResult`. `runAiSecurityStage` internally calls `deterministicRefs`, `aiSecurityPrompt`, `parseAiReply`, and `enforceAiCeiling`.
- `src/ship/app-review.ts` exports `APP_REVIEW_SIGNAL`, `reviewWithApp`, and `usesAppReviewer`; `usesAppReviewer` returns true only when `config.reviewer === "app"`.
- `src/ship/assess.ts` exports `assessDone`, `assessDecisionJson`, and the type `AssessDecisionJson`.
- `src/ship/ci-substrate.ts` exports `ciSessionId`, `registerCiSession`, and `closeCiSession`, plus fetch/input/result types.
- `src/ship/ci-suites.ts` exports `createCiSuitesSession` and the types `CiSuitesVerdictInfo`, `CiSuitesSeams`, `CiSuitesSessionOptions`, `CiSuitesRoundInput`, and `CiSuitesSession`. The returned session exposes `enforcement`, `prefixFor`, `uplift`, `substrate`, `runRound`, `verdictInfo`, and `close`.
- `src/ship/ci-uplift.ts` exports `ULTRATHINK_CI_UPLIFT_ENV`, `GSD_POTETO_COMMAND`, `isCiUpliftEnabled`, `buildCiUpliftPrefix`, and `ciSwarmCommandAvailable`, plus related types. Within the given source, `src/ship/ci-suites.ts` calls the functions from `src/ship/ci-substrate.ts` and `src/ship/ci-uplift.ts`; no other external callers are shown.

## Contracts

- In `src/ship/ai-security.ts`, `enforceAiCeiling` always emits one `RawFinding` per claim with `kind: "security"` and `provenance: AI_SECURITY_STAGE`. Blocker claims become `major` only with driver-verifiable corroboration, otherwise `minor`; unverified `major` claims also become `minor`; `minor` and `nit` claims are not adjusted by those branches. Verification requires an exact D-ref present in the supplied set, or the literal `kb-pack` when `kbPackPresent` is true. `parseAiReply` rejects non-JSON, non-object replies, missing `findings` arrays, non-object entries, and entries without a non-empty string `body`. `runAiSecurityStage` returns a `failed` stage with no findings when the diff exceeds `MAX_DIFF_BYTES`, when the hierarchy fails, or when the reply fails parsing.
- In `src/ship/app-review.ts`, `reviewWithApp` returns `pending` only for the `no review artifact for ` error prefix, `failed` for other read errors, head-SHA mismatches, or a missing `confidenceScore`, and `completed` only from the artifact's own score data.
- In `src/ship/assess.ts`, rule gaps return `done: false` before any judge or Jev call. In gate mode without a completer the result is `done: true` with confidence `0.5`; a parsed judge verdict requires confidence at least `0.7` to be done, and unparseable or thrown judge replies produce `done: false`. Jev can veto a usable judge `done`, can decide alone only without a usable verdict and without `autoMerge`, and Jev errors fail gate mode closed while advisory mode records the degradation and keeps the assessment. Advisory mode with no rule gaps is always `done: true`.
- In `src/ship/ci-substrate.ts`, `registerCiSession` and `closeCiSession` resolve to `{ registered: false, reason }` or `{ closed: false, reason }` on missing/invalid URL, non-OK HTTP, timeout, or thrown fetch errors; base URLs must be HTTP(S) without embedded credentials, and request bodies are cancelled rather than read.
- In `src/ship/ci-suites.ts`, panel, TREX, calibration, uplift, and substrate failures are recorded as `skipped`, `failed`, `unavailable`, or advisory notes rather than thrown from `createCiSuitesSession` or `runRound`, except that a quarantined or blocked TREX loop round returns `blocked: true` with skipped panel/TREX stage runs. `redactArtefact` returns a fail-closed redacted placeholder on redaction errors, key collisions, detected leaks, or scan-budget expiry.
- In `src/ship/ci-uplift.ts`, `isCiUpliftEnabled` accepts only trimmed case-insensitive `1`, `true`, or `on`. `buildCiUpliftPrefix` deduplicates rendered file labels, lists at most 50 files, caps goal text at 500 characters and file labels at 300, and escapes PR-supplied values as single-line XML-escaped text.

## Connections

- `src/ship/ai-security.ts` depends on `src/muse/complete.ts`, `src/muse/types.ts`, `src/ship/claude-review.ts`, `src/ship/findings.ts`, `src/ship/muse-review.ts`, `src/ship/review-hierarchy.ts`, `src/ship/run.ts`, `src/ship/security.ts`, and `src/ship/types.ts`.
- `src/ship/app-review.ts` depends on `src/review/artifact-store.ts`, `src/redact.ts`, and `src/ship/types.ts`.
- `src/ship/assess.ts` depends on Claude completion/state types, `src/decisions/gate.ts`, `src/decisions/questions.ts`, `src/decisions/types.ts`, `src/ship/signals.ts`, and `src/ship/types.ts`.
- `src/ship/ci-substrate.ts` depends only on `src/redact.ts` and the injected or global `fetch`.
- `src/ship/ci-suites.ts` depends on calibration, KB, panel, TREX, enforcement, stage-toggle, Muse completer, redaction, and run/git helpers under `src/review`, `src/ship/calibration`, `src/ship/panel`, and `src/ship/trex`.
- `src/ship/ci-uplift.ts` depends only on Node `fs`/`path` and an injectable existence seam.

## Review notes

- Check any change to severity ordering, D-ref numbering, or `kb-pack` handling in `src/ship/ai-security.ts` for consistency between `aiSecurityPrompt`, `deterministicRefs`, and `enforceAiCeiling`.
- Check `src/ship/app-review.ts` for preservation of the pending/failed distinction and both head-SHA equality checks before score data is trusted.
- Check `src/ship/assess.ts` across gate and advisory modes, including `autoMerge`, truncated patches, Jev error handling, and the rule-gap early return.
- Check `src/ship/ci-suites.ts` for fail-open behaviour in ordinary suites versus fail-closed artefact redaction and TREX quarantine paths, including the module-level per-`cwd` abandoned-loop and unrestored-path state.
- Check `src/ship/ci-substrate.ts` and `src/ship/ci-uplift.ts` for token/secret redaction and for escaping or truncation changes that could let PR-supplied text break line or entity boundaries.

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
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`
- `src/kb/lifecycle.ts`
- `src/review/muse-ember.ts`
- `src/review/omp-openrouter.ts`
- `src/review/qwen.ts`
- `src/ship/boot/pipeline.ts`

## Files

- `src/ship/ai-security.ts`
- `src/ship/app-review.ts`
- `src/ship/assess.ts`
- `src/ship/ci-substrate.ts`
- `src/ship/ci-suites.ts`
- `src/ship/ci-uplift.ts`
