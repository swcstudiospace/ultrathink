<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services (2/2)","sourcesHash":"8dff2f8e15d9b4178624bab2d7020c7a7add536e67e8e24dc68cb04763e1d8da","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Services/Translation/TranslationWorker.cs","kb/src/OpenDeepWiki/Services/UserProfile/IUserProfileService.cs","kb/src/OpenDeepWiki/Services/UserProfile/UserProfileApiService.cs","kb/src/OpenDeepWiki/Services/UserProfile/UserProfileService.cs"]} -->
# kb/src/OpenDeepWiki/Services (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase runs background wiki translation and provides authenticated user-profile, password, and settings operations.

## Interface

`kb/src/OpenDeepWiki/Services/Translation/TranslationWorker.cs` exports `TranslationWorker : BackgroundService`, constructed with `IServiceScopeFactory` and `ILogger<​TranslationWorker>`; the host invokes its protected `ExecuteAsync(CancellationToken)`. Its task creation and processing methods are private.

`kb/src/OpenDeepWiki/Services/UserProfile/IUserProfileService.cs` exports `IUserProfileService` with `UpdateProfileAsync`, `ChangePasswordAsync`, `GetSettingsAsync`, and `UpdateSettingsAsync`, all keyed by `userId`.

`kb/src/OpenDeepWiki/Services/UserProfile/UserProfileApiService.cs` exports `UserProfileApiService` under `[MiniApi(Route = "/api/user")]` and `[Authorize]`: `PUT /profile`, `PUT /password`, `GET /settings`, and `PUT /settings`. Each handler resolves the caller via `GetCurrentUserId()` and delegates to `IUserProfileService`. `kb/src/OpenDeepWiki/Services/UserProfile/UserProfileService.cs` exports `UserProfileService : IUserProfileService`, constructed with `IContext`.

## Contracts

`TranslationWorker` polls every 30 seconds until cancellation, logs and continues after non-cancellation exceptions, and breaks on cancellation. `ProcessPendingTasksAsync` creates one DI scope per poll, resolves services with `GetService`, and returns with a warning if `ITranslationService`, `IContext`, `IRepositoryAnalyzer`, `IWikiGenerator`, or `WikiGeneratorOptions` is missing; `IRepositorySkillMarkdownBuilder` and `IProcessingLogService` are optional.

Task scanning only considers non-deleted `BranchLanguages` whose branch and repository are non-deleted and whose repository `Status == RepositoryStatus.Completed`. For each target from `wikiOptions.GetTranslationLanguages(source)`, it skips targets that already have a branch language or a `Pending`, `Processing`, or `Completed` task; a `Failed` task with `RetryCount <​ MaxRetryCount` is reset to `Pending` with `ErrorMessage = null`; otherwise a new `Pending` `TranslationTask` is added with a new GUID and lower-cased target code. `SaveChangesAsync` runs only when the created/reset count is positive.

`ProcessTaskAsync` calls `MarkAsProcessingAsync` before its `try` block, then throws `InvalidOperationException` if the repository, branch, or source branch language is missing or deleted. It always calls `CleanupWorkspaceAsync` in a `finally` around translation, refreshes skill markdown only when `repository.GenerateSkill` and the builder are present, and marks completion on success. On cancellation it marks the task failed with `"Task cancelled"` and rethrows; on other exceptions it marks it failed with `ex.Message` and swallows the exception.

`UserProfileService` throws `InvalidOperationException` when the non-deleted user is not found. `UpdateProfileAsync` throws the same type when another non-deleted user already has the requested email, updates `Name`, `Email`, `Phone`, `Avatar`, and `UpdatedAt`, and returns roles joined from `UserRoles`/`Roles` with a DiceBear fallback when `Avatar` is null. `ChangePasswordAsync` throws `UnauthorizedAccessException` when `VerifyPassword` fails; verification returns `false` for empty hashes and for any BCrypt exception. `GetSettingsAsync` returns hard-coded defaults (`system`/`zh`, email notifications on, push off). `UpdateSettingsAsync` only bumps `UpdatedAt` and returns the input unchanged. The API layer returns `Unauthorized` when the `NameIdentifier` claim is absent, `Ok` on success, and `BadRequest` carrying `ex.Message` on other exceptions, with a fixed message for `UnauthorizedAccessException` in the password handler.

## Connections

The worker depends on `IContext` (`BranchLanguages`, `TranslationTasks`, `Repositories`, `RepositoryBranches`), `ITranslationService`, `IRepositoryAnalyzer.PrepareWorkspaceAsync`/`CleanupWorkspaceAsync`, `IWikiGenerator.TranslateWikiAsync` (with a cast to `WikiGenerator.SetCurrentRepository`), `IRepositorySkillMarkdownBuilder`, `IProcessingLogService`, and `IOptions<​WikiGeneratorOptions>`. The profile code depends on `IContext.Users`/`UserRoles`/`Roles`, `BCrypt.Net`, `IHttpContextAccessor` claims, and the `OpenDeepWiki.Models.Auth`/`UserProfile` DTOs.

## Review notes

Check scope lifetime and the required-versus-optional service split when registrations change, the failed-task retry reset and lower-casing in the scan, and that `CleanupWorkspaceAsync` covers only failures after `PrepareWorkspaceAsync` succeeds while `MarkAsProcessingAsync` failures escape to the outer loop. For profile changes, verify the settings methods still do not persist settings fields, email-uniqueness behaviour on case changes, password verification's catch-all `false`, and that API error responses expose `ex.Message`.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Translation/TranslationWorker.cs`
- `kb/src/OpenDeepWiki/Services/UserProfile/IUserProfileService.cs`
- `kb/src/OpenDeepWiki/Services/UserProfile/UserProfileApiService.cs`
- `kb/src/OpenDeepWiki/Services/UserProfile/UserProfileService.cs`
