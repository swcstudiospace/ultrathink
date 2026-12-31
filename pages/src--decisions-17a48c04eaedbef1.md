<!-- openwiki:v1 {"module":"src/decisions","sourcesHash":"cf6aa5ab48e278f1394cba9a513ecce65a06da7d568c60b23593f4e127eb8c0f","sourceSha":"01ee1eb464e985fc91c8dd2fc02a03143f0d0b65","sources":["src/decisions/card-service.ts","src/decisions/cli.ts","src/decisions/client.ts","src/decisions/flow.ts","src/decisions/gate.ts","src/decisions/health.ts","src/decisions/ledger.ts","src/decisions/local-rubric.ts","src/decisions/precedent.ts","src/decisions/provenance.ts","src/decisions/question-routing.ts","src/decisions/questions.ts","src/decisions/types.ts","src/decisions/usage.ts"]} -->
# src/decisions

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the Jev/OpenRouter decision rail: typed decision points, remote scoring, fallback handling, and audit records for decisions taken with or without the remote service.

## Interface

- `src/decisions/types.ts` exports `DecisionPoint`, `DECISION_POINTS`, `DecisionsConfig`, `DEFAULT_DECISIONS_CONFIG`, `DEFAULT_DECISIONS_URL`, `DEFAULT_DECISIONS_MODEL`, `isJevModelId`, `DecisionsError`, `DECISIONS_ERROR_KINDS`, `formatP`, and wire types (`DecisionsRequest`, `DecisionsResponse`, `DecisionQuestion`, `DecisionAnswer`, `DecisionRecord`).
- `src/decisions/questions.ts` exports `QUESTION_KEYS`, `QUESTIONS`, state types, and builders `buildPlanState`, `buildShipState`, `buildKnowledgeState`, `buildBlockingState`, `buildTeachableState`, `buildSkillworthyState`, plus `lastAssistantTurn`, `extractAcceptanceCriteria`, `extractDigestDocument`, and `formatDefaultOption`. `src/decisions/gate.ts:buildDecisionsRequest` consumes `QUESTION_KEYS` and `QUESTIONS`.
- `src/decisions/client.ts` exports `decide`, `validateRequest`, `parseDecisionsResponse`, `estimateTokens`, `isPlainObject`, `resolveDecisionsUrl`, `redact`, `MAX_RESPONSE_BYTES`, `DECISIONS_URL_IGNORED`, and attempt/option types. It is called by `src/decisions/gate.ts`, `src/decisions/flow.ts`, and `src/decisions/cli.ts`.
- `src/decisions/gate.ts` exports `createDecisions`, `buildDecisionsRequest`, `resolveOpenRouterKey`, `decisionsKilled`, `recordHealth`, `usageListener`, and `formatDebugLine`; `createDecisions` returns `active(point)` and `run(point, state, opts)`.
- `src/decisions/health.ts` exports `openJevHealth`, `openMemoryJevHealth`, `describeJevHealth`, `breakerStatusLine`, `takeJevWarning`, `unavailableMessage`, and cooldown constants.
- `src/decisions/flow.ts` exports `evaluateFlowOutput`, `flowEvalActive`, `flowHash`, `isGsdFlowCommand`, `lookupFlowScore`, `appendFlowScore`, `FLOW_OUTPUT_MAX`, and `FLOW_LEDGER_MAX_BYTES`.
- `src/decisions/cli.ts` exports `runDecisionsCommand` and `decisionsLiveCheck`, handling `check`, `probe`, and `usage` subcommands.
- `src/decisions/card-service.ts` exports `rulingToPrecedent` and `groupCards`; `src/decisions/precedent.ts` exports `consultPrecedent` and `PRECEDENT_SIMILARITY_BAR`; `src/decisions/question-routing.ts` exports `blastRadius` and `routeQuestion`; `src/decisions/ledger.ts` exports ledger append/re-ask/serialisation functions; `src/decisions/local-rubric.ts` exports `chooseSaferDefault` and `LOCAL_RUBRIC_MOVES`; `src/decisions/provenance.ts` exports `attachProvenance` and `isDecisionProvenance`; `src/decisions/usage.ts` exports `appendUsage` and `summarizeUsage`.

## Contracts

- `src/decisions/client.ts:validateRequest` returns a `DecisionsError` for an empty model, malformed state/questions, a non-Jev model id, or an estimated size above the limit in `src/decisions/types.ts`. `decide` performs these checks before calling `fetch`.
- `resolveDecisionsUrl` accepts only `[link removed]` or loopback URLs without userinfo, normalises to origin plus pathname, and otherwise returns the default URL with `ignored: true`.
- `parseDecisionsResponse` requires exactly the asked answer keys, matching answer types, probabilities/confidence in `[0, 1]`, finite non-negative usage counts, and a body no larger than `MAX_RESPONSE_BYTES`. `postDecision` uses one total deadline, `redirect: "error"`, and at most one retry for transient statuses when at least `RETRY_MIN_REMAINING_MS` remains.
- `createDecisions.active` requires the kill switch to be off, the point to be in `config.points`, and a resolved key. `run` returns `inactive` without a request when no key is available; breaker refusal and remote failure produce an `error` outcome whose record action is `fail-open`; only a caller abort is rethrown.
- `src/decisions/health.ts` opens the breaker only for `credits` and `auth` failures. Only a claimed probe or forced call can close or reschedule an open breaker; failures from calls started before `recoveredAt` are ignored. Invalid persisted state parses as closed.
- `consultPrecedent` filters by exact `questionKey` and strict `scope` equality; exact normalised-text matches beat similar matches, and similar matches require Jaccard similarity at or above `0.6`.
- `routeQuestion` forces `high` blast radius when `irreversible` or `changesStandingRule` is true, regardless of the negative weight for `easilyCorrected`.
- `groupCards` places unknown `source` values in `rejected` rather than discarding them. `chooseSaferDefault` returns only `defer-to-htil` or `safer-default`, selected by its consequential-term regular expression.
- `appendUsage` writes only the allow-listed fields in `sanitize`; `parseLedger` drops entries lacking `id`, `nodeId`, `impactClass`, or `at`, and returns `[]` for non-string or non-array input.

## Connections

The module depends on `node:crypto`, `node:fs`, and `node:path`; on `../config.ts`, `../claude/state.ts`, `../claude/atomic.ts`, `../mcp/store.ts`, and `../mcp/providers.ts`; and on `../net/body.ts`, `../redact.ts`, and `../resilience/sleep.ts`. Internally, `gate.ts`, `flow.ts`, and `cli.ts` share `client.ts`, `health.ts`, and `usage.ts`; `card-service.ts` produces the `Ruling` shape defined in `precedent.ts`.

## Review notes

Check threshold changes against both `DEFAULT_DECISIONS_CONFIG` in `src/decisions/types.ts` and `probeAction` in `src/decisions/cli.ts`, and question changes against `QUESTION_KEYS`, `QUESTIONS`, and the state builders in `src/decisions/questions.ts`. Check any new error kind against `DECISIONS_ERROR_KINDS`, `statusKind`, and breaker handling, since only `credits` and `auth` open the breaker. Verify redaction at every new error or log site, the `stateDir === undefined` path (in-memory breaker, no usage rows), and truncation limits in the state builders, including lockfile-section removal in `buildShipState`.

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

- `src/decisions/card-service.ts`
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
