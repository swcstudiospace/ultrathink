<!-- openwiki:v1 {"module":"plugins","sourcesHash":"f90dc66fece90ed344e667113caeb5e4d9b2fecd985cc96b895184614c022303","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["plugins/ultrathink-connector/package.sh","plugins/ultrathink-opencode/package.sh","plugins/ultrathink-opencode/src/index.ts","plugins/ultrathink-opencode/src/mcp-target.ts","plugins/ultrathink-opencode/src/server.ts","plugins/ultrathink-opencode/src/tools.ts","plugins/ultrathink-opencode/src/transport.ts","plugins/ultrathink-opencode/src/uplift-hook.ts"]} -->
# plugins

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module packages two Ultrathink plugins and implements the OpenCode plugin that forwards planning tool calls to a remote or local MCP server.

## Interface

- `plugins/ultrathink-connector/package.sh` and `plugins/ultrathink-opencode/package.sh` are shell entry points that print the created archive path on success: `dist/ultrathink-connector-<​version>.zip` and `dist/<​package>-<​version>.zip` respectively.
- `plugins/ultrathink-opencode/src/index.ts` re-exports the default export from `./server.js`.
- `plugins/ultrathink-opencode/src/server.ts` exports `UltrathinkPluginOptions` and a default `Plugin.define` object with `id: "ultrathink"` and an async `setup(ctx)`; `setup` uses `ctx.mcp`, `ctx.tool`, `ctx.skill`, `ctx.command`, `ctx.session`, and `ctx.storage`.
- `plugins/ultrathink-opencode/src/mcp-target.ts` exports `DEFAULT_REMOTE_URL`, `McpTarget`, `McpTargetOptions`, `defaultLocalCommand`, `validateRemoteUrl`, and `resolveMcpTarget`; `resolveMcpTarget` and `defaultLocalCommand` are called from `plugins/ultrathink-opencode/src/server.ts`.
- `plugins/ultrathink-opencode/src/tools.ts` exports `JsonRpcRequest`, `JsonRpcResponse`, `McpToolDefinition`, `buildToolsCall`, `buildToolsList`, `parseToolDefinition`, `parseToolsList`, and `formatToolResult`; these are called from `plugins/ultrathink-opencode/src/server.ts` and typed in `plugins/ultrathink-opencode/src/transport.ts`.
- `plugins/ultrathink-opencode/src/transport.ts` exports `RemoteTarget`, `LocalTarget`, `remoteCall`, and `StdioMcp` with `launch`, `running`, `nextRequestId`, `request`, and `close`; these are called from `plugins/ultrathink-opencode/src/server.ts`.
- `plugins/ultrathink-opencode/src/uplift-hook.ts` exports `UltrathinkStatus`, `UltrathinkStamp`, `PromptHookEvent`, `PromptHookCaller`, `PromptHookStorage`, `PromptHookDeps`, `PromptHookOutcome`, `MAX_RESULT_POLLS`, `RESULT_WAIT_SECONDS`, `METADATA_KEY` (value shown as redacted), `COMMAND_TEMPLATE_PREFIXES`, `readStamp`, `hasUltrathinkStamp`, `isCommandTemplateText`, `shouldSkip`, `skipReason`, `dedupeKey`, `parseStartResult`, `parseResultText`, `buildPlanAppend`, `buildClientInstruction`, `buildAppend`, and `handlePromptHook`; `handlePromptHook` is called from the prompt hook registered in `plugins/ultrathink-opencode/src/server.ts`.

## Contracts

- Both `package.sh` scripts run with `set -eu`, exit `1` with a stderr message if the manifest or any required file is missing, and exit `1` if the extracted `version` is empty or contains characters outside `[0-9A-Za-z.+-]`; the OpenCode script applies the same check to the unscoped package name.
- Both scripts build the file list from fixed entries plus `find` output, sort it, and exclude names matching `*.test.*` and dot-paths as written in each script; existing target archives are removed before packing.
- `validateRemoteUrl` in `plugins/ultrathink-opencode/src/mcp-target.ts` throws unless the trimmed value matches its `http(s)` pattern and has no `@​` in the authority, and throws for `http:​//` unless the host is `localhost`, `127.0.0.1`, or `::1`.
- `resolveMcpTarget` throws on a mode other than `"remote"` or `"local"`, prefers explicit options over `ULTRATHINK_MCP_MODE`/`ULTRATHINK_MCP_URL`, and otherwise returns the remote default URL after validation.
- `buildToolsCall` throws on an empty or whitespace-only tool name; `parseToolDefinition` throws on a non-object body, a missing or blank string `name`, or a non-object `inputSchema`; `parseToolsList` throws when no tools array is present.
- `formatToolResult` throws the JSON-RPC error as `MCP tools/call failed (<​code>): <​message>`, throws on `isError: true` with text truncated to 500 characters, and otherwise joins only `text` blocks with newlines.
- `remoteCall` aborts after `timeoutMs` or 120000 ms, throws on fetch failure, on a non-OK HTTP status, and on a body whose `jsonrpc` is not `"2.0"`; it sends only `content-type` and `accept` headers as written.
- `StdioMcp.launch` throws on an empty command; `request` throws after `close()` or when stdin is not writable; `close()` rejects all pending calls, clears them, and kills the child.
- `handlePromptHook` returns `skipped` for stamped, empty, template, or duplicate inputs as defined by `skipReason` and storage lookup, polls `ultrathink_result` at most `maxResultPolls` or `MAX_RESULT_POLLS` (4) times, appends only at the end of `prompt.text`, stamps metadata in all non-skipped paths shown, and on caught errors stamps and returns `failed` without modifying `prompt.text` in the paths shown before any append.
- In `plugins/ultrathink-opencode/src/server.ts`, failure of `listMcpTools` logs a warning and registers no native tools; failure to read `SKILL.md` logs a warning and skips skill registration; the returned cleanup disposes the hook registration and any created caller.

## Connections

- `plugins/ultrathink-opencode/src/server.ts` depends on `@​opencode/plugin`, on `resolveMcpTarget`, `buildToolsCall`, `formatToolResult`, `parseToolsList`, `handlePromptHook`, `remoteCall`, and `StdioMcp` from sibling modules, on `process.env`, and on a dynamic import of `node:fs/promises` to read `../skills/ultrathink-opencode/SKILL.md`.
- `plugins/ultrathink-opencode/src/transport.ts` depends on the global `fetch`, `AbortController`, `TextDecoder`, `Promise.withResolvers`, and `Bun.spawn`.
- `plugins/ultrathink-opencode/src/mcp-target.ts` depends on `process.platform` and `process.execPath` by default; `plugins/ultrathink-opencode/src/tools.ts` and `plugins/ultrathink-opencode/src/uplift-hook.ts` perform no I/O in the code shown.
- The connector script packs `.claude-plugin/plugin.json`, `.mcp.json`, `README.md`, top-level `commands/*.md`, and `skills/` files; the OpenCode script packs `package.json`, `opencode.example.json`, `README.md`, `src/`, top-level `commands/*.md`, and `skills/` files.

## Review notes

- Check that any new file type intended for distribution is matched by the `find` expressions in both `package.sh` scripts, and that `*.test.*` and dot-path exclusions still match the intended set.
- Check that `COMMAND_TEMPLATE_PREFIXES` in `plugins/ultrathink-opencode/src/uplift-hook.ts` still matches every template string in `COMMANDS` in `plugins/ultrathink-opencode/src/server.ts`; a drifted prefix changes which prompts the hook skips.
- Check precedence and validation together when touching `plugins/ultrathink-opencode/src/mcp-target.ts`: option values, environment values, mode validation, and URL validation interact in one function.
- Check byte-determinism claims separately per script: the OpenCode script pins mtime, permissions, and compression in its `python3` path but its `zip` fallback does not, while the connector script makes no such pinning in either path.
- Check lifecycle changes against `StdioMcp.close`, the lazy single `caller` in `plugins/ultrathink-opencode/src/server.ts`, and the separate short-lived `StdioMcp` launched by `listMcpTools` for local targets.

<!-- openwiki:generated -->

## Used by

- `scripts/onboard.ts`

## Files

- `plugins/ultrathink-connector/package.sh`
- `plugins/ultrathink-opencode/package.sh`
- `plugins/ultrathink-opencode/src/index.ts`
- `plugins/ultrathink-opencode/src/mcp-target.ts`
- `plugins/ultrathink-opencode/src/server.ts`
- `plugins/ultrathink-opencode/src/tools.ts`
- `plugins/ultrathink-opencode/src/transport.ts`
- `plugins/ultrathink-opencode/src/uplift-hook.ts`
