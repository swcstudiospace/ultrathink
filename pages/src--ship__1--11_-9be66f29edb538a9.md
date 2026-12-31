<!-- openwiki:v1 {"module":"src/ship (1/11)","sourcesHash":"d75cc2b241707d7914cba23c077c50b81047a21734cfd9b0e1d2c115af481f50","sourceSha":"03c3395cca880c88371c38875c5f37dcea3c69bc","sources":["src/ship/adjudication.ts","src/ship/ai-security.ts","src/ship/app-review.ts","src/ship/assess.ts","src/ship/ci-substrate.ts","src/ship/ci-suites.ts"]} -->
# src/ship (1/11)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the ship pipeline's review, assessment and CI-side reporting stages, from pre-ship readiness checks to non-convergence reporting after a review loop halts.

## Interface

- `src/ship/adjudication.ts` exports `AdjudicationRoundScore`, `AdjudicationOpenFinding`, `AdjudicationPacket`, `buildAdjudicationPacket(input)` and `renderAdjudicationPacket(packet)`. No caller is shown in the given sources.
- `src/ship/ai-security.ts` exports `AI_SECURITY_STAGE`, `AiClaimedFinding`, `DeterministicRef`, `CeilingOutcome`, `AiSecurityStageResult`, `deterministicRefs(raws)`, `enforceAiCeiling(claims, corroboration)`, `parseAiReply(text)`, `aiSecurityPrompt(input)` and `runAiSecurityStage(input)`.
- `src/ship/app-review.ts` exports `APP_REVIEW_SIGNAL`, `reviewWithApp(input)` and `usesAppReviewer(config)`.
- `src/ship/assess.ts` exports `AssessDecisionJson`, `assessDone(input)` and `assessDecisionJson(record)`; `AssessInput` is not exported.
- `src/ship/ci-substrate.ts` exports `CiSubstrateFetchInit`, `CiSubstrateFetchFn`, `RegisterCiSessionInput`, `CiSessionResult`, `CloseCiSessionResult`, `ciSessionId(runId)`, `registerCiSession(input)` and `closeCiSession(input)`.
- `src/ship/ci-suites.ts` exports `CiSuitesVerdictInfo`, `CiSuitesSeams`, `CiSuitesSessionOptions`, `CiSuitesRoundInput`, `CiSuitesSession` and `createCiSuitesSession(options)`, returning a session with `runRound`, `verdictInfo`, `prefixFor` and `close`. `CiSuitesRoundOutcome` is internal. Within the given sources, `ci-suites.ts` calls `registerCiSession`/`closeCiSession` from `ci-substrate.ts` unless seams override them.

## Contracts

- `buildAdjudicationPacket` in `src/ship/adjudication.ts` filters the ledger with `isOpenForScoring`, builds open findings by walking `clusterFindings(open)` output, sets `roundsOpen` to `Math.max(0, ledger.lastRound - roundRaised)`, sorts round scores by round and open findings by `clusterKey` then `compareFindingIds`, emits disposition counts in the fixed `DISPOSITION_ORDER` with zero counts omitted, and derives `longLivedOpenIds` (`roundsOpen >= 2`) and `retargetedOpenIds` (`priorPaths` non-empty), both id-sorted. `renderAdjudicationPacket` escapes untrusted strings via `escapeInlineText`, truncates titles to 200 chars and paths to 120, shows at most 20 churn ids and 100 listed findings, and accounts for the remainder by id.
- `enforceAiCeiling` in `src/ship/ai-security.ts` maps every claim to exactly one `RawFinding` with `kind: "security"` and `provenance: AI_SECURITY_STAGE`. Verification is only membership in `corroboration.deterministicRefs` or `corroboratedBy === "kb-pack"` with `kbPackPresent`. Above-major claims become `major` when verified (`capped`) and `minor` otherwise (`demoted`); unverified `major` becomes `minor`; each adjustment and any unverified claim is appended to `evidence`. `parseAiReply` rejects non-JSON, non-object, missing `findings` array, non-object entries and empty `body`, and normalises severity via `normaliseSeverity`. `runAiSecurityStage` returns a `failed` `StageRun` with no raws when the diff exceeds `MAX_DIFF_BYTES`, when the hierarchy fails, or when parsing fails.
- `reviewWithApp` in `src/ship/app-review.ts` returns `pending` only when the artifact-store error message starts with `no review artifact for `; other read errors, an artifact or confidence-result `headSha` mismatch, and a missing `confidenceScore` return `failed` with `score: null`. Success copies `result.score`, `modelConfidence`, `model` and maps `deducting` findings to comments.
- `assessDone` in `src/ship/assess.ts` returns early with `done: false`, `confidence: 1`, `source: "rules"` when `ruleGaps` is non-empty, before any judge or Jev outcome is applied. In `gate` mode (default) a judge verdict counts as done only with `confidence >= 0.7`; an unparseable or thrown judge reply yields `done: false`. In `advisory` mode rules passing yields `done: true` regardless of judge outcome. Jev is started before the judge call when `decisions.active("ship")`; errors produce a `JevDegradedVerdict` and fail gate mode closed, while `adviseWithJev` only records the gap. `parseJudge` examines at most 32 `{` candidates.
- `postSessionEvent` in `src/ship/ci-substrate.ts` returns `{ok: false, reason}` for missing URL (`no-substrate-url`), invalid URL (`invalid-substrate-url`), non-2xx (`substrate-http-<​status>`), timeout (`substrate-timeout`) and other throws, redacting the token from the message and truncating to 200 chars. `normaliseBase` requires `http:`/`https:` and rejects URLs with username or password.
- `createCiSuitesSession`/`runRound` in `src/ship/ci-suites.ts` record skipped/failed stage info instead of propagating panel, TREX, calibration, uplift and substrate errors. Rounds return `blocked: true` when an abandoned TREX loop is still live, when a loop artefact has `hasUnrestoredPaths === true`, when artefact redaction fails closed, when tree digests change across the redact/write window, or when `postRunCheck` reports a provenance violation. Artefact writes skip symlinked directories/files, and quarantine state is held in module-level maps/sets keyed by `cwd` plus a persistent marker.

## Connections

- `src/ship/adjudication.ts` depends on types and `isOpenForScoring` from `src/ship/findings.ts`, clustering and escaping helpers from `src/ship/finding-clusters.ts`, and `GREPTILE_MAX_SCORE` from `src/ship/types.ts`.
- `src/ship/ai-security.ts` depends on `../muse/complete.ts`, `../muse/types.ts`, `fenceDiff`/`MAX_DIFF_BYTES` from `src/ship/claude-review.ts`, `src/ship/findings.ts`, `src/ship/muse-review.ts`, `completeWithHierarchy` from `src/ship/review-hierarchy.ts`, `defaultRun` from `src/ship/run.ts`, `PrDiff` from `src/ship/security.ts` and `Run` from `src/ship/types.ts`.
- `src/ship/app-review.ts` depends on `readArtifact`/`reviewsDir` from `../review/artifact-store.ts`, `redactSecrets` from `../redact.ts` and `ReviewResult`/`ShipConfig` from `src/ship/types.ts`.
- `src/ship/assess.ts` depends on `../claude/complete.ts`, `../claude/state.ts`, `../decisions/gate.ts`, `../decisions/questions.ts`, `../decisions/types.ts`, `ShipDiff` from `src/ship/signals.ts` and assessment types from `src/ship/types.ts`.
- `src/ship/ci-substrate.ts` depends only on `redactSecrets` from `../redact.ts` plus Node globals (`fetch`, `AbortSignal.timeout`, `URL`).
- `src/ship/ci-suites.ts` depends on `../muse/complete.ts`, `../redact.ts`, `../review/calibration.ts`, `../review/kb-context.ts`, `../review/muse-ember.ts`, `../review/routing.ts` and numerous `src/ship/` submodules: calibration, `ci-uplift.ts`, `ci-substrate.ts`, `enforcement.ts`, `findings.ts`, `git-safe-diff.ts`, `muse-review.ts`, panel adapters/brief/shadow/threshold/waves, `run.ts`, `stage-toggles.ts`, TREX ladder/plans/realm-host/repo-plans/reproduce/loop/host, and `types.ts`.

## Review notes

- In `src/ship/adjudication.ts`, check that any new packet field is derived from the ledger inputs shown and that new rendered strings pass through `escapeInlineText`/`truncateInline` with the existing limits.
- In `src/ship/ai-security.ts`, check the verification set passed to `enforceAiCeiling` is built from the same `deterministicRefs` shown in the prompt, and that `parseAiReply` field handling matches the `corroborated_by` name the prompt requests.
- In `src/ship/app-review.ts`, check the `pending` branch still keys on the exact artifact-store message prefix and that both `headSha` comparisons remain.
- In `src/ship/assess.ts`, check `gate` versus `advisory` branching, the `MIN_CONFIDENCE` comparison, truncation handling (`jev.truncated` suppresses veto), and that Jev outcomes are awaited outside the judge try/catch.
- In `src/ship/ci-substrate.ts`, check the token is used only for the `Authorization` header and redaction list, and that new failure paths return a typed reason rather than throwing.
- In `src/ship/ci-suites.ts`, check changes to the module-level quarantine registry, the 30s grace/entry waits, the shared redaction deadline in `redactArtefact`, and that `blocked` returns occur before artefact writes and patch-adjacent work.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/escalation.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/review-nodes.ts`
- `services/review-app/watchdog.ts`
- `src/claude/hook.ts`
- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/ship.ts`
- `src/continuum/actor-system.ts`
- `src/continuum/cli.ts`
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`

## Files

- `src/ship/adjudication.ts`
- `src/ship/ai-security.ts`
- `src/ship/app-review.ts`
- `src/ship/assess.ts`
- `src/ship/ci-substrate.ts`
- `src/ship/ci-suites.ts`
