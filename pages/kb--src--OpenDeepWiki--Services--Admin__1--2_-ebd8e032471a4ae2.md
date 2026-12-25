<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Admin (1/2)","sourcesHash":"6615efa6cac8feb81535633784e148368d884024e82586f8f0c524d94e3d6da5","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Services/Admin/AdminApiKeyService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminChatAssistantService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminDepartmentService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminGitHubImportService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminMcpProviderService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminRepositoryService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminRoleService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminSettingsService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminStatisticsService.cs"]} -->
# kb/src/OpenDeepWiki/Services/Admin (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements administration services for API keys, chat-assistant configuration, departments, GitHub import, MCP providers, repositories, roles, settings, and usage statistics.

## Interface

No callers are shown in the provided sources.

- `kb/src/OpenDeepWiki/Services/Admin/AdminApiKeyService.cs`: `AdminApiKeyService` exposes `CreateApiKeyAsync`, `ListApiKeysAsync`, `RevokeApiKeyAsync`, and user-scoped `CreateApiKeyForUserAsync`, `ListApiKeysForUserAsync`, `RevokeApiKeyForUserAsync`. `CreateApiKeyForUserAsync` delegates to `CreateApiKeyAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/AdminChatAssistantService.cs`: `AdminChatAssistantService : IAdminChatAssistantService` exposes `GetConfigWithOptionsAsync`, `GetConfigAsync`, and `UpdateConfigAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/AdminDepartmentService.cs`: `AdminDepartmentService : IAdminDepartmentService` exposes department CRUD, `GetDepartmentTreeAsync`, department-user membership, and department-repository assignment methods.
- `kb/src/OpenDeepWiki/Services/Admin/AdminGitHubImportService.cs`: `AdminGitHubImportService : IAdminGitHubImportService` exposes `GetStatusAsync`, `StoreInstallationAsync`, `DisconnectInstallationAsync`, `ListInstallationReposAsync`, `BatchImportAsync`, `GetGitHubConfigAsync`, `SaveGitHubConfigAsync`, and `ResetGitHubConfigAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/AdminMcpProviderService.cs`: `AdminMcpProviderService : IAdminMcpProviderService` exposes provider CRUD plus `GetUsageLogsAsync` and `GetMcpUsageStatisticsAsync`, forcing `ServerUrl` to `/api/mcp`.
- `kb/src/OpenDeepWiki/Services/Admin/AdminRepositoryService.cs`: `AdminRepositoryService : IAdminRepositoryService` exposes repository listing/detail/update/delete/status, statistics sync, batch sync/regenerate/delete, management/scan-plan queries and updates, full regeneration, single-document regeneration, and document-content update.
- `kb/src/OpenDeepWiki/Services/Admin/AdminRoleService.cs`: `AdminRoleService : IAdminRoleService` exposes role list/detail/create/update/delete. `kb/src/OpenDeepWiki/Services/Admin/AdminSettingsService.cs`: `AdminSettingsService : IAdminSettingsService` exposes `GetSettingsAsync`, `GetSettingByKeyAsync`, `UpdateSettingsAsync`. `kb/src/OpenDeepWiki/Services/Admin/AdminStatisticsService.cs`: `AdminStatisticsService : IAdminStatisticsService` exposes `GetDashboardStatisticsAsync` and `GetTokenUsageStatisticsAsync`.

## Contracts

- Failure style varies: API-key creation throws `ArgumentException` for a missing or deleted user; department, role, GitHub, and MCP-adjacent validation often throws `InvalidOperationException`; many lookups return `null`, `false`, or a result object with `Success = false` instead of throwing.
- `AdminApiKeyService` generates 32 random bytes, base64url-encodes them, stores a lowercase SHA-256 hex hash and an 8-character prefix, defaults `Scope` to `mcp:read`, sets `ExpiresAt` only when `expiresInDays` has a value, filters lists by `!IsDeleted`, and revokes via `MarkAsDeleted()`. User-scoped list/revoke additionally filter by `UserId`.
- `AdminChatAssistantService` creates a disabled `ChatAssistantConfig` when no non-deleted config exists. `ParseJsonArray` returns an empty list for blank or invalid JSON; `SerializeJsonArray` returns `null` for null/empty lists. Updates drop blank IDs, de-duplicate case-insensitively, and persist `DefaultModelId` only if it is in the enabled model set.
- `AdminDepartmentService` checks duplicate department names and parent existence, rejects self-parenting on update, rejects deleting a department with children, and hard-removes the department row. Several department queries do not filter `IsDeleted`. Membership/assignment creation validates existence and non-deleted duplicates; removal sets `IsDeleted`.
- `AdminGitHubImportService` reactivates a soft-deleted installation instead of inserting a duplicate, soft-deletes on disconnect, marks listed repos `AlreadyImported` by clone URL, and `BatchImportAsync` validates the language code before persistence, requires a non-deleted department, skips existing clone URLs, then creates repository, branch, branch-language, and assignment rows before one `SaveChangesAsync`. Config reads prefer database settings over configuration/environment values; save requires an App ID and a PEM-containing or previously stored private key, validates credentials, upserts settings including soft-deleted rows, and updates the cache.
- `AdminRepositoryService` delete paths hard-remove assignments, bookmarks, subscriptions, dislikes, processing logs, catalogs, files, translation/incremental/graphify records, branch languages, and branches, while nulling `RepositoryId` on token usages/user activities and `ParentId` on some catalogs, then soft-deleting the repository. Regeneration rejects `Pending`/`Processing`, uses a transaction when supported plus a generation lock, and returns `409` results in shown conflict paths.
- `AdminRoleService` rejects duplicate non-deleted names, blocks modifying/deleting system roles, blocks deleting roles with non-deleted user assignments, and soft-deletes. `AdminSettingsService.UpdateSettingsAsync` updates a non-deleted key or inserts a new setting with category `general`.

## Connections

All services depend on `IContext` and EF Core sets such as `Users`, `ApiKeys`, `Departments`, `Repositories`, `RepositoryBranches`, `BranchLanguages`, `DocCatalogs`, `DocFiles`, `Roles`, `SystemSettings`, `TokenUsages`, and statistics tables. `AdminGitHubImportService` also depends on `IGitHubAppService`, `IAdminSettingsService`, `IHttpClientFactory`, `GitHubAppCredentialCache`, `IConfiguration`, JWT/RSA types, and the GitHub `/app` endpoint. `AdminRepositoryService` also depends on `IGitPlatformService`, `IRepositoryAnalyzer`, `IWikiGenerator`, `IRepositoryFullRegenerationCleaner`, `IRepositoryScanPlanResolver`, and `IRepositoryGenerationLockService`. `AdminChatAssistantService` depends on `AiModelSelectionIds` and `AiProviderResolver` for model identity/provider resolution.

## Review notes

- Check soft-delete consistency: department and some GitHub/settings lookups include soft-deleted rows for uniqueness/reactivation, while other paths filter them out.
- Check duplicate prevention where the code relies on pre-insert `AnyAsync` checks rather than a shown database constraint, especially department/role names, memberships, assignments, installations, and settings keys.
- Check `AdminRepositoryService` deletion completeness and ordering, scan-plan override clearing, workspace cleanup in `finally`, lock release/rollback paths, and sequential batch regeneration with `EfContextTransaction.ClearPendingChanges` after failures.
- Check `AdminChatAssistantService` model-ID normalization between legacy `ModelConfig.Id` values and `AiModelSelectionIds`, case-insensitive dictionaries, and silent loss of malformed JSON arrays.
- Check GitHub credential handling: private-key values move through settings, cache, Base64 decoding, RSA import, and JWT creation; `SyncVisibilityAsync` in `AdminRepositoryService` catches all exceptions and continues.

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
