<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki","sourcesHash":"d83faceb3a9608aed8e37b0acba7e911037618eb7ca7e2a677b4247c85f17055","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/GlobalUsing.cs","kb/src/OpenDeepWiki/Program.cs","kb/src/OpenDeepWiki/Properties/AssemblyInfo.cs"]} -->
# kb/src/OpenDeepWiki

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the ASP.NET Core host bootstrap for OpenDeepWiki, wiring configuration, authentication, services, middleware, and HTTP endpoints at startup.

## Interface

`kb/src/OpenDeepWiki/Program.cs` contains top-level startup statements executed as the application entry point; it defines no public types. It registers services on `WebApplicationBuilder.Services`, builds the app, maps endpoints including `MapMiniApis`, `MapRepositoryUploadEndpoints`, `MapAuthEndpoints`, `MapApiKeyEndpoints`, `MapOAuthEndpoints`, `MapAdminEndpoints`, `MapGitHubImportEndpoints`, `MapOrganizationEndpoints`, `MapChatAssistantEndpoints`, `MapChatAppEndpoints`, `MapEmbedEndpoints`, `MapSystemEndpoints`, `MapIncrementalUpdateEndpoints`, `MapBranchGenerationEndpoints`, `MapMcpProviderEndpoints`, conditional `MapMcp`, and `GET /health` returning `{ status, timestamp }`. Its local functions are `BuildClientPartitionKey`, `LoadEnvFile`, `NormalizeEnvKey`, and `ResolveJwtSecret`, each called only within the same file. `kb/src/OpenDeepWiki/GlobalUsing.cs` adds a global `using Making.AspNetCore;`. `kb/src/OpenDeepWiki/Properties/AssemblyInfo.cs` grants `InternalsVisibleTo("OpenDeepWiki.Tests")`.

## Contracts

Startup runs inside `try/catch/finally`: exceptions are logged via `Log.Fatal`, and `Log.CloseAndFlushAsync` always runs. `ResolveJwtSecret` accepts a secret only when non-empty, at least 32 characters, and not equal (ordinal) to any of three listed values; in Development it otherwise generates a 48-byte random Base64 secret, and in other environments it throws `InvalidOperationException`. JWT bearer validation sets `ValidateIssuerSigningKey`, `ValidateIssuer`, `ValidateAudience`, and `ValidateLifetime` to true with `ClockSkew = TimeSpan.Zero`; the `AdminOnly` policy requires role `Admin`. Middleware catches `UnsupportedWikiLanguageException` before the response has started and writes HTTP 400 with `{ error: true, message }`. `LoadEnvFile` uses the first existing `.env` among current directory, `AppContext.BaseDirectory`, and the user profile directory, skips blank and `#` lines and lines without `=` after position 0, strips matching surrounding single or double quotes, sets each raw key as an environment variable, and adds the normalized key to in-memory configuration. `NormalizeEnvKey` maps `LOCAL_IMPORT_ROOT` (case-insensitive) to `RepositoryAnalyzer:AllowedLocalPathRoots:0` and otherwise replaces `__` with `:`. The rate limiter is registered with rejection status 429 and a `Retry-After: 10` header on rejection, but the pipeline contains no active `UseRateLimiter` call. CORS policy `AllowAll` allows any origin predicate, method, and header, with credentials.

## Connections

`kb/src/OpenDeepWiki/Program.cs` depends on Serilog, Scalar.AspNetCore, JWT bearer and token-validation types, rate-limiting types, and OpenDeepWiki subsystems including `Agents`, `Cache.DependencyInjection`, `Chat`, `MCP`, `Endpoints`, `Infrastructure`, and `Services.*` for AI, auth, OAuth, GitHub, Graphify, chat, mind maps, notifications, organizations, prompts, recommendation, repositories, translation, MCP, user profile, and wiki. Conditional wiring depends on configuration: MCP is enabled unless `MCP_ENABLED` is false, MCP OAuth services and endpoints require Google client id and secret, and OpenAPI/Scalar are mapped only in Development. Startup creates a scope to run `DbInitializer.InitializeAsync` and `SystemSettingDefaults.ApplyToWikiGeneratorOptions`.

## Review notes

Check middleware order and conditional branches when editing `kb/src/OpenDeepWiki/Program.cs`: exception mapping, CORS, static files, forwarded headers, authentication, and authorization occur in that sequence before endpoint mapping. Recheck any change to secret resolution, `.env` precedence, or key normalization, since these affect configuration binding across services. Verify MCP scope extraction from `/api/mcp/{owner}/{repo}` path segments versus `owner`/`repo`/`name` query fallback. Confirm new service registrations match the lifetimes used by neighbouring registrations, and that endpoint mapping calls are not duplicated or placed after `app.Run()`.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/GlobalUsing.cs`
- `kb/src/OpenDeepWiki/Program.cs`
- `kb/src/OpenDeepWiki/Properties/AssemblyInfo.cs`
