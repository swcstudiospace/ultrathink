<!-- openwiki:v1 {"module":"services/ultrathink/routes","sourcesHash":"952f93b4a9e1aae266442b874dad1671c1dc09258587468bd8a1b6bdd3392d52","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["services/ultrathink/routes/input.ts","services/ultrathink/routes/router.ts","services/ultrathink/routes/test-harness.ts"]} -->
# services/ultrathink/routes

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the HTTP routing, input sanitisation, and route-selection layer for the ultrathink service.

## Interface

- `services/ultrathink/routes/input.ts` exports `ROUTES` (`planning`, `research`, `build-plan`), `Route`, `SanitizeResult`, `sanitizeInput`, `selectRoute`, and `parseRouteFlag`. Only `services/ultrathink/routes/router.ts` is shown calling `sanitizeInput`, `selectRoute`, and `parseRouteFlag`, in `startRun`.
- `services/ultrathink/routes/router.ts` exports `RouterDeps`, `App`, `SECURITY_HEADERS`, `clientLogFields`, `createApp(deps)`, and `createHandler(deps)`. `createHandler` returns `createApp(deps).handle` without calling `start` or `shutdown`. `App` exposes `handle(req, peerIp, peer?)`, `start`, `beginDrain`, `shutdown`, `observeRuntime`, `runSweepNow`, `planner`, `metrics`, and `logger`.
- `services/ultrathink/routes/test-harness.ts` exports fixtures (`ORIGIN`, `RESOURCE`, `PEER`, `CONNECTOR_KEY`, `OWNER_PASSWORD`, `OWNER_HASH`, `SESSION_SECRET`), `tempDir`, `harness`, `mcpRequest`, `rpc`, `postRaw`, `releaseHarness`, and `closeHarnesses` for route tests.

## Contracts

- `sanitizeInput` in `services/ultrathink/routes/input.ts` rejects non-strings as `not_string`, strips C0 controls except TAB and LF plus DEL and C1 controls, trims, then returns `empty` for zero length and `too_long` when the stripped, trimmed length exceeds `maxChars`.
- `selectRoute` tests planning terms before research terms before build-plan terms, so a text matching several groups gets the earliest group; unmatched text returns `planning`. `parseRouteFlag` maps `undefined` and `"auto"` to `route: undefined`, an exact `ROUTES` string to that route, and everything else to `invalid_value`; its declared `unknown_flag` code is never returned by that function.
- In `services/ultrathink/routes/router.ts`, `matchPath` recognises `/healthz`, `/readyz`, `/metrics`, `/login`, `/ultrathink/logout`, `/ultrathink`, `/ultrathink/runs/:id`, `/mcp`, and the OAuth paths; anything else is `404 not_found`. `METHODS` gates each endpoint, returning `405 method_not_allowed` with `Allow`; `HEAD` is dispatched as `GET` and the body is discarded.
- `handle` applies, in order: optional TLS identity authorisation (`403 forbidden_identity` when `config.tls` is set), penalty blocking (`429 rate_limited`), then outer inflight admission (`503 overloaded`). `healthz`, `readyz`, and `metrics` skip the penalty and inflight gates. `metricsRoute` returns `404` unless `peerIp` is loopback and no `x-forwarded-for`, `x-real-ip`, or `forwarded` header is present.
- `readJson` refuses a declared `content-length` over `maxBytes` with `413 body_too_large` before reading, returns `413` for an incomplete read, and `400 invalid_json` for invalid UTF-8 or unparseable JSON. `POST /ultrathink` requires `origin === config.publicOrigin` (`403`), a session (`401`), and a JSON content type (`415`); empty input answers `200` with `USAGE`, overlong input `413 input_too_long`, and other bad input `400 invalid_input`. A `flags` object with any key other than `route` is `400 unknown_flag`. When `deps.hasWorker?.()` is not `true`, it answers `501 run_api_unavailable` instead of creating a run; otherwise it stores the run and answers `202` with `runId`, `route`, `routeReason`, `status`, and `statusUrl`.
- `/mcp` requires an allowed origin, then a matching `x-connector-key` (SHA-256 digests compared with `timingSafeEqual` in `keyMatches`) or a valid bearer token, else `401 unauthenticated` with a `WWW-Authenticate` challenge. Only `tools/call` and `batch` RPCs take a fair-share pool slot via `admitted`; other methods call the handler directly.

## Connections

- `services/ultrathink/routes/router.ts` depends on `../auth/auth.ts`, `../auth/penalty.ts`, `../config/config.ts`, `../cost/ledger.ts`, `../engine/breaker.ts`, `../engine/headless.ts`, `../engine/retention.ts`, `../mcp/connector-host.ts`, `../mcp/mcp.ts`, `../mcp/tool-host.ts`, `../mcp/transport.ts`, `../oauth/oauth.ts`, `../security/identity.ts`, `../security/index.ts`, `../store/store.ts`, `../store/checkpoint.ts`, the `../obs/*` modules, `../../../src/claude/complete.ts`, `../../../src/shared.ts`, and `../../../package.json`. `createApp` constructs the audit streams, OAuth handler, lazy ledger, circuit breaker, fair-share pool, penalty ladder, planner, and tool host from these.
- `services/ultrathink/routes/test-harness.ts` depends on `../auth/auth.ts`, `../config/config.ts`, `../obs/log.ts`, `../store/store.ts`, and `../test.helpers.ts`; `harness` opens a real store via `openStore` in a fresh temp directory and captures parsed log lines.

## Review notes

- Check any change to the term regexes or their test order in `selectRoute`, since priority, not specificity, decides multi-match texts. Check `parseRouteFlag` callers separately from the flag-key check in `startRun`, because `unknown_flag` originates in the latter.
- In `admitted` and `handle`, check that `releaseOuter` runs before the fair-share slot release and that `ctx.outer.release` is cleared before invocation; `releaseOuter` is the only outer-slot release point shown. Check that queued waits re-enter the inflight limit and answer `503 overloaded` when no outer slot is free.
- Check `start` idempotence via `lifecycleStarted`, `beginDrain` calling both `drain.begin()` and `planner.beginDrain?.()`, and `shutdown` ordering: probe, sweeper, checkpoint and watch stopped, history saved, audit log closed, streams flushed with `AUDIT_FLUSH_MS`, then planner and span exporter shutdown.
- Check that `setSecurityLogger` is called once per `createApp`, that `SECURITY_HEADERS` is applied to JSON and metrics responses, and that log fields in `handle` and `mcpRoute` keep truncating `rpcMethod`, `tool`, and `mcpVersion` to `LOG_VALUE_MAX`.

<!-- openwiki:generated -->

## Used by

- `policy/collect.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/server.ts`

## Files

- `services/ultrathink/routes/input.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/routes/test-harness.ts`
