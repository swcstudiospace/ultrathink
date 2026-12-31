<!-- openwiki:v1 {"module":"src/router (1/2)","sourcesHash":"30ff74b4bb9a34d5893abd6f007db8a50f088ee637258750ce2cc30f4bdc7af3","sourceSha":"1b91f83fc0d3207fb6df90b074c4bfc9f2a67def","sources":["src/router/accounting.ts","src/router/classifier.ts","src/router/config.ts","src/router/control-plane.ts","src/router/corpus.ts","src/router/deadline.ts","src/router/escalation-receipts.ts"]} -->
# src/router (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase routes each turn to a tier and model, records that decision, and audits whether high-tier turns trace to an escalation.

## Interface

- `src/router/config.ts` exports `DEFAULT_TIER_MODELS` (frozen) and `DEFAULT_ROUTER_CONFIG`; consumed by `src/router/accounting.ts` and `src/router/corpus.ts`.
- `src/router/accounting.ts` exports `RouterAccountingOptions`, `BucketTotals`, `AccountingTotals`, `WonderTrace`, `GuardrailReport`, `RouterAccounting` (`record`, `decisions`, `totals`, `guardrail`), and `buildGuardrailReport(accounting, title)`, which calls `guardrail()` and `totals()`.
- `src/router/classifier.ts` exports `ClassifierInput`, `TierClassifier`, `ClassifierChain` (`size`, `classify`), `confidencePromptView`, `redactSecrets`, and `createJevTierClassifier`, which builds its `classify` via `buildJevClassify` from `src/router/jev-adapter.ts`.
- `src/router/control-plane.ts` exports `TierPolicy`, `PolicyBounds`, `PolicyDocument`, `ResolvedPolicy`, `validatePolicy`, `stableBucket`, and `resolvePolicy`.
- `src/router/corpus.ts` exports `CorpusCase`, `validateCorpusCases`, `runCorpus` (calls `routeTurn` from `src/router/router.ts`), and `buildCorpusReport`.
- `src/router/deadline.ts` exports `withTimeout`, used by `ClassifierChain.classify`.
- `src/router/escalation-receipts.ts` exports `EscalationReceipt`, `receiptFromDecision`, and `EscalationReceiptLedger` (`record`, `recordAll`, `forEscalation`, `list`, `size`).

## Contracts

- `RouterAccounting.record` deduplicates by `decision.id`; an identical re-record does not double-count, while a record whose divergence key differs replaces the stored decision and is remembered in `#divergentIds` for a `guardrail()` violation. `totals()` buckets via `Map` and `Object.fromEntries`, validates tier vocabulary with `isRouterTier`, and counts a relabelled record under `high` and the configured Wonder label. All shares in `guardrail()` are `0` when their denominator is `0`.
- `guardrail()` registers an escalation only when the decision's Wonder MAC verifies (`macOk`/`verifyWonderTraceMac` under the effective config), `escalation.id` is `esc-<​decision.id>`, `escalation.decisionId` equals the decision id, classifier tier is `high`, the score is finite in `[0,1]` and at or below `adverseConfidenceAt`, and `signals` agree. A Wonder turn is `tier === "high"` or a model/label match to the configured Wonder model; untraceable, phase-mismatched, and tier/model-mismatched turns each append a violation string. Token shares use only finite positive token counts.
- `ClassifierChain.classify` returns `{status:"unavailable"}` with no providers and `{status:"failed"}` when no tier outcome survives. A bundled `high` outcome with a score has its `confidenceScore` set to `null`; a later provider restores a score only when `donorMatchesVerbatim`, provenance/endpoint/model independence checks pass, and tiers agree. Non-`high` outcomes with a score return immediately. Provider throws and timeouts are caught and skipped.
- `confidencePromptView` returns `""` for prompts over 16,000 characters, over 384 fragments, over 600 anchor evaluations, over 4,000 window evaluations, or after `deadlineAt`; `classify` likewise returns `failed` if sanitization exceeds `timeoutMs` (default 2000). `redactSecrets` returns `"[REDACTED]"` at recursion depth 12 or on expiry.
- `validatePolicy` returns error strings rather than throwing: it requires finite ordered bounds, non-empty tier label/model, in-bounds thresholds, and `adverseConfidenceAt <​ favourableConfidenceAbove`, and it re-checks repo, canary, and composed repo+canary merges. `resolvePolicy` merges base, then repo override, then the canary patch when `stableBucket(subject) <​ percent` and the repo is in scope.
- `validateCorpusCases` throws `TypeError` on malformed cases, duplicate ids, or a `previousCaseId` not seen earlier; `receiptFromDecision` returns `undefined` unless the decision is `high`, non-sticky, and its `escalation` names it back via both `decisionId` and `escalationId`.

## Connections

- `src/router/accounting.ts` imports `DEFAULT_ROUTER_CONFIG` from `src/router/config.ts`; `MAX_WONDER_INHERITANCE_HOPS`, `verifyDecisionTraceMac`, `verifyWonderTraceMac`, and `wasIssuedWonderId` from `src/router/router.ts`; and types from `src/router/types.ts`.
- `src/router/classifier.ts` imports `withTimeout` from `src/router/deadline.ts`, `buildJevClassify` from `src/router/jev-adapter.ts`, provenance helpers from `src/router/provenance.ts`, and types from `src/router/types.ts`.
- `src/router/corpus.ts` imports `DEFAULT_ROUTER_CONFIG` and `routeTurn`; `src/router/control-plane.ts` and `src/router/escalation-receipts.ts` import only types from `src/router/types.ts`; `src/router/deadline.ts` imports nothing.

## Review notes

- In `src/router/accounting.ts`, check config precedence in the constructor and in `guardrail(config)` — `#config`, `#wonderTierModel`, and the argument must resolve the same Wonder model and MAC key, or tracing changes silently.
- In `src/router/classifier.ts`, any change to `isSteeringFragment`, `agentTaskPredicate`, or the graft checks in `classify` alters when two signals may combine; also check that every provider still receives only `safePrompt` or `sanitizedPrompt`, never `recentConversation`.
- In `src/router/control-plane.ts`, verify new patch fields are merged in `mergePolicy` and re-validated in every composed branch of `validatePolicy`.
- In `src/router/corpus.ts` and `src/router/escalation-receipts.ts`, preserve id-derivation (`esc-`, `rcpt-`) and ordering assumptions, since `guardrail()` and `forEscalation` look records up by those ids.

<!-- openwiki:generated -->

## Used by

- `scripts/router-corpus.ts`

## Files

- `src/router/accounting.ts`
- `src/router/classifier.ts`
- `src/router/config.ts`
- `src/router/control-plane.ts`
- `src/router/corpus.ts`
- `src/router/deadline.ts`
- `src/router/escalation-receipts.ts`
