<!-- openwiki:v1 {"module":"src/router (1/2)","sourcesHash":"c24f54c6a598f5bcfa3734929db55cca4967eb9ff258804ac095467c6b2f6710","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/router/accounting.ts","src/router/classifier.ts","src/router/config.ts","src/router/corpus.ts","src/router/deadline.ts","src/router/escalation-receipts.ts","src/router/heuristics.ts","src/router/index.ts"]} -->
# src/router (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module routes each turn to a model tier and audits whether Wonder-tier use traces to a valid escalation.

## Interface

- `src/router/index.ts` is the barrel: it re-exports the names below plus types from `src/router/types.ts`.
- `src/router/accounting.ts`: `RouterAccounting` (`record`, `decisions`, `totals()`, `guardrail()`), `buildGuardrailReport(accounting, title)`, and types `RouterAccountingOptions`, `BucketTotals`, `AccountingTotals`, `WonderTrace`, `GuardrailReport`.
- `src/router/classifier.ts`: `ClassifierChain` (`classify()`, `size`), `createJevTierClassifier(options)`, `confidencePromptView(prompt, deadlineAt?)`, `redactSecrets(text, deadlineAt?)`, and types `ClassifierInput`, `TierClassifier`.
- `src/router/config.ts`: `DEFAULT_TIER_MODELS`, `DEFAULT_ROUTER_CONFIG`.
- `src/router/corpus.ts`: `validateCorpusCases(value)`, `runCorpus(cases, config?)`, `buildCorpusReport(cases, decisions, guardrailMarkdown)`, type `CorpusCase`. `runCorpus` calls `routeTurn`; `buildCorpusReport` only embeds guardrail markdown supplied by its caller.
- `src/router/deadline.ts`: `withTimeout(p, ms)`.
- `src/router/escalation-receipts.ts`: `receiptFromDecision(decision)`, `EscalationReceiptLedger` (`record`, `recordAll`, `forEscalation`, `list`, `size`), type `EscalationReceipt`.
- `src/router/heuristics.ts`: `decideHeuristics(input)`, `phaseForTier`, `tierForPhase`, `resolveAvailableTier`, `countWords`, `containsKeyword`, `containsAny`, types `HeuristicInput`, `HeuristicResult`.

## Contracts

- `src/router/accounting.ts`: `record` ignores identical re-recording by `id`; a divergent decision under a reused `id` replaces the stored one and is remembered as a violation in `guardrail()`. `totals()` buckets tiers only via `isRouterTier`, uses `Map`s for model/classifier keys before `Object.fromEntries`, and re-buckets records detected by `relabelledWonder` as high/Wonder. `guardrail()` counts a Wonder turn by `tier === "high"` or by executed `model`/`modelLabel` matching the effective Wonder config, or by `relabelledWonder`; it traces only when `verifyWonderTraceMac` passes and the escalation record satisfies the code's id, decision, tier, score, and signal checks, and otherwise emits violations. Shares are `0` when the denominator is `0`.
- `src/router/classifier.ts`: no providers returns `{status: "unavailable"}`; exhausted providers return the stripped tier outcome or `{status: "failed"}`. `validOk` requires a router tier and a nullish or finite score in `[0,1]`. A first ok high outcome with a score has that score set to `null`; a later provider restores a score only when the independence, provenance, endpoint/model, verbatim-donor-view, tier-agreement, and non-null-score checks in `classify()` all pass. Throwing or timed-out providers are caught and skipped. `createJevTierClassifier` returns `undefined` when `enabled` is false.
- `src/router/heuristics.ts`: `decideHeuristics` precedence is pin, then highest-tier matching custom rule, then explicit-high, explicit-low, summary, planning, implementation, lookup, sticky-phase, plan-context, short-request, then default medium; `budgetExceeded` then downgrades high to medium and sets `isBudgetForced`.
- `src/router/config.ts`: `DEFAULT_TIER_MODELS` is frozen, `adverseConfidenceAt` is `0.25`, `favourableConfidenceAbove` is `0.5`, `phaseBias` is `0.5`, and `classifier.jevEnabled` is `false`; no `wonderTraceKey` is set.
- `src/router/corpus.ts`: `validateCorpusCases` throws `TypeError` on malformed fields, duplicate ids, report-breakout characters in interpolated fields, combined `previousCaseId`/`previousPhase`, or a `previousCaseId` not already seen.
- `src/router/escalation-receipts.ts`: `receiptFromDecision` returns `undefined` unless the decision carries its own escalation, is high, is not `stickinessOverride`, and its `escalationId` and the escalation's `decisionId` cross-reference each other; the ledger keeps the first receipt per escalation id.
- `src/router/deadline.ts`: `withTimeout` rejects with `Error("classifier provider timed out")` after `ms` and clears its timer on settle.

## Connections

- `src/router/accounting.ts` imports `DEFAULT_ROUTER_CONFIG` from `src/router/config.ts` and `MAX_WONDER_INHERITANCE_HOPS`, `verifyDecisionTraceMac`, `verifyWonderTraceMac`, `wasIssuedWonderId` from `src/router/router.ts`, plus types and `isRouterTier` from `src/router/types.ts`.
- `src/router/classifier.ts` imports `withTimeout` from `src/router/deadline.ts`, `buildJevClassify` from `src/router/jev-adapter.ts`, provenance helpers from `src/router/provenance.ts`, and types from `src/router/types.ts`.
- `src/router/corpus.ts` imports `routeTurn` from `src/router/router.ts`; `src/router/heuristics.ts` imports `escapeRegExp` from `src/pattern-text.ts`; `src/router/config.ts` and `src/router/escalation-receipts.ts` import only types shown.

## Review notes

- Check any change to tier/phase/model derivation in `src/router/heuristics.ts` and `src/router/config.ts` against the phase, model-label, and relabelling checks in `src/router/accounting.ts` and the coherence checks in `src/router/escalation-receipts.ts`.
- Check changes to MAC verification, inheritance walking, escalation registration, or divergent-id handling in `src/router/accounting.ts` for fail-closed behaviour on missing, malformed, or rewritten records.
- Check changes to `src/router/classifier.ts` provider ordering, timeout, provenance capture, `confidencePromptView`, or `redactSecrets` bounds: several paths return `""`, `failed`, or `"[REDACTED]"` on expiry or excess size, and grafting depends on exact string equality and captured identities.
- Check markdown emitters in `src/router/accounting.ts` and `src/router/corpus.ts` keep `mdCell`/`mdLine` escaping, and that `src/router/corpus.ts` validation still runs before routing.

<!-- openwiki:generated -->

## Used by

- `scripts/router-corpus.ts`

## Files

- `src/router/accounting.ts`
- `src/router/classifier.ts`
- `src/router/config.ts`
- `src/router/corpus.ts`
- `src/router/deadline.ts`
- `src/router/escalation-receipts.ts`
- `src/router/heuristics.ts`
- `src/router/index.ts`
