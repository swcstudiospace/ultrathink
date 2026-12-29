<!-- openwiki:v1 {"module":"services/ultrathink/mcp","sourcesHash":"9d457a25bd369e0dac5200506b3fd9bc5f3a1dd6846dd0c813195a363276e551","sourceSha":"984a2ae545ea5977e942b4ddcb91885e02391272","sources":["services/ultrathink/mcp/commands.ts","services/ultrathink/mcp/connector-host.ts","services/ultrathink/mcp/definitions.ts","services/ultrathink/mcp/mcp.ts","services/ultrathink/mcp/prompts.ts","services/ultrathink/mcp/resources.ts","services/ultrathink/mcp/tool-host.ts","services/ultrathink/mcp/tools-connector.ts","services/ultrathink/mcp/transport.ts","services/ultrathink/mcp/validate.ts"]} -->
# services/ultrathink/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the hosted MCP connector for ultrathink, exposing planning tools, slash-command prompts, and a graph UI resource over JSON-RPC.

## Interface

- `services/ultrathink/mcp/commands.ts` exports `COMMAND_OVERLAY`, `CONNECTOR_NATIVE_NAMES`, `MAX_ARGUMENT_CHARS`, `REPOSITORY_ROOT`, `CatalogDriftError`, `loadCommandCatalog`, `overlayEntry`, `resolveCommand`, `helpText`, `parseFrontmatter`, `toPromptName`, and `toToolName`; `services/ultrathink/mcp/prompts.ts`, `services/ultrathink/mcp/tools-connector.ts`, and `services/ultrathink/mcp/connector-host.ts` consume them.
- `services/ultrathink/mcp/mcp.ts` exports protocol-version constants, `MAX_BATCH_MESSAGES`, `TOOL_DEFINITIONS`, `toolDefinitions`, `handleMcpPayload`, and the `ToolDefinition`, `ToolOutcome`, `McpToolHost`, and `McpContext` types; its dispatcher calls prompts, resource reads, schema validators, and `host.call`.
- `services/ultrathink/mcp/tool-host.ts` exports `createToolHost`, `toOutcome`, `ToolHost`, and `ToolHostDeps`; `services/ultrathink/mcp/tools-connector.ts` exports `createConnectorHandlers`, `catalogFromOverlay`, `requestCaller`, `textOutcome`, connector tool definitions, tool-name constants, and metadata constants used by `services/ultrathink/mcp/mcp.ts`.
- `services/ultrathink/mcp/prompts.ts` exports `promptDefinitions` and `renderPrompt`; `services/ultrathink/mcp/resources.ts` exports `createResourceRegistry`, `UI_RESOURCE_MIME_TYPE`, and `MAX_UI_HTML_BYTES`; `services/ultrathink/mcp/connector-host.ts` exports `defaultGraphResources` and `loadCatalogWithFallback`.
- `services/ultrathink/mcp/definitions.ts` exports `validateToolDefinitions`, `assertToolDefinitions`, `ToolDefinitionViolation`, and `ToolDefinitionError`; `services/ultrathink/mcp/validate.ts` exports `compileSchema`, `validateAgainst`, `matchesType`, `isFiniteNumber`, schema constants, and `SchemaCompileError`; `services/ultrathink/mcp/transport.ts` exports `DEFAULT_ALLOWED_ORIGINS`, `originAllowed`, `resolveProtocolVersion`, and `validateModernRequest`.

## Contracts

- `loadCommandCatalog` in `services/ultrathink/mcp/commands.ts` throws `CatalogDriftError` with `code` `CATALOG_DRIFT` when scanned command or skill names and overlay keys disagree, prompt or tool names collide, overlay keys are non-canonical, or entries violate state-specific requirements; aliases must target native or passthrough commands, unsupported entries require `reason` and `instead` and forbid prompt arguments, and other states require `summary` and `arguments`.
- `toPromptName` throws when cleaning leaves an empty name; `resolveCommand` returns `unknown` for non-string, overlong, or uncleanable input, `help` for `help`, and otherwise a command with `target` set to `aliasOf` for aliases.
- `loadCatalogWithFallback` in `services/ultrathink/mcp/connector-host.ts` falls back to `catalogFromOverlay` only when both `commands` and `skills` directories are absent; other `statSync` errors and catalog errors propagate.
- `assertToolDefinitions` in `services/ultrathink/mcp/definitions.ts` aggregates violations for name pattern and uniqueness, non-empty descriptions capped at 1024 characters, forbidden description content patterns, annotations and `_meta` shape, and input schemas including root `additionalProperties: false`, allowed keywords, required-property consistency, bounds, defaults, enums, and compilability via `compileSchema`.
- `compileSchema` in `services/ultrathink/mcp/validate.ts` throws `SchemaCompileError` for unsupported keywords, invalid types, bounds, enums, required entries, `additionalProperties`, non-object schemas, or depth over 32; the returned validator returns `{ok:false,path,reason}` instead of throwing for argument values.
- `handleMcpPayload` in `services/ultrathink/mcp/mcp.ts` returns `null` for notifications and client responses, rejects batches from protocol `2025-06-18` onward and batches over `MAX_BATCH_MESSAGES`, rejects non-string/non-integer ids with status 400, validates tool arguments before calling the host, returns `invalid_arguments` without calling the host on schema failure, and maps host exceptions or malformed outcomes to `-32603`.
- `renderPrompt` in `services/ultrathink/mcp/prompts.ts` returns `unknown prompt` for unresolvable names, renders an explanation with `ok:true` for unsupported commands, and rejects missing, blank, non-string, or over-`MAX_ARGUMENT_CHARS` required arguments.
- `createResourceRegistry` in `services/ultrathink/mcp/resources.ts` throws on invalid descriptors, duplicate URIs, wrong MIME type, or HTML that is empty or over `MAX_UI_HTML_BYTES`; `read` returns `invalid_uri` or `not_found` as data and re-renders HTML on each read.
- `createToolHost` in `services/ultrathink/mcp/tool-host.ts` returns `not_found` for explicit-session tools when the session is not visible to the caller, `disabled` for `ultrathink_uplift` without a planner or cancel without `planner.cancel`, `session_conflict` when a server job already owns a client-plan session, and `unknown_tool` for unhandled names; finished server plans are recorded once per session id, capped at 2000 ids.

## Connections

- `services/ultrathink/mcp/commands.ts` and `services/ultrathink/mcp/connector-host.ts` read the filesystem under `REPOSITORY_ROOT`; `services/ultrathink/mcp/connector-host.ts` also depends on `services/ultrathink/ui/graph-app.ts` for the graph resource.
- `services/ultrathink/mcp/tool-host.ts` and `services/ultrathink/mcp/tools-connector.ts` depend on engine modules for journal, sessions, plan view, graph view, and headless planning, plus request-context and logging modules.
- `services/ultrathink/mcp/mcp.ts` depends on `package.json` for server version, prompt and connector-tool modules, schema validation, logging, security validation and events, secret redaction, shared record checks, and tool receipts.

## Review notes

- Check overlay, scanned frontmatter names, prompt definitions, and connector tool routing together; a name added in one place can trigger `CatalogDriftError` or unreachable routing in another.
- Check protocol-version branches in `services/ultrathink/mcp/mcp.ts` and `services/ultrathink/mcp/transport.ts` together, especially batch handling, modern `resultType` and cache fields, error-code choices, and header or metadata validation.
- Check any new tool against both `services/ultrathink/mcp/definitions.ts` and `services/ultrathink/mcp/validate.ts`; they must accept and compile the same schema subset.
- Check session-visibility, caller resolution, and receipt paths when changing tool dispatch; invisible sessions, unknown tools, and invalid arguments have distinct result shapes.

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
