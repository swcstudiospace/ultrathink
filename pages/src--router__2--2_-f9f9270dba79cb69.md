<!-- openwiki:v1 {"module":"src/router (2/2)","sourcesHash":"c24bbcf876d1e7a83dcb4cdfc0090e3a803692566bbe85b3fb86482d4611905d","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/router/jev-adapter.ts","src/router/provenance.ts","src/router/router.ts","src/router/source-scan.ts","src/router/types.ts"]} -->
# src/router (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/router` turns one turn's signals into a tier decision, defines the shared routing types, and guards Wonder escalations and classifier provenance against forgery.

## Interface

- `src/router/types.ts` exports `RouterTier`, `RouterPhase`, `ROUTER_TIERS`, `isRouterTier`, `DecidingClassifier`, `TierModelConfig`, `RouterClassifierConfig`, `RouterConfig`, `RoutingRule`, `ClassifierOutcome`, `RoutingSignals`, `EscalationRecord`, `RoutingDecision`, `RouteRequestClass`, `RouteTurnInput`, and `RouteUsage`. `isRouterTier` accepts only `high`, `medium`, and `low`.
- `src/router/router.ts` exports `routeTurn`, `routeTurnWithClassifier`, `RouteMeta`, `verifyWonderTraceMac`, `verifyDecisionTraceMac`, `hasAuditedWonderTrace`, `wasIssuedWonderId`, `hasIssuedWonderTrace`, `restoreIssuedWonderTraces`, `MAX_ISSUED_WONDER_TRACES`, `MAX_WONDER_INHERITANCE_HOPS`, and `WONDER_INHERITANCE_TTL_MS`. Within the given source, `routeTurnWithClassifier` calls `chain.classify` then `routeTurn`.
- `src/router/jev-adapter.ts` exports `JevDecideRequest`, `JevDecideResult`, `JevDecide`, `JevAdapterEvent`, `buildJevClassify`, and `isGenuineJevClassify`. `src/router/provenance.ts` calls `isGenuineJevClassify`.
- `src/router/provenance.ts` exports `isPureDelegatingSource`, `isPureDelegatingClassify`, `registerHostProvenance`, `hasRegisteredProvenance`, `provenanceBinding`, and `ProvenanceBinding`.
- `src/router/source-scan.ts` exports `MEMBER_STEP`, `CALL_ANYWHERE`, `LEADING_CALL`, `leadingComputedCall`, and `ComputedCall`. `src/router/provenance.ts` imports all except `ComputedCall` as a value.

## Contracts

- In `src/router/router.ts`, `routeTurn` applies branches in order: `subagent`/`background` to `low`; `direct` to the previous tier or `medium`; sticky continuations reusing the previous tier; pins; matched rules; classifier failure to `medium`; then classifier/heuristics combination. `budgetExceeded` downgrades `high` to `medium` in the direct, sticky, pin, rule, and two-signal paths, and a downgraded escalation creates no `EscalationRecord`.
- A new `high` decision with an `EscalationRecord` requires `classifier.status === "ok"`, `classifier.tier === "high"`, and a sanitised `confidenceScore <​= config.adverseConfidenceAt`. `sanitizeScore` keeps only finite numbers in `[0, 1]`, otherwise `null`; `null` never escalates. Other disagreements resolve to `medium`, except classifier `low` without adverse confidence resolves to `low`.
- Malformed classifier tiers are coerced to `{ status: "failed" }`, and `build` coerces a non-`RouterTier` tier to `medium`. After spreading caller-supplied extras, `build` reassigns `id`, `tier`, `phase`, `modelLabel`, `model`, `decidingClassifier`, `reasoning`, `signals`, and `timestamp` from the computed tier, `config`, and `meta`.
- Wonder inheritance requires `hasIssuedWonderTrace` on the exact fingerprint, plus strict-creator or sticky/direct heir shape. `registerIssuedWonderTrace` stamps `wonderTraceMac` only for corroborated creators or heirs of registered traces, refusing depth over `MAX_WONDER_INHERITANCE_HOPS` (32) or age over `WONDER_INHERITANCE_TTL_MS` (30 minutes). Both trace ledgers evict FIFO past `MAX_ISSUED_WONDER_TRACES` (1024). `restoreIssuedWonderTraces` re-registers only records whose MAC, shape, model, root `escalationId`, hop, and TTL checks pass, resolving parents before heirs.
- In `src/router/jev-adapter.ts`, the built classify returns `{ status: "failed" }` when `canSendToJev` is absent or returns false, when post-redaction elapsed time exceeds `timeoutMs`, or when the answer tier fails `isRouterTier`. It slices `prompt` to 16,000 and `recentConversation` to 8,000 characters before calling `redact` with a deadline argument, wraps `decide` in `withTimeout`, and returns `confidenceScore: null` on success. All exceptions become `{ status: "failed" }`, and `safeEmit` swallows exceptions from `onEvent`.
- In `src/router/provenance.ts`, `isPureDelegatingSource` returns `true` on any exception, on `[native code]`, and when a returned expression starts with a call, references a derived identifier, or contains a call anywhere. `mintToken` registers a token only when the backend is an object or function, `isPureDelegatingClassify(backend)` is false, trimmed `id`/`endpoint`/`model` are non-empty, and that backend has no existing binding.

## Connections

- `src/router/router.ts` depends on `ClassifierChain` and `ClassifierOutcome` types, `decideHeuristics` and `phaseForTier` from `src/router/heuristics.ts`, `DEFAULT_ROUTER_CONFIG` from `src/router/config.ts`, and `createHmac`/`randomBytes` from `node:crypto`.
- `src/router/jev-adapter.ts` depends on `ClassifierInput` from `src/router/classifier.ts`, `withTimeout` from `src/router/deadline.ts`, and tier types from `src/router/types.ts`; the host supplies `decide`, `redact`, and optionally `canSendToJev`.
- `src/router/provenance.ts` depends on `src/router/jev-adapter.ts` and `src/router/source-scan.ts`. `routeTurnWithClassifier` never forwards `recentText` to `chain.classify`; it passes only `prompt` and the previous phase.

## Review notes

- Check any change to branch order in `routeTurn`, the `twoSignalWonder` predicate, or `sanitizeScore` thresholds, since each can create or suppress Wonder without an escalation record.
- Check `build` field reassignment after the extras spread, `traceFingerprint` field coverage, MAC key selection, and ledger eviction together; a fingerprint or key change invalidates previously issued traces.
- Check `src/router/provenance.ts` scanner changes against aliasing, destructuring, mutation, computed-call, and optional-call delegation shapes, and confirm genuine Jev functions remain exempt only via `isGenuineJevClassify`.
- Check `src/router/jev-adapter.ts` consent, slicing-before-redaction, deadline, and timeout ordering, and that success still returns `confidenceScore: null`.

<!-- openwiki:generated -->

## Used by

- `scripts/router-corpus.ts`

## Files

- `src/router/jev-adapter.ts`
- `src/router/provenance.ts`
- `src/router/router.ts`
- `src/router/source-scan.ts`
- `src/router/types.ts`
