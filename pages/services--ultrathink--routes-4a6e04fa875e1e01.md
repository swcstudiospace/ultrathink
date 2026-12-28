<!-- openwiki:v1 {"module":"services/ultrathink/routes","sourcesHash":"6920f336ba9bfd40ce6c01397f3a170c7715512445194a0ea3d3ec7231b6d55a","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["services/ultrathink/routes/input.ts","services/ultrathink/routes/router.ts","services/ultrathink/routes/test-harness.ts"]} -->
# services/ultrathink/routes

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the HTTP routing, request admission, and text-to-route selection for the ultrathink service.

## Interface

`services/ultrathink/routes/input.ts` exports `ROUTES` (`planning`, `research`, `build-plan`), `Route`, `SanitizeResult`, `sanitizeInput(raw, maxChars)`, `selectRoute(text)`, and `parseRouteFlag(raw)`. `services/ultrathink/routes/router.ts` calls all three functions when handling `POST /ultrathink`.

`services/ultrathink/routes/router.ts` exports `RouterDeps`, `App`, `SECURITY_HEADERS`, `clientLogFields(clientId)`, `createApp(deps)`, and `createHandler(deps)`. `createHandler` returns `createApp(deps).handle` without exposing the rest of `App`. `App` exposes `handle(req, peerIp, peer?)`, `start()`, `beginDrain()`, `shutdown()`, `observeRuntime(sample)`, `runSweepNow()`, plus `planner`, `metrics`, and `logger`. `services/ultrathink/routes/test-harness.ts` calls `createApp` in `harness()`.

`services/ultrathink/routes/test-harness.ts` exports test constants `ORIGIN`, `RESOURCE`, `PEER`, `CONNECTOR_KEY`, `OWNER_PASSWORD`, `OWNER_HASH`, `SESSION_SECRET`, types `LogLine`, `Harness`, `HarnessOptions`, and helpers `tempDir()`, `harness()`, `mcpRequest()`, `rpc()`, `postRaw()`, `releaseHarness()`, and `closeHarnesses()`.

## Contracts

`sanitizeInput` in `services/ultrathink/routes/input.ts` returns `not_string` for non-strings, strips C0 controls except TAB and LF, DEL, and C1 controls, trims, then returns `empty` for zero length or `too_long` when length exceeds `maxChars`. `selectRoute` tests planning terms before research terms before build-plan terms, and defaults to `planning`. `parseRouteFlag` maps `undefined` and `"auto"` to an undefined route, accepts only members of `ROUTES`, and otherwise returns `invalid_value`; its declared failure type also includes `unknown_flag`, which that function does not return in the shown code.

`createApp` in `services/ultrathink/routes/router.ts` matches exact paths for `healthz`, `readyz`, `metrics`, login, logout, `ultrathink`, `mcp`, OAuth metadata/authorize/token/register/revoke, and `/ultrathink/runs/<​id>`. Unknown paths return 404, disallowed methods return 405 with `Allow`, and HEAD is dispatched as GET with the body removed. `healthz`, `readyz`, and `metrics` bypass penalty and inflight gating; `metrics` additionally requires a loopback peer and no forwarded-for headers, else 404. Other requests are subject to identity authorization when TLS is configured, penalty blocking, and the inflight limit. `POST /ultrathink` requires the configured origin, a session, JSON content type, and a bounded JSON body; empty input returns the usage object with 200, overlong input returns 413, unknown flag keys return `unknown_flag`, and without a worker it returns 501 after route selection. Errors produce `{error: code}` JSON with `SECURITY_HEADERS`; uncaught request errors return 500 with a correlation ID.

## Connections

`services/ultrathink/routes/router.ts` depends on Node builtins, `package.json`, and internal modules for auth and penalties, config, the cost ledger, the headless planner and circuit breaker, MCP transport and tool hosting, OAuth, security validation and headers, the store, and observability including audit, metrics, tracing, quota, fair-share, forecasting, SLO, and runtime probing. It also imports from `src/claude/complete.ts` and `src/shared.ts`. `services/ultrathink/routes/test-harness.ts` depends on the real store, auth, logger, and `makeTempDir` from `../test.helpers.ts`, and uses `Bun.password.hash` at module load.

## Review notes

Check changes to term-regex order in `selectRoute`, since planning shadows research and build-plan terms. Check `sanitizeInput` length measurement after stripping and trimming. Check that new endpoints are added consistently to path matching, `METHODS`, routing, and gating. Check outer-slot and fair-share release order in `admitted` and `handle`. Check auth failure paths still count abuse and never log credentials. In `services/ultrathink/routes/test-harness.ts`, check that new harnesses are released through `releaseHarness` or `closeHarnesses` so stores and temp directories are closed and removed.

<!-- openwiki:generated -->

## Used by

- `policy/collect.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/server.ts`

## Files

- `services/ultrathink/routes/input.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/routes/test-harness.ts`
