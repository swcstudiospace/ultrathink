<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Models","sourcesHash":"065963251dbf1ca3f5f4721f3da2f14a5725e40b7e0bbba9f8789407b6f0f814","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Models/Admin/ChatAssistantModels.cs","kb/src/OpenDeepWiki/Models/Admin/DepartmentModels.cs","kb/src/OpenDeepWiki/Models/Admin/GitHubImportModels.cs","kb/src/OpenDeepWiki/Models/Admin/McpProviderModels.cs","kb/src/OpenDeepWiki/Models/Admin/RepositoryModels.cs","kb/src/OpenDeepWiki/Models/Admin/RoleModels.cs","kb/src/OpenDeepWiki/Models/Admin/SettingsModels.cs","kb/src/OpenDeepWiki/Models/Admin/StatisticsModels.cs","kb/src/OpenDeepWiki/Models/Admin/ToolsModels.cs","kb/src/OpenDeepWiki/Models/Admin/UserModels.cs","kb/src/OpenDeepWiki/Models/Auth/LoginRequest.cs","kb/src/OpenDeepWiki/Models/Auth/LoginResponse.cs","kb/src/OpenDeepWiki/Models/Auth/OAuthCallbackRequest.cs","kb/src/OpenDeepWiki/Models/Auth/RegisterRequest.cs","kb/src/OpenDeepWiki/Models/Bookmark/AddBookmarkRequest.cs","kb/src/OpenDeepWiki/Models/Bookmark/BookmarkItemResponse.cs","kb/src/OpenDeepWiki/Models/Bookmark/BookmarkListResponse.cs","kb/src/OpenDeepWiki/Models/Bookmark/BookmarkResponse.cs","kb/src/OpenDeepWiki/Models/Bookmark/BookmarkStatusResponse.cs","kb/src/OpenDeepWiki/Models/GitHub/UserGitHubImportModels.cs","kb/src/OpenDeepWiki/Models/GitRepoCheckResponse.cs","kb/src/OpenDeepWiki/Models/Recommendation/RecommendationModels.cs","kb/src/OpenDeepWiki/Models/RegenerateRequest.cs","kb/src/OpenDeepWiki/Models/RepositoryAssignRequest.cs","kb/src/OpenDeepWiki/Models/RepositoryBranchesResponse.cs","kb/src/OpenDeepWiki/Models/RepositoryDocResponse.cs","kb/src/OpenDeepWiki/Models/RepositoryListResponse.cs","kb/src/OpenDeepWiki/Models/RepositorySubmitRequest.cs","kb/src/OpenDeepWiki/Models/RepositoryTreeNodeResponse.cs","kb/src/OpenDeepWiki/Models/RepositoryTreeResponse.cs","kb/src/OpenDeepWiki/Models/Subscription/AddSubscriptionRequest.cs","kb/src/OpenDeepWiki/Models/Subscription/SubscriptionListResponse.cs","kb/src/OpenDeepWiki/Models/Subscription/SubscriptionResponse.cs","kb/src/OpenDeepWiki/Models/Subscription/SubscriptionStatusResponse.cs","kb/src/OpenDeepWiki/Models/UpdateVisibilityRequest.cs","kb/src/OpenDeepWiki/Models/UpdateVisibilityResponse.cs","kb/src/OpenDeepWiki/Models/UserProfile/UpdateProfileRequest.cs","kb/src/OpenDeepWiki/Models/WikiCatalogResponse.cs","kb/src/OpenDeepWiki/Models/WikiDocResponse.cs"]} -->
# kb/src/OpenDeepWiki/Models

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the request, response, and DTO types exchanged by the OpenDeepWiki API, with no business logic beyond defaults, computed names, and declarative validation.

## Interface

All types are public mutable classes with `get; set;` properties in these files; no callers are shown in the given source.

- `kb/src/OpenDeepWiki/Models/Admin/ChatAssistantModels.cs`: `ChatAssistantConfigDto`, `UpdateChatAssistantConfigRequest`, `SelectableItemDto`, `SelectableModelItemDto`, `ChatAssistantConfigOptionsDto`.
- `kb/src/OpenDeepWiki/Models/Admin/DepartmentModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/RoleModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/UserModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/SettingsModels.cs`: department, role, user, and setting DTOs plus create, update, assignment, and password-reset requests.
- `kb/src/OpenDeepWiki/Models/Admin/RepositoryModels.cs`: `AdminRepositoryDto`, scan-plan, branch, task, graphify, document-regeneration, batch-operation, and operation-result types. `kb/src/OpenDeepWiki/Models/Admin/GitHubImportModels.cs` and `kb/src/OpenDeepWiki/Models/Admin/McpProviderModels.cs`: GitHub installation/import/config types; MCP provider, usage-log, statistics, and `PagedResult<​T>` types.
- `kb/src/OpenDeepWiki/Models/Admin/ToolsModels.cs` and `kb/src/OpenDeepWiki/Models/Admin/StatisticsModels.cs`: MCP, skill, model, AI-provider, connectivity-test, dashboard, and token-usage types.
- `kb/src/OpenDeepWiki/Models/Auth/LoginRequest.cs`, `kb/src/OpenDeepWiki/Models/Auth/RegisterRequest.cs`, `kb/src/OpenDeepWiki/Models/Auth/LoginResponse.cs`, `kb/src/OpenDeepWiki/Models/Auth/OAuthCallbackRequest.cs`: `LoginRequest`, `RegisterRequest`, `LoginResponse`, `UserInfo`, `OAuthCallbackRequest`.
- `kb/src/OpenDeepWiki/Models/Bookmark/AddBookmarkRequest.cs`, `kb/src/OpenDeepWiki/Models/Subscription/AddSubscriptionRequest.cs` and sibling response files: bookmark/subscription add, list, status, and result types.
- Root and feature models in `kb/src/OpenDeepWiki/Models/RepositorySubmitRequest.cs`, `kb/src/OpenDeepWiki/Models/RepositoryListResponse.cs`, `kb/src/OpenDeepWiki/Models/RepositoryBranchesResponse.cs`, `kb/src/OpenDeepWiki/Models/RepositoryTreeResponse.cs`, `kb/src/OpenDeepWiki/Models/WikiCatalogResponse.cs`, `kb/src/OpenDeepWiki/Models/Recommendation/RecommendationModels.cs`, `kb/src/OpenDeepWiki/Models/GitHub/UserGitHubImportModels.cs`, and related files: repository submission/retrieval, wiki content, recommendations, visibility, profile, regeneration, and Git checks.

## Contracts

- Most types enforce no runtime validation; unset strings default to `string.Empty`, lists to empty lists, and `BatchOperationRequest.Ids` to `Array.Empty<​string>()`.
- Validation attributes appear only on selected requests: `LoginRequest`, `RegisterRequest`, `AddBookmarkRequest`, `AddSubscriptionRequest`, `RepositorySubmitRequest`, `ArchiveRepositorySubmitRequest`, `LocalDirectoryRepositorySubmitRequest`, `RegenerateRequest`, `RepositoryAssignRequest`, `UpdateVisibilityRequest`, and `UpdateProfileRequest` use `Required`, `StringLength`, `EmailAddress`, or `Compare`.
- Nullable properties distinguish absent values, notably partial-update requests such as `UpdateDepartmentRequest`, `UpdateRoleRequest`, `UpdateUserRequest`, `SkillUpdateRequest`, and `UpdateRepositoryScanPlanRequest`, where non-nullable fields could not express omission.
- Request/DTO pairs separate inbound secrets from outbound indicators: requests carry fields such as `ApiKey`, `Password`, and `PrivateKey`, while corresponding DTOs expose `HasApiKey`, `HasSystemApiKey`, `HasAppId`, or `HasPrivateKey` booleans.
- Divergent defaults are part of the contract: `RepositorySubmitRequest.IsPublic` defaults `true` while the archive and local-directory variants default `false`; `GitHubRepoDto.DefaultBranch` and import types default `"main"`; language defaults include `"en-au"`.
- The only behaviour beyond properties is `AdminRepositoryDto.SourceTypeName`, `RepositoryItemResponse.SourceTypeName`/`StatusName`, and `RepositoryTreeResponse.StatusName` computed from enum `ToString()`, plus the `SkillDetailDto(SkillConfigDto)` copying constructor, which copies every base field listed and clones `Frontmatter` into a new `Dictionary`.

## Connections

- `kb/src/OpenDeepWiki/Models/Admin/RepositoryModels.cs`, `kb/src/OpenDeepWiki/Models/RepositoryListResponse.cs`, and `kb/src/OpenDeepWiki/Models/RepositoryTreeResponse.cs` depend on `OpenDeepWiki.Entities` for `RepositorySourceType`, `RepositoryStatus`, and `RepositoryScanDepthMode`.
- Attribute-bearing files depend on `System.ComponentModel.DataAnnotations`; `kb/src/OpenDeepWiki/Models/RepositorySubmitRequest.cs` also depends on `Microsoft.AspNetCore.Http.IFormFile`.
- `kb/src/OpenDeepWiki/Models/GitHub/UserGitHubImportModels.cs` reuses `GitHubInstallationDto` and `BatchImportRepo` from `OpenDeepWiki.Models.Admin`. Recursive shapes link `AdminDepartmentDto.Children`, `RepositoryTreeNodeResponse.Children`, and `WikiCatalogItemResponse.Children`.

## Review notes

- Check renames, type changes, and nullability on any property as wire-contract changes; check new secret-bearing fields against the `Has*` DTO pattern.
- Check default changes per variant, especially `IsPublic`, `IsActive`, `GenerateSkill`, branch, language, paging (`Page=1`, `PageSize=20` in `McpUsageLogFilter`), and recommendation weights in `RecommendationConfig`.
- When adding a `SkillConfigDto` field, check the `SkillDetailDto` copying constructor copies it; when adding an `AiModelConfigRequest` field, check the inherited exposure via `AiModelConfigDto`.
- Check that list properties remain initialised where callers may assume non-null, and that status remains an `int` in admin/bookmark-adjacent DTOs versus `RepositoryStatus` enum in public repository responses.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Models/Admin/ChatAssistantModels.cs`
- `kb/src/OpenDeepWiki/Models/Admin/DepartmentModels.cs`
- `kb/src/OpenDeepWiki/Models/Admin/GitHubImportModels.cs`
- `kb/src/OpenDeepWiki/Models/Admin/McpProviderModels.cs`
- `kb/src/OpenDeepWiki/Models/Admin/RepositoryModels.cs`
- `kb/src/OpenDeepWiki/Models/Admin/RoleModels.cs`
- `kb/src/OpenDeepWiki/Models/Admin/SettingsModels.cs`
- `kb/src/OpenDeepWiki/Models/Admin/StatisticsModels.cs`
- `kb/src/OpenDeepWiki/Models/Admin/ToolsModels.cs`
- `kb/src/OpenDeepWiki/Models/Admin/UserModels.cs`
- `kb/src/OpenDeepWiki/Models/Auth/LoginRequest.cs`
- `kb/src/OpenDeepWiki/Models/Auth/LoginResponse.cs`
- `kb/src/OpenDeepWiki/Models/Auth/OAuthCallbackRequest.cs`
- `kb/src/OpenDeepWiki/Models/Auth/RegisterRequest.cs`
- `kb/src/OpenDeepWiki/Models/Bookmark/AddBookmarkRequest.cs`
- `kb/src/OpenDeepWiki/Models/Bookmark/BookmarkItemResponse.cs`
- `kb/src/OpenDeepWiki/Models/Bookmark/BookmarkListResponse.cs`
- `kb/src/OpenDeepWiki/Models/Bookmark/BookmarkResponse.cs`
- `kb/src/OpenDeepWiki/Models/Bookmark/BookmarkStatusResponse.cs`
- `kb/src/OpenDeepWiki/Models/GitHub/UserGitHubImportModels.cs`
- `kb/src/OpenDeepWiki/Models/GitRepoCheckResponse.cs`
- `kb/src/OpenDeepWiki/Models/Recommendation/RecommendationModels.cs`
- `kb/src/OpenDeepWiki/Models/RegenerateRequest.cs`
- `kb/src/OpenDeepWiki/Models/RepositoryAssignRequest.cs`
- `kb/src/OpenDeepWiki/Models/RepositoryBranchesResponse.cs`
- `kb/src/OpenDeepWiki/Models/RepositoryDocResponse.cs`
- `kb/src/OpenDeepWiki/Models/RepositoryListResponse.cs`
- `kb/src/OpenDeepWiki/Models/RepositorySubmitRequest.cs`
- `kb/src/OpenDeepWiki/Models/RepositoryTreeNodeResponse.cs`
- `kb/src/OpenDeepWiki/Models/RepositoryTreeResponse.cs`
- `kb/src/OpenDeepWiki/Models/Subscription/AddSubscriptionRequest.cs`
- `kb/src/OpenDeepWiki/Models/Subscription/SubscriptionListResponse.cs`
- `kb/src/OpenDeepWiki/Models/Subscription/SubscriptionResponse.cs`
- `kb/src/OpenDeepWiki/Models/Subscription/SubscriptionStatusResponse.cs`
- `kb/src/OpenDeepWiki/Models/UpdateVisibilityRequest.cs`
- `kb/src/OpenDeepWiki/Models/UpdateVisibilityResponse.cs`
- `kb/src/OpenDeepWiki/Models/UserProfile/UpdateProfileRequest.cs`
- `kb/src/OpenDeepWiki/Models/WikiCatalogResponse.cs`
- `kb/src/OpenDeepWiki/Models/WikiDocResponse.cs`
