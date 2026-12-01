# Ultrathink OpenCode plugin

Plans a request from OpenCode with ultrathink: a wave tree, a Graph of Thought diagram and clarifying questions, each with a default. The plugin registers the MCP server, mirrors its tools as native OpenCode tools, and adds the `/ultrathink` commands. It never plans by itself; the MCP server plus the model in the session do the planning.

Data: the request text you give a command goes to the MCP server, and the plan comes back. The plugin stores nothing itself and contains no key, header or token.

## Install

### From npm

Add the scoped package to the `plugin` array in your OpenCode config (`~/.config/opencode/opencode.json` or `./opencode.json`). OpenCode installs npm plugins from the registry on startup:

```json
{
	"$schema": "https://opencode.ai/config.json",
	"plugin": ["@swcstudio/ultrathink"]
}
```

Then copy the `mcp` entries from `opencode.example.json` into the same config, keeping exactly one of the two entries enabled, and run `/ultrathink-status` to confirm the plugin loaded.

### From a clone

1. Copy `opencode.example.json` into your OpenCode config (`~/.config/opencode/opencode.json` or `./opencode.json`) and keep exactly one of the two `mcp` entries enabled.
2. Point OpenCode at this plugin directory (see the `plugin` line in the example).
3. Start OpenCode and run `/ultrathink-status` to confirm the plugin loaded.

## Remote mode (default)

`ultrathink` points at the operator's hosted endpoint `https://ultrathink.swcstudio.space/mcp` over Streamable HTTP. No credentials are stored or sent: the package has no header, key or token field anywhere, the transport sends only content-type/accept, and the endpoint speaks MCP unauthenticated, same as the Claude connector's `.mcp.json`. To use your own deployment, set `mcpUrl` (or `ULTRATHINK_MCP_URL`) to `https://<your-host>/mcp` and keep the config free of keys and headers: everyone who receives it can read it. URLs with embedded userinfo and plain-http outside loopback are refused.

## Local mode

`ultrathink-local` spawns the repo's connector entry (the stdio MCP server: the client model plans through the same tools the hosted server offers) with no network access at all. On POSIX the plugin spawns `bin/ultrathink-connector` directly; on Windows it runs `services/ultrathink/stdio/main.ts` under bun instead. Set `mcpMode` to `local` (or `ULTRATHINK_MCP_MODE=local`); `localCommand` overrides the spawn command and `localCwd` its working directory. Resolution precedence is explicit options, then `ULTRATHINK_MCP_URL` / `ULTRATHINK_MCP_MODE`, then the remote default.

## Verify in one command

In the OpenCode TUI, run:

```
/ultrathink-status
```

It reports the planning mode, ceilings and recent sessions through the live MCP target. If the plugin is misconfigured you get one line: which target failed and why.

## License

AGPL-3.0-or-later, as the rest of the repository.
