<!-- openwiki:v1 {"module":"services/ultrathink/mcp","sourcesHash":"025720957c077fcbb14a58bc8180f1c7b48f38c0ac5895b34105dd6282c525d7","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["services/ultrathink/mcp/commands.ts","services/ultrathink/mcp/connector-host.ts","services/ultrathink/mcp/definitions.ts","services/ultrathink/mcp/mcp.ts","services/ultrathink/mcp/prompts.ts","services/ultrathink/mcp/resources.ts","services/ultrathink/mcp/tool-host.ts","services/ultrathink/mcp/tools-connector.ts","services/ultrathink/mcp/transport.ts","services/ultrathink/mcp/validate.ts"]} -->
# services/ultrathink/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the hosted MCP connector surface for ultrathink: its command catalog, tool and prompt definitions, JSON-RPC handling, UI resources, and transport guards.

## Interface

- `services/ultrathink/mcp/commands.ts` exports `COMMAND_OVERLAY`, `CONNECTOR_NATIVE_NAMES`, `MAX_ARGUMENT_CHARS`, `REPOSITORY_ROOT`, `overlayEntry`, `toPromptName`, `toToolName`, `resolveCommand`, `helpText`, `parseFrontmatter`, `CatalogDriftError`, and `loadCommandCatalog`, plus `CommandArgument`, `OverlayEntry`, `CatalogCommand`, `CommandCatalog`, and `CommandResolution` types.
- `services/ultrathink/mcp/mcp.ts` exports protocol constants, `TOOL_DEFINITIONS`, `toolDefinitions`, `handleMcpPayload`, and the `ToolDefinition`, `ToolOutcome`, `McpToolHost`, and `McpContext` types. `handleMcpPayload` dispatches to `host.call`, `promptDefinitions`/`renderPrompt` from `services/ultrathink/mcp/prompts.ts`, and `host.resources`.
- `services/ultrathink/mcp/prompts.ts` exports `promptDefinitions` and `renderPrompt`; `services/ultrathink/mcp/resources.ts` exports `createResourceRegistry`, `UI_RESOURCE_MIME_TYPE`, and `MAX_UI_HTML_BYTES`.
- `services/ultrathink/mcp/tool-host.ts` exports `createToolHost` and `toOutcome`; `services/ultrathink/mcp/tools-connector.ts` exports `CONNECTOR_TOOL_DEFINITIONS`, `GRAPH_TOOL`, `SESSIONS_TOOL`, `COMMAND_TOOL`, `CANCEL_TOOL`, `createConnectorHandlers`, `catalogFromOverlay`, `requestCaller`, and `textOutcome`.
- `services/ultrathink/mcp/connector-host.ts` exports `defaultGraphResources` and `loadCatalogWithFallback`; `services/ultrathink/mcp/definitions.ts` exports `validateToolDefinitions` and `assertToolDefinitions`; `services/ultrathink/mcp/validate.ts` exports `compileSchema`, `validateAgainst`, `matchesType`, and `SchemaCompileError`; `services/ultrathink/mcp/transport.ts` exports `originAllowed`, `resolveProtocolVersion`, and `validateModernRequest`.

## Contracts

- `loadCommandCatalog` in `services/ultrathink/mcp/commands.ts` throws `CatalogDriftError` aggregating all problems when file-derived names and `COMMAND_OVERLAY` disagree, names collide after prompt/tool normalization, overlay keys are non-canonical, or entries are malformed. Unsupported entries require `reason` and `instead` and forbid `arguments`; other states require `summary` and `arguments`; aliases require a non-alias, non-unsupported target.
- `loadCatalogWithFallback` in `services/ultrathink/mcp/connector-host.ts` falls back to `catalogFromOverlay` only when both `commands` and `skills` are absent under the root; other `statSync` failures and catalog errors propagate.
- `assertToolDefinitions` in `services/ultrathink/mcp/definitions.ts` throws `ToolDefinitionError` listing every violation: bad or duplicate names, empty or over-1024-character descriptions, schema keywords outside the allowed set, root `additionalProperties` not `false`, invalid `required`/`enum`/bounds/defaults, and schemas `compileSchema` rejects.
- `compileSchema` in `services/ultrathink/mcp/validate.ts` throws `SchemaCompileError` for unsupported keywords, invalid types/bounds, or nesting beyond depth 32; the returned validator returns `{ok:false, path, reason}` instead of throwing.
- `handleMcpPayload` in `services/ultrathink/mcp/mcp.ts` returns `null` for notifications and client responses, refuses batches from `2025-06-18` onward and batches over `MAX_BATCH_MESSAGES` (8), requires string-or-integer ids, validates tool arguments against the compiled schema before calling the host, and maps host failures to `-32603` without detail in the reply. Malformed host outcomes throw inside `toolResult`.
- `renderPrompt` in `services/ultrathink/mcp/prompts.ts` refuses missing, blank, non-string, or over-`MAX_ARGUMENT_CHARS` required arguments; unsupported commands render an explanation with `ok:true`; unknown names return `ok:false`.
- `createResourceRegistry` in `services/ultrathink/mcp/resources.ts` throws on the first invalid descriptor, duplicate `ui:​//` URI, wrong MIME type, or empty/oversized HTML; `read` returns `not_found`/`invalid_uri` as data for bad URIs but re-runs HTML validation on every read.
- Session-scoped tools in `services/ultrathink/mcp/tool-host.ts` and `services/ultrathink/mcp/tools-connector.ts` return `not_found` when `sessionVisibleTo` rejects the caller, and `ultrathink_uplift`/`ultrathink_cancel` return `disabled` when no planner or cancel function is present.

## Connections

- `services/ultrathink/mcp/commands.ts` reads `commands/*.md`, `skills/*/SKILL.md`, and `hosts/grok-bot/skills/*/SKILL.md` via `node:fs`, `node:path`, and `node:url`.
- `services/ultrathink/mcp/tool-host.ts` and `services/ultrathink/mcp/tools-connector.ts` depend on `../engine/headless.ts`, `../engine/journal.ts`, `../engine/sessions.ts`, `../engine/plan-view.ts`, and `../engine/graph-view.ts`; `services/ultrathink/mcp/connector-host.ts` and `services/ultrathink/mcp/tools-connector.ts` depend on `../ui/graph-app.ts`.
- `services/ultrathink/mcp/mcp.ts` depends on `../obs/log.ts`, `../security/events.ts`, `../security/validation.ts`, `../../../src/shared.ts`, and `../../../src/redact.ts`; `services/ultrathink/mcp/definitions.ts` type-imports `ToolDefinition` from `services/ultrathink/mcp/mcp.ts` to avoid a runtime cycle.

## Review notes

- Check that any new plugin command file, skill file, or connector-native name gets a matching `COMMAND_OVERLAY` entry in `services/ultrathink/mcp/commands.ts`, and that alias targets stay native or passthrough.
- Check that schema changes stay inside the subset both `services/ultrathink/mcp/definitions.ts` and `services/ultrathink/mcp/validate.ts` accept, and that new tools appear in `toolDefinitions` filtering for server-planning mode.
- Check that new session-taking tools are added to `EXPLICIT_SESSION_TOOLS` in `services/ultrathink/mcp/tool-host.ts` or the equivalent visibility check in `services/ultrathink/mcp/tools-connector.ts`.
- Check protocol changes against the string-ordered version comparisons, batch handling, and modern-version `resultType`/`ttlMs` wrapping in `services/ultrathink/mcp/mcp.ts`, and against header checks in `services/ultrathink/mcp/transport.ts`.
- Check that text-bearing tool results keep the same text in both `data.text` and content, as `textOutcome` in `services/ultrathink/mcp/tools-connector.ts` and `ultrathink_result` handling in `services/ultrathink/mcp/tool-host.ts` do.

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
