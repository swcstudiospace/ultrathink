<!-- openwiki:v1 {"module":"src/decisions","sourcesHash":"99e992f0a7df446c86e17665cf4d56d66c1432901783150c0f3cb604a058330d","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["src/decisions/cli.ts","src/decisions/client.ts","src/decisions/flow.ts","src/decisions/gate.ts","src/decisions/health.ts","src/decisions/ledger.ts","src/decisions/local-rubric.ts","src/decisions/provenance.ts","src/decisions/questions.ts","src/decisions/types.ts","src/decisions/usage.ts"]} -->
# src/decisions

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the Jev Decisions integration: typed requests to OpenRouter, gated runtime calls, operator tooling, health and usage persistence, and local fallback classification.

## Interface

- `src/decisions/types.ts`: exports `DecisionPoint`, `DECISION_POINTS`, `DecisionsConfig`, `DEFAULT_DECISIONS_CONFIG`, wire request/response/answer types, `DecisionsError` and `DECISIONS_ERROR_KINDS`, `DecisionRecord`, `isJevModelId`, `formatP`, and token/retry/error-size constants.
- `src/decisions/questions.ts`: exports `QUESTION_KEYS`, `QUESTIONS`, state types, and builders `buildPlanState`, `buildShipState`, `buildKnowledgeState`, `buildBlockingState`, `buildTeachableState`, `buildSkillworthyState`, plus `lastAssistantTurn`, `extractAcceptanceCriteria`, `extractDigestDocument`, `formatDefaultOption`, and `LOCKFILE_PATTERNS`.
- `src/decisions/client.ts`: exports `decide`, `validateRequest`, `parseDecisionsResponse`, `resolveDecisionsUrl`, `redact`, `estimateTokens`, `isPlainObject`, `MAX_RESPONSE_BYTES`, `DECISIONS_URL_IGNORED`, and attempt/option/outcome types. `src/decisions/gate.ts` and `src/decisions/flow.ts` call `decide` from the shown code.
- `src/decisions/gate.ts`: exports `createDecisions`, `buildDecisionsRequest`, `resolveOpenRouterKey`, `decisionsKilled`, `recordHealth`, `usageListener`, and `formatDebugLine`. `createDecisions` returns `config`, `active(point)`, and `run(point, state, opts)`.
- `src/decisions/cli.ts`: exports `runDecisionsCommand` for `check`, `probe`, and `usage`, and `decisionsLiveCheck`, which returns only `ok`, optional `kind`, `latencyMs`, and `attempts`.
- `src/decisions/health.ts`: exports `openJevHealth`, `openMemoryJevHealth`, `describeJevHealth`, `breakerStatusLine`, `takeJevWarning`, `unavailableMessage`, health types, and cool-down constants.
- `src/decisions/flow.ts`: exports `evaluateFlowOutput`, `flowEvalActive`, `flowHash`, `isGsdFlowCommand`, `lookupFlowScore`, `appendFlowScore`, `FLOW_OUTPUT_MAX`, and `FLOW_LEDGER_MAX_BYTES`.
- `src/decisions/usage.ts`, `src/decisions/ledger.ts`, `src/decisions/provenance.ts`, and `src/decisions/local-rubric.ts`: export usage append/summary, defaulted-ledger operations, provenance attachment/checks, and `chooseSaferDefault` respectively.

## Contracts

- `src/decisions/client.ts` rejects non-Jev model ids and estimated requests above `MAX_ESTIMATED_TOKENS` before network I/O; `decide` returns classified `DecideOutcome` values and only propagates caller aborts as `AbortError`.
- Responses are size-limited, JSON-parsed, and strictly checked: answers must match asked questions and types, probabilities/confidence/scores must be in range, and usage counts must be finite and non-negative.
- Transient HTTP statuses may receive one retry only when at least `RETRY_MIN_REMAINING_MS` remains; redirects are refused with `redirect: "error"`.
- `resolveDecisionsUrl` accepts only `[link removed]` or loopback URLs without userinfo; rejected overrides fall back to the default URL with `ignored: true`.
- `ULTRATHINK_DECISIONS=0` makes `src/decisions/gate.ts` inactive and makes CLI `check`/`probe` refuse before requests. Missing keys produce `inactive` from `run` and `evaluateFlowOutput`.
- `src/decisions/health.ts` opens only for `credits` or `auth`; only a claimed probe or forced call can close/reschedule an open breaker, stale pre-recovery failures are ignored, and corrupt/missing state parses as closed.
- Builders in `src/decisions/questions.ts` truncate plan, ship, knowledge, blocking, and lesson fields to fixed maxima and strip lockfile sections from ship patches.
- `src/decisions/usage.ts` sanitizes records to declared fields and swallows write/read failures; `src/decisions/ledger.ts` append operations are pure and `parseLedger` returns `[]` for invalid input.

## Connections

Internal flow is `src/decisions/gate.ts` and `src/decisions/cli.ts` → `src/decisions/questions.ts`/`src/decisions/types.ts` → `src/decisions/client.ts`, with `src/decisions/health.ts` gating calls and `src/decisions/usage.ts` recording attempts. `src/decisions/flow.ts` bypasses the six-point gate but uses the same client, key, health, and usage functions. External dependencies shown are `src/config.ts`, `src/claude/state.ts`, `src/claude/atomic.ts`, `src/mcp/store.ts`, `src/mcp/providers.ts`, `src/net/body.ts`, `src/redact.ts`, and `src/resilience/sleep.ts`, plus Node `fs`, `path`, and `crypto`.

## Review notes

- Check threshold changes in `src/decisions/types.ts` against the action mappings in `src/decisions/cli.ts` and callers’ `action` callbacks in `src/decisions/gate.ts`.
- Check any change to question text, question keys, state builders, or truncation limits for wire compatibility and token-size effects.
- Check client changes for Jev-only model enforcement, URL allowlisting, redaction, retry budget accounting, abort propagation, and strict response parsing.
- Check health changes for claimed/forced authority, stale-call handling, cool-down doubling/capping, and file-versus-memory backing behavior.
- Check CLI parsing for exit codes `0`/`1`/`2`, case limits, label agreement rules, and that `usage` remains local-only.
- Check flow changes for inactive/empty/oversized handling, the single repair retry, confidence validation, ledger rotation, and newest-first hash lookup.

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
