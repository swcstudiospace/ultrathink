<!-- openwiki:v1 {"module":"services/ultrathink/routes","sourcesHash":"b8bfc7346d5aa47f73dc0b47d5f7873bdea31f74c95d772a0b3a4485295ae44e","sourceSha":"ffc033a0b263dde8463c3c3e4c04c56f5cd8e699","sources":["services/ultrathink/routes/input.ts","services/ultrathink/routes/router.ts","services/ultrathink/routes/test-harness.ts"]} -->
# services/ultrathink/routes

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the HTTP routing layer for the ultrathink service, including request dispatch, input handling, and route classification.

## Interface

`services/ultrathink/routes/input.ts` exports `ROUTES` (`planning`, `research`, `build-plan`), `Route`, `SanitizeResult`, `sanitizeInput(raw, maxChars)`, `selectRoute(text)`, and `parseRouteFlag(raw)`. `services/ultrathink/routes/router.ts` imports all of them: `sanitizeInput` and `parseRouteFlag` are called in `startRun`, `selectRoute` when no flag is given, and `ROUTES` in the `USAGE` object.

`services/ultrathink/routes/router.ts` exports `RouterDeps`, `App`, `SECURITY_HEADERS`, `clientLogFields(clientId)`, `createApp(deps)`, and `createHandler(deps)`. `createHandler` returns `createApp(deps).handle`. `App` exposes `handle(req, peerIp, peer?)`, `start()`, `beginDrain()`, `shutdown()`, `observeRuntime(sample)`, `runSweepNow()`, plus `planner`, `metrics`, and `logger`. Internally `handle` dispatches via `matchPath` to endpoints `healthz`, `readyz`, `metrics`, `login`, `logout`, `ultrathink`, `run`, `mcp`, and five OAuth endpoints.

`services/ultrathink/routes/test-harness.ts` exports fixtures `ORIGIN`, `RESOURCE`, `PEER`, `CONNECTOR_KEY`, `OWNER_PASSWORD`, `OWNER_HASH`, `SESSION_SECRET`, types `Harness`/`HarnessOptions`, and helpers `tempDir()`, `harness()`, `mcpRequest()`, `rpc()`, `postRaw()`, `releaseHarness()`, and `closeHarnesses()` for route tests.

## Contracts

`sanitizeInput` in `services/ultrathink/routes/input.ts` returns `not_string` for non-strings, strips C0 controls except TAB/LF plus DEL and C1 controls, trims, then returns `empty` if nothing remains or `too_long` if length exceeds `maxChars`.

`selectRoute` checks planning terms first, then research, then build-plan, and defaults to `planning`. Earlier categories win on overlap. `parseRouteFlag` maps `undefined`/`"auto"` to `{ok:true, route:undefined}`, a member of `ROUTES` to that route, and anything else to `invalid_value`; its declared `unknown_flag` code is never returned in the code shown, and `startRun` produces `unknown_flag` itself for flag keys other than `route`.

In `services/ultrathink/routes/router.ts`, unknown paths return 404, wrong methods return 405 with `Allow`, and `HEAD` is answered by running the `GET` handler and dropping the body. `healthz`, `readyz`, and `metrics` bypass the inflight limit and penalty block. Other requests hitting the inflight limit return 503 `overloaded`, penalty-blocked IPs return 429, and TLS identity failures return 403 `forbidden_identity`. `metrics` returns 404 unless the peer is loopback and no forwarding headers are present. `readJson` returns 413 `body_too_large` or 400 `invalid_json`. `POST /ultrathink` returns 501 `run_api_unavailable` when `deps.hasWorker?.()` is not `true`, returns `USAGE` with 200 on empty input, 413 on `too_long`, and 202 with `runId`/`statusUrl` on success. `start()` and drain/shutdown paths guard repeated lifecycle transitions in code.

## Connections

`services/ultrathink/routes/router.ts` depends on Node builtins (`node:async_hooks`, `node:crypto`, `node:fs`, `node:os`, `node:path`), `package.json`, and sibling modules under `services/ultrathink/`: `auth/`, `config/`, `cost/ledger.ts`, `engine/` (breaker, headless, journal, plan, retention), `mcp/` (connector-host, mcp, tool-host, tools-connector, transport), `obs/` (anomaly, audit, context, fair-share, forecast, log, metrics, otel, quota, runtime, sinks, slo, trace, and others), `oauth/oauth.ts`, `security/`, and `store/` (store, checkpoint). It also imports from `src/claude/complete.ts` and `src/shared.ts`. `services/ultrathink/routes/test-harness.ts` wires `createApp` to a real store via `openStore`, `createAuth`, and `createLogger`.

## Review notes

Check precedence changes in `selectRoute` and regex changes in `services/ultrathink/routes/input.ts`, since term overlap silently changes routing. Check any new flag key against both the `unknown_flag` branch in `startRun` and the unused `unknown_flag` variant in `parseRouteFlag`. In `services/ultrathink/routes/router.ts`, verify outer-slot release ordering in `admitted`/`releaseOuter`, that new endpoints are added to `METHODS`, `matchPath`, `UNGATED`, and `routeGroupOf` consistently, and that ungated endpoints stay reachable under overload. Verify changes to the `hasWorker` gate, loopback checks in `metricsRoute`, and `readJson` size/UTF-8 handling against their status codes.

<!-- openwiki:generated -->

## Used by

- `policy/collect.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/server.ts`

## Files

- `services/ultrathink/routes/input.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/routes/test-harness.ts`
