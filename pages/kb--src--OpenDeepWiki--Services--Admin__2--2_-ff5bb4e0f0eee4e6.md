<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Admin (2/2)","sourcesHash":"7c12cd59391310aea581b9c1f11f66c69a27f31d3374b8955f09f31c1cfd5d95","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Services/Admin/AdminToolsService.cs","kb/src/OpenDeepWiki/Services/Admin/AdminUserService.cs","kb/src/OpenDeepWiki/Services/Admin/DynamicConfigManager.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminApiKeyService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminChatAssistantService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminDepartmentService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminGitHubImportService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminMcpProviderService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminRepositoryService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminRoleService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminSettingsService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminStatisticsService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminToolsService.cs","kb/src/OpenDeepWiki/Services/Admin/IAdminUserService.cs","kb/src/OpenDeepWiki/Services/Admin/SystemSettingDefaults.cs"]} -->
# kb/src/OpenDeepWiki/Services/Admin (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the admin backend services for managing tools, AI providers and models, skills, users, and dynamic wiki configuration.

## Interface

- `kb/src/OpenDeepWiki/Services/Admin/AdminToolsService.cs` implements `IAdminToolsService` from `kb/src/OpenDeepWiki/Services/Admin/IAdminToolsService.cs`: CRUD for `McpConfig`, `AiProviderConfig`, `AiModelConfig`, and legacy `ModelConfig`; skill upload, listing, detail, file read, deletion, and disk refresh; `DiscoverAiModelsAsync`; and `TestAiProviderConnectivityAsync`. No external caller is shown in the provided source.
- `kb/src/OpenDeepWiki/Services/Admin/AdminUserService.cs` implements `IAdminUserService` from `kb/src/OpenDeepWiki/Services/Admin/IAdminUserService.cs`: paged user listing, get/create/update/delete, status, role assignment, and password reset.
- `kb/src/OpenDeepWiki/Services/Admin/DynamicConfigManager.cs` defines and implements `IDynamicConfigManager.RefreshWikiGeneratorOptionsAsync`, which applies `ai` settings onto `WikiGeneratorOptions`.
- `kb/src/OpenDeepWiki/Services/Admin/SystemSettingDefaults.cs` is a static helper exposing eight provider/model key constants, `WikiGeneratorDefaults`, `InitializeDefaultsAsync`, `ApplyToWikiGeneratorOptions`, and `ApplySettingToOption`.
- Interfaces without implementations in the provided source: `IAdminApiKeyService` (also defining `ApiKeyCreateResult` and `ApiKeyListItem`, the former carrying `PlainTextKey`), `IAdminChatAssistantService`, `IAdminDepartmentService`, `IAdminGitHubImportService`, `IAdminMcpProviderService`, `IAdminRepositoryService`, `IAdminRoleService`, `IAdminSettingsService`, `IAdminStatisticsService`.

## Contracts

- Most queries filter `!IsDeleted`; deletes set `IsDeleted` and `UpdatedAt` rather than removing rows. Updates and deletes return `false`, and single gets return `null`, when the row is missing or deleted. `DeleteSkillAsync` additionally deletes the skill directory before saving.
- DTO mappings expose `HasApiKey` booleans instead of stored keys for MCP, AI provider, and model configs. Provider, MCP, and model-config updates overwrite the stored key only when the request key is non-null; creation assigns the request key directly. Password and key assignment expressions are redacted in the provided source, so their handling cannot be described.
- `UploadSkillAsync` extracts the zip to a temporary directory, requires `SKILL.md` at the root or one subdirectory down, requires `name` matching `^[a-z0-9]+(-[a-z0-9]+)*$` and a non-empty `description`, and rejects a duplicate live skill name with `InvalidOperationException`; it deletes any existing target directory, moves the extracted directory under the skills base path, then saves. The temporary directory is deleted in `finally`, swallowing deletion errors.
- `GetSkillFileContentAsync` resolves the requested path against the skill folder and throws `UnauthorizedAccessException` when the normalized path does not start with the skill base path; it returns `null` for a missing config or file.
- `RefreshSkillsFromDiskAsync` registers only directories whose folder name equals the frontmatter `name` and that have a `description`, skipping per-directory parse failures with a warning and saving once at the end.
- `DiscoverAiModelsAsync` and `TestAiProviderConnectivityAsync` throw `InvalidOperationException` for a missing provider; connectivity also throws when no model can be resolved. HTTP connectivity uses a 30-second linked timeout and returns a failure result with status code and response text truncated to 600 characters rather than throwing on non-success responses. The Muse branch uses a 60-second timeout and converts `MuseCodeException` and its own timeout into failure results.
- `CreateUserAsync` throws `InvalidOperationException` on duplicate live email; `DeleteUserAsync` throws for system users. `UpdateUserAsync` applies only non-null fields; `UpdateUserRolesAsync` soft-deletes existing assignments and inserts the given role IDs.
- `DynamicConfigManager.RefreshWikiGeneratorOptionsAsync` mutates the object returned by `_optionsMonitor.CurrentValue`, logs, and rethrows on failure.

## Connections

- Persistence goes through `IContext` with Entity Framework Core (`McpConfigs`, `SkillConfigs`, `AiProviderConfigs`, `AiModelConfigs`, `ModelConfigs`, `Users`, `UserRoles`, `Roles`, `SystemSettings`).
- `AdminToolsService` depends on `IConfiguration` (`Skills:BasePath`, defaulting to `skills` under `AppContext.BaseDirectory`, created in the constructor), `IHttpClientFactory`, `IOptions<​MuseCodeOptions>`, `AiProviderResolver`, `MuseCodeChatClient`, YamlDotNet for `SKILL.md` frontmatter, and the filesystem via `ZipArchive`, `Directory`, and `File`.
- `DynamicConfigManager` depends on `IOptionsMonitor<​WikiGeneratorOptions>` and `IAdminSettingsService`; `SystemSettingDefaults` depends on `IConfiguration`, `IContext`, and `WikiGeneratorOptionsConfigurator`.

## Review notes

- Check the prefix test in `GetSkillFileContentAsync`: it compares full paths with `StartsWith` and no trailing separator, and no equivalent check is shown for `FolderPath` values used in other path combinations or for zip entry handling in `ExtractToDirectory`.
- Check ordering in `UploadSkillAsync` and `DeleteSkillAsync`: filesystem deletion and moves happen before `SaveChangesAsync`, so a failed save can leave disk and database inconsistent. `RefreshSkillsFromDiskAsync` matches existing skills by `Name` but compares against folder names.
- Check `ParseSkillMd`: YAML errors are swallowed into an empty frontmatter dictionary, and the frontmatter end is found with `IndexOf("---", 3)`. `LoadSkillFrontmatterAsync` likewise returns an empty dictionary on any failure.
- Check `SystemSettingDefaults.ApplySettingToOption`: `WIKI_LANGUAGES` ignores the supplied value and assigns `WikiLanguageNames.DefaultLanguages`, the Graphify keys have entries in `WikiGeneratorDefaults` but no case in `ApplySettingToOption` or `GetOptionDefaultValue`, and unparsable numeric or boolean values are silently ignored.
- Check that connectivity and discovery send the stored API key to the configured `BaseUrl`/`ModelsEndpoint`, including request-supplied base URL and key overrides in `TestAiProviderConnectivityAsync`.
- Check pagination inputs in `GetUsersAsync` and role or provider ID validity in `UpdateUserRolesAsync`, `CreateAiModelAsync`, and `CreateModelConfigAsync`; no validation of those references is shown in the provided source.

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
