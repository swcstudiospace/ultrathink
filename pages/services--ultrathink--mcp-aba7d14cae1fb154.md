<!-- openwiki:v1 {"module":"services/ultrathink/mcp","sourcesHash":"0a7ba70869cc867d9aa2519283a924d62c9f888625809822933afbf471eeeb7b","sourceSha":"576221551a42296649ed18c35072f6e06c8b0818","sources":["services/ultrathink/mcp/commands.ts","services/ultrathink/mcp/connector-host.ts","services/ultrathink/mcp/definitions.ts","services/ultrathink/mcp/mcp.ts","services/ultrathink/mcp/prompts.ts","services/ultrathink/mcp/resources.ts","services/ultrathink/mcp/tool-host.ts","services/ultrathink/mcp/tools-connector.ts","services/ultrathink/mcp/transport.ts","services/ultrathink/mcp/validate.ts"]} -->
# services/ultrathink/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the Model Context Protocol surface of the hosted ultrathink connector, including its command catalog, tool definitions, prompt rendering, resource registry, and JSON-RPC dispatch.

## Interface

- `services/ultrathink/mcp/commands.ts` exports `COMMAND_OVERLAY`, `CONNECTOR_NATIVE_NAMES`, `MAX_ARGUMENT_CHARS`, `REPOSITORY_ROOT`, `overlayEntry`, `toPromptName`, `toToolName`, `resolveCommand`, `helpText`, `parseFrontmatter`, `loadCommandCatalog`, and `CatalogDriftError`. `resolveCommand` and `helpText` are called by `services/ultrathink/mcp/tools-connector.ts`; `loadCommandCatalog` is called by `services/ultrathink/mcp/connector-host.ts`.
- `services/ultrathink/mcp/connector-host.ts` exports `defaultGraphResources` and `loadCatalogWithFallback`, which falls back to `catalogFromOverlay` from `services/ultrathink/mcp/tools-connector.ts` when both `commands/` and `skills/` are absent under the root.
- `services/ultrathink/mcp/mcp.ts` exports protocol constants, `TOOL_DEFINITIONS`, `toolDefinitions`, `handleMcpPayload`, and the `ToolDefinition`, `ToolOutcome`, `McpToolHost`, and `McpContext` types. `handleMcpPayload` dispatches to `promptDefinitions`/`renderPrompt`, the host's `call`, and the host's `ResourceRegistry`.
- `services/ultrathink/mcp/prompts.ts` exports `promptDefinitions` and `renderPrompt`; `services/ultrathink/mcp/resources.ts` exports `createResourceRegistry`, `UI_RESOURCE_MIME_TYPE`, and `MAX_UI_HTML_BYTES`.
- `services/ultrathink/mcp/tool-host.ts` exports `createToolHost` and `toOutcome`; `services/ultrathink/mcp/tools-connector.ts` exports `CONNECTOR_TOOL_DEFINITIONS`, `createConnectorHandlers`, `catalogFromOverlay`, `requestCaller`, `textOutcome`, and tool-name constants. `createToolHost` delegates graph, sessions, and command handling to `createConnectorHandlers`.
- `services/ultrathink/mcp/definitions.ts` exports `validateToolDefinitions`, `assertToolDefinitions`, and `ToolDefinitionError`; `services/ultrathink/mcp/validate.ts` exports `compileSchema`, `validateAgainst`, `matchesType`, `isFiniteNumber`, `SCHEMA_TYPES`, `SCHEMA_KEYWORDS`, and `SchemaCompileError`. `services/ultrathink/mcp/transport.ts` exports `DEFAULT_ALLOWED_ORIGINS`, `originAllowed`, `resolveProtocolVersion`, and `validateModernRequest`.

## Contracts

- In `services/ultrathink/mcp/commands.ts`, `toPromptName` lowercases, strips a leading `/` and `ultrathink:` prefix, replaces other characters, collapses repeats, trims `-`/`_`, and throws when nothing remains. `loadCommandCatalog` collects all problems — missing or orphaned overlay entries, non-canonical keys, prompt/tool name collisions, malformed entries, unusable file names — and throws `CatalogDriftError` listing them. `validateEntry` requires `reason` and `instead` and forbids `arguments` for `unsupported`; requires `summary` and `arguments` otherwise; an `alias` target must exist and be `native` or `passthrough`, and `aliasOf` is forbidden on non-aliases. `readFound` throws when a scanned file has no frontmatter `name`; missing files and directories return empty results, other I/O errors are rethrown.
- `resolveCommand` returns `unknown` with suggestions for non-string input, input over 100 characters, or an unnormalizable name; it tries the normalized key and its `ultrathink-` prefixed form, and treats `help` specially. `overlayEntry` uses `Object.hasOwn`, so inherited names such as `constructor` do not resolve.
- In `services/ultrathink/mcp/validate.ts`, `compileSchema` throws `SchemaCompileError` for non-object schemas, depth over 32, unknown keywords, invalid `type`/`enum`/`required`/bounds, `required` names absent from `properties`, and invalid `additionalProperties`. The returned validator returns `{ok:false, path, reason}` instead of throwing, including for values whose access throws.
- In `services/ultrathink/mcp/definitions.ts`, `validateToolDefinitions` reports duplicate or pattern-invalid names, empty or over-1024-character descriptions, descriptions matching its absolute-path, stack-frame, or secret patterns, and schema violations including forbidden keywords, `additionalProperties` not `false` at the root, inconsistent bounds/defaults/enums, and schemas `compileSchema` rejects. `assertToolDefinitions` throws `ToolDefinitionError` when the list is non-empty of violations.
- In `services/ultrathink/mcp/mcp.ts`, notifications and client responses return `null`; batches are refused at or after `2025-06-18`, empty batches return an invalid-request error, and batches over `MAX_BATCH_MESSAGES` (8) are refused before any element runs. Non-string/non-integer ids, invalid envelopes, and invalid text parameters are refused and logged via `refusedRequest` with only field and code. `tools/call` looks up the tool, validates arguments with the compiled schema before calling the host, returns an `invalid_arguments` tool result on failure, throws on malformed host outcomes, and converts host exceptions to `-32603` after logging the method, error name, and redacted message. Modern protocol responses add `resultType: "complete"` and cache fields for cacheable methods; `initialize` and `ping` are method-not-found under the modern version, and `server/discover` is method-not-found otherwise.
- In `services/ultrathink/mcp/prompts.ts`, `readArguments` refuses missing/blank/non-string required arguments, non-string optional arguments, and values over `MAX_ARGUMENT_CHARS`; `renderPrompt` returns `unknown prompt` for unresolvable names and renders an explanation (not an error) for `unsupported` commands. In `services/ultrathink/mcp/resources.ts`, `createResourceRegistry` throws on the first invalid descriptor (bad `ui:​//` URI, duplicate URI, wrong MIME type, non-function `html`, invalid `meta`, empty or over-512-KiB HTML); `read` returns `invalid_uri`/`not_found` as data and re-renders HTML on every read.
- In `services/ultrathink/mcp/tool-host.ts`, tools in `EXPLICIT_SESSION_TOOLS` return `not_found` when the session is not visible to `requestCaller()`; `ultrathink_plan` returns `session_conflict` when the planner already has the session; `ultrathink_uplift` and cancel return `disabled` without a planner/cancel. In `services/ultrathink/mcp/tools-connector.ts`, `graph`, `sessions`, and `command` validate `detail`, `node`, `sessionId`, `limit`, `command`, and `args` (length over `MAX_ARGUMENT_CHARS` refused) before use, and invisible sessions return `not_found`. In `services/ultrathink/mcp/transport.ts`, `originAllowed` allows absent origins and refuses values that do not normalize to an allowed http(s) origin; `validateModernRequest` returns `-32602` for missing protocol metadata and `-32020` for header/metadata mismatches, and returns `null` for envelopes the core handles.

## Connections

- `services/ultrathink/mcp/commands.ts` depends only on `node:fs`, `node:path`, and `node:url`; `REPOSITORY_ROOT` is derived from its own location. `services/ultrathink/mcp/connector-host.ts` depends on `../ui/graph-app.ts` for the graph resource and on `resources.ts` and `tools-connector.ts`.
- `services/ultrathink/mcp/mcp.ts` imports `package.json` for server version, `prompts.ts`, `resources.ts` (type only), `tools-connector.ts`, `validate.ts`, `../obs/log.ts`, `../security/events.ts`, `../security/validation.ts`, `../../../src/shared.ts`, `../../../src/substrate/tool-receipts.ts`, and `../../../src/redact.ts`. `services/ultrathink/mcp/definitions.ts` imports `mcp.ts` type-only to avoid a cycle, plus `validate.ts` and `../../../src/shared.ts`.
- `services/ultrathink/mcp/tool-host.ts` depends on `../engine/headless.ts`, `../engine/journal.ts`, `../engine/plan-view.ts`, `../engine/sessions.ts`, and `../../../src/continuum/kernel/planning-shadow.ts`. `services/ultrathink/mcp/tools-connector.ts` depends on `../engine/graph-view.ts`, `../engine/plan-view.ts`, `../engine/sessions.ts`, `../obs/context.ts`, `../obs/log.ts`, and `../ui/graph-app.ts`.

## Review notes

- When adding or renaming a command, check that a plugin file or `CONNECTOR_NATIVE_NAMES` provides the source name and that `COMMAND_OVERLAY` gains a matching entry, otherwise `loadCommandCatalog` throws `CatalogDriftError`; also check prompt/tool name collisions after normalization.
- When changing a tool schema, check it against both `services/ultrathink/mcp/definitions.ts` (boot-time rules) and `services/ultrathink/mcp/validate.ts` (runtime subset): a keyword accepted by one and rejected by the other either blocks startup or reaches clients unenforced.
- When changing protocol handling in `services/ultrathink/mcp/mcp.ts` or `services/ultrathink/mcp/transport.ts`, check version ordering (string comparison), batch refusal, modern-vs-legacy error codes and status, and that notifications still produce no host side effects.
- When changing session handling, check the visibility scoping in `tool-host.ts` and `tools-connector.ts` (`requestCaller`, `sessionVisibleTo`) so another principal's session still reads as `not_found`, and check `recordFinished`/`COUNTED_PLANS_MAX` so finished plans are still counted once.
- When changing text-bearing results, check that `data.text` and tool content stay identical (`textOutcome` and `toolResult`), since clients may display either.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/plane/main.ts`
- `services/ultrathink/plane/tools.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/server.ts`
- `services/ultrathink/stdio/main.ts`
- `services/ultrathink/stdio/server.ts`

## Files

- `services/ultrathink/mcp/commands.ts`
- `services/ultrathink/mcp/connector-host.ts`
- `services/ultrathink/mcp/definitions.ts`
- `services/ultrathink/mcp/mcp.ts`
- `services/ultrathink/mcp/prompts.ts`
- `services/ultrathink/mcp/resources.ts`
- `services/ultrathink/mcp/tool-host.ts`
- `services/ultrathink/mcp/tools-connector.ts`
- `services/ultrathink/mcp/transport.ts`
- `services/ultrathink/mcp/validate.ts`
