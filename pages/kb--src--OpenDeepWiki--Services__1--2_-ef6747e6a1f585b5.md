<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services (1/2)","sourcesHash":"c5c2080ce4a9b5f7840f097a319858f2213637af111a1a0d8fae052e5751a25e","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Services/Auth/AuthService.cs","kb/src/OpenDeepWiki/Services/Auth/IAuthService.cs","kb/src/OpenDeepWiki/Services/Auth/IJwtService.cs","kb/src/OpenDeepWiki/Services/Auth/IUserContext.cs","kb/src/OpenDeepWiki/Services/Auth/JwtOptions.cs","kb/src/OpenDeepWiki/Services/Auth/JwtService.cs","kb/src/OpenDeepWiki/Services/Auth/UserContext.cs","kb/src/OpenDeepWiki/Services/Bookmarks/BookmarkService.cs","kb/src/OpenDeepWiki/Services/GitHub/GitHubAppCredentialCache.cs","kb/src/OpenDeepWiki/Services/GitHub/GitHubAppService.cs","kb/src/OpenDeepWiki/Services/GitHub/IGitHubAppService.cs","kb/src/OpenDeepWiki/Services/GitHub/IUserGitHubImportService.cs","kb/src/OpenDeepWiki/Services/GitHub/UserGitHubImportService.cs","kb/src/OpenDeepWiki/Services/Mcp/IMcpUsageLogService.cs","kb/src/OpenDeepWiki/Services/Mcp/McpUsageLogService.cs","kb/src/OpenDeepWiki/Services/MindMap/MindMapApiService.cs","kb/src/OpenDeepWiki/Services/MindMap/MindMapWorker.cs","kb/src/OpenDeepWiki/Services/Notifications/ISubscriberNotificationService.cs","kb/src/OpenDeepWiki/Services/Notifications/NullSubscriberNotificationService.cs","kb/src/OpenDeepWiki/Services/OAuth/IOAuthService.cs","kb/src/OpenDeepWiki/Services/OAuth/OAuthService.cs","kb/src/OpenDeepWiki/Services/Organizations/IOrganizationService.cs","kb/src/OpenDeepWiki/Services/Organizations/OrganizationService.cs","kb/src/OpenDeepWiki/Services/Prompts/FilePromptPlugin.cs","kb/src/OpenDeepWiki/Services/Prompts/IPromptPlugin.cs","kb/src/OpenDeepWiki/Services/Recommendation/RecommendationApiService.cs","kb/src/OpenDeepWiki/Services/Recommendation/RecommendationService.cs","kb/src/OpenDeepWiki/Services/Subscriptions/SubscriptionService.cs","kb/src/OpenDeepWiki/Services/Translation/ITranslationService.cs","kb/src/OpenDeepWiki/Services/Translation/TranslationService.cs"]} -->
# kb/src/OpenDeepWiki/Services (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides authentication, GitHub import, repository engagement, recommendation, translation-task, and background generation services under `kb/src/OpenDeepWiki/Services`.

## Interface

- Auth: `IAuthService`/`AuthService`, `IJwtService`/`JwtService`, `IUserContext`/`UserContext`, and `JwtOptions` in `kb/src/OpenDeepWiki/Services/Auth/AuthService.cs`, `kb/src/OpenDeepWiki/Services/Auth/JwtService.cs`, and related files. `IAuthService` exposes login, registration, and user lookup; `IJwtService` exposes token generation/validation; `IUserContext` exposes claims-derived identity.
- GitHub: `IGitHubAppService`/`GitHubAppService`, `GitHubAppCredentialCache`, and `IUserGitHubImportService`/`UserGitHubImportService` in `kb/src/OpenDeepWiki/Services/GitHub/GitHubAppService.cs` and `kb/src/OpenDeepWiki/Services/GitHub/UserGitHubImportService.cs`.
- HTTP-exposed MiniApi services: `BookmarkService` at `/api/v1/bookmarks` in `kb/src/OpenDeepWiki/Services/Bookmarks/BookmarkService.cs`, `SubscriptionService` at `/api/v1/subscriptions` in `kb/src/OpenDeepWiki/Services/Subscriptions/SubscriptionService.cs`, `MindMapApiService` at `/api/v1/repos` in `kb/src/OpenDeepWiki/Services/MindMap/MindMapApiService.cs`, and `RecommendationApiService` at `/api/v1/recommendations` in `kb/src/OpenDeepWiki/Services/Recommendation/RecommendationApiService.cs`.
- Other exported services: `IMcpUsageLogService`/`McpUsageLogService`, `MindMapWorker`, `ISubscriberNotificationService`/`NullSubscriberNotificationService`, `IOAuthService`/`OAuthService`, `IOrganizationService`/`OrganizationService`, `IPromptPlugin`/`FilePromptPlugin`, `RecommendationService`, and `ITranslationService`/`TranslationService`. Callers outside these files are not shown, except `MindMapWorker` resolving scoped services internally.

## Contracts

- `AuthService.LoginAsync` throws `Exception` for missing user or password mismatch, throws for `Status != 1`, updates `LastLoginAt`, and returns roles joined through non-deleted `UserRoles`. `RegisterAsync` throws `InvalidOperationException` on duplicate non-deleted email, assigns role `User` only if found, and defaults avatar from `user.Name` when null. `VerifyPassword` returns `false` for empty hash or any BCrypt exception.
- `JwtService.ValidateToken` returns `false` on any exception, uses `ClockSkew = TimeSpan.Zero`, validates issuer/audience/lifetime/signing key, and extracts `ClaimTypes.NameIdentifier`. `JwtOptions` defaults issuer/audience to `OpenDeepWiki` and expiration to 1440 minutes.
- `BookmarkService` and `SubscriptionService` return 404 bodies for missing repository/user/record, 409 for duplicates, 500 for exceptions or non-`DbContext` context, and clamp paging to `page >= 1`, `1 <​= pageSize <​= 100`. Add/remove wrap insert/delete plus raw SQL count update in a transaction; removal floors count at 0.
- `GitHubAppService.IsConfigured` requires both app id and private key from cache, configuration, or environment. `GetInstallationTokenAsync` reuses a cached token only when expiry is more than five minutes ahead. `UserGitHubImportService.ImportAsync` guards language before persistence, throws when department membership/department checks fail, skips existing clone URLs case-insensitively, and creates repository, branch, branch-language, and optional assignment before one `SaveChangesAsync`.
- `McpUsageLogService` swallows exceptions after logging, substitutes `anonymous`/`unknown` or first active provider, and `AggregateDailyStatisticsAsync` overwrites the matching daily row.
- `MindMapWorker` polls every 30 seconds, resets startup `Processing` rows to `Pending`, processes only `Pending` rows whose repository `Status == Completed`, and does not select `Failed` rows in its loop. `ProcessMindMapAsync` cleans the workspace in `finally` and rethrows cancellation.
- `OAuthService.GetProviderAsync` throws `InvalidOperationException` when no active, non-deleted provider matches case-insensitively. `FindOrCreateUserAsync` reuses OAuth binding, then email match, else creates a user and optional `User` role.
- `FilePromptPlugin` throws `ArgumentException` for empty directory/name and `FileNotFoundException` for missing `{promptName}.md`; unknown `{{variable}}` placeholders remain unchanged.
- `RecommendationService` considers only public, completed, non-deleted repositories, excludes disliked repositories, normalizes a positive time window to at most 365 days, and falls back to full candidates when the window yields none.
- `TranslationService.CreateTaskAsync` returns `null` when a pending/processing task or target branch-language already exists; `MarkAsFailedAsync` truncates errors to 2000 chars, increments retry, and sets `Failed` only at `MaxRetryCount`, otherwise back to `Pending`.

## Connections

Services depend mainly on `IContext` or `IContextFactory` from `kb/src/OpenDeepWiki/EFCore`, EF Core queries, `IOptions<​JwtOptions>`, `IHttpClientFactory`, `IHttpContextAccessor`, `IServiceScopeFactory`, loggers, `IAdminSettingsService` for credential loading, and `IRepositoryAnalyzer`, `IWikiGenerator`, and `IProcessingLogService` in the mind-map worker. External calls go to `[link removed]` and to OAuth provider `TokenUrl`/`UserInfoUrl` values from the database.

## Review notes

Check soft-delete filtering consistency: several lookups filter `IsDeleted`, while bookmark/subscription existence checks, `NullSubscriberNotificationService.GetSubscribersAsync`, and some recommendation activity queries do not. Check that MiniApi endpoints trust `userId` from body/query in the shown code. Check raw SQL table names and transaction behavior when changing EF providers. Check token/private-key handling around redacted construction sites in `kb/src/OpenDeepWiki/Services/Auth/JwtService.cs` and `kb/src/OpenDeepWiki/Services/GitHub/GitHubAppService.cs`. Check changes to status enums, role name `User`, language guard use, and retry/status transitions against entity definitions not shown here.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Auth/AuthService.cs`
- `kb/src/OpenDeepWiki/Services/Auth/IAuthService.cs`
- `kb/src/OpenDeepWiki/Services/Auth/IJwtService.cs`
- `kb/src/OpenDeepWiki/Services/Auth/IUserContext.cs`
- `kb/src/OpenDeepWiki/Services/Auth/JwtOptions.cs`
- `kb/src/OpenDeepWiki/Services/Auth/JwtService.cs`
- `kb/src/OpenDeepWiki/Services/Auth/UserContext.cs`
- `kb/src/OpenDeepWiki/Services/Bookmarks/BookmarkService.cs`
- `kb/src/OpenDeepWiki/Services/GitHub/GitHubAppCredentialCache.cs`
- `kb/src/OpenDeepWiki/Services/GitHub/GitHubAppService.cs`
- `kb/src/OpenDeepWiki/Services/GitHub/IGitHubAppService.cs`
- `kb/src/OpenDeepWiki/Services/GitHub/IUserGitHubImportService.cs`
- `kb/src/OpenDeepWiki/Services/GitHub/UserGitHubImportService.cs`
- `kb/src/OpenDeepWiki/Services/Mcp/IMcpUsageLogService.cs`
- `kb/src/OpenDeepWiki/Services/Mcp/McpUsageLogService.cs`
- `kb/src/OpenDeepWiki/Services/MindMap/MindMapApiService.cs`
- `kb/src/OpenDeepWiki/Services/MindMap/MindMapWorker.cs`
- `kb/src/OpenDeepWiki/Services/Notifications/ISubscriberNotificationService.cs`
- `kb/src/OpenDeepWiki/Services/Notifications/NullSubscriberNotificationService.cs`
- `kb/src/OpenDeepWiki/Services/OAuth/IOAuthService.cs`
- `kb/src/OpenDeepWiki/Services/OAuth/OAuthService.cs`
- `kb/src/OpenDeepWiki/Services/Organizations/IOrganizationService.cs`
- `kb/src/OpenDeepWiki/Services/Organizations/OrganizationService.cs`
- `kb/src/OpenDeepWiki/Services/Prompts/FilePromptPlugin.cs`
- `kb/src/OpenDeepWiki/Services/Prompts/IPromptPlugin.cs`
- `kb/src/OpenDeepWiki/Services/Recommendation/RecommendationApiService.cs`
- `kb/src/OpenDeepWiki/Services/Recommendation/RecommendationService.cs`
- `kb/src/OpenDeepWiki/Services/Subscriptions/SubscriptionService.cs`
- `kb/src/OpenDeepWiki/Services/Translation/ITranslationService.cs`
- `kb/src/OpenDeepWiki/Services/Translation/TranslationService.cs`
