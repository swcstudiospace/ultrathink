<!-- openwiki:v1 {"module":"services/ultrathink/mcp","sourcesHash":"59c413bd391d2c7df725284951482d58d6370d5a143bb5889091eecb7d926b5e","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["services/ultrathink/mcp/commands.ts","services/ultrathink/mcp/connector-host.ts","services/ultrathink/mcp/definitions.ts","services/ultrathink/mcp/mcp.ts","services/ultrathink/mcp/prompts.ts","services/ultrathink/mcp/resources.ts","services/ultrathink/mcp/tool-host.ts","services/ultrathink/mcp/tools-connector.ts","services/ultrathink/mcp/transport.ts","services/ultrathink/mcp/validate.ts"]} -->
# services/ultrathink/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the hosted MCP connector that exposes ultrathink planning, graph, session, and slash-command surfaces to MCP clients over shared HTTP and stdio transports.

## Interface

- `services/ultrathink/mcp/mcp.ts` exports `SUPPORTED_PROTOCOL_VERSIONS`, `MODERN_PROTOCOL_VERSION`, `TRANSPORT_PROTOCOL_VERSIONS`, `DEFAULT_PROTOCOL_VERSION`, `MAX_BATCH_MESSAGES`, `TOOL_DEFINITIONS`, `toolDefinitions`, `handleMcpPayload`, and types `ToolDefinition`, `ToolOutcome`, `McpToolHost`, `McpContext`. `services/ultrathink/mcp/transport.ts` imports version constants from it.
- `services/ultrathink/mcp/commands.ts` exports `MAX_ARGUMENT_CHARS`, `CONNECTOR_NATIVE_NAMES`, `COMMAND_OVERLAY`, `overlayEntry`, `REPOSITORY_ROOT`, `toPromptName`, `toToolName`, `resolveCommand`, `helpText`, `parseFrontmatter`, `CatalogDriftError`, `loadCommandCatalog`, and catalog types. `services/ultrathink/mcp/prompts.ts`, `services/ultrathink/mcp/tools-connector.ts`, `services/ultrathink/mcp/tool-host.ts`, and `services/ultrathink/mcp/connector-host.ts` consume these.
- `services/ultrathink/mcp/connector-host.ts` exports `defaultGraphResources` and `loadCatalogWithFallback`, combining `loadCommandCatalog` and `catalogFromOverlay` from `services/ultrathink/mcp/tools-connector.ts` with `createResourceRegistry` from `services/ultrathink/mcp/resources.ts`.
- `services/ultrathink/mcp/prompts.ts` exports `promptDefinitions` and `renderPrompt`; `services/ultrathink/mcp/mcp.ts` calls them for `prompts/list` and `prompts/get`.
- `services/ultrathink/mcp/definitions.ts` exports `validateToolDefinitions`, `assertToolDefinitions`, `ToolDefinitionError`, and `ToolDefinitionViolation`. `services/ultrathink/mcp/validate.ts` exports `compileSchema`, `validateAgainst`, `SchemaCompileError`, `SCHEMA_TYPES`, `SCHEMA_KEYWORDS`, `isFiniteNumber`, `matchesType`, and validation types; both `definitions.ts` and `mcp.ts` use `compileSchema`.
- `services/ultrathink/mcp/resources.ts` exports `UI_RESOURCE_MIME_TYPE`, `MAX_UI_HTML_BYTES`, `createResourceRegistry`, and registry types.
- `services/ultrathink/mcp/tool-host.ts` exports `createToolHost`, `toOutcome`, `ToolHost`, and `ToolHostDeps`, implementing `McpToolHost`. `services/ultrathink/mcp/tools-connector.ts` exports `READ_ONLY`, `GRAPH_UI_META`, `LARGE_RESULT_META`, `GRAPH_TOOL`, `SESSIONS_TOOL`, `COMMAND_TOOL`, `CANCEL_TOOL`, `CONNECTOR_TOOL_DEFINITIONS`, `catalogFromOverlay`, `requestCaller`, `createConnectorHandlers`, and `textOutcome`.
- `services/ultrathink/mcp/transport.ts` exports `DEFAULT_ALLOWED_ORIGINS`, `originAllowed`, `resolveProtocolVersion`, and `validateModernRequest`.

## Contracts

- `loadCommandCatalog` in `services/ultrathink/mcp/commands.ts` scans `commands/*.md`, `skills/<​name>/SKILL.md`, and `hosts/grok-bot/skills/<​name>/SKILL.md`, canonicalizes names with `toPromptName`, and throws `CatalogDriftError` listing all problems when files lack overlay entries, overlay keys lack sources, prompt or tool names collide, overlay keys are non-canonical, or entries fail `validateEntry`. Alias targets must exist and be native or passthrough; unsupported entries require `reason` and `instead` and must not carry prompt arguments; other states require `summary` and an arguments list.
- `loadCatalogWithFallback` in `services/ultrathink/mcp/connector-host.ts` falls back to `catalogFromOverlay` only when both `commands` and `skills` directories are absent; other errors from `loadCommandCatalog` propagate. `isAbsent` rethrows non-`ENOENT` stat failures.
- `toPromptName` lowercases, strips a leading `/` and `ultrathink:` prefix, replaces characters outside `[a-z0-9_-]` with `-`, collapses repeats, trims `-`/`_`, and throws on an empty result. `resolveCommand` accepts overlay names with or without the `ultrathink-` prefix, returns `help` for `help`, and otherwise returns suggestions from substring matches, edit distance ≤3, or supported commands.
- `validateToolDefinitions` in `services/ultrathink/mcp/definitions.ts` enforces name pattern `^[a-zA-Z0-9_-]{1,64}$`, uniqueness, non-empty descriptions ≤1024 characters, rejection of absolute paths, stack frames, and secret-like patterns in descriptions, allowed schema keywords, forbidden root combinators and `$schema`/`$ref`/`$defs`, required-in-properties, bounds ordering, default type/enum/bounds checks, root `additionalProperties: false`, boolean annotations, record `_meta`, and successful `compileSchema`. `assertToolDefinitions` throws `ToolDefinitionError` with all violations.
- `compileSchema` in `services/ultrathink/mcp/validate.ts` throws `SchemaCompileError` for non-object schemas, depth >32, unknown keywords, invalid types, bounds, enums, required entries, or `additionalProperties`. The returned validator returns `{ok:false,path,reason}` instead of throwing on validation failure, using path root `arguments`.
- `handleMcpPayload` in `services/ultrathink/mcp/mcp.ts` returns `null` for notifications and client responses, rejects batches for protocol versions ≥`2025-06-18`, rejects empty batches and batches >`MAX_BATCH_MESSAGES` (8), requires string or integer request ids, validates id/method and per-method text parameters for length and control characters, and maps method-not-found to HTTP 404 only for `MODERN_PROTOCOL_VERSION`. `tools/call` looks up tools from `toolDefinitions(serverPlanning)`, treats missing `arguments` as `{}`, rejects non-object arguments as an `invalid_arguments` tool result, runs the compiled schema validator before `host.call`, and converts malformed host outcomes or thrown errors to `-32603` without returning error detail.
- `renderPrompt` in `services/ultrathink/mcp/prompts.ts` rejects unknown prompts, validates arguments against overlay specs (required missing/blank/non-string fails, optional blank is skipped, values >`MAX_ARGUMENT_CHARS` fail), and renders unsupported commands as an explanation message rather than an error. `promptDefinitions` excludes unsupported commands.
- `createResourceRegistry` in `services/ultrathink/mcp/resources.ts` throws on the first invalid descriptor: non-`ui:​//` or control/whitespace URI, duplicate URI, empty name, non-string title/description, mime type other than `UI_RESOURCE_MIME_TYPE`, non-function `html`, non-object `meta`, empty HTML, or HTML >`MAX_UI_HTML_BYTES`. `read` returns `invalid_uri` or `not_found` as data and re-runs `renderHtml` on every read.
- `createToolHost` in `services/ultrathink/mcp/tool-host.ts` returns `not_found` for explicit-session tools when `sessionVisibleTo` denies the caller, returns `disabled` for `ultrathink_uplift` without a planner and for cancel without `planner.cancel`, returns `session_conflict` when `ultrathink_plan` names a server-planner session, and records each finished server plan once via a set capped at 2000 entries.
- Handlers in `services/ultrathink/mcp/tools-connector.ts` validate `detail`, `node` length, session id form and visibility, `limit` finiteness, command presence, and `args` length ≤`MAX_ARGUMENT_CHARS`; graph text truncates node sections after `MAX_DETAIL_CHARS`.
- `originAllowed` in `services/ultrathink/mcp/transport.ts` allows absent/empty origins, rejects the literal handling that fails normalization and any normalized origin not in the allowlist. `resolveProtocolVersion` defaults an absent header to `DEFAULT_PROTOCOL_VERSION` and rejects unsupported versions. `validateModernRequest` returns `null` for non-request or invalid envelopes and otherwise checks `_meta` protocol version/client capabilities, header version/method match, and decoded `mcp-name` match for `tools/call`, `prompts/get`, and `resources/read`.

## Connections

- `services/ultrathink/mcp/commands.ts` depends on `node:fs`, `node:path`, and `node:url` to scan plugin files under `REPOSITORY_ROOT`.
- `services/ultrathink/mcp/connector-host.ts` depends on `../ui/graph-app.ts` for `GRAPH_APP_URI`, `GRAPH_APP_MIME`, `graphAppHtml`, and `graphAppResourceMeta`.
- `services/ultrathink/mcp/mcp.ts` depends on `../../../package.json`, `../obs/log.ts`, `../security/events.ts`, `../security/validation.ts`, `../../../src/shared.ts`, and `../../../src/redact.ts`. `services/ultrathink/mcp/definitions.ts` and `services/ultrathink/mcp/validate.ts` depend on `../../../src/shared.ts`.
- `services/ultrathink/mcp/tool-host.ts` and `services/ultrathink/mcp/tools-connector.ts` depend on `../engine/headless.ts`, `../engine/journal.ts`, `../engine/plan-view.ts`, `../engine/sessions.ts`, and `../engine/graph-view.ts`; `tools-connector.ts` also depends on `../obs/context.ts`, `../obs/log.ts`, and `../ui/graph-app.ts`.

## Review notes

- When adding or renaming a command, check the plugin files, `COMMAND_OVERLAY`, `CONNECTOR_NATIVE_NAMES`, prompt rendering in `services/ultrathink/mcp/prompts.ts`, and command dispatch in `services/ultrathink/mcp/tools-connector.ts` together; `loadCommandCatalog` is designed to fail on drift.
- When adding a tool, check its definition against `validateToolDefinitions`, its schema against the subset `compileSchema` accepts, its presence in `toolDefinitions` server/client filtering, and its handler in `createToolHost` or `createConnectorHandlers`.
- When changing protocol handling, check version string ordering, batch rules, modern versus legacy status and error-code mapping, and the `resultType`/`ttlMs`/`cacheScope` additions for `MODERN_PROTOCOL_VERSION` in `services/ultrathink/mcp/mcp.ts`.
- When changing session access, check every explicit-session tool path and graph/session lookup for the `not_found` behaviour on invisible sessions and the caller derived by `requestCaller`.
- When changing resources, check descriptor validation, `structuredClone` of meta in `list` and `read`, and that `html()` is re-rendered and re-checked on each read.

<!-- openwiki:generated -->

## Used by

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
