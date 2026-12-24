<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki","sourcesHash":"1ea187a04ceed2c0aa07a9cb04d1a05debaf007368323864bf36f6f07db6b079","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["kb/src/OpenDeepWiki/GlobalUsing.cs","kb/src/OpenDeepWiki/Program.cs","kb/src/OpenDeepWiki/Properties/AssemblyInfo.cs"]} -->
# kb/src/OpenDeepWiki

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the executable entry point and composition root for the OpenDeepWiki web application in `kb/src/OpenDeepWiki`.

## Interface

`kb/src/OpenDeepWiki/Program.cs` is a top-level program: it builds a `WebApplication`, registers services, configures the HTTP pipeline, maps endpoints, initializes the database, and calls `app.Run()`. It has no exported types; its local functions are `BuildClientPartitionKey(HttpContext)`, `LoadEnvFile(IConfigurationBuilder)`, `NormalizeEnvKey(string)`, and `ResolveJwtSecret(string?, string?, IHostEnvironment)`.

HTTP surface directly mapped here: `GET /health` returns `{ status, timestamp }`; in Development only, OpenAPI and Scalar at `/v1/scalar`; when MCP is enabled, MCP at `/api/mcp` and `/api/mcp/{owner}/{repo}`, plus OAuth metadata/endpoints when MCP OAuth is configured. All other routes are delegated to mapping extensions including `MapMiniApis`, `MapRepositoryUploadEndpoints`, `MapAuthEndpoints`, `MapApiKeyEndpoints`, `MapOAuthEndpoints`, `MapAdminEndpoints`, `MapGitHubImportEndpoints`, `MapOrganizationEndpoints`, `MapChatAssistantEndpoints`, `MapChatAppEndpoints`, `MapEmbedEndpoints`, `MapSystemEndpoints`, `MapIncrementalUpdateEndpoints`, `MapBranchGenerationEndpoints`, and `MapMcpProviderEndpoints`.

`kb/src/OpenDeepWiki/GlobalUsing.cs` adds one global using: `Making.AspNetCore`. `kb/src/OpenDeepWiki/Properties/AssemblyInfo.cs` grants `InternalsVisibleTo("OpenDeepWiki.Tests")`.

## Contracts

JWT signing key is resolved through `ResolveJwtSecret`: the key must be non-empty, at least 32 characters, and not equal to any of the three listed known-insecure values. In Development, a missing or invalid key is replaced by a Base64 string from 48 random bytes; in other environments it throws `InvalidOperationException`. Token validation enforces issuer signing key, issuer, audience, and lifetime, with `ClockSkew = TimeSpan.Zero`. Authorization defines one policy, `AdminOnly`, requiring role `Admin`.

`LoadEnvFile` checks, in order, `.env` in the current directory, `AppContext.BaseDirectory`, and the user profile folder, and loads only the first file found. It skips blank lines and `#` comments, ignores lines without `=` after position 0, trims key and value, strips one pair of matching surrounding single or double quotes, sets each entry as an environment variable, and adds the entries to configuration in memory. `NormalizeEnvKey` maps `LOCAL_IMPORT_ROOT` (case-insensitive) to `RepositoryAnalyzer:AllowedLocalPathRoots:0` and replaces `__` with `:` in other keys.

A global partitioned rate limiter is registered with rejection status 429, `RetryAfter: 10`, token-bucket replenishment every 10 seconds, and queue limit 0, partitioned by client IP plus authenticated user name when present via `BuildClientPartitionKey`. However, `app.UseRateLimiter()` is commented out in the pipeline shown.

MCP is enabled unless `MCP_ENABLED` is false. Its per-session repository scope is taken from path segments `api/mcp/{owner}/{repo}` when present, otherwise from query `owner` and `repo` (falling back to `name`), URL-unescaped, and stored via `McpRepositoryScopeAccessor.SetScope`. MCP OAuth services and endpoints are added only when both a Google client ID and client secret are configured.

Startup is wrapped in `try/catch/finally`: exceptions log `Log.Fatal`, and `Log.CloseAndFlushAsync()` always runs.

## Connections

Depends on ASP.NET Core authentication/authorization, JWT bearer, rate limiting, Serilog, Scalar, and internal namespaces for agents, cache, chat, MCP, endpoints, infrastructure, and services covering admin, AI, auth, GitHub, Graphify, mind maps, notifications, OAuth, organizations, prompts, recommendation, repositories, translation, user profile, and wiki generation. It registers hosted workers for repository processing, branch generation, translation, mind maps, Graphify artifacts, incremental updates, MCP statistics aggregation, and conditionally MCP OAuth cleanup. Before `app.Run()`, it creates a scope, runs `DbInitializer.InitializeAsync`, then applies database system settings onto `WikiGeneratorOptions` via `SystemSettingDefaults.ApplyToWikiGeneratorOptions`.

## Review notes

Check any change to JWT key resolution, token validation flags, `ClockSkew`, or the `AdminOnly` policy for auth bypass or token rejection effects. Check pipeline ordering: CORS `AllowAll` allows any origin predicate, any method/header, and credentials; forwarded headers are configured after CORS and static files; authentication/authorization run before endpoint mapping, while the registered rate limiter is not wired into the pipeline. Verify `.env` precedence, quote handling, and `LOCAL_IMPORT_ROOT`/`__` key mapping when configuration changes. Verify MCP enablement, OAuth gating on Google credentials, and owner/repo scope parsing for both path and query forms. Confirm database initialization and settings overlay still run before `app.Run()`, and that service lifetimes (singleton versus scoped) match usage, especially scope-factory-based singletons and background workers.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/GlobalUsing.cs`
- `kb/src/OpenDeepWiki/Program.cs`
- `kb/src/OpenDeepWiki/Properties/AssemblyInfo.cs`
