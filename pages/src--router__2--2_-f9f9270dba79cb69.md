<!-- openwiki:v1 {"module":"src/router (2/2)","sourcesHash":"cc4df82f45bbde948f8b7c843c4dd9a26db7b025a4407cdabbdd147dc1798d3e","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/router/jev-adapter.ts","src/router/provenance.ts","src/router/router.ts","src/router/source-scan.ts","src/router/types.ts"]} -->
# src/router (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module decides, for one turn at a time, which of three model tiers serves it and records verifiable proof for any escalation to the highest tier.

## Interface

- `src/router/types.ts` exports the shared vocabulary: `RouterTier`, `RouterPhase`, `ROUTER_TIERS`, `isRouterTier`, `DecidingClassifier`, `TierModelConfig`, `RouterClassifierConfig`, `RouterConfig`, `RoutingRule`, `ClassifierOutcome`, `RoutingSignals`, `EscalationRecord`, `RoutingDecision`, `RouteRequestClass`, `RouteTurnInput`, `RouteUsage`.
- `src/router/router.ts` exports `routeTurn` (synchronous decision core), `routeTurnWithClassifier` (resolves the classifier chain, then calls `routeTurn`), `RouteMeta`, `verifyWonderTraceMac`, `verifyDecisionTraceMac`, `hasAuditedWonderTrace`, `wasIssuedWonderId`, `hasIssuedWonderTrace`, `restoreIssuedWonderTraces`, and constants `MAX_ISSUED_WONDER_TRACES`, `MAX_WONDER_INHERITANCE_HOPS`, `WONDER_INHERITANCE_TTL_MS`.
- `src/router/jev-adapter.ts` exports `buildJevClassify`, `isGenuineJevClassify`, `JevDecide`, `JevDecideRequest`, `JevDecideResult`, `JevAdapterEvent`. `buildJevClassify` returns a function taking `ClassifierInput` and returning `ClassifierOutcome`.
- `src/router/provenance.ts` exports `isPureDelegatingSource`, `isPureDelegatingClassify`, `registerHostProvenance`, `hasRegisteredProvenance`, `provenanceBinding`, `ProvenanceBinding`.
- `src/router/source-scan.ts` exports `MEMBER_STEP`, `CALL_ANYWHERE`, `callsAnywhere`, `LEADING_CALL`, `leadingComputedCall`, `ComputedCall`; these are consumed by `src/router/provenance.ts`.

## Contracts

- `routeTurn` in `src/router/router.ts` applies a fixed order: `subagent`/`background` requests build `low`/`spawn-rule`; `direct` requests pin to the previous tier or `medium`; continuations (`trailingToolResult`, `continuation`, `retry`) reuse the previous tier unless a changed pin breaks stickiness; pins and matched rules stand except at `high`; total classifier failure builds `medium`/`fallback`; otherwise classifier and heuristic results combine. `budgetExceeded` downgrades a `high` outcome to `medium` with `isBudgetForced`, including sticky, direct, pin, rule, and two-signal paths.
- A new `high` decision with an `escalation` is built only when the classifier status is `ok`, its tier is `high`, and the sanitised confidence score is non-null and `<​= config.adverseConfidenceAt`. Missing or non-adverse confidence, or any classifier tier other than `high`, yields `medium` on those paths. `sanitizeScore` keeps only finite numbers in `[0, 1]`, otherwise `null`; a non-`RouterTier` classifier tier is converted to `{status: "failed"}`.
- Inside `build`, fields supplied via `extra` are overwritten after spreading: `id`, `tier`, `phase`, `modelLabel`, `model`, `decidingClassifier`, `reasoning`, `signals`, `timestamp` are re-derived from the sanitised tier and `config.tiers`. A non-`RouterTier` tier argument becomes `medium`.
- Wonder inheritance requires `hasValidWonderTrace`: tier `high`, an `escalationId`, an exact fingerprint match in `issuedWonderTraces`, depth below `MAX_WONDER_INHERITANCE_HOPS` (32) for the next hop, and age within `WONDER_INHERITANCE_TTL_MS` (30 minutes). Creators must pass `strictCreator` (configured high model/label, `esc-<​id>`, `classifierTier: "high"`, matching signals, adverse score); heirs must show `sticky`/`direct-rule`, a distinct `inheritedFromId`, and an `escalationId` other than their own `esc-<​id>`. Failures on direct or sticky paths build `medium`.
- `registerIssuedWonderTrace` stamps `wonderTraceMac` only for qualifying creators or heirs whose parent is already in the ledger, and refuses depth `> 32` or timestamps past the TTL. Both ledgers are FIFO-evicted above 1024 entries. `decisionTraceMac` is computed for every built decision. MACs are HMAC-SHA256 over a JSON-encoded fingerprint; `traceMacKey` uses a non-blank configured `wonderTraceKey` that differs from the module's public literal, otherwise a lazily generated 32-byte random hex key.
- `restoreIssuedWonderTraces` re-registers only `high` records with a non-empty `wonderTraceMac` that recomputes exactly, creators before heirs, heirs bound to `esc-<​rootId>`, `phase: "planning"`, the configured high model/label, and hop/TTL limits; it returns the count restored.
- In `src/router/provenance.ts`, `mintToken` trims `id`/`endpoint`/`model` and registers a token only when a backend object/function is supplied, `isPureDelegatingClassify(backend)` is false, all three fields are non-empty, and `backendBindings` has no entry for that backend. `isPureDelegatingClassify` is true for a non-genuine-Jev function whose source `isPureDelegatingFunction` judges delegating; unreadable source, `[native code]`, and any thrown error count as delegating.
- In `src/router/jev-adapter.ts`, the built classify fails with `{status: "failed"}` when `canSendToJev` is absent or returns falsy, when post-redaction elapsed time exceeds `timeoutMs`, when the `decide` result carries no `isRouterTier` choice, or on any thrown error. It slices prompt to 16,000 and recent conversation to 8,000 characters before calling `redact` with an absolute deadline argument, wraps `decide` in `withTimeout`, and on success always returns `confidenceScore: null`. `safeEmit` swallows exceptions thrown by `onEvent`.

## Connections

- `src/router/router.ts` depends on `ClassifierChain` from `src/router/classifier.ts`, `decideHeuristics` and `phaseForTier` from `src/router/heuristics.ts`, `DEFAULT_ROUTER_CONFIG` from `src/router/config.ts`, types from `src/router/types.ts`, and `createHmac`/`randomBytes` from `node:crypto`.
- `src/router/jev-adapter.ts` depends on `ClassifierInput` from `src/router/classifier.ts`, `withTimeout` from `src/router/deadline.ts`, and tier/outcome types from `src/router/types.ts`; the actual Decisions call is injected as `decide`.
- `src/router/provenance.ts` depends on `isGenuineJevClassify` from `src/router/jev-adapter.ts` and `callsAnywhere`, `LEADING_CALL`, `leadingComputedCall`, `MEMBER_STEP` from `src/router/source-scan.ts`, whose patterns operate on function source text obtained via `Function.prototype.toString.call(fn)`.
- `routeTurnWithClassifier` skips `chain.classify` for spawns, direct requests, non-`high` pins, and sticky continuations with an unbroken pin, substituting `{status: "unavailable"}`; otherwise it calls `chain.classify` with only `prompt` and `currentPhase`.

## Review notes

- Check any new path to `high` passes through the two-signal predicate or `hasValidWonderTrace`; verify `build` still re-derives execution fields after the `extra` spread.
- Check changes to `traceFingerprint`, `strictCreator`, hop/TTL bounds, or ledger eviction together: fingerprint, MAC, restore, and inheritance must agree field-for-field.
- Check `src/router/provenance.ts` delegation detection against new wrapper shapes (aliases, destructuring, spread, mutation, extracted mutators, computed calls); a missed shape lets `registerHostProvenance` register a wrapper, and an over-broad one refuses genuine backends.
- Check `src/router/jev-adapter.ts` keeps `confidenceScore: null`, consent checked before any egress, slicing before redaction, and the post-redaction deadline check before `decide` is invoked.
- Check `src/router/source-scan.ts` patterns for ambiguous or backtracking parses, since they run over supplied function text.

<!-- openwiki:generated -->

## Used by

- `scripts/router-corpus.ts`

## Files

- `src/router/jev-adapter.ts`
- `src/router/provenance.ts`
- `src/router/router.ts`
- `src/router/source-scan.ts`
- `src/router/types.ts`
