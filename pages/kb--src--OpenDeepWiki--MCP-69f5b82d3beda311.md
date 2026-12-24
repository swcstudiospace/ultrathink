<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/MCP","sourcesHash":"5216e3c3c37c798720977fb476341f56e41a0d5468f4036fde2d81eecb42e766","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/MCP/ApiKeyAuthenticationHandler.cs","kb/src/OpenDeepWiki/MCP/IMcpScopeProvider.cs","kb/src/OpenDeepWiki/MCP/McpAuthConfiguration.cs","kb/src/OpenDeepWiki/MCP/McpGlobalTools.cs","kb/src/OpenDeepWiki/MCP/McpOAuthServer.cs","kb/src/OpenDeepWiki/MCP/McpRepositoryTools.cs","kb/src/OpenDeepWiki/MCP/McpStatisticsAggregationService.cs","kb/src/OpenDeepWiki/MCP/McpUsageLoggingMiddleware.cs","kb/src/OpenDeepWiki/MCP/McpUserResolver.cs","kb/src/OpenDeepWiki/MCP/SseKeepAliveMiddleware.cs"]} -->
# kb/src/OpenDeepWiki/MCP

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the Model Context Protocol server surface for OpenDeepWiki, including authentication, repository-scoped and global wiki tools, OAuth proxying, and usage logging.

## Interface

- `kb/src/OpenDeepWiki/MCP/ApiKeyAuthenticationHandler.cs`: `ApiKeyAuthenticationHandler`, an authentication handler registered for the API-key scheme; it authenticates `Authorization` requests bearing an API-key token and builds a `ClaimsPrincipal`.
- `kb/src/OpenDeepWiki/MCP/McpAuthConfiguration.cs`: constants `McpGoogleScheme`, `McpApiKeyScheme`, `McpPolicyName`; extension methods `AddMcpApiKeyAuth`, `AddMcpGoogleAuth`, and `MapProtectedResourceMetadata`, which maps `/.well-known/oauth-protected-resource` and `/api/.well-known/oauth-protected-resource` as anonymous endpoints.
- `kb/src/OpenDeepWiki/MCP/McpOAuthServer.cs`: `McpOAuthServer` with `HandleAuthorizationServerMetadata`, `HandleAuthorize`, `HandleCallback`, `HandleToken`, and static `CleanupExpiredEntries`; `McpOAuthEndpoints.MapMcpOAuthEndpoints` maps the metadata, `/oauth/authorize`, `/oauth/callback`, and `/oauth/token` endpoints as anonymous; `McpOAuthCleanupService` is a `BackgroundService`.
- `kb/src/OpenDeepWiki/MCP/IMcpScopeProvider.cs`: `McpRepositoryScopeAccessor` with `ScopeKey`, `OwnerKey`, `RepoKey`, `SetScope` and `GetScope` overloads for `McpServer` and `McpServerOptions`.
- `kb/src/OpenDeepWiki/MCP/McpGlobalTools.cs`: `[McpServerToolType]` class `McpGlobalTools` exposing tools `ListRepositories`, `SearchRepositories`, `SearchDocs`, and `ReadDoc`, all returning JSON strings.
- `kb/src/OpenDeepWiki/MCP/McpRepositoryTools.cs`: `[McpServerToolType]` class `McpRepositoryTools` exposing tools `SearchDoc`, `GetRepoStructure`, and `ReadFile`, all returning JSON strings.
- `kb/src/OpenDeepWiki/MCP/McpUserResolver.cs`: `IMcpUserResolver` and `McpUserResolver` with `ResolveUserAsync`, `GetAccessibleRepositoriesAsync`, and `CanAccessRepositoryAsync`; DTOs `McpUserInfo` and `McpRepositoryInfo`.
- `kb/src/OpenDeepWiki/MCP/McpUsageLoggingMiddleware.cs`: `McpUsageLoggingMiddleware.InvokeAsync` and `McpUsageLoggingExtensions.UseMcpUsageLogging`.
- `kb/src/OpenDeepWiki/MCP/SseKeepAliveMiddleware.cs`: `SseKeepAliveMiddleware.InvokeAsync` and `SseKeepAliveExtensions.UseSseKeepAlive`.
- `kb/src/OpenDeepWiki/MCP/McpStatisticsAggregationService.cs`: `McpStatisticsAggregationService`, a `BackgroundService`.

## Contracts

- In `kb/src/OpenDeepWiki/MCP/ApiKeyAuthenticationHandler.cs`, missing, non-Bearer, or non-API-key tokens return `NoResult()`; a random part shorter than 8 characters, unknown prefix, hash mismatch, expired key, or missing/deleted user returns `Fail`. Hash comparison uses `CryptographicOperations.FixedTimeEquals` over SHA-256 hashes. Claims contain name identifier, name, email, and one role claim per non-deleted role joined through `UserRoles`. Last-used updates run fire-and-forget in a new scope and log a warning on failure.
- In `kb/src/OpenDeepWiki/MCP/IMcpScopeProvider.cs`, `SetScope` throws on null server/options, replaces `Capabilities.Experimental` with a new dictionary on every call, and clears the scope entry when owner or repo is null, empty, or whitespace. `GetScope` returns `(null, null)` when no experimental capabilities or no recognised scope shape is present.
- In `kb/src/OpenDeepWiki/MCP/McpOAuthServer.cs`, `HandleAuthorize` requires an allow-listed `redirect_uri` and PKCE `S256`, stores pending state for 10 minutes, and redirects to Google. `HandleCallback` consumes pending state via `TryRemove`, rejects expired state, exchanges the Google code, validates the Google ID token, creates the user with a `User` role if absent, and issues a 5-minute single-use code. `HandleToken` consumes codes via `TryRemove`, rejects expired codes and client/redirect mismatches, verifies the S256 challenge when one was stored, and returns a JWT with `expires_in` 86400. Both stores are static in-memory `ConcurrentDictionary` instances; `CleanupExpiredEntries` removes expired entries and `McpOAuthCleanupService` runs it every minute.
- In `kb/src/OpenDeepWiki/MCP/McpGlobalTools.cs`, only non-deleted repositories with `Status == RepositoryStatus.Completed` are considered. `maxResults`/`maxRepositories` are clamped (repositories 1–20 or 1–200 for listing, documents 1–50). Empty queries return a JSON `error` object. Relevance requires `Score > 0` and either a full-query match or at least two matched tokens; repository title, path, and content score contributions are capped at 40, 30, and 80. `ReadDoc` retries without the language filter when no document matches the requested language.
- In `kb/src/OpenDeepWiki/MCP/McpRepositoryTools.cs`, every tool first requires a non-empty owner/repo from `McpRepositoryScopeAccessor.GetScope`, otherwise it returns a JSON error naming the `/api/mcp/{owner}/{repo}` form. `SearchDoc` clamps `maxResults` to 1–20 (defaulting non-positive values to 5), escapes `\`, `%`, `_` before building a `LIKE` pattern, and returns a fixed Chinese message when no documents match. `GetRepoStructure` strips `.` and `..` segments, rejects targets whose combined path does not start with the workspace path, hides dot-prefixed entries, and reports `truncated` when the entry count reaches `maxEntries`. `ReadFile` delegates reading to `GitTool.ReadAsync`.
- In `kb/src/OpenDeepWiki/MCP/McpUserResolver.cs`, `ResolveUserAsync` returns null when no email claim exists or no non-deleted user matches it. `CanAccessRepositoryAsync` returns true for public repositories, the owning user, or users whose department repositories include the repository; it returns false when the repository does not exist.
- In `kb/src/OpenDeepWiki/MCP/McpUsageLoggingMiddleware.cs`, non-matching paths pass through untouched; matching paths are timed and logged fire-and-forget with logging exceptions swallowed.
- In `kb/src/OpenDeepWiki/MCP/SseKeepAliveMiddleware.cs`, matching paths have `Response.Body` replaced by a wrapper stream that writes `: keep-alive\n\n` every 25 seconds under a semaphore; the original body is restored in a `finally` block.
- In `kb/src/OpenDeepWiki/MCP/McpStatisticsAggregationService.cs`, execution waits 2 minutes, then aggregates today and yesterday via `IMcpUsageLogService`, logs and continues on exceptions, and repeats hourly.

## Connections

- Persistence via `IContext` from `kb/src/OpenDeepWiki/EFCore` (path outside this module) using EF Core queries over `ApiKeys`, `Users`, `UserRoles`, `Roles`, `Repositories`, `RepositoryBranches`, `BranchLanguages`, `DocCatalogs`, `DocFiles`, `McpProviders`, and `ModelConfigs`.
- Authentication via ASP.NET Core authentication, JWT bearer validation against `[link removed]`, and `IJwtService` in `kb/src/OpenDeepWiki/MCP/McpOAuthServer.cs` token issuance.
- MCP protocol types from `ModelContextProtocol.Server` and `ModelContextProtocol.Protocol`; tool discovery relies on `[McpServerToolType]` / `[McpServerTool]` attributes.
- `kb/src/OpenDeepWiki/MCP/McpRepositoryTools.cs` depends on `AgentFactory`, `IAiProviderResolver`, `GitTool`, and `RepositoryWorkspacePath` for summarisation, model resolution, and workspace file access.
- `kb/src/OpenDeepWiki/MCP/McpUserResolver.cs` depends on `IOrganizationService` for department repository assignments.
- Middleware and background services depend on `IMcpUsageLogService`.

## Review notes

- Check that redacted token, scheme, and prefix literals in `kb/src/OpenDeepWiki/MCP/ApiKeyAuthenticationHandler.cs` and `kb/src/OpenDeepWiki/MCP/McpAuthConfiguration.cs` remain consistent with key issuance, which is outside the shown source.
- Check changes to the static dictionaries in `kb/src/OpenDeepWiki/MCP/McpOAuthServer.cs` for single-use consumption, expiry checks, and growth between cleanup runs.
- Check that `EnsureExperimental` in `kb/src/OpenDeepWiki/MCP/IMcpScopeProvider.cs` overwriting `Capabilities.Experimental` does not discard unrelated experimental entries set elsewhere.
- Check scoring caps, tokenisation (including CJK 2–3 character n-grams), and the relevance threshold in `kb/src/OpenDeepWiki/MCP/McpGlobalTools.cs` together, since they jointly determine which repositories and documents surface.
- Check path normalisation and the `StartsWith` workspace check in `kb/src/OpenDeepWiki/MCP/McpRepositoryTools.cs` when changing `NormalizeRelativePath`, `GetRepoStructure`, or `ReadFile`.
- Check the fire-and-forget tasks in `kb/src/OpenDeepWiki/MCP/ApiKeyAuthenticationHandler.cs` and `kb/src/OpenDeepWiki/MCP/McpUsageLoggingMiddleware.cs` for captured values that must outlive the request.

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
