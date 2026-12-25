<!-- openwiki:v1 {"module":"plugins/ultrathink-opencode","sourcesHash":"db4570c197f23c7dc94cf29b9436737b7fefddc487d1f21913d1f1d7ac6de105","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["plugins/ultrathink-opencode/package.sh","plugins/ultrathink-opencode/src/index.ts","plugins/ultrathink-opencode/src/mcp-target.ts","plugins/ultrathink-opencode/src/server.ts","plugins/ultrathink-opencode/src/tools.ts","plugins/ultrathink-opencode/src/transport.ts","plugins/ultrathink-opencode/src/uplift-hook.ts"]} -->
# plugins/ultrathink-opencode

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is an OpenCode plugin that connects OpenCode to an Ultrathink MCP server, exposing its tools, commands, skill and prompt-time planning inside OpenCode.

## Interface

`plugins/ultrathink-opencode/src/index.ts` re-exports the default export from `./server.js`. `plugins/ultrathink-opencode/src/server.ts` exports `UltrathinkPluginOptions` and defines a plugin with id `ultrathink` via `Plugin.define`; its `setup(ctx)` registers the MCP server, native tools, skill, commands and prompt hook, and returns an async dispose function. `plugins/ultrathink-opencode/src/mcp-target.ts` exports `DEFAULT_REMOTE_URL`, `McpTarget`, `McpTargetOptions`, `defaultLocalCommand`, `validateRemoteUrl` and `resolveMcpTarget`, all called from `server.ts`. `plugins/ultrathink-opencode/src/tools.ts` exports `JsonRpcRequest`, `JsonRpcResponse`, `McpToolDefinition`, `buildToolsCall`, `buildToolsList`, `parseToolDefinition`, `parseToolsList` and `formatToolResult`, used by `server.ts` and `plugins/ultrathink-opencode/src/transport.ts`. `plugins/ultrathink-opencode/src/transport.ts` exports `RemoteTarget`, `LocalTarget`, `remoteCall` and `StdioMcp` (`launch`, `request`, `close`, `running`, `nextRequestId`, `stderrLog`), used by `server.ts`. `plugins/ultrathink-opencode/src/uplift-hook.ts` exports the prompt-hook types, `MAX_RESULT_POLLS`, `RESULT_WAIT_SECONDS`, `METADATA_KEY`, `COMMAND_TEMPLATE_PREFIXES`, `readStamp`, `hasUltrathinkStamp`, `isCommandTemplateText`, `shouldSkip`, `skipReason`, `dedupeKey`, `parseStartResult`, `parseResultText`, `buildPlanAppend`, `buildClientInstruction`, `buildAppend` and `handlePromptHook`, called from `server.ts`. `plugins/ultrathink-opencode/package.sh` is a shell script that prints the path of a built zip archive.

## Contracts

`resolveMcpTarget` takes explicit options over `ULTRATHINK_MCP_URL` / `ULTRATHINK_MCP_MODE` over the remote default, and throws on any mode other than `remote` or `local`. `validateRemoteUrl` trims input, requires an `http(s)` URL matching its regex, rejects an `@​` in the authority, and rejects plain `http` unless the host is `localhost`, `127.0.0.1` or `::1`. `defaultLocalCommand` returns different command arrays for `win32` and other platforms. `buildToolsCall` throws on an empty or whitespace-only tool name. `parseToolDefinition` throws unless the entry is a non-array object with a non-empty string `name` and an object `inputSchema`; `parseToolsList` throws unless given an array or an object with a `tools` array. `formatToolResult` throws the server error as `MCP tools/call failed (code): message`, throws on `isError` results with text truncated to 500 characters, and otherwise joins text blocks with newlines. `remoteCall` aborts after `timeoutMs` or 120000 ms, throws on fetch failure, non-OK status, or a body that is not JSON-RPC 2.0. `StdioMcp.launch` throws on an empty command; `request` throws when closed or stdin is not writable, times out at the lower of the instance timeout and any per-call cap, and on timeout or write failure shuts the instance down, rejecting all pending calls and killing the child with `SIGKILL`. `handlePromptHook` returns `skipped` for stamped, empty or command-template prompts and for a message already present in storage, polls `ultrathink_result` at most `maxResultPolls` (default 4) times, and on any error stamps status `failed` without modifying `prompt.text` before an append. In `server.ts`, local startup times out after 30000 ms, a failed caller start is not cached, a caller whose `running` is false is replaced, and calls after disposal throw. `package.sh` runs with `set -eu`, exits 1 on a missing manifest or unusable name or version, and exits 1 if `package.json`, `opencode.example.json` or `README.md` is missing.

## Connections

`server.ts` imports `Plugin` from `@​opencode/plugin`, `resolveMcpTarget` from `mcp-target.ts`, helpers from `tools.ts`, `handlePromptHook` from `uplift-hook.ts`, and `remoteCall` and `StdioMcp` from `transport.ts`. It calls `ctx.mcp.transform`, `ctx.tool.transform`, `ctx.skill.transform`, `ctx.command.transform`, `ctx.session.hook`, `ctx.session.prompt` and `ctx.storage.get`/`set`, and dynamically imports `node:fs/promises` to read `../skills/ultrathink-opencode/SKILL.md` relative to the module. `transport.ts` uses global `fetch` for remote calls and `Bun.spawn`, `Bun.sleep` and `Promise.withResolvers` for the stdio child. `mcp-target.ts` reads `process.env` by default and derives local command paths from the plugin file URL, pointing at `../../bin/ultrathink-connector` or `../../services/ultrathink/stdio/main.ts`. `package.sh` reads `package.json` beside it and, when present, packs files under `src`, `commands` and `skills`, using `python3` if available and otherwise `zip`.

## Review notes

Check that `COMMANDS` templates in `server.ts` and `COMMAND_TEMPLATE_PREFIXES` in `uplift-hook.ts` stay aligned, since the hook skips prompts starting with those prefixes. Check that any new MCP mode, option or environment variable is handled in `resolveMcpTarget`, `UltrathinkPluginOptions` and the `setup` wiring together. Check that changes to tool registration preserve the caching, disposal and `running` replacement logic in `getCaller`, and that a failed `tools/list` still leaves the MCP entry registered with no native tools. Check that `parseToolsList` is still given the array extracted by `listMcpTools`, and that `StdioMcp` still rejects pending calls on exit, timeout, write failure and `close`. Check that `package.sh` still packs only the allowlist, excludes `*.test.*` and dot-paths, and keeps the `python3` and `zip` branches producing the same file list.

<!-- openwiki:generated -->

## Used by

- `scripts/onboard.ts`

## Files

- `plugins/ultrathink-opencode/package.sh`
- `plugins/ultrathink-opencode/src/index.ts`
- `plugins/ultrathink-opencode/src/mcp-target.ts`
- `plugins/ultrathink-opencode/src/server.ts`
- `plugins/ultrathink-opencode/src/tools.ts`
- `plugins/ultrathink-opencode/src/transport.ts`
- `plugins/ultrathink-opencode/src/uplift-hook.ts`
