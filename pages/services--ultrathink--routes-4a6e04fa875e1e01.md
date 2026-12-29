<!-- openwiki:v1 {"module":"services/ultrathink/routes","sourcesHash":"774a8cec5f8a3b2e65f4f181e1ffc2ed91458e55378caa09faf01a48f1d4934d","sourceSha":"576221551a42296649ed18c35072f6e06c8b0818","sources":["services/ultrathink/routes/input.ts","services/ultrathink/routes/router.ts","services/ultrathink/routes/test-harness.ts"]} -->
# services/ultrathink/routes

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the HTTP routing layer for the ultrathink service, mapping requests to health, metrics, login, run, MCP, and OAuth endpoints while sanitizing and classifying run input.

## Interface

- `services/ultrathink/routes/input.ts` exports `ROUTES` (`"planning"`, `"research"`, `"build-plan"`), `Route`, `SanitizeResult`, `sanitizeInput(raw, maxChars)`, `selectRoute(text)`, and `parseRouteFlag(raw)`. `services/ultrathink/routes/router.ts` calls all three functions inside its run-creation path.
- `services/ultrathink/routes/router.ts` exports `RouterDeps`, `App` (`handle`, `start`, `beginDrain`, `shutdown`, `observeRuntime`, `runSweepNow`, `planner`, `metrics`, `logger`), `SECURITY_HEADERS`, `clientLogFields(clientId)`, `createApp(deps)`, and `createHandler(deps)`, where `createHandler` returns `createApp(deps).handle`. No caller of `createHandler` is shown in the given sources.
- `services/ultrathink/routes/test-harness.ts` exports `ORIGIN`, `RESOURCE`, `PEER`, `CONNECTOR_KEY`, `OWNER_PASSWORD`, `OWNER_HASH`, `SESSION_SECRET`, `LogLine`, `Harness`, `HarnessOptions`, `tempDir()`, `harness()`, `mcpRequest()`, `rpc()`, `postRaw()`, `releaseHarness()`, and `closeHarnesses()`. `harness()` calls `createApp` with a real store, auth, and logger.

## Contracts

- `sanitizeInput` in `services/ultrathink/routes/input.ts` returns `not_string` for non-strings, strips C0 controls except TAB and LF plus DEL and C1 controls, trims, then returns `empty` if nothing remains or `too_long` if length exceeds `maxChars`.
- `selectRoute` tests planning terms first, then research terms, then build-plan terms, using case-insensitive word-boundary patterns; unmatched text returns `planning`. `parseRouteFlag` maps `undefined` and `"auto"` to `ok` with `route: undefined`, exact `ROUTES` members to that route, and everything else to `invalid_value`; its declared `unknown_flag` code is never returned by that function.
- In `services/ultrathink/routes/router.ts`, unknown paths return `404 not_found`, disallowed methods return `405` with an `Allow` header, and `HEAD` is dispatched as `GET` with the body removed. `healthz`, `readyz`, and `metrics` bypass the outer inflight slot and penalty block.
- `readJson` rejects a declared or actual body over `maxBytes` with `413 body_too_large`, and invalid UTF-8 or JSON with `400 invalid_json`. Login, logout, and run creation require `Origin` equal to `config.publicOrigin` (`403 forbidden` otherwise); run creation also requires a session (`401 unauthenticated`), rejects non-JSON with `415`, returns `200` with usage for empty input, `413 input_too_long` for oversized input, and `400` for unknown flag keys, `unknown_flag`, `invalid_value`, or malformed envelopes.
- Run creation returns `501 run_api_unavailable` unless `deps.hasWorker?.()` is exactly `true`, before calling `store.createRun`; store failures on run create/read return `503 persistence_unavailable` with a correlation ID. `readyz` returns `503` listing failed checks among store ping, state-dir writability, OAuth file readability, planner backend, integrity, and draining state. `/metrics` returns `404` unless the peer is loopback and no forwarded-for headers are present.
- MCP requests require an allowed origin, then a matching connector key (compared via SHA-256 digests with `timingSafeEqual`) or a valid bearer, else `401` with a `WWW-Authenticate` challenge. Only `tools/call` and `batch` RPCs take a fair-share pool slot; other MCP calls run unpooled. `start()` is guarded by a `lifecycleStarted` flag; `shutdown` stops probe, sweeper, checkpoint, watch, prune, and history timers, flushes audit streams with a 2000 ms bound, then shuts down the planner.

## Connections

- `services/ultrathink/routes/router.ts` depends on Node built-ins (`node:async_hooks`, `node:crypto`, `node:fs`, `node:os`, `node:path`), `package.json`, and sibling modules under `../auth/`, `../config/`, `../cost/`, `../engine/`, `../mcp/`, `../obs/`, `../oauth/`, `../security/`, `../store/`, plus `../../../src/claude/complete.ts`, `../../../src/substrate/tool-receipts.ts`, and `../../../src/shared.ts`.
- `services/ultrathink/routes/test-harness.ts` depends on `../auth/auth.ts`, `../config/config.ts`, `../obs/log.ts`, `../store/store.ts`, `../test.helpers.ts`, and `./router.ts`, and uses `Bun.password.hash` at module load.

## Review notes

- Check precedence in `selectRoute` and the flag override: a flag route bypasses term matching, and planning terms win over research and build-plan terms in the same text.
- Check any change to `METHODS`, `matchPath`, or `UNGATED` together, since gating, method handling, and identity grouping (`routeGroupOf`) derive from the same endpoint set.
- In `admitted` and `handle`, verify outer-slot release ordering relative to pool-slot release, and that queued requests re-enter the inflight limit before running.
- Verify auth-failure paths still increment metrics, count abuse via the penalty ladder, and never log tokens, cookies, or passwords; check `clientLogFields` truncation against digest coverage.
- Confirm `hasWorker`, ledger laziness, and audit-log absence when `config.auditLog` is off do not change startup or `readyz` behaviour.

<!-- openwiki:generated -->

## Used by

- `policy/collect.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/server.ts`

## Files

- `services/ultrathink/routes/input.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/routes/test-harness.ts`
