<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Admin (1/2)","sourcesHash":"5ec11c719f48d0ba9790caad8024b11ea91b7ff84b39b8eb279df0747b0b7ab4","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Services/Admin/AdminApiKeyService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminChatAssistantService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminDepartmentService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminGitHubImportService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminMcpProviderService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminRepositoryService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminRoleService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminSettingsService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminStatisticsService.cs"]} -->
# kb/src/OpenDeepWiki/Services/Admin (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the administration services for API keys, chat-assistant configuration, departments, GitHub import, MCP providers, repositories, roles, settings, and usage statistics.

## Interface

No callers are shown in the provided sources; each service is exposed through its public methods, mostly implementing a same-named `IAdmin*Service` interface.

- `kb/src/OpenDeepWiki/Services/Admin/AdminApiKeyService.cs`: `CreateApiKeyAsync`, `ListApiKeysAsync`, `RevokeApiKeyAsync`, and user-scoped `CreateApiKeyForUserAsync`, `ListApiKeysForUserAsync`, `RevokeApiKeyForUserAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/AdminChatAssistantService.cs`: `GetConfigWithOptionsAsync`, `GetConfigAsync`, `UpdateConfigAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/AdminDepartmentService.cs`: department CRUD and tree retrieval, department-user membership, and department-repository assignment methods.
- `kb/src/OpenDeepWiki/Services/Admin/AdminGitHubImportService.cs`: `GetStatusAsync`, `StoreInstallationAsync`, `DisconnectInstallationAsync`, `ListInstallationReposAsync`, `BatchImportAsync`, `GetGitHubConfigAsync`, `SaveGitHubConfigAsync`, `ResetGitHubConfigAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/AdminMcpProviderService.cs`: `GetProvidersAsync`, `CreateProviderAsync`, `UpdateProviderAsync`, `DeleteProviderAsync`, `GetUsageLogsAsync`, `GetMcpUsageStatisticsAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/AdminRepositoryService.cs`: repository listing, retrieval, update, deletion, status changes, statistics synchronisation, batch sync/regeneration/deletion, management views, scan-plan operations, full and single-document regeneration, and document-content updates.
- `kb/src/OpenDeepWiki/Services/Admin/AdminRoleService.cs`: `GetRolesAsync`, `GetRoleByIdAsync`, `CreateRoleAsync`, `UpdateRoleAsync`, `DeleteRoleAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/AdminSettingsService.cs`: `GetSettingsAsync`, `GetSettingByKeyAsync`, `UpdateSettingsAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/AdminStatisticsService.cs`: `GetDashboardStatisticsAsync`, `GetTokenUsageStatisticsAsync`.

## Contracts

`AdminApiKeyService` requires a non-deleted user, generates 32 random bytes, stores a SHA-256 hex hash and an 8-character prefix, defaults scope when none is supplied, and revokes via `MarkAsDeleted()`; the user-scoped revoke additionally filters by `UserId`, while `CreateApiKeyForUserAsync` delegates to the same creation path.

Missing entities are commonly reported as `null` or `false`, while validation failures throw `ArgumentException` or `InvalidOperationException`: duplicate department and role names, missing parents, self-parenting, deleting a department with children or a role with users, modifying or deleting system roles, duplicate department memberships or repository assignments, and missing GitHub installations or departments.

`AdminChatAssistantService.GetOrCreateConfigAsync` returns the first non-deleted config or creates one with `IsEnabled = false`; JSON arrays parse to an empty list on null, blank, or invalid input, and updates deduplicate IDs case-insensitively, drop blank IDs, and null `DefaultModelId` unless it is among the enabled models.

`AdminGitHubImportService.StoreInstallationAsync` reactivates a soft-deleted installation instead of inserting a duplicate, and `BatchImportAsync` skips clone URLs already present among non-deleted repositories. `SaveGitHubConfigAsync` requires an App ID and a new or existing private key, validates credentials against GitHub before upserting settings and updating the credential cache.

`AdminRepositoryService.RegenerateRepositoryAsync` returns failure with HTTP 409 semantics when the repository is `Pending`/`Processing` or the generation lock is not acquired; batch regeneration runs sequentially and clears pending EF changes after a per-repository exception. Document regeneration and editing reject navigation catalog nodes that have children.

Deletion behaviour differs by file: departments are removed with `Remove`, roles and MCP providers set `IsDeleted`, repository deletion soft-deletes the repository after hard-removing assignments, bookmarks, subscriptions, dislikes, logs, catalogs, files, tasks, artifacts, languages, and branches, while nulling selected references on token usages, user activities, and catalog parents.

## Connections

All services depend on `IContext` with Entity Framework Core queries and `SaveChangesAsync`; several also take `ILogger<​T>`. `AdminChatAssistantService` reads provider, model, MCP, and skill configuration tables and uses `AiModelSelectionIds` and `AiProviderResolver` from `OpenDeepWiki.Services.AI`. `AdminGitHubImportService` depends on `IGitHubAppService`, `IAdminSettingsService`, `IHttpClientFactory`, `GitHubAppCredentialCache`, and `IConfiguration`, and builds RSA-signed JWTs for GitHub. `AdminRepositoryService` additionally depends on `IGitPlatformService`, `IRepositoryAnalyzer`, `IWikiGenerator`, `IRepositoryFullRegenerationCleaner`, `IRepositoryScanPlanResolver`, and `IRepositoryGenerationLockService`.

## Review notes

Check soft-delete filtering when changing queries: department reads and duplicate checks in `AdminDepartmentService` do not consistently filter `IsDeleted`, whereas role, MCP, repository, and settings queries generally do. Verify that new `AdminApiKeyService` paths preserve the distinction between unscoped admin revocation and `UserId`-scoped revocation. For chat-assistant changes, test legacy model IDs, as `GetConfigWithOptionsAsync` normalizes stored IDs through `NormalizeModelSelectionId` and can null a default that is no longer enabled. For repository changes, re-check scan-plan transitions in `UpdateScanPlanAsync`, where switching from `Manual` to `Auto` without explicit values clears stored overrides and profile fields, and confirm workspace cleanup still occurs in `finally` blocks.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Admin/AdminApiKeyService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/AdminChatAssistantService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/AdminDepartmentService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/AdminGitHubImportService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/AdminMcpProviderService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/AdminRepositoryService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/AdminRoleService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/AdminSettingsService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/AdminStatisticsService.cs`
