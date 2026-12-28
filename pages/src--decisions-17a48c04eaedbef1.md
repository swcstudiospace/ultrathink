<!-- openwiki:v1 {"module":"src/decisions","sourcesHash":"cc6b0713772951466ec78a3f23674048950bf701bc984b59332d4d1a13ca9341","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["src/decisions/cli.ts","src/decisions/client.ts","src/decisions/flow.ts","src/decisions/gate.ts","src/decisions/health.ts","src/decisions/ledger.ts","src/decisions/local-rubric.ts","src/decisions/provenance.ts","src/decisions/questions.ts","src/decisions/types.ts","src/decisions/usage.ts"]} -->
# src/decisions

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements calls to the Jev model on OpenRouter for six decision points and related operator, health, and fallback records.

## Interface

* `src/decisions/types.ts` exports `DecisionPoint`, `DECISION_POINTS`, `DecisionsConfig`, `DEFAULT_DECISIONS_CONFIG`, `DEFAULT_DECISIONS_URL`, `DEFAULT_DECISIONS_MODEL`, `DecisionsRequest`, `DecisionsResponse`, `DecisionAnswer`, `DecisionsError` and `DECISIONS_ERROR_KINDS`, `DecisionRecord`, `DecisionAction`, `isJevModelId`, and `formatP`. Other files in this module import these types and constants.
* `src/decisions/client.ts` exports `decide`, `validateRequest`, `parseDecisionsResponse`, `estimateTokens`, `isPlainObject`, `redact`, `resolveDecisionsUrl`, `DECISIONS_URL_IGNORED`, `MAX_RESPONSE_BYTES`, and types `DecideOptions`, `DecideOutcome`, `DecisionAttempt`, `DecisionsFetch`, `DecisionsUrl`. It is called by `src/decisions/gate.ts`, `src/decisions/flow.ts`, and `src/decisions/cli.ts`.
* `src/decisions/gate.ts` exports `createDecisions` returning `Decisions` with `config`, `active(point)`, and `run(point, state, opts)`, plus `buildDecisionsRequest`, `resolveOpenRouterKey`, `decisionsKilled`, `recordHealth`, `usageListener`, `formatDebugLine`, and types `DecisionsDeps`, `DecisionsInput`, `DecisionOutcome`, `JevKey`, `KeySource`.
* `src/decisions/questions.ts` exports `QUESTIONS`, `QUESTION_KEYS`, state types in `DecisionStates`, and builders `buildPlanState`, `buildShipState`, `buildKnowledgeState`, `buildBlockingState`, `buildTeachableState`, `buildSkillworthyState`, plus `lastAssistantTurn`, `extractAcceptanceCriteria`, `extractDigestDocument`, `formatDefaultOption`, and `LOCKFILE_PATTERNS`. `src/decisions/gate.ts` and `src/decisions/cli.ts` call the builders and `QUESTION_KEYS`.
* `src/decisions/health.ts` exports `openJevHealth`, `openMemoryJevHealth`, `describeJevHealth`, `breakerStatusLine`, `takeJevWarning`, `unavailableMessage`, and types `JevHealth`, `JevHealthState`, `JevCall`, `JevOpenCause`. `src/decisions/gate.ts`, `src/decisions/flow.ts`, and `src/decisions/cli.ts` use it.
* `src/decisions/cli.ts` exports `runDecisionsCommand(argv, deps)` and `decisionsLiveCheck(deps, config)`, with type `DecisionsCommandDeps`.
* `src/decisions/flow.ts` exports `evaluateFlowOutput`, `flowEvalActive`, `flowHash`, `isGsdFlowCommand`, `lookupFlowScore`, `appendFlowScore`, `FLOW_OUTPUT_MAX`, `FLOW_LEDGER_MAX_BYTES`, and types `FlowRecord`, `FlowEvalInput`.
* `src/decisions/usage.ts` exports `appendUsage`, `summarizeUsage`, `USAGE_FILE`, `USAGE_MAX_BYTES`, and types `UsageRecord`, `UsageTotals`, `UsageSummary`.
* `src/decisions/ledger.ts` exports `append`, `appendDefaulted`, `defaultedCount`, `reAskSet`, `recordReAskOutcome`, `serializeLedger`, `parseLedger`, and types `DefaultedDecisionEntry`, `DefaultedDecisionLedger`, `ImpactClass`, `ReAskOutcome`.
* `src/decisions/local-rubric.ts` exports `chooseSaferDefault`, `LOCAL_RUBRIC_MOVES`, and type `LocalRubricMove`.
* `src/decisions/provenance.ts` exports `attachProvenance`, `isDecisionProvenance`, `DECISION_PROVENANCES`, and type `DecisionProvenance`.

## Contracts

* `validateRequest` in `src/decisions/client.ts` returns a `DecisionsError` before I/O when the model is empty, `state` is not a string, object, or array, `questions` is empty or malformed for its `noul`, `choice`, or `score` type, `isJevModelId` rejects the model, or `estimateTokens` exceeds `MAX_ESTIMATED_TOKENS`. `decide` returns `{ok:false, attempts:0}` for those cases and otherwise delegates to its POST core.
* `parseDecisionsResponse` throws `DecisionsError` with kind `invalid-response` when the body is not a plain object, `model` is missing, `answers` does not exactly match the asked questions, an answer type, value, `probabilities`, or `confidence` is out of range, or `usage.input_tokens` and `usage.output_tokens` are not finite numbers at least 0.
* `decide` in `src/decisions/client.ts` computes a deadline from `timeoutMs` and `now`, performs at most two attempts, and retries only when the first failure is transient and at least `RETRY_MIN_REMAINING_MS` remains. It throws only the caller abort error when `opts.signal` aborts; HTTP, network, timeout, and parse failures are returned as `DecideOutcome` values. It sets `redirect: "error"` on the fetch and invokes `onAttempt` once per POST, swallowing exceptions from that callback.
* `resolveDecisionsUrl` returns the default URL unless `ULTRATHINK_DECISIONS_URL` parses, has no userinfo, and is either `[link removed]` or an `http` or `https` loopback host; a rejected set value returns the default with `ignored:true`.
* `resolveOpenRouterKey` in `src/decisions/gate.ts` returns a trimmed stored `openrouter` `api_key` credential when present, otherwise a trimmed `ULTRATHINK_OPENROUTER_KEY`, otherwise `undefined`, and catches store read errors. `decisionsKilled` is true exactly when `ULTRATHINK_DECISIONS === "0"`.
* `createDecisions().active` requires not killed, `config.points` containing the point, and a resolved key, resolving the key at most once. `run` returns `{status:"inactive"}` without a request when the point is inactive or no key exists, returns an `unavailable` error outcome without calling `decide` when `health.shouldCall` refuses, and otherwise records health, builds a `DecisionRecord` with action from `opts.action(p)` on success or `"fail-open"` on error, and calls the debug sink inside a try/catch.
* In `src/decisions/health.ts`, `parseState` maps missing, malformed, or wrong-version data to a closed state with `failures:0`. Only kinds `credits` and `auth` change the breaker in `recordFailure`. `recordSuccess` and `recordFailure` close, reschedule, or ignore based on `call.forced`, `call.claim` matching `probeId`, and `call.startedAt` relative to `recoveredAt`. `shouldCall` claims a probe by writing `probeId` and a new `nextProbeAt` inside `mutate`.
* `src/decisions/cli.ts` returns code 2 for usage or invalid input, code 1 for killed, missing key, or error outcomes, and code 0 on success; `runDecisionsCommand` catches other errors and returns code 1 with a redacted message. `decisionsLiveCheck` catches all errors and returns `{ok:false, kind:"unavailable", latencyMs:0, attempts:0}`. `parseCases` rejects non-arrays, empty arrays, and arrays longer than 200, and validates each case through `probeState` before any request.
* `evaluateFlowOutput` in `src/decisions/flow.ts` returns `inactive` before checking output content when `pickKey` returns `undefined`, returns `empty` for blank output, and returns `error` with `errorClass:"truncated"` when output exceeds `FLOW_OUTPUT_MAX`. It retries once with `repair:true` only after an `invalid-response` outcome or an unusable choice answer, and requires `confidence` finite in [0,1] to produce `success`.
* Builders in `src/decisions/questions.ts` truncate fields to fixed limits, and `buildShipState` removes lockfile sections matching `LOCKFILE_PATTERNS` before applying its patch limit. `formatP` in `src/decisions/types.ts` truncates toward two decimals by `Math.floor(p * 100 + 1e-9) / 100`.
* `append` and `appendDefaulted` in `src/decisions/ledger.ts` return new arrays; `appendDefaulted` derives `default-<​nodeId>-<​at>` with numeric suffixes for uniqueness. `parseLedger` returns `[]` for non-strings, invalid JSON, or non-arrays, and filters entries lacking `id`, `nodeId`, `impactClass`, or `at`. `reAskSet` keeps only high-impact entries with `at <​= closedAt` not in `waivedIds`.
* `chooseSaferDefault` in `src/decisions/local-rubric.ts` returns only `defer-to-htil` when its `CONSEQUENTIAL` regex matches the question text, otherwise `safer-default`. `attachProvenance` in `src/decisions/provenance.ts` returns a spread copy and does not mutate its input.

## Connections

* `src/decisions/client.ts` imports `USER_AGENT` from `src/mcp/providers.ts`, `readBodyPrefix` from `src/net/body.ts`, `redactSecrets` from `src/redact.ts`, and the default sleep from `src/resilience/sleep.ts`.
* `src/decisions/gate.ts` imports `readStore` and `storePath` from `src/mcp/store.ts`, and writes usage through `appendUsage` in `src/decisions/usage.ts` when `stateDir` is defined.
* `src/decisions/health.ts` imports `withFileLock` and `writeFileAtomic` from `src/claude/atomic.ts` for its file backing; the memory backing keeps state in a closure.
* `src/decisions/cli.ts` imports `defaultStateDir` from `src/claude/state.ts`, `claudeConfigPaths` and `loadConfig` from `src/config.ts`, and `storePath` from `src/mcp/store.ts`. `runtime` reads only the `decisions` section of that config for model, zdr, timeout, and thresholds.
* `src/decisions/flow.ts` imports `storePath` from `src/mcp/store.ts` and `redactSecrets` from `src/redact.ts`, uses `node:crypto` for `flowHash`, and uses `node:fs` functions for its ledger file.
* `src/decisions/usage.ts` and `src/decisions/health.ts` use `node:fs` and `node:path`; `src/decisions/usage.ts` rotates `decisions-usage.jsonl` to `.1` past `USAGE_MAX_BYTES` under a lock file created with `openSync(..., "wx", 0o600)`.

## Review notes

* Check changes to `QUESTION_KEYS` and `QUESTIONS` in `src/decisions/questions.ts` against `buildDecisionsRequest` and `parseDecisionsResponse`, since `src/decisions/gate.ts` reads `response.answers[questionKey]` as a `noul` answer.
* Check threshold changes in `src/decisions/types.ts` and `DecisionsConfig` against `probeAction` and `agrees` in `src/decisions/cli.ts`, which apply `planSkipBelow`, `groundedAt`, `blockingAt`, `shipVetoAtOrBelow`, `shipApproveAt`, `teachableBelow`, `teachableAutoAt`, and `skillworthyAt` with different comparison directions per point.
* Check changes to `recordHealth`, `shouldCall`, `recordSuccess`, and `recordFailure` together: callers pass different `JevCall` values from `src/decisions/gate.ts`, `src/decisions/flow.ts`, and forced calls in `src/decisions/cli.ts`.
* Check any new field added to `UsageRecord`, `DecisionAttempt`, or `FlowRecord` against `sanitize` in `src/decisions/usage.ts`, `lookupFlowScore` and `isSuccessRecord` in `src/decisions/flow.ts`, and `formatDebugLine` in `src/decisions/gate.ts`, which copy or read fixed field sets.
* Check changes to `resolveDecisionsUrl`, `resolveOpenRouterKey`, and `redact` for the exact precedence, allowlist, and masking behaviour above, and check `appendUsage` and `rotateIfFull` in `src/decisions/usage.ts` and `src/decisions/health.ts` for file locking and rotation behaviour.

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
- `src/decisions/provenance.ts`
- `src/decisions/questions.ts`
- `src/decisions/types.ts`
- `src/decisions/usage.ts`
