<!-- openwiki:v1 {"module":"services/ultrathink/mcp","sourcesHash":"fb281941acb86758d0e0430b9f72a64f7309c6e299fff89bd27b7addc5bf3644","sourceSha":"036184a2a32e8617cdcbeafefde88b5deac65292","sources":["services/ultrathink/mcp/commands.ts","services/ultrathink/mcp/connector-host.ts","services/ultrathink/mcp/definitions.ts","services/ultrathink/mcp/mcp.ts","services/ultrathink/mcp/prompts.ts","services/ultrathink/mcp/resources.ts","services/ultrathink/mcp/tool-host.ts","services/ultrathink/mcp/tools-connector.ts","services/ultrathink/mcp/transport.ts","services/ultrathink/mcp/validate.ts"]} -->
# services/ultrathink/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the hosted MCP connector for ultrathink, exposing planning commands, tools, prompts, and UI resources over JSON-RPC transports.

## Interface

- `services/ultrathink/mcp/commands.ts` exports `COMMAND_OVERLAY`, `CONNECTOR_NATIVE_NAMES`, `MAX_ARGUMENT_CHARS`, `REPOSITORY_ROOT`, `loadCommandCatalog`, `overlayEntry`, `resolveCommand`, `helpText`, `toPromptName`, `toToolName`, `parseFrontmatter`, and `CatalogDriftError`. `loadCommandCatalog` is called by `services/ultrathink/mcp/connector-host.ts`; `resolveCommand` and `helpText` are called by `services/ultrathink/mcp/tools-connector.ts`.
- `services/ultrathink/mcp/mcp.ts` exports `handleMcpPayload`, `toolDefinitions`, `TOOL_DEFINITIONS`, protocol-version constants, `MAX_BATCH_MESSAGES`, and the `ToolDefinition`, `ToolOutcome`, `McpToolHost`, and `McpContext` types. It dispatches to `McpToolHost.call` after schema validation.
- `services/ultrathink/mcp/tool-host.ts` exports `createToolHost` and `toOutcome`. `services/ultrathink/mcp/tools-connector.ts` exports `createConnectorHandlers`, `CONNECTOR_TOOL_DEFINITIONS`, `catalogFromOverlay`, `textOutcome`, `requestCaller`, tool-name constants, `GRAPH_UI_META`, `LARGE_RESULT_META`, and `READ_ONLY`.
- `services/ultrathink/mcp/prompts.ts` exports `promptDefinitions` and `renderPrompt`, both called from `services/ultrathink/mcp/mcp.ts`.
- `services/ultrathink/mcp/resources.ts` exports `createResourceRegistry`, `UI_RESOURCE_MIME_TYPE`, and `MAX_UI_HTML_BYTES`. `services/ultrathink/mcp/connector-host.ts` exports `defaultGraphResources` and `loadCatalogWithFallback`.
- `services/ultrathink/mcp/definitions.ts` exports `validateToolDefinitions`, `assertToolDefinitions`, and `ToolDefinitionError`; `services/ultrathink/mcp/validate.ts` exports `compileSchema`, `validateAgainst`, `SchemaCompileError`, `SCHEMA_TYPES`, `SCHEMA_KEYWORDS`, `isFiniteNumber`, and `matchesType`, used by both files above and by `services/ultrathink/mcp/mcp.ts`.
- `services/ultrathink/mcp/transport.ts` exports `DEFAULT_ALLOWED_ORIGINS`, `originAllowed`, `resolveProtocolVersion`, and `validateModernRequest`.

## Contracts

- `loadCommandCatalog` in `services/ultrathink/mcp/commands.ts` throws `CatalogDriftError` listing every problem when scanned names lack overlay entries, overlay keys lack sources, prompt or tool names collide, overlay keys are non-canonical, or entries fail `validateEntry`: unsupported entries require `reason` and `instead` and forbid `arguments`; other states require `summary` and `arguments`; aliases must target a native or passthrough entry. `toPromptName` throws on an empty normalized name.
- `loadCatalogWithFallback` in `services/ultrathink/mcp/connector-host.ts` falls back to `catalogFromOverlay` only when both `commands` and `skills` directories are absent; other `ENOENT` cases inside scanning rethrow, and non-`ENOENT` filesystem errors rethrow.
- `handleMcpPayload` in `services/ultrathink/mcp/mcp.ts` rejects batches from protocol `2025-06-18` onward, rejects empty batches, rejects batches over `MAX_BATCH_MESSAGES` (8) before dispatch, and returns `400` for non-string/non-integer ids. Notifications and client responses return `null`. `tools/call` returns an `invalid_arguments` tool result without calling the host when arguments are not an object or fail the compiled schema; unknown tools return `-32602`. Host exceptions become `-32603` with no detail in the reply.
- `validateToolDefinitions` in `services/ultrathink/mcp/definitions.ts` reports violations for duplicate or malformed names, empty or over-1024-character descriptions, absolute paths, stack frames, secret-pattern matches, and schemas violating keyword, type, required, enum, bounds, default, root `additionalProperties: false`, or compilability rules. `compileSchema` in `services/ultrathink/mcp/validate.ts` throws `SchemaCompileError` for keywords outside `SCHEMA_KEYWORDS`, nesting deeper than 32, or inconsistent bounds; its validators return `{ok: false, path, reason}` instead of throwing.
- `createResourceRegistry` in `services/ultrathink/mcp/resources.ts` throws on the first invalid descriptor, including duplicate URIs, wrong MIME type, or HTML over `MAX_UI_HTML_BYTES`; `read` returns `invalid_uri` or `not_found` as data and re-renders HTML on every read.
- `renderPrompt` and `readArguments` in `services/ultrathink/mcp/prompts.ts` refuse missing, blank, non-string, or over-`MAX_ARGUMENT_CHARS` required arguments; unsupported commands render an explanation with `ok: true` rather than an error.
- In `services/ultrathink/mcp/tool-host.ts`, explicit-session tools return `not_found` when `sessionVisibleTo` is false; `ultrathink_uplift` returns `disabled` without a planner; `recordFinished` counts each finished server plan once, capped by `COUNTED_PLANS_MAX`.

## Connections

- `services/ultrathink/mcp/commands.ts` reads `commands/*.md`, `skills/*/SKILL.md`, and `hosts/grok-bot/skills/*/SKILL.md` via `node:fs`, `node:path`, and `node:url`.
- `services/ultrathink/mcp/tool-host.ts` and `services/ultrathink/mcp/tools-connector.ts` depend on `../engine/headless.ts`, `../engine/journal.ts`, `../engine/sessions.ts`, `../engine/graph-view.ts`, `../engine/plan-view.ts`, `../obs/context.ts`, `../obs/log.ts`, and `../../../src/continuum/kernel/planning-shadow.ts`.
- `services/ultrathink/mcp/mcp.ts` depends on `../../../package.json`, `../obs/log.ts`, `../security/events.ts`, `../security/validation.ts`, `../../../src/shared.ts`, `../../../src/redact.ts`, and `../../../src/substrate/tool-receipts.ts`. `services/ultrathink/mcp/connector-host.ts` depends on `../ui/graph-app.ts`.

## Review notes

- When adding a command, check the overlay entry, its file source, prompt arguments, and tool list together, since `CatalogDriftError` blocks startup on any mismatch.
- When changing a tool schema, check it against both `validateToolDefinitions` in `services/ultrathink/mcp/definitions.ts` and `compileSchema` in `services/ultrathink/mcp/validate.ts`; a schema accepted by one and rejected by the other fails either at startup or per call.
- When adding a session-taking tool, add it to `EXPLICIT_SESSION_TOOLS` in `services/ultrathink/mcp/tool-host.ts` and verify the visibility check returns `not_found` for other principals.
- When changing protocol handling, check the version branches in `services/ultrathink/mcp/mcp.ts` and `validateModernRequest` in `services/ultrathink/mcp/transport.ts` together, including batch, error-code, and status-code differences.
- When adding text-bearing tool results, verify the text appears both as content and as `data.text`, following `textOutcome` in `services/ultrathink/mcp/tools-connector.ts` and `toolResult` in `services/ultrathink/mcp/mcp.ts`.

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
