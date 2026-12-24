<!-- openwiki:v1 {"module":"src/decisions","sourcesHash":"24dcc52b4f4d59f5922fa057e697af2b62533ecd1ccec7d31a642c2ea9e97e5c","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/decisions/cli.ts","src/decisions/client.ts","src/decisions/flow.ts","src/decisions/gate.ts","src/decisions/health.ts","src/decisions/ledger.ts","src/decisions/local-rubric.ts","src/decisions/provenance.ts","src/decisions/questions.ts","src/decisions/types.ts","src/decisions/usage.ts"]} -->
# src/decisions

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the Jev/OpenRouter Decisions integration: six probability gates, an autonomous-output judge, and their shared transport, breaker, and ledgers.

## Interface

- `src/decisions/types.ts` exports `DECISION_POINTS`, `DecisionsConfig`, `DEFAULT_DECISIONS_CONFIG`, `DecisionsRequest`/`DecisionsResponse`, `DecisionRecord`, `DecisionsError`, `isJevModelId`, and `formatP`; `src/decisions/questions.ts` exports `QUESTIONS`, `QUESTION_KEYS`, state types, and the `build*State` builders plus `extractAcceptanceCriteria`, `extractDigestDocument`, `lastAssistantTurn`, and `formatDefaultOption`. These feed `buildDecisionsRequest` in `src/decisions/gate.ts`.
- `src/decisions/client.ts` exports `decide` (returning `DecideOutcome`), `validateRequest`, `parseDecisionsResponse`, `estimateTokens`, `isPlainObject`, `resolveDecisionsUrl`, `redact`, `MAX_RESPONSE_BYTES`, and `DECISIONS_URL_IGNORED`.
- `src/decisions/gate.ts` exports `createDecisions` (returning `config`, `active(point)`, and `run(point, state, opts)`), `buildDecisionsRequest`, `resolveOpenRouterKey`, `decisionsKilled`, `recordHealth`, `usageListener`, and `formatDebugLine`; `run` and the CLI paths call `decide`.
- `src/decisions/cli.ts` exports `runDecisionsCommand(argv, deps)` for `check`, `probe <​point> <​cases.json>`, and `usage [--days N] [--json]`, plus `decisionsLiveCheck` for callers needing a verdict without printed output.
- `src/decisions/flow.ts` exports `evaluateFlowOutput`, `flowEvalActive`, `flowHash`, `isGsdFlowCommand`, `lookupFlowScore`, `appendFlowScore`, `FLOW_OUTPUT_MAX`, and `FLOW_LEDGER_MAX_BYTES`.
- `src/decisions/health.ts` exports `openJevHealth`, `openMemoryJevHealth`, `describeJevHealth`, `breakerStatusLine`, `takeJevWarning`, and `unavailableMessage`. `src/decisions/usage.ts` exports `appendUsage` and `summarizeUsage`; `src/decisions/ledger.ts` exports `append`, `appendDefaulted`, `defaultedCount`, `reAskSet`, `recordReAskOutcome`, `serializeLedger`, and `parseLedger`; `src/decisions/local-rubric.ts` exports `chooseSaferDefault` and `LOCAL_RUBRIC_MOVES`; `src/decisions/provenance.ts` exports `attachProvenance`, `isDecisionProvenance`, and `DECISION_PROVENANCES`.

## Contracts

- `validateRequest` in `src/decisions/client.ts` rejects empty models, malformed `state`/`questions`, non-Jev model ids via `isJevModelId`, and estimates over `MAX_ESTIMATED_TOKENS` before any I/O; `decide` returns those as `ok: false` with `attempts: 0`. `parseDecisionsResponse` requires exact question keys, type-matching answers, probabilities/confidence/scores within their ranges, and finite non-negative usage counts, otherwise it throws `DecisionsError("invalid-response")`.
- `postDecision` in `src/decisions/client.ts` sends one `POST` with `redirect: "error"`, refuses bodies over `MAX_RESPONSE_BYTES`, classifies HTTP status via `statusKind`, and retries once only for transient statuses when at least `RETRY_MIN_REMAINING_MS` remains. `decide` and `postDecision` reject only on caller abort; `onAttempt` throws are swallowed.
- `createDecisions.run` in `src/decisions/gate.ts` returns `inactive` without a request when the kill switch, points list, or key check fails; breaker refusals and other outcomes become `error` records with `action: "fail-open"`. `recordHealth` ignores `attempts === 0` outcomes.
- `src/decisions/health.ts` opens only on `credits`/`auth` failures; only a claimed probe (`probeId` match) or a forced call may close or re-schedule an open breaker, and failures started before `recoveredAt` are ignored. Missing, corrupt, or foreign-version state parses as closed.
- `evaluateFlowOutput` in `src/decisions/flow.ts` returns `inactive` with no request when no key is picked, `empty` for blank output, and `error`/`truncated` above `FLOW_OUTPUT_MAX`; a missing or out-of-range `choice.confidence` triggers exactly one repair iteration before an `invalid-response` error.
- `runDecisionsCommand` in `src/decisions/cli.ts` never rejects; codes are `0` success, `1` failure/killed/no-key, `2` usage or invalid input, and `probe` validates all cases before the first request. `appendUsage` and breaker persistence in `src/decisions/usage.ts` and `src/decisions/health.ts` swallow write failures. `append`/`appendDefaulted` in `src/decisions/ledger.ts` never mutate their input; `chooseSaferDefault` returns only `safer-default` or `defer-to-htil`.

## Connections

- `src/decisions/gate.ts` and `src/decisions/cli.ts` read keys via `readStore`/`storePath` from `src/mcp/store.ts`; `src/decisions/cli.ts` also loads config via `loadConfig`/`claudeConfigPaths` from `src/config.ts` and `defaultStateDir` from `src/claude/state.ts`.
- `src/decisions/client.ts` uses `USER_AGENT` from `src/mcp/providers.ts`, `readBodyPrefix` from `src/net/body.ts`, `redactSecrets` from `src/redact.ts`, and `sleep` from `src/resilience/sleep.ts`; `src/decisions/flow.ts` also uses `redactSecrets`.
- `src/decisions/health.ts` persists through `withFileLock`/`writeFileAtomic` from `src/claude/atomic.ts`; `src/decisions/health.ts`, `src/decisions/flow.ts`, and `src/decisions/usage.ts` use Node `fs`/`path` (and `crypto` in `flow.ts`/`health.ts`).

## Review notes

- Check that `QUESTION_KEYS`, `QUESTIONS`, `DecisionStates`, and the `probeState`/`probeAction` switches in `src/decisions/cli.ts` stay aligned for all six points, and that threshold comparisons in `probeAction` match the fields in `DecisionsConfig`.
- Check that any new error kind is handled in `statusKind`, `DECISIONS_ERROR_KINDS`, breaker handling (only `credits`/`auth` open it), and `summarizeUsage` failure grouping.
- Check that new request/response fields are rejected or accepted consistently in `validateRequest` and `parseDecisionsResponse`, and that `redact` is applied to any new error text interpolating model ids, keys, or upstream bodies.
- Check that changes to `shouldCall`/`recordSuccess`/`recordFailure` preserve the claim, `forced`, `startedAt`, and `recoveredAt` checks; ordinary successes must not close an open breaker.
- Check truncation limits in `src/decisions/questions.ts` and `FLOW_OUTPUT_MAX`, and that `lookupFlowScore` still skips malformed rows while scanning backwards.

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
