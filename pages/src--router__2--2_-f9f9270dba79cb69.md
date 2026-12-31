<!-- openwiki:v1 {"module":"src/router (2/2)","sourcesHash":"25c8957c64b53a87106e7847caffb18d85df1bb9382c0048b3f085f318bde5f7","sourceSha":"1b91f83fc0d3207fb6df90b074c4bfc9f2a67def","sources":["src/router/heuristics.ts","src/router/index.ts","src/router/jev-adapter.ts","src/router/outcome-learning.ts","src/router/provenance.ts","src/router/router.ts","src/router/source-scan.ts","src/router/types.ts"]} -->
# src/router (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase routes each turn to a low, medium, or high model tier and records how that decision was earned.

## Interface

`src/router/index.ts` is the barrel: it re-exports the heuristic helpers and `decideHeuristics` from `src/router/heuristics.ts`, `routeTurn`, `routeTurnWithClassifier`, `hasIssuedWonderTrace`, and `restoreIssuedWonderTraces` from `src/router/router.ts`, the tier vocabulary and decision types from `src/router/types.ts`, and names from sibling files whose contents are not shown here.

`src/router/heuristics.ts` exports `phaseForTier`, `tierForPhase`, `resolveAvailableTier`, `countWords`, `containsKeyword`, `containsAny`, and `decideHeuristics(input: HeuristicInput): HeuristicResult`. `decideHeuristics` is called by `routeTurn` in `src/router/router.ts`. `phaseForTier` is also called by `routeTurn` when building decisions.

`src/router/router.ts` exports `routeTurn` (synchronous, takes a resolved `classifier: ClassifierOutcome`), `routeTurnWithClassifier` (async, resolves the chain first), `restoreIssuedWonderTraces`, `hasIssuedWonderTrace`, `verifyWonderTraceMac`, `verifyDecisionTraceMac`, and the constants `MAX_ISSUED_WONDER_TRACES`, `MAX_WONDER_INHERITANCE_HOPS`, and `WONDER_INHERITANCE_TTL_MS`. Only the first group is re-exported through the barrel.

`src/router/jev-adapter.ts` exports `buildJevClassify(options)` returning a classify function, `isGenuineJevClassify(fn)`, and the `JevDecide`, `JevDecideRequest`, `JevDecideResult`, and `JevAdapterEvent` types. `isGenuineJevClassify` is called in `src/router/provenance.ts`.

`src/router/provenance.ts` exports `isPureDelegatingSource`, `isPureDelegatingClassify`, `registerHostProvenance`, `hasRegisteredProvenance`, and `provenanceBinding`; it is not re-exported from the barrel. `src/router/source-scan.ts` exports `MEMBER_STEP`, `CALL_ANYWHERE`, `callsAnywhere`, `LEADING_CALL`, and `leadingComputedCall`, used by `src/router/provenance.ts`.

`src/router/outcome-learning.ts` exports `scoreOutcomes`, `proposeTuning`, and the constants `TUNING_STEP`, `TUNING_MARGIN`, and `TUNING_MIN_SAMPLES`; it is not re-exported from the barrel.

## Contracts

In `src/router/heuristics.ts`, `decideHeuristics` checks in fixed order: `pinnedTier`, then custom `rules` (highest tier rank wins among matches), then explicit-high hints, explicit-low hints, summary keywords, planning keywords/`why ` prefix/word-count/line thresholds, implementation keywords, short lookups, sticky planning phase, tool-result or `plan:` context, and short requests; otherwise it defaults to medium. `phaseBias` defaults to `0.5` and shifts the high and low word-count thresholds only when `previousPhase` matches. Single-word keywords (`/^[a-z0-9]+$/`) match on word boundaries via a cached `RegExp` (cache cleared at 512 entries); other keywords match as substrings. When `budgetExceeded` is set and the result tier is high, `decideHeuristics` downgrades to medium and sets `isBudgetForced`. `resolveAvailableTier` tries the preferred tier, then upward tiers, then downward tiers, and returns `preferred` if none is configured.

In `src/router/router.ts`, `routeTurn` applies its own order before combining signals: `subagent`/`background` requests return low with no classifier input used; `reason: "direct"` returns the previous tier (or medium) without heuristics or classifier; sticky continuations (`trailingToolResult`, `continuation`, or `retry`, unless a changed pin breaks stickiness) reuse the previous tier. A high decision on the direct or sticky path is downgraded to medium when `hasValidWonderTrace(previous)` is false or when `budgetExceeded` is set. Malformed previous or classifier tiers are treated as failure or medium, never passed through. A new high decision is built only when the classifier status is `ok`, its tier is high, and the sanitised confidence score is at or below `config.adverseConfidenceAt`; that path alone creates an `EscalationRecord` with id `esc-<​decision id>`. Classifier `failed` returns medium. `budgetExceeded` downgrades an agreed high to medium without creating an escalation record. The internal `build` helper re-derives `id`, `tier`, `phase`, `model`, `modelLabel`, `decidingClassifier`, `reasoning`, `signals`, and `timestamp` from the tier and config after spreading caller extras. Wonder traces are fingerprinted over the decision fields, stamped with an HMAC, registered in bounded maps (FIFO eviction past `MAX_ISSUED_WONDER_TRACES`), and inheritance is refused past `MAX_WONDER_INHERITANCE_HOPS` hops or `WONDER_INHERITANCE_TTL_MS` age. `restoreIssuedWonderTraces` re-registers only records whose MAC verifies and whose creator or heir shape matches; it returns the count restored.

In `src/router/jev-adapter.ts`, the classify function returned by `buildJevClassify` returns `{status: "failed"}` when egress consent is absent, when redaction exceeds `timeoutMs`, when the answer carries no valid tier, or on any thrown error; it returns `confidenceScore: null` on success. Event emission is wrapped so a throwing `onEvent` does not change the outcome. The returned function is added to a module-private `WeakSet` that `isGenuineJevClassify` reads.

In `src/router/provenance.ts`, `registerHostProvenance` registers a token only when a non-delegating backend object or function is supplied, `id`/`endpoint`/`model` are non-empty after trimming, and that backend has no existing binding. `isPureDelegatingSource` returns `true` for unreadable, native, or unparseable source.

In `src/router/outcome-learning.ts`, `scoreOutcomes` ignores records with `gatePassed === null` and rounds rates to three decimals, returning `0` for empty denominators. `proposeTuning` returns `null` below `TUNING_MIN_SAMPLES` scored records, when neither rate exceeds the other by `TUNING_MARGIN`, or when the clamped step lands on the current threshold.

## Connections

`src/router/heuristics.ts` depends on `escapeRegExp` from `../pattern-text.ts` and types from `src/router/types.ts`. `src/router/router.ts` depends on `node:crypto`, `decideHeuristics` and `phaseForTier` from `src/router/heuristics.ts`, `DEFAULT_ROUTER_CONFIG` from `src/router/config.ts`, and types from `src/router/types.ts`. `src/router/jev-adapter.ts` depends on `withTimeout` from `src/router/deadline.ts` and types from `src/router/classifier.ts` and `src/router/types.ts`. `src/router/provenance.ts` depends on `isGenuineJevClassify` from `src/router/jev-adapter.ts` and the scan helpers from `src/router/source-scan.ts`. `src/router/outcome-learning.ts` depends only on the `PolicyBounds` type from `src/router/control-plane.ts`. `routeTurnWithClassifier` calls `chain.classify` with only `prompt` and `currentPhase`; it does not forward `recentText`.

## Review notes

Check any change to keyword lists or check order in `decideHeuristics`, since earlier rules shadow later ones and custom rules outrank all hint and keyword rules. Check threshold arithmetic against `phaseBias` and `previousPhase`. Check that every new path to a high tier in `routeTurn` still passes the two-signal gate or a validated inherited trace, and that budget downgrades create no escalation record. Check `traceFingerprint` field changes against MAC verification and restore. Check changes to `isPureDelegatingSource` and `src/router/source-scan.ts` for both missed delegating wrappers and independent functions misread as delegating. Check that `buildJevClassify` still returns `confidenceScore: null` and fails closed on consent, redaction, timeout, and invalid tier. Check `proposeTuning` clamping against `PolicyBounds` and the at-bound `null` return.

<!-- openwiki:generated -->

## Used by

- `scripts/router-corpus.ts`

## Files

- `src/router/heuristics.ts`
- `src/router/index.ts`
- `src/router/jev-adapter.ts`
- `src/router/outcome-learning.ts`
- `src/router/provenance.ts`
- `src/router/router.ts`
- `src/router/source-scan.ts`
- `src/router/types.ts`
