<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services (1/2)","sourcesHash":"150eefc2139962aeb964aab8a9c4503031caf3d127123786f662d4e848c0b158","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Services/Auth/AuthService.cs","kb/src/OpenDeepWiki/Services/Auth/IAuthService.cs","kb/src/OpenDeepWiki/Services/Auth/IJwtService.cs","kb/src/OpenDeepWiki/Services/Auth/IUserContext.cs","kb/src/OpenDeepWiki/Services/Auth/JwtOptions.cs","kb/src/OpenDeepWiki/Services/Auth/JwtService.cs","kb/src/OpenDeepWiki/Services/Auth/UserContext.cs","kb/src/OpenDeepWiki/Services/Bookmarks/BookmarkService.cs","kb/src/OpenDeepWiki/Services/GitHub/GitHubAppCredentialCache.cs","kb/src/OpenDeepWiki/Services/GitHub/GitHubAppService.cs","kb/src/OpenDeepWiki/Services/GitHub/IGitHubAppService.cs","kb/src/OpenDeepWiki/Services/GitHub/IUserGitHubImportService.cs","kb/src/OpenDeepWiki/Services/GitHub/UserGitHubImportService.cs","kb/src/OpenDeepWiki/Services/Mcp/IMcpUsageLogService.cs","kb/src/OpenDeepWiki/Services/Mcp/McpUsageLogService.cs","kb/src/OpenDeepWiki/Services/MindMap/MindMapApiService.cs","kb/src/OpenDeepWiki/Services/MindMap/MindMapWorker.cs","kb/src/OpenDeepWiki/Services/Notifications/ISubscriberNotificationService.cs","kb/src/OpenDeepWiki/Services/Notifications/NullSubscriberNotificationService.cs","kb/src/OpenDeepWiki/Services/OAuth/IOAuthService.cs","kb/src/OpenDeepWiki/Services/OAuth/OAuthService.cs","kb/src/OpenDeepWiki/Services/Organizations/IOrganizationService.cs","kb/src/OpenDeepWiki/Services/Organizations/OrganizationService.cs","kb/src/OpenDeepWiki/Services/Prompts/FilePromptPlugin.cs","kb/src/OpenDeepWiki/Services/Prompts/IPromptPlugin.cs","kb/src/OpenDeepWiki/Services/Recommendation/RecommendationApiService.cs","kb/src/OpenDeepWiki/Services/Recommendation/RecommendationService.cs","kb/src/OpenDeepWiki/Services/Subscriptions/SubscriptionService.cs","kb/src/OpenDeepWiki/Services/Translation/ITranslationService.cs","kb/src/OpenDeepWiki/Services/Translation/TranslationService.cs"]} -->
# kb/src/OpenDeepWiki/Services (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements backend services for authentication, GitHub integration, repository engagement, recommendations, mind maps, translation tasks, and supporting utilities.

## Interface

- `kb/src/OpenDeepWiki/Services/Auth/IAuthService.cs` exports `LoginAsync`, `RegisterAsync`, and `GetUserInfoAsync`, implemented by `AuthService` in `kb/src/OpenDeepWiki/Services/Auth/AuthService.cs`; `IJwtService` in `kb/src/OpenDeepWiki/Services/Auth/IJwtService.cs` exports `GenerateToken` and `ValidateToken`, implemented by `JwtService` in `kb/src/OpenDeepWiki/Services/Auth/JwtService.cs`.
- `IUserContext` in `kb/src/OpenDeepWiki/Services/Auth/IUserContext.cs` exposes `UserId`, `UserName`, `Email`, `IsAuthenticated`, and `User`, implemented by `UserContext` in `kb/src/OpenDeepWiki/Services/Auth/UserContext.cs` from `IHttpContextAccessor`; `JwtOptions` in `kb/src/OpenDeepWiki/Services/Auth/JwtOptions.cs` carries `SecretKey`, `Issuer`, `Audience`, and `ExpirationMinutes`.
- `BookmarkService` in `kb/src/OpenDeepWiki/Services/Bookmarks/BookmarkService.cs` and `SubscriptionService` in `kb/src/OpenDeepWiki/Services/Subscriptions/SubscriptionService.cs` are MiniApis at `/api/v1/bookmarks` and `/api/v1/subscriptions` with add, remove, list, and status endpoints; `MindMapApiService` in `kb/src/OpenDeepWiki/Services/MindMap/MindMapApiService.cs` serves `GET /api/v1/repos/{owner}/{repo}/mindmap`; `RecommendationApiService` in `kb/src/OpenDeepWiki/Services/Recommendation/RecommendationApiService.cs` serves `/api/v1/recommendations` endpoints and delegates to `RecommendationService` in `kb/src/OpenDeepWiki/Services/Recommendation/RecommendationService.cs`.
- `IGitHubAppService` in `kb/src/OpenDeepWiki/Services/GitHub/IGitHubAppService.cs` exports `IsConfigured`, `ListInstallationsAsync`, `GetInstallationTokenAsync`, and `ListInstallationReposAsync`, plus DTOs `GitHubInstallationInfo`, `GitHubInstallationRepo`, and `GitHubRepoListResult`; `IUserGitHubImportService` in `kb/src/OpenDeepWiki/Services/GitHub/IUserGitHubImportService.cs` exports status, repository listing, and `ImportAsync`.
- `IOAuthService` in `kb/src/OpenDeepWiki/Services/OAuth/IOAuthService.cs`, `IOrganizationService` in `kb/src/OpenDeepWiki/Services/Organizations/IOrganizationService.cs`, `IMcpUsageLogService` in `kb/src/OpenDeepWiki/Services/Mcp/IMcpUsageLogService.cs`, `ISubscriberNotificationService` in `kb/src/OpenDeepWiki/Services/Notifications/ISubscriberNotificationService.cs`, `IPromptPlugin` in `kb/src/OpenDeepWiki/Services/Prompts/IPromptPlugin.cs`, and `ITranslationService` in `kb/src/OpenDeepWiki/Services/Translation/ITranslationService.cs` define their respective service contracts; `GitHubAppCredentialCache` in `kb/src/OpenDeepWiki/Services/GitHub/GitHubAppCredentialCache.cs` and `MindMapWorker` in `kb/src/OpenDeepWiki/Services/MindMap/MindMapWorker.cs` have no interface in the shown source.

## Contracts

- `LoginAsync` throws `Exception` with the same message for a missing user and for a failed password check, throws `Exception` when `Status != 1`, and updates `LastLoginAt` before issuing a token; `RegisterAsync` throws `InvalidOperationException` when a non-deleted user already has the email, creates the user with `Status = 1`, and adds a `UserRole` only if a non-deleted `User` role exists.
- `VerifyPassword` returns `false` for a null or empty hash and for any exception from BCrypt verification; `ValidateToken` returns `false` and an empty `userId` on any exception, validates issuer, audience, signing key, and lifetime with `ClockSkew = TimeSpan.Zero`, and reads the `NameIdentifier` claim from the validated token.
- Bookmark and subscription creation return `NotFound` when the repository or user row is missing and `Conflict` when the pair already exists; both cast `IContext` to `DbContext` and return 500 if the cast fails, then insert or delete the join row and update the counter with raw SQL inside one transaction, rolling back and rethrowing on failure inside the transaction. Decrements clamp the counter at zero.
- `GetUserBookmarksAsync`, `GetUserSubscriptionsAsync`, and recommendation endpoints clamp `page` and `pageSize` or `limit` to minimum defaults and a maximum of 100; empty `userId` yields `IsBookmarked`/`IsSubscribed` as `false` with a null timestamp.
- `GitHubAppService.GenerateJwt` throws `InvalidOperationException` when `IsConfigured` is false; `GetInstallationTokenAsync` returns the cached token only when it expires more than five minutes in the future, otherwise requests a new token and stores it only when an installation row already exists.
- `TranslationService.CreateTaskAsync` returns `null` when a `Pending` or `Processing` task already exists for the branch and target language or when the target `BranchLanguage` already exists; `MarkAsFailedAsync` increments `RetryCount`, truncates the error to 2000 characters, resets to `Pending` below `MaxRetryCount`, and sets `Failed` at or above it. `MarkAsProcessingAsync`, `MarkAsCompletedAsync`, and `MarkAsFailedAsync` log a warning and return when the task is missing.
- `FilePromptPlugin` throws `ArgumentException` for an empty directory or prompt name and `FileNotFoundException` for a missing `{promptName}.md`; substitution replaces only `{{name}}` placeholders present in the dictionary and leaves others unchanged.
- `McpUsageLogService` catches all exceptions in both methods and only logs them; `LogUsageAsync` substitutes `"anonymous"` for a blank `UserId` and the first active provider id or `"unknown"` for a blank `McpProviderId`.
- `RecommendationService` considers only public, non-deleted, `Completed` repositories, excludes the requesting user's disliked repositories, and when a time window yields no candidates it clears trending scores and sets `TimeWindowFallback` instead of returning an empty scored set.

## Connections

- Most services depend on `IContext` from `OpenDeepWiki.EFCore` and query `Users`, `Roles`, `UserRoles`, `Repositories`, `UserBookmarks`, `UserSubscriptions`, and related sets with Entity Framework Core; `McpUsageLogService` instead uses `IContextFactory` to create a context per call, and `MindMapWorker` resolves scoped services through `IServiceScopeFactory`.
- `AuthService` and `OAuthService` in `kb/src/OpenDeepWiki/Services/OAuth/OAuthService.cs` depend on `IJwtService` and `IOptions<​JwtOptions>`; `JwtService` uses `System.IdentityModel.Tokens.Jwt` and HMAC-SHA256 signing, while password hashing uses `BCrypt.Net`.
- `GitHubAppService` in `kb/src/OpenDeepWiki/Services/GitHub/GitHubAppService.cs` reads credentials from `GitHubAppCredentialCache`, `IConfiguration`, and environment variables in that order, and calls `[link removed]` through `IHttpClientFactory`; `GitHubAppCredentialCache.LoadFromDbAsync` reads settings through `IAdminSettingsService`. `UserGitHubImportService` in `kb/src/OpenDeepWiki/Services/GitHub/UserGitHubImportService.cs` depends on `IGitHubAppService` and `IContext`.
- `MindMapWorker` depends on `IRepositoryAnalyzer`, `IWikiGenerator`, and optionally `IProcessingLogService`; `NullSubscriberNotificationService` in `kb/src/OpenDeepWiki/Services/Notifications/NullSubscriberNotificationService.cs` depends only on `IContext` and logging and sends no external notification.

## Review notes

- Check any change to login, registration, or OAuth user creation for the non-deleted-email lookup, the conditional default-role assignment, and the fallback avatar URL built from the user name when `Avatar` is null.
- Check token changes against both producers and consumers: `ExpirationMinutes` drives JWT expiry and `ExpiresIn` (`ExpirationMinutes * 60`), and `ValidateToken` requires the `NameIdentifier` claim to be present.
- Check bookmark and subscription writes for counter drift, since existence checks use `AsNoTracking` reads outside the transaction while the counter update uses raw SQL on table and column names written literally in the source.
- Check `GetInstallationTokenAsync` and credential resolution order when changing configuration, because cached, configured, and environment values are consulted in a fixed sequence and a missing installation row means a fresh token is returned without being cached.
- Check `MindMapWorker` status transitions: it resets `Processing` rows to `Pending` once at startup, processes only `Pending` rows whose repository is `Completed`, and does not itself reset `Failed` rows.
- Check recommendation scoring inputs, because several queries load full candidate, activity, bookmark, and subscription sets into memory before grouping and scoring.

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
