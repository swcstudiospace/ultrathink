<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Admin (2/2)","sourcesHash":"08841a674a55150a8d36394b1bd88de753f79e90642f057b7b67b0c91567ba72","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Services/Admin/AdminToolsService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminUserService.cs","kb/src/OpenDeepWiki/Services/Admin/DynamicConfigManager.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminApiKeyService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminChatAssistantService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminDepartmentService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminGitHubImportService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminMcpProviderService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminRepositoryService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminRoleService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminSettingsService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminStatisticsService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminToolsService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminUserService.cs","kb/src/OpenDeepWiki/Services/Admin/SystemSettingDefaults.cs"]} -->
# kb/src/OpenDeepWiki/Services/Admin (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part provides the admin services for users, MCP/skill/tool configuration, AI providers and models, and wiki-generator settings under `kb/src/OpenDeepWiki/Services/Admin`.

## Interface

- `kb/src/OpenDeepWiki/Services/Admin/AdminToolsService.cs`: `AdminToolsService : IAdminToolsService` exposes MCP config CRUD (`Get/Create/Update/DeleteMcpConfigAsync`), skill operations (`GetSkillConfigsAsync`, `GetSkillDetailAsync`, `UploadSkillAsync`, `UpdateSkillAsync`, `DeleteSkillAsync`, `GetSkillFileContentAsync`, `RefreshSkillsFromDiskAsync`), AI provider/model CRUD (`Get/Create/Update/DeleteAiProviderAsync`, `Get/Create/Update/DeleteAiModelAsync`), `DiscoverAiModelsAsync`, `TestAiProviderConnectivityAsync`, and legacy model-config CRUD (`Get/Create/Update/DeleteModelConfigAsync`).
- `kb/src/OpenDeepWiki/Services/Admin/AdminUserService.cs`: `AdminUserService : IAdminUserService` exposes paged user listing, get/create/update/delete, status and role updates, and `ResetPasswordAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/DynamicConfigManager.cs`: `DynamicConfigManager : IDynamicConfigManager` exposes only `RefreshWikiGeneratorOptionsAsync`.
- `kb/src/OpenDeepWiki/Services/Admin/SystemSettingDefaults.cs`: static `SystemSettingDefaults` exposes key constants, `WikiGeneratorDefaults`, `InitializeDefaultsAsync`, `ApplyToWikiGeneratorOptions`, and `ApplySettingToOption`.
- Interface-only in this slice, with no implementation shown: `kb/src/OpenDeepWiki/Services/Admin/IAdminApiKeyService.cs` (also defining `ApiKeyCreateResult`/`ApiKeyListItem`), `IAdminChatAssistantService.cs`, `IAdminDepartmentService.cs`, `IAdminGitHubImportService.cs`, `IAdminMcpProviderService.cs`, `IAdminRepositoryService.cs`, `IAdminRoleService.cs`, `IAdminSettingsService.cs`, `IAdminStatisticsService.cs`. `IAdminToolsService.cs` and `IAdminUserService.cs` declare the contracts implemented above. No external call sites are shown in the given source.

## Contracts

- Queries in `AdminToolsService.cs` and `AdminUserService.cs` filter `!IsDeleted`; deletes are soft deletes setting `IsDeleted` and `UpdatedAt`, except `DeleteSkillAsync`, which also recursively deletes the skill directory before saving. Missing/non-deleted records make updates/deletes return `false` and gets return `null`.
- Creates assign `Guid.NewGuid().ToString()` ids and `DateTime.UtcNow`. MCP and AI-provider updates overwrite `ApiKey` only when `request.ApiKey != null`; other fields are overwritten unconditionally. AI-provider `BaseUrl` is `TrimEnd('/')`ed on create/update. `CreateUserAsync` throws `InvalidOperationException` when a non-deleted user has the same email, and forces `Status = 1`. `DeleteUserAsync` throws `InvalidOperationException` for `IsSystem` users. `UpdateUserAsync` applies only non-null fields; `UpdateUserRolesAsync` soft-deletes all existing role links then inserts the supplied ids.
- `UploadSkillAsync` extracts the zip to a temp directory, finds `SKILL.md` only at the root or one subdirectory deep, requires frontmatter `name` matching `^[a-z0-9]+(-[a-z0-9]+)*$` and a non-empty `description`, rejects duplicate non-deleted skill names, deletes any existing target directory, then moves the skill root into the skills base path. `GetSkillFileContentAsync` resolves the full path and throws `UnauthorizedAccessException` when it does not start with the skill's full base path. `LoadSkillFrontmatterAsync` and `ParseSkillMd` swallow parse failures and yield empty frontmatter. `RefreshSkillsFromDiskAsync` skips directories without `SKILL.md`, names already in the database, and folders whose frontmatter `name` differs from the folder name.
- `DiscoverAiModelsAsync` throws `InvalidOperationException` when the provider is missing and calls `EnsureSuccessStatusCode` on the models response. `TestAiProviderConnectivityAsync` resolves the model from request, then provider default, then the first active model, throwing `InvalidOperationException` if none exists; HTTP failures are returned as `Success = false` results with the body truncated to 600 characters rather than thrown.

## Connections

- Persistence goes through `IContext` (`McpConfigs`, `SkillConfigs`, `AiProviderConfigs`, `AiModelConfigs`, `ModelConfigs`, `Users`, `UserRoles`, `Roles`, `SystemSettings`) via Entity Framework Core. `AdminToolsService` also depends on `IConfiguration` (`Skills:BasePath`, falling back to `AppContext.BaseDirectory/skills`, created in the constructor), `IHttpClientFactory`, `MuseCodeOptions`, `AiProviderResolver`, `MuseCodeChatClient`, the filesystem, `ZipArchive`, and YamlDotNet. `DynamicConfigManager` depends on `IOptionsMonitor<​WikiGeneratorOptions>` and `IAdminSettingsService`; `SystemSettingDefaults` depends on `WikiGeneratorOptions` and `WikiGeneratorOptionsConfigurator`.

## Review notes

- Check the `GraphifyProviderId`/`GraphifyModelId` keys in `SystemSettingDefaults.cs`: they appear in `WikiGeneratorDefaults` but have no case in `GetOptionDefaultValue` or `ApplySettingToOption`, so they seed as empty and are never applied. Numeric/boolean settings are silently ignored when `TryParse` fails; verify that is intended at call sites you change.
- In `AdminToolsService.cs`, review ordering of side effects: skill upload deletes an existing target directory and `DeleteSkillAsync` deletes files before `SaveChangesAsync`, so a failed save leaves disk and database inconsistent. Review zip extraction and the string-prefix path check in `GetSkillFileContentAsync` when changing skill file access.
- Verify connectivity changes per `AiRequestType` in `CreateConnectivityRequest`, including Anthropic/Azure header handling, the 30-second HTTP timeout versus the 60-second Muse CLI timeout, and DeepSeek `ThinkingConfigJson` merging, which swallows `JsonException`.
- `DynamicConfigManager.RefreshWikiGeneratorOptionsAsync` mutates `_optionsMonitor.CurrentValue` in place and rethrows on failure; check the effective lifetime and visibility of that mutation when changing it.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Admin/AdminToolsService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/AdminUserService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/DynamicConfigManager.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminApiKeyService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminChatAssistantService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminDepartmentService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminGitHubImportService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminMcpProviderService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminRepositoryService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminRoleService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminSettingsService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminStatisticsService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminToolsService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/IAdminUserService.cs`
- `kb/src/OpenDeepWiki/Services/Admin/SystemSettingDefaults.cs`
