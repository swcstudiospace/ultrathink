<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/MCP","sourcesHash":"5b1a9cc6e97a1402951adb2c2455dcf1efd989409e283db8a408b6957987778e","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/MCP/ApiKeyAuthenticationHandler.cs","kb/src/OpenDeepWiki/MCP/IMcpScopeProvider.cs","kb/src/OpenDeepWiki/MCP/McpAuthConfiguration.cs","kb/src/OpenDeepWiki/MCP/McpGlobalTools.cs","kb/src/OpenDeepWiki/MCP/McpOAuthServer.cs","kb/src/OpenDeepWiki/MCP/McpRepositoryTools.cs","kb/src/OpenDeepWiki/MCP/McpStatisticsAggregationService.cs","kb/src/OpenDeepWiki/MCP/McpUsageLoggingMiddleware.cs","kb/src/OpenDeepWiki/MCP/McpUserResolver.cs","kb/src/OpenDeepWiki/MCP/SseKeepAliveMiddleware.cs"]} -->
# kb/src/OpenDeepWiki/MCP

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the Model Context Protocol server surface: repository-scoped and global wiki tools, plus authentication, OAuth, logging, and connection keep-alive for MCP clients.

## Interface

- `kb/src/OpenDeepWiki/MCP/McpGlobalTools.cs`: `McpGlobalTools` exposes `[McpServerTool]` methods `ListRepositories`, `SearchRepositories`, `SearchDocs`, and `ReadDoc`, all returning JSON strings; filtering, ranking, routing, snippets, and document lookup are internal.
- `kb/src/OpenDeepWiki/MCP/McpRepositoryTools.cs`: `McpRepositoryTools` exposes `SearchDoc`, `GetRepoStructure`, and `ReadFile` as MCP tools; each obtains owner/repo from `McpRepositoryScopeAccessor.GetScope(mcpServer)` in `ValidateAndResolveRepositoryScope`.
- `kb/src/OpenDeepWiki/MCP/IMcpScopeProvider.cs`: `McpRepositoryScopeAccessor` provides `SetScope` and `GetScope` overloads for `McpServer` and `McpServerOptions`, using constants `ScopeKey`, `OwnerKey`, and `RepoKey`.
- `kb/src/OpenDeepWiki/MCP/ApiKeyAuthenticationHandler.cs`: `ApiKeyAuthenticationHandler` is an authentication handler whose only public member shown is its constructor; authentication runs through the overridden `HandleAuthenticateAsync`.
- `kb/src/OpenDeepWiki/MCP/McpAuthConfiguration.cs`: `McpAuthConfiguration` defines scheme/policy constants and extensions `AddMcpApiKeyAuth`, `AddMcpGoogleAuth`, and `MapProtectedResourceMetadata`.
- `kb/src/OpenDeepWiki/MCP/McpOAuthServer.cs`: `McpOAuthServer` provides `HandleAuthorizationServerMetadata`, `HandleAuthorize`, `HandleCallback`, `HandleToken`, and static `CleanupExpiredEntries`; `McpOAuthEndpoints.MapMcpOAuthEndpoints` routes them, and `McpOAuthCleanupService` periodically calls cleanup.
- `kb/src/OpenDeepWiki/MCP/McpUserResolver.cs`: `IMcpUserResolver`/`McpUserResolver` provide `ResolveUserAsync`, `GetAccessibleRepositoriesAsync`, and `CanAccessRepositoryAsync`, returning `McpUserInfo`/`McpRepositoryInfo`.
- `kb/src/OpenDeepWiki/MCP/McpUsageLoggingMiddleware.cs` and `kb/src/OpenDeepWiki/MCP/SseKeepAliveMiddleware.cs`: middleware classes plus `UseMcpUsageLogging` and `UseSseKeepAlive` extension methods.
- `kb/src/OpenDeepWiki/MCP/McpStatisticsAggregationService.cs`: `McpStatisticsAggregationService` is a `BackgroundService` with no public operations besides its constructor.

## Contracts

- `ApiKeyAuthenticationHandler.HandleAuthenticateAsync` returns `NoResult` for a missing/non-matching authorization header or non-matching token prefix, and `Fail` for a short token suffix, unknown key, hash mismatch (compared with `CryptographicOperations.FixedTimeEquals`), expired key, or missing/deleted user; success builds `NameIdentifier`, `Name`, `Email`, and `Role` claims and starts a fire-and-forget update of last-used fields whose exceptions are caught and logged as warnings.
- `McpRepositoryScopeAccessor.SetScope` throws for null server/options, clears scope when owner or repo is null/whitespace, and otherwise writes a nested owner/repo value; `EnsureExperimental` replaces `Capabilities.Experimental` with a new dictionary on each `SetScope` call.
- `McpOAuthServer.HandleAuthorize` rejects a missing redirect URI, any redirect URI outside its three-entry allowlist, and missing/non-`S256` PKCE with `400` JSON errors; pending authorizations expire after 10 minutes and authorization codes after 5 minutes. `HandleToken` consumes codes via `TryRemove`, rejects expired codes, mismatched supplied `client_id`/`redirect_uri`, and failed S256 verification.
- In `McpGlobalTools`, `SearchRepositories` and `SearchDocs` return an error JSON object for an empty query; relevance requires score > 0 plus a full-query match or at least two matched tokens; result counts are clamped (repositories 1–20, documents 1–50, list 1–200). `ReadDoc` returns an error JSON object when owner/repo/path are empty or no document matches.
- In `McpRepositoryTools`, all three tools return an error JSON object when scope is missing/blank; `GetRepoStructure` rejects a combined path that does not start with the repository workspace path (ordinal-ignore-case) and omits entries whose names start with `.`.

## Connections

- Tools and the API-key handler read through `IContext` from `kb/src/OpenDeepWiki/EFCore` (shown only as the imported namespace) using EF Core queries over repositories, branches, languages, doc catalogs/files, users, roles, API keys, providers, and model configs.
- `McpRepositoryTools` also depends on `AgentFactory`, `IAiProviderResolver`, `GitTool`, `RepositoryWorkspacePath`, and the local filesystem; `SearchDoc` streams an AI summary only when a model config resolves.
- `McpOAuthServer` depends on Google endpoints (`accounts.google.com`, `oauth2.googleapis.com`), `IHttpClientFactory`, `IConfiguration`, `IServiceScopeFactory`, and scoped `IJwtService`; `McpAuthConfiguration.AddMcpGoogleAuth` throws `InvalidOperationException` when no Google client ID is configured.
- `McpRepositoryScopeAccessor` depends on `ModelContextProtocol.Server` types and `System.Text.Json.Nodes`; middleware depends on `IMcpUsageLogService` and request/response state.

## Review notes

- Check any change to header/prefix parsing, hash comparison, expiry comparison (`<​ DateTime.UtcNow`), or role loading in `kb/src/OpenDeepWiki/MCP/ApiKeyAuthenticationHandler.cs`, and to the redirect allowlist, PKCE, single-use removal, or expiry checks in `kb/src/OpenDeepWiki/MCP/McpOAuthServer.cs`; OAuth state and codes are held in static in-memory dictionaries.
- Check scope representation changes against all handled shapes in `McpRepositoryScopeAccessor` (`JsonObject`, `IDictionary<​string, JsonNode?>`, `IDictionary<​string, object?>`, string dictionaries) and against the scope requirement error in `McpRepositoryTools`.
- Check changes to query clamping, tokenization (including CJK 2–3-character substrings), score weights/caps, and language fallback in `McpGlobalTools` and `McpRepositoryTools`; several paths load full document rows before in-memory scoring.
- Check path handling in `GetRepoStructure`/`ReadFile`, hidden-entry filtering, and workspace resolution when branch or filesystem code changes; `ReadFile` delegates reading to `GitTool.ReadAsync`, whose internals are not shown here.
- Check that fire-and-forget paths in `ApiKeyAuthenticationHandler`, `McpUsageLoggingMiddleware`, and the 25-second `: keep-alive` writer in `SseKeepAliveMiddleware` still handle disposal, cancellation, and write serialization.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/MCP/ApiKeyAuthenticationHandler.cs`
- `kb/src/OpenDeepWiki/MCP/IMcpScopeProvider.cs`
- `kb/src/OpenDeepWiki/MCP/McpAuthConfiguration.cs`
- `kb/src/OpenDeepWiki/MCP/McpGlobalTools.cs`
- `kb/src/OpenDeepWiki/MCP/McpOAuthServer.cs`
- `kb/src/OpenDeepWiki/MCP/McpRepositoryTools.cs`
- `kb/src/OpenDeepWiki/MCP/McpStatisticsAggregationService.cs`
- `kb/src/OpenDeepWiki/MCP/McpUsageLoggingMiddleware.cs`
- `kb/src/OpenDeepWiki/MCP/McpUserResolver.cs`
- `kb/src/OpenDeepWiki/MCP/SseKeepAliveMiddleware.cs`
