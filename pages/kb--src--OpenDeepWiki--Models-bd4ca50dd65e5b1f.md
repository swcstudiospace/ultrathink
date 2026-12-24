<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Models","sourcesHash":"1fc9bfdebe21b1f2e64f3406354dfe1c8e5a8f115c0402593afee71b9e8fc5ce","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Models/Admin/ChatAssistantModels.cs","kb/src/OpenDeepWiki/Models/Admin/DepartmentModels.cs","kb/src/OpenDeepWiki/Models/Admin/GitHubImportModels.cs","kb/src/OpenDeepWiki/Models/Admin/McpProviderModels.cs","kb/src/OpenDeepWiki/Models/Admin/RepositoryModels.cs","kb/src/OpenDeepWiki/Models/Admin/RoleModels.cs","kb/src/OpenDeepWiki/Models/Admin/SettingsModels.cs","kb/src/OpenDeepWiki/Models/Admin/StatisticsModels.cs","kb/src/OpenDeepWiki/Models/Admin/ToolsModels.cs","kb/src/OpenDeepWiki/Models/Admin/UserModels.cs","kb/src/OpenDeepWiki/Models/Auth/LoginRequest.cs","kb/src/OpenDeepWiki/Models/Auth/LoginResponse.cs","kb/src/OpenDeepWiki/Models/Auth/OAuthCallbackRequest.cs","kb/src/OpenDeepWiki/Models/Auth/RegisterRequest.cs","kb/src/OpenDeepWiki/Models/Bookmark/AddBookmarkRequest.cs","kb/src/OpenDeepWiki/Models/Bookmark/BookmarkItemResponse.cs","kb/src/OpenDeepWiki/Models/Bookmark/BookmarkListResponse.cs","kb/src/OpenDeepWiki/Models/Bookmark/BookmarkResponse.cs","kb/src/OpenDeepWiki/Models/Bookmark/BookmarkStatusResponse.cs","kb/src/OpenDeepWiki/Models/GitHub/UserGitHubImportModels.cs","kb/src/OpenDeepWiki/Models/GitRepoCheckResponse.cs","kb/src/OpenDeepWiki/Models/Recommendation/RecommendationModels.cs","kb/src/OpenDeepWiki/Models/RegenerateRequest.cs","kb/src/OpenDeepWiki/Models/RepositoryAssignRequest.cs","kb/src/OpenDeepWiki/Models/RepositoryBranchesResponse.cs","kb/src/OpenDeepWiki/Models/RepositoryDocResponse.cs","kb/src/OpenDeepWiki/Models/RepositoryListResponse.cs","kb/src/OpenDeepWiki/Models/RepositorySubmitRequest.cs","kb/src/OpenDeepWiki/Models/RepositoryTreeNodeResponse.cs","kb/src/OpenDeepWiki/Models/RepositoryTreeResponse.cs","kb/src/OpenDeepWiki/Models/Subscription/AddSubscriptionRequest.cs","kb/src/OpenDeepWiki/Models/Subscription/SubscriptionListResponse.cs","kb/src/OpenDeepWiki/Models/Subscription/SubscriptionResponse.cs","kb/src/OpenDeepWiki/Models/Subscription/SubscriptionStatusResponse.cs","kb/src/OpenDeepWiki/Models/UpdateVisibilityRequest.cs","kb/src/OpenDeepWiki/Models/UpdateVisibilityResponse.cs","kb/src/OpenDeepWiki/Models/UserProfile/UpdateProfileRequest.cs","kb/src/OpenDeepWiki/Models/WikiCatalogResponse.cs","kb/src/OpenDeepWiki/Models/WikiDocResponse.cs"]} -->
# kb/src/OpenDeepWiki/Models

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the plain data-transfer, request, and response types exchanged by the OpenDeepWiki API surface, with almost no executable logic.

## Interface

No call sites are shown in the provided sources; the interface is the exported types themselves. Admin types in `kb/src/OpenDeepWiki/Models/Admin/ChatAssistantModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/DepartmentModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/GitHubImportModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/McpProviderModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/RepositoryModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/RoleModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/SettingsModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/StatisticsModels.cs`, `kb/src/OpenDeepWiki/Models/Admin/ToolsModels.cs`, and `kb/src/OpenDeepWiki/Models/Admin/UserModels.cs` cover chat-assistant config, departments, GitHub import, MCP providers and usage, repositories and scan plans, roles, settings, statistics, AI/MCP/Skill tooling, and users. Non-admin types cover auth in `kb/src/OpenDeepWiki/Models/Auth/LoginRequest.cs`, `kb/src/OpenDeepWiki/Models/Auth/LoginResponse.cs`, `kb/src/OpenDeepWiki/Models/Auth/OAuthCallbackRequest.cs`, and `kb/src/OpenDeepWiki/Models/Auth/RegisterRequest.cs`; bookmarks under `kb/src/OpenDeepWiki/Models/Bookmark/`; subscriptions under `kb/src/OpenDeepWiki/Models/Subscription/`; recommendations in `kb/src/OpenDeepWiki/Models/Recommendation/RecommendationModels.cs`; user GitHub import in `kb/src/OpenDeepWiki/Models/GitHub/UserGitHubImportModels.cs`; profile updates in `kb/src/OpenDeepWiki/Models/UserProfile/UpdateProfileRequest.cs`; and repository/wiki payloads in `kb/src/OpenDeepWiki/Models/GitRepoCheckResponse.cs`, `kb/src/OpenDeepWiki/Models/RegenerateRequest.cs`, `kb/src/OpenDeepWiki/Models/RepositoryAssignRequest.cs`, `kb/src/OpenDeepWiki/Models/RepositoryBranchesResponse.cs`, `kb/src/OpenDeepWiki/Models/RepositoryDocResponse.cs`, `kb/src/OpenDeepWiki/Models/RepositoryListResponse.cs`, `kb/src/OpenDeepWiki/Models/RepositorySubmitRequest.cs`, `kb/src/OpenDeepWiki/Models/RepositoryTreeNodeResponse.cs`, `kb/src/OpenDeepWiki/Models/RepositoryTreeResponse.cs`, `kb/src/OpenDeepWiki/Models/UpdateVisibilityRequest.cs`, `kb/src/OpenDeepWiki/Models/UpdateVisibilityResponse.cs`, `kb/src/OpenDeepWiki/Models/WikiCatalogResponse.cs`, and `kb/src/OpenDeepWiki/Models/WikiDocResponse.cs`.

## Contracts

Most types are mutable auto-properties with no methods, guards, or thrown exceptions. Invariants are limited to initializers: non-nullable strings default to `string.Empty`, lists to empty collections, and selected defaults such as `"main"`, `"en"`, `"streamable_http"`, `"OpenAI"`, `"ApiKey"`, `"chat"`, and `"1.0.0"`. Validation exists only as DataAnnotations where present, notably `[Required]`, `[StringLength]`, `[EmailAddress]`, and `[Compare]` on auth, repository-submit, bookmark, subscription, regenerate, assign, visibility, and profile requests; the admin models shown carry no such attributes. Nullable properties distinguish optional fields, and several update requests use nullable value types and strings where create requests use non-nullable ones. Failure is represented, not enforced, by `Success`/`ErrorMessage`-style response fields. `SkillDetailDto` in `kb/src/OpenDeepWiki/Models/Admin/ToolsModels.cs` has the only substantive constructor: it copies every `SkillConfigDto` field and copies `Frontmatter` into a new dictionary.

## Connections

Dependencies shown are `System.ComponentModel.DataAnnotations`, `Microsoft.AspNetCore.Http.IFormFile` for archive upload, and `OpenDeepWiki.Entities` enums `RepositorySourceType`, `RepositoryStatus`, and `RepositoryScanDepthMode`. Internal reuse includes `AiModelConfigDto : AiModelConfigRequest`, `SelectableModelItemDto : SelectableItemDto`, `SkillDetailDto : SkillConfigDto`, generic `PagedResult<​T>`, recursive `Children` collections on department, tree, and catalog types, and reuse of admin GitHub types by `kb/src/OpenDeepWiki/Models/GitHub/UserGitHubImportModels.cs`.

## Review notes

Check API-contract breakage from renamed properties, changed nullability, or changed defaults. When adding a `SkillConfigDto` field, update the `SkillDetailDto` copy constructor or the field will be dropped. Keep raw secrets such as `ApiKey`, `PrivateKey`, and `AuthPassword` on request types only; DTOs shown expose `HasApiKey`/`HasSystemApiKey` booleans instead. Watch the mixed status representations, such as `int Status` in admin repository DTOs versus `RepositoryStatus` in public repository responses, and the several duplicated pagination shapes beside `PagedResult<​T>`.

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
