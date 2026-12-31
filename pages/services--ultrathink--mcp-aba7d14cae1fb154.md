<!-- openwiki:v1 {"module":"services/ultrathink/mcp","sourcesHash":"2fb65efa00c0cdf088857b7c74cdaf020e9cb4dee1c244f89b3f2aaf3ab17ec5","sourceSha":"71f6ed801b4125c467ac3dd40ecc0bcfe3747bea","sources":["services/ultrathink/mcp/commands.ts","services/ultrathink/mcp/connector-host.ts","services/ultrathink/mcp/definitions.ts","services/ultrathink/mcp/mcp.ts","services/ultrathink/mcp/prompts.ts","services/ultrathink/mcp/resources.ts","services/ultrathink/mcp/tool-host.ts","services/ultrathink/mcp/tools-connector.ts","services/ultrathink/mcp/transport.ts","services/ultrathink/mcp/validate.ts"]} -->
# services/ultrathink/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the MCP protocol, tool and prompt surface, command catalog, and UI resource registry for the hosted ultrathink connector.

## Interface

`services/ultrathink/mcp/mcp.ts` exports `handleMcpPayload`, `toolDefinitions`, `TOOL_DEFINITIONS`, protocol-version constants, and the `ToolDefinition`, `ToolOutcome`, `McpToolHost`, and `McpContext` types. `handleMcpPayload` dispatches `initialize`, `server/discover`, `ping`, `tools/list`, `tools/call`, `prompts/list`, `prompts/get`, `resources/list`, `resources/templates/list`, and `resources/read` to the supplied host.

`services/ultrathink/mcp/tool-host.ts` exports `createToolHost` and `toOutcome`; `createToolHost` returns a `ToolHost` whose `call` handles the planning, session, graph, sessions, and command tools. `services/ultrathink/mcp/tools-connector.ts` exports `createConnectorHandlers`, `catalogFromOverlay`, `requestCaller`, `textOutcome`, tool-name constants, and `CONNECTOR_TOOL_DEFINITIONS`; `tool-host.ts` calls `createConnectorHandlers`, and `mcp.ts` includes its definitions in `TOOL_DEFINITIONS`.

`services/ultrathink/mcp/commands.ts` exports `COMMAND_OVERLAY`, `CONNECTOR_NATIVE_NAMES`, `MAX_ARGUMENT_CHARS`, `REPOSITORY_ROOT`, `overlayEntry`, `toPromptName`, `toToolName`, `resolveCommand`, `helpText`, `parseFrontmatter`, `loadCommandCatalog`, and `CatalogDriftError`. `connector-host.ts` calls `loadCommandCatalog`; `prompts.ts` and `tools-connector.ts` call the overlay, resolution, and help functions. `services/ultrathink/mcp/prompts.ts` exports `promptDefinitions` and `renderPrompt`, both called by `mcp.ts`.

`services/ultrathink/mcp/connector-host.ts` exports `defaultGraphResources` and `loadCatalogWithFallback`. `services/ultrathink/mcp/resources.ts` exports `createResourceRegistry`, called there. `services/ultrathink/mcp/definitions.ts` exports `validateToolDefinitions` and `assertToolDefinitions`. `services/ultrathink/mcp/validate.ts` exports `compileSchema`, `validateAgainst`, `matchesType`, `isFiniteNumber`, `SCHEMA_TYPES`, `SCHEMA_KEYWORDS`, and `SchemaCompileError`; `mcp.ts` and `definitions.ts` call `compileSchema`. `services/ultrathink/mcp/transport.ts` exports `originAllowed`, `resolveProtocolVersion`, `validateModernRequest`, and `DEFAULT_ALLOWED_ORIGINS`; no caller for these is shown in the given sources.

## Contracts

`loadCommandCatalog` in `commands.ts` throws `CatalogDriftError` listing every problem when scanned files and `COMMAND_OVERLAY` disagree, names collide after prompt- or tool-name conversion, overlay keys are non-canonical, or entries fail `validateEntry`. Unsupported entries require `reason` and `instead` and forbid `arguments`; non-unsupported entries require `summary` and `arguments`; aliases require a non-alias, non-unsupported target. `toPromptName` throws on an empty cleaned name. `overlayEntry` and map lookups use own-property checks.

`handleMcpPayload` in `mcp.ts` refuses batches from `2025-06-18` onward, refuses batches over `MAX_BATCH_MESSAGES`, and returns `null` for notifications and client responses. Non-string or non-integer ids, invalid envelopes, and notification-prefixed requests receive JSON-RPC errors, with HTTP-like `status` set in the cases shown. Tool arguments are validated with the compiled schema before `host.call`; failures return an `invalid_arguments` tool result without calling the host. Malformed host outcomes throw and become `-32603`.

`validate.ts` refuses unsupported schema keywords, excessive depth, invalid types, bounds, enums, and required names at compile time via `SchemaCompileError`; its returned validator returns `{ok:false,path,reason}` instead of throwing. `definitions.ts` collects violations for names, descriptions, schemas, annotations, and `_meta`, and `assertToolDefinitions` throws `ToolDefinitionError` when any exist. `resources.ts` throws on invalid, duplicate, oversized, or empty HTML at registry creation and re-renders and re-checks HTML on every `read`. `prompts.ts` refuses missing, blank, non-string, or over-`MAX_ARGUMENT_CHARS` prompt arguments; unsupported prompts render an explanation.

In `tool-host.ts`, explicit-session tools return `not_found` when `sessionVisibleTo` rejects the caller. `recordFinished` counts only final, server-mode plans and deduplicates by session id, evicting the oldest beyond 2,000.

## Connections

`commands.ts` reads `commands/*.md`, `skills/*/SKILL.md`, and `hosts/grok-bot/skills/*/SKILL.md` via `node:fs`. `connector-host.ts` depends on `../ui/graph-app.ts`. `tool-host.ts` and `tools-connector.ts` depend on `../engine/headless.ts`, `../engine/journal.ts`, `../engine/sessions.ts`, `../engine/plan-view.ts`, and `../engine/graph-view.ts`. `mcp.ts` depends on `../obs/log.ts`, `../security/events.ts`, `../security/validation.ts`, `../../../src/shared.ts`, `../../../src/substrate/tool-receipts.ts`, `../../../src/redact.ts`, and `../../../package.json`.

## Review notes

Check overlay/file synchronization and alias targets when commands change; check `definitions.ts` and `validate.ts` together when schema rules change, since both enforce the subset separately. Check protocol-version string comparisons, batch handling, and error-code differences between legacy and `MODERN_PROTOCOL_VERSION`. Check session-visibility checks on every new session-taking tool, the once-only finished-plan counting, and cloned `_meta` handling in `resources.ts`.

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
