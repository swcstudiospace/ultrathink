<!-- openwiki:v1 {"module":"services/ultrathink/mcp","sourcesHash":"bf783f419602110ec4122a6304906102d3ea47d1af9a52a37f3bbd5b2071a6ad","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["services/ultrathink/mcp/commands.ts","services/ultrathink/mcp/connector-host.ts","services/ultrathink/mcp/definitions.ts","services/ultrathink/mcp/mcp.ts","services/ultrathink/mcp/prompts.ts","services/ultrathink/mcp/resources.ts","services/ultrathink/mcp/tool-host.ts","services/ultrathink/mcp/tools-connector.ts","services/ultrathink/mcp/transport.ts","services/ultrathink/mcp/validate.ts"]} -->
# services/ultrathink/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the MCP protocol, tool, prompt, command, and resource surface for the hosted ultrathink connector.

## Interface

- `services/ultrathink/mcp/commands.ts` exports `COMMAND_OVERLAY`, `CONNECTOR_NATIVE_NAMES`, `MAX_ARGUMENT_CHARS`, `REPOSITORY_ROOT`, `CatalogDriftError`, `overlayEntry`, `toPromptName`, `toToolName`, `resolveCommand`, `helpText`, `parseFrontmatter`, and `loadCommandCatalog`, plus the `CommandArgument`, `OverlayEntry`, `CatalogCommand`, `CommandCatalog`, and `CommandResolution` types.
- `services/ultrathink/mcp/connector-host.ts` exports `defaultGraphResources` and `loadCatalogWithFallback`; the latter calls `loadCommandCatalog` or `catalogFromOverlay`, and the former calls `createResourceRegistry`.
- `services/ultrathink/mcp/mcp.ts` exports `SUPPORTED_PROTOCOL_VERSIONS`, `MODERN_PROTOCOL_VERSION`, `TRANSPORT_PROTOCOL_VERSIONS`, `DEFAULT_PROTOCOL_VERSION`, `MAX_BATCH_MESSAGES`, `TOOL_DEFINITIONS`, `toolDefinitions`, and `handleMcpPayload`, plus `ToolDefinition`, `ToolOutcome`, `McpToolHost`, and `McpContext`. Its dispatch calls `promptDefinitions`, `renderPrompt`, registry methods, and `host.call`.
- `services/ultrathink/mcp/prompts.ts` exports `promptDefinitions` and `renderPrompt`; `services/ultrathink/mcp/resources.ts` exports `UI_RESOURCE_MIME_TYPE`, `MAX_UI_HTML_BYTES`, and `createResourceRegistry`.
- `services/ultrathink/mcp/tools-connector.ts` exports `READ_ONLY`, `GRAPH_UI_META`, `LARGE_RESULT_META`, `GRAPH_TOOL`, `SESSIONS_TOOL`, `COMMAND_TOOL`, `CANCEL_TOOL`, `CONNECTOR_TOOL_DEFINITIONS`, `textOutcome`, `requestCaller`, `catalogFromOverlay`, and `createConnectorHandlers`.
- `services/ultrathink/mcp/tool-host.ts` exports `toOutcome` and `createToolHost`, whose `call` dispatches to journal, planner, and connector handlers.
- `services/ultrathink/mcp/definitions.ts` exports `validateToolDefinitions`, `assertToolDefinitions`, `ToolDefinitionViolation`, and `ToolDefinitionError`; `services/ultrathink/mcp/validate.ts` exports `compileSchema`, `validateAgainst`, `matchesType`, `isFiniteNumber`, `SCHEMA_TYPES`, `SCHEMA_KEYWORDS`, and `SchemaCompileError`.
- `services/ultrathink/mcp/transport.ts` exports `DEFAULT_ALLOWED_ORIGINS`, `originAllowed`, `resolveProtocolVersion`, and `validateModernRequest`.

## Contracts

- `loadCommandCatalog` in `services/ultrathink/mcp/commands.ts` throws `CatalogDriftError` aggregating all problems when scanned files and overlay disagree, a name lacks a frontmatter `name`, prompt/tool names collide, overlay keys are non-canonical, or entries violate state rules: `unsupported` requires `reason`/`instead` and forbids `arguments`; non-`unsupported` requires `summary` and `arguments`; `alias` requires a non-alias, non-`unsupported` target and non-aliases forbid `aliasOf`. Missing directories in `scanSources` yield `[]`; other I/O errors propagate.
- `toPromptName` throws on an empty normalized name; `resolveCommand` returns `unknown` for non-strings, inputs over 100 characters, or unnormalizable input, with suggestions from `suggest`.
- `handleMcpPayload` in `services/ultrathink/mcp/mcp.ts` rejects batches at or after `2025-06-18`, empty batches, and batches over `MAX_BATCH_MESSAGES`; non-string/non-integer ids get status 400. Notifications and client responses return `null`. `callTool` looks up the tool, returns an `invalid_arguments` tool result on schema failure without calling the host, and throws on malformed host outcomes, converted to `-32603` in `handleMessage`.
- `validateToolDefinitions` in `services/ultrathink/mcp/definitions.ts` collects violations for name pattern/uniqueness, description length and content patterns, schema keywords, `required`, bounds, defaults, enums, root `additionalProperties: false`, annotations, and `_meta`; `assertToolDefinitions` throws `ToolDefinitionError` when any exist.
- `compileSchema` in `services/ultrathink/mcp/validate.ts` throws `SchemaCompileError` for unsupported keywords, invalid types/bounds/enums/`required`, or depth over 32; the returned validator returns `{ok:false,path,reason}` and does not throw.
- `createResourceRegistry` in `services/ultrathink/mcp/resources.ts` throws on the first invalid descriptor, duplicate URI, wrong MIME type, or empty/oversized HTML; `read` returns `invalid_uri`/`not_found` as data and re-renders HTML on each read.
- `createToolHost` in `services/ultrathink/mcp/tool-host.ts` returns `not_found` for sessions not visible to `requestCaller()`, `session_conflict` when a server job owns the session, and `disabled` for `ultrathink_uplift`/`ultrathink_cancel` without a planner/cancel; `recordFinished` counts each server session once, capped at 2000 entries.
- `renderPrompt` in `services/ultrathink/mcp/prompts.ts` returns `unknown prompt` for unlisted names, renders an explanation for `unsupported` entries, and rejects missing/blank/non-string required arguments and values over `MAX_ARGUMENT_CHARS`.

## Connections

- `services/ultrathink/mcp/commands.ts` depends on `node:fs`, `node:path`, and `node:url`; `services/ultrathink/mcp/connector-host.ts` depends on `../ui/graph-app.ts`, `commands.ts`, `resources.ts`, and `tools-connector.ts`.
- `services/ultrathink/mcp/mcp.ts` depends on `prompts.ts`, `resources.ts`, `tools-connector.ts`, `validate.ts`, `../obs/log.ts`, `../security/events.ts`, `../security/validation.ts`, `../../../src/shared.ts`, `../../../src/redact.ts`, and `../../../package.json`.
- `services/ultrathink/mcp/tool-host.ts` and `services/ultrathink/mcp/tools-connector.ts` depend on `../engine/headless.ts`, `../engine/journal.ts`, `../engine/plan-view.ts`, `../engine/sessions.ts`, and `../engine/graph-view.ts`; `tools-connector.ts` also uses `../obs/context.ts`, `../obs/log.ts`, and `../ui/graph-app.ts`.
- `services/ultrathink/mcp/definitions.ts` type-imports `ToolDefinition` from `mcp.ts` and imports from `validate.ts` and `../../../src/shared.ts`.

## Review notes

- Check overlay, scanned files, and `CONNECTOR_NATIVE_NAMES` stay in sync, and that new states satisfy `validateEntry` in `services/ultrathink/mcp/commands.ts`.
- Check any schema keyword added to `services/ultrathink/mcp/validate.ts` is also accepted by `services/ultrathink/mcp/definitions.ts`, and vice versa.
- Check protocol-version branches in `services/ultrathink/mcp/mcp.ts` and `services/ultrathink/mcp/transport.ts` agree on batch, error-code, and header handling.
- Check session-visibility guards in `services/ultrathink/mcp/tool-host.ts` and `services/ultrathink/mcp/tools-connector.ts` cover every session-taking tool.
- Check text-bearing results keep the same text in `data.text` and tool content, as `textOutcome` and `toolResult` construct them.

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
