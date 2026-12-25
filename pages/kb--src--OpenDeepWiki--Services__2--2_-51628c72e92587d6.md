<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services (2/2)","sourcesHash":"faf3482ebced481a7eeda48e1ea1570239af2a1d46a5c95c75000e8025f5e31a","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Services/Translation/TranslationWorker.cs","kb/src/OpenDeepWiki/Services/UserProfile/IUserProfileService.cs","kb/src/OpenDeepWiki/Services/UserProfile/UserProfileApiService.cs","kb/src/OpenDeepWiki/Services/UserProfile/UserProfileService.cs"]} -->
# kb/src/OpenDeepWiki/Services (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides a polling background worker that creates and runs wiki translation tasks, and authenticated user-profile and settings endpoints backed by a database service.

## Interface

- `kb/src/OpenDeepWiki/Services/Translation/TranslationWorker.cs`: `TranslationWorker : BackgroundService` is constructed with `IServiceScopeFactory` and `ILogger<​TranslationWorker>`; its only lifecycle entry is the protected `ExecuteAsync(CancellationToken)`, and all other methods are private.
- `kb/src/OpenDeepWiki/Services/UserProfile/IUserProfileService.cs`: `IUserProfileService` exports `UpdateProfileAsync`, `ChangePasswordAsync`, `GetSettingsAsync`, and `UpdateSettingsAsync`, each taking a `userId` string.
- `kb/src/OpenDeepWiki/Services/UserProfile/UserProfileApiService.cs`: `UserProfileApiService` is `[Authorize]` with `[MiniApi(Route = "/api/user")]`, exposing `PUT /profile`, `PUT /password`, `GET /settings`, and `PUT /settings`; each handler reads the `ClaimTypes.NameIdentifier` claim via `IHttpContextAccessor` and delegates to `IUserProfileService`.
- `kb/src/OpenDeepWiki/Services/UserProfile/UserProfileService.cs`: `UserProfileService : IUserProfileService` is constructed with `IContext`; no registration or external caller for any of these types is shown in the given sources.

## Contracts

- `TranslationWorker` polls every 30 seconds; each iteration creates a DI scope, and if `ITranslationService`, `IContext`, `IRepositoryAnalyzer`, `IWikiGenerator`, or `WikiGeneratorOptions` resolves to null it logs a warning and returns, while `IProcessingLogService` and `IRepositorySkillMarkdownBuilder` may be null.
- Task scanning only considers non-deleted `BranchLanguages` whose branch and repository are non-deleted and whose repository `Status == RepositoryStatus.Completed`; for each target from `WikiGeneratorOptions.GetTranslationLanguages`, it skips targets with an existing branch language or a `Pending`/`Processing`/`Completed` task, resets a `Failed` task to `Pending` with `ErrorMessage = null` when `RetryCount <​ MaxRetryCount`, otherwise creates a `Pending` task with a new GUID id and lower-cased target code, saving only when the created/reset count is positive.
- Processing marks a task processing before work, throws `InvalidOperationException` for a missing repository, branch, or source branch language, always cleans up the prepared workspace in a `finally`, calls `RefreshSkillMarkdownAsync` only when `repository.GenerateSkill` is true and the builder is non-null, and marks completion only after `TranslateWikiAsync` returns.
- An `UnsupportedWikiLanguageException` sets the task `Failed` with `RetryCount = MaxRetryCount` and saves directly with `CancellationToken.None`; cancellation marks the task failed with `"Task cancelled"` and rethrows; any other exception marks it failed with `ex.Message`.
- `UserProfileService` throws `InvalidOperationException` when no non-deleted user matches `userId`; profile update also throws when a changed email belongs to another non-deleted user. `ChangePasswordAsync` throws `UnauthorizedAccessException` when `VerifyPassword` returns false, which also occurs for an empty stored hash or a BCrypt verification exception. `GetSettingsAsync` returns fixed defaults (`Theme = "system"`, `Language = "en"`, `EmailNotifications = true`, `PushNotifications = false`) after the existence check, and `UpdateSettingsAsync` as shown only sets `UpdatedAt` and returns the supplied DTO.
- `UserProfileApiService` returns `Results.Unauthorized()` for a missing/empty user id, maps `UnauthorizedAccessException` from password change to a fixed bad-request message, and maps other exceptions to `Results.BadRequest` containing `ex.Message`.

## Connections

- `TranslationWorker` depends on EF Core via `IContext` (`BranchLanguages`, `TranslationTasks`, `Repositories`, `RepositoryBranches`), plus `ITranslationService`, `IRepositoryAnalyzer`, `IWikiGenerator`, `IRepositorySkillMarkdownBuilder`, `IProcessingLogService`, and `IOptions<​WikiGeneratorOptions>` from `OpenDeepWiki.Services.Repositories` and `OpenDeepWiki.Services.Wiki`.
- `UserProfileService` depends on `IContext` (`Users`, `UserRoles`, `Roles`) and `BCrypt.Net` for its private `HashPassword`/`VerifyPassword` helpers; the value assigned to `user.Password` in `ChangePasswordAsync` is redacted in the given source, so no transform is described here.
- `UserProfileApiService` depends on ASP.NET Core MVC/authorization attributes, `IHttpContextAccessor`, and `System.Security.Claims`.

## Review notes

- Check scan idempotency and casing: existing-language/task lookups compare against `targetLang` as returned, while new tasks store `ToLowerInvariant()`, and a reset `Failed` task increments the saved count without being newly added.
- Check that draining `GetNextPendingTaskAsync` in a single poll, the unguarded `Task.Delay` outside the loop's `try`, and direct `SaveChangesAsync(CancellationToken.None)` in the unsupported-language path preserve shutdown and status semantics.
- Check settings persistence and exposure: `UpdateSettingsAsync` does not copy DTO fields onto the user in the shown code, `GetSettingsAsync` ignores any stored values, profile update returns a DiceBear fallback avatar URL when `Avatar` is null, and API error responses surface raw `ex.Message` values.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Translation/TranslationWorker.cs`
- `kb/src/OpenDeepWiki/Services/UserProfile/IUserProfileService.cs`
- `kb/src/OpenDeepWiki/Services/UserProfile/UserProfileApiService.cs`
- `kb/src/OpenDeepWiki/Services/UserProfile/UserProfileService.cs`
