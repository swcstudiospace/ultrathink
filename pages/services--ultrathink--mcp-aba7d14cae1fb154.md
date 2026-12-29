<!-- openwiki:v1 {"module":"services/ultrathink/mcp","sourcesHash":"13aad0550af01c5c8891b4affd87dce5a25aa9c52e8c070d86c7b5a5a5de70a8","sourceSha":"3ddf5085b2915fb047011666b10783f2e987fd13","sources":["services/ultrathink/mcp/commands.ts","services/ultrathink/mcp/connector-host.ts","services/ultrathink/mcp/definitions.ts","services/ultrathink/mcp/mcp.ts","services/ultrathink/mcp/prompts.ts","services/ultrathink/mcp/resources.ts","services/ultrathink/mcp/tool-host.ts","services/ultrathink/mcp/tools-connector.ts","services/ultrathink/mcp/transport.ts","services/ultrathink/mcp/validate.ts"]} -->
# services/ultrathink/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the hosted MCP connector surface for ultrathink, exposing its planning tools, slash-command prompts, and graph UI resource over JSON-RPC.

## Interface

- `services/ultrathink/mcp/commands.ts` exports `COMMAND_OVERLAY`, `CONNECTOR_NATIVE_NAMES`, `MAX_ARGUMENT_CHARS`, `REPOSITORY_ROOT`, `overlayEntry`, `toPromptName`, `toToolName`, `resolveCommand`, `helpText`, `parseFrontmatter`, `loadCommandCatalog`, and `CatalogDriftError`; `loadCommandCatalog` scans `commands/*.md`, `skills/*/SKILL.md`, and `hosts/grok-bot/skills/*/SKILL.md` under a root.
- `services/ultrathink/mcp/connector-host.ts` exports `defaultGraphResources` and `loadCatalogWithFallback`, shared by transports before constructing a host.
- `services/ultrathink/mcp/mcp.ts` exports `handleMcpPayload`, `toolDefinitions`, `TOOL_DEFINITIONS`, protocol-version constants, and the `ToolDefinition`, `ToolOutcome`, `McpToolHost`, and `McpContext` types; it dispatches `initialize`, `server/discover`, `ping`, `tools/list`, `tools/call`, `prompts/list`, `prompts/get`, `resources/list`, `resources/templates/list`, and `resources/read`.
- `services/ultrathink/mcp/tool-host.ts` exports `createToolHost` and `toOutcome`, dispatching planning, journal, graph, sessions, command, and cancel tools. `services/ultrathink/mcp/tools-connector.ts` exports `CONNECTOR_TOOL_DEFINITIONS`, `createConnectorHandlers`, `catalogFromOverlay`, `requestCaller`, `textOutcome`, and tool-name constants.
- `services/ultrathink/mcp/prompts.ts` exports `promptDefinitions` and `renderPrompt`. `services/ultrathink/mcp/resources.ts` exports `createResourceRegistry`, `UI_RESOURCE_MIME_TYPE`, and `MAX_UI_HTML_BYTES`. `services/ultrathink/mcp/definitions.ts` exports `validateToolDefinitions`, `assertToolDefinitions`, and `ToolDefinitionError`. `services/ultrathink/mcp/validate.ts` exports `compileSchema`, `validateAgainst`, `matchesType`, `isFiniteNumber`, `SCHEMA_TYPES`, `SCHEMA_KEYWORDS`, and `SchemaCompileError`. `services/ultrathink/mcp/transport.ts` exports `DEFAULT_ALLOWED_ORIGINS`, `originAllowed`, `resolveProtocolVersion`, and `validateModernRequest`.

## Contracts

- In `services/ultrathink/mcp/commands.ts`, `loadCommandCatalog` throws `CatalogDriftError` aggregating all problems when file-defined or connector-native names lack overlay entries, overlay keys lack sources, prompt or tool names collide, overlay keys are non-canonical, or entries fail `validateEntry`: unsupported entries require `reason` and `instead` and forbid `arguments`; other states require `summary` and `arguments`; aliases require a native or passthrough target and non-aliases forbid `aliasOf`.
- `toPromptName` lowercases, strips a leading `/` and `ultrathink:` prefix, replaces characters outside `[a-z0-9_-]` with `-`, collapses repeats, trims `-`/`_`, and throws if empty. `overlayEntry` uses own properties only.
- In `services/ultrathink/mcp/mcp.ts`, batches are rejected with 400 for protocol versions `>= 2025-06-18`, empty batches get an invalid-request reply, and batches over `MAX_BATCH_MESSAGES` (8) are rejected before execution. Non-string or non-integer ids get 400; notifications and client responses get no reply. Tool arguments are compiled-schema validated before `host.call`; failures return an `invalid_arguments` tool result without calling the host. Malformed host outcomes throw and become `-32603`.
- In `services/ultrathink/mcp/definitions.ts` and `services/ultrathink/mcp/validate.ts`, tool names must match `^[a-zA-Z0-9_-]{1,64}$`, descriptions are length- and pattern-checked, root schemas require `additionalProperties: false`, several keywords are forbidden, and schemas outside the supported subset throw `SchemaCompileError` at compile time; compiled validators return `{ok:false, path, reason}` and do not throw.
- In `services/ultrathink/mcp/prompts.ts`, required prompt arguments that are missing, blank, or non-string are refused, values over `MAX_ARGUMENT_CHARS` are refused, and unsupported commands render an explanation result rather than an error. In `services/ultrathink/mcp/resources.ts`, descriptors with non-`ui:​//` URIs, wrong MIME type, duplicate URIs, or empty or oversized HTML throw at creation; `read` returns `not_found` or `invalid_uri` as data and re-renders HTML on each read.
- In `services/ultrathink/mcp/tool-host.ts`, session-scoped tools return `not_found` when `sessionVisibleTo` rejects the caller; `ultrathink_uplift` returns `disabled` without a planner.

## Connections

- `services/ultrathink/mcp/commands.ts` depends only on `node:fs`, `node:path`, and `node:url`. `services/ultrathink/mcp/connector-host.ts` depends on `../ui/graph-app.ts` and `services/ultrathink/mcp/tools-connector.ts`.
- `services/ultrathink/mcp/tool-host.ts` and `services/ultrathink/mcp/tools-connector.ts` depend on `../engine/headless.ts`, `../engine/journal.ts`, `../engine/sessions.ts`, `../engine/plan-view.ts`, `../engine/graph-view.ts`, `../obs/context.ts`, and `../obs/log.ts`.
- `services/ultrathink/mcp/mcp.ts` depends on `../../../package.json`, `../obs/log.ts`, `../security/events.ts`, `../security/validation.ts`, `../../../src/shared.ts`, `../../../src/substrate/tool-receipts.ts`, and `../../../src/redact.ts`. `services/ultrathink/mcp/definitions.ts` and `services/ultrathink/mcp/validate.ts` depend on `../../../src/shared.ts`.

## Review notes

- Check that any new plugin command file and its `COMMAND_OVERLAY` entry are added together, with state-specific fields satisfying `validateEntry`, and that alias targets are not aliases or unsupported.
- Check that tool schema changes pass both `assertToolDefinitions` at startup and the `compileSchema` subset in `services/ultrathink/mcp/validate.ts`, and that `additionalProperties: false` is preserved.
- Check protocol-version changes against batch handling, the modern-version `resultType`/`ttlMs` wrapping, and the resource-not-found error code split in `services/ultrathink/mcp/mcp.ts`.
- Check session-scoping changes in both `services/ultrathink/mcp/tool-host.ts` and `services/ultrathink/mcp/tools-connector.ts`, since visibility is enforced in each layer.
- Check that text-bearing tool results keep identical text in both content and `data.text`, as constructed by `textOutcome` and `toolResult`.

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
