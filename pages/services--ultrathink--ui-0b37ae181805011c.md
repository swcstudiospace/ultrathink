<!-- openwiki:v1 {"module":"services/ultrathink/ui","sourcesHash":"46b9f58c1ee10bc3cf173956d10bffb10d8b15d0187a58d4e59b0b1d1c36c13a","sourceSha":"3ddf5085b2915fb047011666b10783f2e987fd13","sources":["services/ultrathink/ui/fixtures.ts","services/ultrathink/ui/graph-app.ts","services/ultrathink/ui/harness/serve.ts"]} -->
# services/ultrathink/ui

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the self-contained MCP App that renders an ultrathink plan graph, plus test fixtures and a loopback development harness for exercising that view.

## Interface

- `services/ultrathink/ui/graph-app.ts` exports `GRAPH_APP_URI` (`[link removed]`), `GRAPH_APP_MIME`, `graphAppResourceMeta()` (returns empty `csp` object and `prefersBorder: false`), and `graphAppHtml()`, which caches and returns one HTML document built from inline `CSS`, `BODY`, and `SCRIPT` strings. Within the given sources, only `services/ultrathink/ui/harness/serve.ts` calls `graphAppHtml()`.
- The embedded script initiates `ui/initialize`, sends `tools/call` for `ultrathink_result`, may send `ui/message`, and posts `ui/notifications/initialized` and `ui/notifications/size-changed`. It answers host requests `ui/resource-teardown` and `ping`.
- `services/ultrathink/ui/fixtures.ts` exports the `Fixture` interface, `FIXTURES`, and `FIXTURE_NAMES`. A fixture carries `args`, an `initial` tool result, and ordered `polls`.
- `services/ultrathink/ui/harness/serve.ts` exports `APP_CSP`, `harnessFetch(req)`, `HarnessServer`, and `startHarness(port)`. As a main module it parses `--port` and starts the server.

## Contracts

- `services/ultrathink/ui/fixtures.ts` builds 14 named fixtures; only `oversize` has `conforming: false`. Helpers `node()`, `view()`, `planned()`, `statusOnly()`, `running()`, and `runningView()` construct `GraphView` waves and counts from node specs.
- In `services/ultrathink/ui/graph-app.ts`, `normalizeGraph` caps accepted nodes at 48, drops entries without a usable or duplicate id, maps unknown `kind` values to `other`, caps steps at 50 per node, caps several text fields by length, filters dependencies to known non-self ids, derives a wave from a valid supplied wave or from dependency depth, and returns `null` for missing or empty node lists.
- `normalizeQuestions` keeps at most 20 questions and preserves `blocking` only when it is exactly `true`.
- `ingest` accepts only statuses in `STATUSES`; otherwise it maps `isError` results to `failed` and others to `planned`. Ingest exceptions route to `fatal`, which stops polling, clears graph and questions, and sets status `failed`.
- Polling uses `pollDelay()` clamped to 1–10 seconds, stops after 20 consecutive failures via `giveUp`, and `fetchFinal` requests the plan at most once per session when status is `planned` without a graph.
- The script rejects messages whose `source` is not `window.parent` or whose `jsonrpc` is not `2.0`, returns error `-32601` for unknown host requests, and after `teardown` clears timers and pending requests.
- `services/ultrathink/ui/harness/serve.ts` rejects non-GET/HEAD methods with 405, serves `/`, `/index.html`, `/app.html`, and `/fixtures.json`, returns 404 for other paths, and exits with code 2 for an invalid `--port`.

## Connections

- `services/ultrathink/ui/fixtures.ts` imports types `NodeKind` from `src/think/types.ts`, `GraphView` and `GraphViewNode` from `services/ultrathink/engine/graph-view.ts`, and `ResultView` and `StartView` from `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/ui/graph-app.ts` has no imports in the given source; its document communicates with the host only through `window.parent.postMessage`.
- `services/ultrathink/ui/harness/serve.ts` imports `FIXTURES`, `FIXTURE_NAMES`, and `graphAppHtml()`, uses `Bun.serve` and `Bun.file`, and reads the sibling `host.html` file per request for `/` and `/index.html`.

## Review notes

- Check the duplicated CSP lists in `services/ultrathink/ui/graph-app.ts` and `services/ultrathink/ui/harness/serve.ts` remain identical, since one becomes the document meta tag and the other the `/app.html` response header.
- When changing limits, compare three places: fixture construction in `services/ultrathink/ui/fixtures.ts`, the `conforming` flags, and runtime caps such as `MAX_NODES` and field truncations in `normalizeGraph`.
- Treat any edit inside `SCRIPT` in `services/ultrathink/ui/graph-app.ts` as embedded-string editing: it is a `String.raw` template, and `graphAppHtml()` memoizes the built document in module-level `cached`.
- For protocol changes, recheck request timeout handling, `pollGen` invalidation in `stopPolling`, the single retry of `ui/message` on error `-32602` in `sendDefaults`, and rendering paths for `running`, `planned` without graph, and non-planned terminal statuses.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/mcp/connector-host.ts`
- `services/ultrathink/mcp/tools-connector.ts`

## Files

- `services/ultrathink/ui/fixtures.ts`
- `services/ultrathink/ui/graph-app.ts`
- `services/ultrathink/ui/harness/serve.ts`
