<!-- openwiki:v1 {"module":"services/ultrathink/ui","sourcesHash":"86698917c112e5cbf57b3d0926a62a9def5fdb4057ac89ee41ac197e086aa50d","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["services/ultrathink/ui/fixtures.ts","services/ultrathink/ui/graph-app.ts","services/ultrathink/ui/harness/serve.ts"]} -->
# services/ultrathink/ui

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the MCP App view that draws a plan as waves of dependency cards, plus fixed tool-result fixtures and a loopback development harness for exercising that view.

## Interface

- `services/ultrathink/ui/graph-app.ts` exports `GRAPH_APP_URI` (`[link removed]`), `GRAPH_APP_MIME` (`text/html;profile=mcp-app`), `graphAppResourceMeta()` returning `{ csp: {}, prefersBorder: false }`, and `graphAppHtml()`, which builds the document once via the internal `buildDocument()` and returns the cached string thereafter.
- `services/ultrathink/ui/fixtures.ts` exports `Fixture`, `FIXTURES: Record<​string, Fixture>`, and `FIXTURE_NAMES`. A `Fixture` carries `name`, `description`, `conforming`, `args`, `initial` (a `ToolResult` with `content`, `structuredContent`, optional `isError`), and `polls`. The internal `build()` registers 13 named fixtures keyed by `name`.
- `services/ultrathink/ui/harness/serve.ts` exports `APP_CSP`, `harnessFetch(req)`, `startHarness(port = 4173)` returning `HarnessServer` (`port?`, `stop(...)`), and runs `startHarness(parsePort(...))` only when `import.meta.main`. Within the given source, `harnessFetch` is the caller of `graphAppHtml()` and serialises `FIXTURES` / `FIXTURE_NAMES` at `/fixtures.json`; no other in-source caller of the `graph-app.ts` exports is shown.
- The inline script in `graph-app.ts` speaks JSON-RPC 2.0 (`protocolVersion: "2026-01-26"`) to `window.parent`: it sends `ui/initialize`, `ui/notifications/initialized`, `ui/notifications/size-changed`, `tools/call` (tool `ultrathink_result`), and `ui/message`, and handles host requests `ui/resource-teardown` and `ping`.

## Contracts

- The script ignores messages whose `event.source !== window.parent`, that are not objects, or whose `jsonrpc !== "2.0"`; unknown host requests get error `-32601`, and pending requests reject on timeout (15s default, 30s or 60s where passed).
- `normalizeGraph` returns `null` for a missing/non-object graph, non-array `nodes`, or zero surviving nodes. It keeps at most 48 nodes, deduplicates by normalised id (ids cut to 80 chars via `oneLine(str(raw.id, 200), 80)`), maps unknown `kind` to `"other"`, caps steps at 50 per node, drops self/unknown/duplicate dependencies, and uses `raw.wave` only when finite and 1–1000, otherwise a dependency-level computed with a cycle guard. Strings are truncated by `str`/`cut`, which avoids splitting a trailing high surrogate.
- `normalizeQuestions` keeps at most 20 entries, string entries become non-blocking with no default, and object entries require non-empty `question` text. Statuses are restricted to `running|planned|failed|invalid|skipped`; any other `structuredContent.status` becomes `failed` when `result.isError === true`, else `planned`.
- While `running` (and not client mode, torn down, or given up), polling uses `pollDelay()` clamped to 1–10s derived from `pollAfterSec`, calls `ultrathink_result` with `waitSeconds: 25`, increments a failure counter on rejection, retried after 5s, and calls `giveUp()` at 20 failures. `fetchFinal()` issues at most one `ultrathink_result` call per session when status is `planned` with no graph. Poll results are discarded when the poll generation has changed or `S.torn` is set.
- Ingest errors are caught and routed to `fatal()`, which stops polling, sets status `failed`, clears graph and questions, and renders the message as text. A failed `ui/initialize` likewise renders `Could not connect to the host.`. DOM text is assigned through `textContent` in `el()` and elsewhere in the script; attribute writes use `setAttribute` on constructed elements.
- `harnessFetch` rejects non-`GET`/`HEAD` with 405, serves `/` and `/index.html` from `host.html` read per request, `/app.html` with a `content-security-policy` header, and `/fixtures.json`; all other paths return 404. Responses set `cache-control: no-store`. `parsePort` writes to stderr and exits with code 2 when `--port` is not an integer in 0–65535.

## Connections

- `services/ultrathink/ui/fixtures.ts` imports `NodeKind` from `src/think/types.ts`, `GraphView`/`GraphViewNode` from `services/ultrathink/engine/graph-view.ts`, and `ResultView`/`StartView` from `services/ultrathink/engine/headless.ts`.
- `services/ultrathink/ui/harness/serve.ts` imports the fixtures and `graphAppHtml`, and depends on `Bun.file`, `Bun.serve`, and `import.meta.url` for `host.html`. The given source for `graph-app.ts` shows no imports.
- The inline script depends on host-provided context (`theme`, `styles.variables`, `styles.css.fonts`, `safeAreaInsets`, `containerDimensions`), `hostCapabilities.serverTools`/`message` gating `S.canTools`/`S.canMessage`, and optionally `ResizeObserver`, `requestAnimationFrame`, and `document.fonts.ready`.

## Review notes

- Check that the CSP string duplicated in `graph-app.ts` (internal `APP_CSP`, also embedded as a meta tag) and exported from `harness/serve.ts` stays identical, and that the `SCRIPT` string still contains no backtick or `${` sequence that would terminate its enclosing template literal.
- When GraphView caps change in the engine, re-check both the `conforming` definition documented on `Fixture` (id 40, title 120, question 1000, step 600, 12 steps, conclusion 2000, goal 300) and the script's own normalisation caps, which are deliberately larger; the `oversize` fixture is the only `conforming: false` case and relies on that gap.
- Review any change to polling, `fetchFinal`, or `teardown` for the generation counter (`pollGen`), `S.finalFor` once-per-session guard, and timer cleanup, and any rendering change for continued use of `textContent` rather than HTML-string insertion, since fixture text fields include markup-like strings (`hostile`).
- Confirm layout thresholds stay consistent: `NARROW = 520` gates edge drawing and keyboard navigation in the script, while the CSS hides `.edges` below 520px and switches to a single column.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/mcp/connector-host.ts`
- `services/ultrathink/mcp/tools-connector.ts`

## Files

- `services/ultrathink/ui/fixtures.ts`
- `services/ultrathink/ui/graph-app.ts`
- `services/ultrathink/ui/harness/serve.ts`
