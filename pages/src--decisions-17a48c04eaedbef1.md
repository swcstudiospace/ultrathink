<!-- openwiki:v1 {"module":"src/decisions","sourcesHash":"1f5d991e665a40d6b49cd7861aa98f6c1df857841ff4c9bb56c434147aff0113","sourceSha":"dd880029b13887f5b951f72922c951c2f4552c2e","sources":["src/decisions/cli.ts","src/decisions/client.ts","src/decisions/flow.ts","src/decisions/gate.ts","src/decisions/health.ts","src/decisions/ledger.ts","src/decisions/local-rubric.ts","src/decisions/precedent.ts","src/decisions/provenance.ts","src/decisions/question-routing.ts","src/decisions/questions.ts","src/decisions/types.ts","src/decisions/usage.ts"]} -->
# src/decisions

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the Jev decision rail over OpenRouter, including its client, gates, health breaker, usage ledger, CLI probes, and pure fallback helpers.

## Interface

- `src/decisions/types.ts` exports `DecisionPoint`, `DECISION_POINTS`, `DecisionsConfig`, `DEFAULT_DECISIONS_CONFIG`, `DecisionsRequest`, `DecisionsResponse`, `DecisionQuestion`, `DecisionAnswer`, `DecisionsError`, `DECISIONS_ERROR_KINDS`, `DecisionRecord`, `DecisionAction`, `isJevModelId`, `formatP`, and token, retry, and error-length limits. It is imported by the other decision files.
- `src/decisions/client.ts` exports `decide`, `validateRequest`, `parseDecisionsResponse`, `resolveDecisionsUrl`, `redact`, `estimateTokens`, `isPlainObject`, `DecideOptions`, `DecideOutcome`, `DecisionAttempt`, `DecisionsFetch`, `DecisionsUrl`, `MAX_RESPONSE_BYTES`, and `DECISIONS_URL_IGNORED`. `decide` is called by `src/decisions/gate.ts`, `src/decisions/flow.ts`, and indirectly by `src/decisions/cli.ts`.
- `src/decisions/gate.ts` exports `createDecisions`, `buildDecisionsRequest`, `resolveOpenRouterKey`, `decisionsKilled`, `recordHealth`, `usageListener`, `formatDebugLine`, `DecisionsDeps`, `DecisionsInput`, `DecisionOutcome`, `JevKey`, and `KeySource`. `createDecisions` returns `config`, `active(point)`, and `run(point, state, opts)`.
- `src/decisions/questions.ts` exports `QUESTIONS`, `QUESTION_KEYS`, `LOCKFILE_PATTERNS`, the six `build*State` functions, `lastAssistantTurn`, `extractAcceptanceCriteria`, `extractDigestDocument`, `formatDefaultOption`, and the per-point state types. Its builders are called by `src/decisions/gate.ts` and `src/decisions/cli.ts`.
- `src/decisions/health.ts` exports `openJevHealth`, `openMemoryJevHealth`, `describeJevHealth`, `breakerStatusLine`, `takeJevWarning`, `unavailableMessage`, `JevHealth`, `JevHealthState`, `JevCall`, `JevOpenCause`, `COOL_DOWN_BASE_MS`, `COOL_DOWN_MAX_MS`, and `REWARN_MS`.
- `src/decisions/cli.ts` exports `runDecisionsCommand`, `decisionsLiveCheck`, and `DecisionsCommandDeps`. It dispatches `check`, `probe`, and `usage`.
- `src/decisions/flow.ts` exports `evaluateFlowOutput`, `flowEvalActive`, `flowHash`, `isGsdFlowCommand`, `appendFlowScore`, `lookupFlowScore`, `FlowRecord`, `FlowEvalInput`, `FLOW_OUTPUT_MAX`, and `FLOW_LEDGER_MAX_BYTES`.
- `src/decisions/usage.ts` exports `appendUsage`, `summarizeUsage`, `UsageRecord`, `UsageTotals`, `UsageSummary`, `USAGE_FILE`, and `USAGE_MAX_BYTES`. `src/decisions/ledger.ts` exports `append`, `appendDefaulted`, `defaultedCount`, `reAskSet`, `recordReAskOutcome`, `serializeLedger`, `parseLedger`, and ledger types.
- `src/decisions/local-rubric.ts`, `src/decisions/precedent.ts`, `src/decisions/provenance.ts`, and `src/decisions/question-routing.ts` export pure helpers: `chooseSaferDefault`, `consultPrecedent`, `attachProvenance` with `isDecisionProvenance`, and `blastRadius` with `routeQuestion`.

## Contracts

- `decide` in `src/decisions/client.ts` returns a `DecideOutcome` for local validation, HTTP, network, timeout, and invalid-response failures; it throws only the caller-abort error when `opts.signal` aborts. Local validation requires a non-empty model, a string/object/array state, non-empty well-formed questions, a Jev model id via `isJevModelId`, and an estimated token count within the exported limit. Local failures have `attempts: 0`.
- The POST uses `redirect: "error"`, one total deadline from `timeoutMs`, and at most one retry. A retry requires a transient status in `408, 429, 500, 502, 503, 524, 529` and at least `RETRY_MIN_REMAINING_MS` remaining; `Retry-After` is used only when enough budget remains after it.
- `parseDecisionsResponse` rejects non-object bodies, missing or extra answers, mismatched answer types, out-of-range `noul`, `confidence`, probabilities, or scores, and negative or non-finite usage counts. Response bodies over `MAX_RESPONSE_BYTES` are classified `invalid-response`.
- `resolveDecisionsUrl` accepts only `[link removed]` or loopback URLs without userinfo; rejected values fall back to `DEFAULT_DECISIONS_URL` with `ignored: true`.
- `createDecisions().active` requires the kill switch off, the point present in `config.points`, and a resolved key. `run` returns `inactive` without a request when the point is inactive or no key exists. When the breaker refuses, `run` synthesizes an `unavailable` error with `attempts: 0` and records action `fail-open`; successful runs extract `p` from the point's `noul` answer.
- Only `credits` and `auth` failures open the breaker in `src/decisions/health.ts`. While open, ordinary calls are refused until `nextProbeAt`; one claimed probe or a forced call can close it on success or reschedule it on failure. Missing, corrupt, or wrong-version state parses as closed. No health method throws.
- `runDecisionsCommand` returns code `0` for success, `1` for operational failure, and `2` for usage or invalid input; it catches errors and redacts them with the API key. `probe` validates 1 to 200 cases before any request and validates point-specific fields before sending.
- `evaluateFlowOutput` returns `inactive` before any request when killed or keyless, `empty` for blank output, and `error` with `errorClass: "truncated"` over `FLOW_OUTPUT_MAX`. A missing or out-of-range `confidence` gets one repair request; other non-`invalid-response` failures return immediately.
- `appendUsage`, `summarizeUsage`, ledger parsing, flow-ledger rotation, and health persistence swallow file errors in the code paths shown. `append`, `appendDefaulted`, and `attachProvenance` return new values rather than mutating inputs.

## Connections

- `src/decisions/client.ts` depends on `src/mcp/providers.ts` for `USER_AGENT`, `src/net/body.ts` for `readBodyPrefix`, `src/redact.ts` for `redactSecrets`, and `src/resilience/sleep.ts` for the default sleep.
- `src/decisions/gate.ts` depends on `src/mcp/store.ts` for the stored OpenRouter key, plus `client.ts`, `health.ts`, `questions.ts`, `types.ts`, and `usage.ts`. Key precedence is stored `openrouter` API key, then `ULTRATHINK_OPENROUTER_KEY`.
- `src/decisions/cli.ts` depends on `src/config.ts`, `src/claude/state.ts`, `src/mcp/store.ts`, and the decision `client`, `gate`, `health`, `questions`, `types`, and `usage` modules.
- `src/decisions/health.ts` depends on `src/claude/atomic.ts` for `withFileLock` and `writeFileAtomic`. `src/decisions/flow.ts` uses Node `crypto` and `fs`, `src/mcp/store.ts`, `src/redact.ts`, and the decision `client`, `gate`, `health`, and `types` modules.
- Without `stateDir`, `gate.ts` and `cli.ts` use `openMemoryJevHealth` and `usageListener` returns `undefined`; with `stateDir`, they use the file breaker and append usage rows.

## Review notes

- Check that `QUESTION_KEYS`, `QUESTIONS`, `DECISION_POINTS`, and the `probeAction` thresholds in `src/decisions/cli.ts` stay aligned with `DecisionsConfig` fields in `src/decisions/types.ts`.
- Check any change to `isJevModelId`, `resolveDecisionsUrl`, request validation, or response parsing against both success and classified-failure paths, including `attempts`, latency, and `onAttempt` reporting per real POST.
- Check breaker changes for claimed-probe, forced-call, straggler, and stale-call handling: ordinary successes and failures must not close, reopen, or reschedule an open breaker except through the paths in `recordSuccess` and `recordFailure`.
- Check that new persisted fields pass through `sanitize` in `src/decisions/usage.ts`, `parseState` in `src/decisions/health.ts`, `isSuccessRecord` in `src/decisions/flow.ts`, and `parseLedger` in `src/decisions/ledger.ts`; unlisted fields are dropped or rows are skipped.
- Check state builders in `src/decisions/questions.ts` for truncation limits and lockfile-section exclusion, since those bytes are what `buildDecisionsRequest` sends.

<!-- openwiki:generated -->

## Used by

- `hooks/discovery-manifest.helpers.ts`
- `hooks/flow-eval.ts`
- `scripts/release-check.ts`
- `scripts/security-gate.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/plan-gate.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/decisions.ts`
- `src/doctor/config-check.ts`
- `src/doctor/env-check.ts`
- `src/env-registry.ts`
- `src/hitl/pipeline.ts`
- `src/hitl/shape.ts`
- `src/hitl/types.ts`
- `src/hitl/writeback.ts`
- `src/host/grokbot-cli.ts`
- `src/host/grokbot.ts`
- `src/host/omp-dashboard.ts`

## Files

- `src/decisions/cli.ts`
- `src/decisions/client.ts`
- `src/decisions/flow.ts`
- `src/decisions/gate.ts`
- `src/decisions/health.ts`
- `src/decisions/ledger.ts`
- `src/decisions/local-rubric.ts`
- `src/decisions/precedent.ts`
- `src/decisions/provenance.ts`
- `src/decisions/question-routing.ts`
- `src/decisions/questions.ts`
- `src/decisions/types.ts`
- `src/decisions/usage.ts`
