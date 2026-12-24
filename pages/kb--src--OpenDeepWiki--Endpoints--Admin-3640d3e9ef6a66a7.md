<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Endpoints/Admin","sourcesHash":"3e627026b9fe0795169fb9c3ac2357b381008c6467f09b22b59e77609a01fc4f","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Endpoints/Admin/AdminApiKeyEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminChatAssistantEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminDepartmentEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminGitHubImportEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminMcpProviderEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminRepositoryEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminRoleEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminSettingsEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminStatisticsEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminToolsEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/Admin/AdminUserEndpoints.cs"]} -->
# kb/src/OpenDeepWiki/Endpoints/Admin

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the minimal-API HTTP endpoints for the admin area, delegating all work to injected admin services.

## Interface

- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminEndpoints.cs`: `MapAdminEndpoints(this IEndpointRouteBuilder)` creates `/api/admin` with `RequireAuthorization("AdminOnly")` and calls the statistics, repository, user, role, department, tools, settings, chat-assistant, MCP-provider, and API-key mappers. It does not call `MapAdminGitHubImportEndpoints` in the shown code.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminApiKeyEndpoints.cs`: `MapAdminApiKeyEndpoints` maps `POST /api-keys`, `GET /api-keys`, `DELETE /api-keys/{id}`; also exports `CreateApiKeyRequest` with required `Name`/`UserId` and optional `Scope`/`ExpiresInDays`.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminChatAssistantEndpoints.cs`: `GET`/`PUT /chat-assistant/config`.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminDepartmentEndpoints.cs`: CRUD on `/departments`, plus `/tree`, `/{id}/users`, and `/{id}/repositories` sub-resources.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminGitHubImportEndpoints.cs`: `MapAdminGitHubImportEndpoints` maps `/github/status`, `/github/config` (GET/POST/DELETE), `/github/install-url`, `/github/installations` (POST/DELETE), `/github/installations/{installationId:long}/repos`, and `/github/batch-import`.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminMcpProviderEndpoints.cs`: CRUD on `/mcp-providers` and `GET /mcp-providers/usage-logs`.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminRepositoryEndpoints.cs`: CRUD on `/repositories`, plus `management`, `status`, `sync-stats`, `scan-plan` (GET/PUT/reevaluate), `regenerate`, `graphify` (GET/generate), `documents/regenerate`, `documents/content`, and `batch/regenerate|sync-stats|delete`.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminRoleEndpoints.cs`: CRUD on `/roles`.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminSettingsEndpoints.cs`: `GET /settings`, `GET /settings/{key}`, `PUT /settings`, `POST /settings/list-provider-models`; declares internal `ListProviderModelsRequest` and `ProviderModelInfo` records.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminStatisticsEndpoints.cs`: `GET /statistics/dashboard|token-usage|mcp-usage`.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminToolsEndpoints.cs`: `MapAdminToolsEndpoints` delegating to private mappers for `/tools/mcps`, `/tools/skills` (including `upload`, `{id}/files/{*filePath}`, `refresh`), `/tools/models`, `/tools/ai-providers` (including `discover-models`, `test-connectivity`), and `/tools/ai-models`.
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminUserEndpoints.cs`: CRUD on `/users`, plus `status`, `roles`, and `reset-password`.

## Contracts

- Most handlers return `Results.Ok(new { success = true, data = ... })`. `kb/src/OpenDeepWiki/Endpoints/Admin/AdminApiKeyEndpoints.cs` diverges: it returns the service result directly and uses `{ error = true, message }` on failure.
- Null or `false` service results map to `NotFound` in department, role, user, repository, settings-by-key, MCP-provider, and tools update/delete handlers.
- Error handling is per-handler, not global: API-key creation catches only `ArgumentException` → `BadRequest`; department/role/user creation catches `Exception` → `BadRequest`; GitHub handlers mostly catch `InvalidOperationException` → `BadRequest`, with the repos handler catching `Exception`; chat-assistant, MCP-provider, and many tools handlers have no `try/catch`.
- Pagination guards shown: `page <​= 0` → `1` and `pageSize <​= 0` → `20` in repository, user, and MCP usage-log lists, with `pageSize` additionally capped at `100` only in `kb/src/OpenDeepWiki/Endpoints/Admin/AdminMcpProviderEndpoints.cs`; statistics handlers coerce `days <​= 0` → `7`.
- Repository regeneration maps service outcome to `Ok`/`Conflict` (when `StatusCode == 409`)/`BadRequest`; scan-plan re-evaluation maps to `Ok`/`Conflict`.
- Skill upload in `kb/src/OpenDeepWiki/Endpoints/Admin/AdminToolsEndpoints.cs` rejects non-form requests, missing/empty `file`, and non-`.zip` filenames with `BadRequest`, maps `InvalidOperationException` to `BadRequest`, and maps `UnauthorizedAccessException` from file-content reads to `BadRequest`; the upload route calls `DisableAntiforgery()`.
- `POST /settings/list-provider-models` rejects empty `ProviderId`, falls back to discovered models when no active configured models exist, and maps `TaskCanceledException`, `HttpRequestException`, and `JsonException` to `BadRequest`.
- `POST /github/batch-import` returns `Unauthorized` when `IUserContext.UserId` is empty.

## Connections

- Depends on `IAdminApiKeyService`, `IAdminChatAssistantService`, `IAdminDepartmentService`, `IAdminGitHubImportService`, `IAdminMcpProviderService`, `IAdminRepositoryService`, `IAdminRoleService`, `IAdminSettingsService`, `IAdminStatisticsService`, `IAdminToolsService`, `IAdminUserService`, `IDynamicConfigManager`, `IGraphifyArtifactService`, `IUserContext`, `GitHubAppCredentialCache`, and `IConfiguration`. Request/response types come from `OpenDeepWiki.Models.Admin`. Settings update calls `IDynamicConfigManager.RefreshWikiGeneratorOptionsAsync()` after persisting.

## Review notes

- Check that any new sub-mapper is actually registered in `kb/src/OpenDeepWiki/Endpoints/Admin/AdminEndpoints.cs` (GitHub import currently is not) and therefore inherits the `AdminOnly` group.
- Check envelope and error-shape consistency when adding handlers, and whether uncaught exception types will surface as 500s.
- Check pagination bounds on new list endpoints; only MCP usage logs cap `pageSize`.
- Check that `ex.Message` exposure in `BadRequest` bodies remains intended for new handlers.
- Check the `/github/install-url` fallback chain in `kb/src/OpenDeepWiki/Endpoints/Admin/AdminGitHubImportEndpoints.cs` (`cache.AppName`, configuration key, two environment variables, then a literal default) when renaming config keys.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminApiKeyEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminChatAssistantEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminDepartmentEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminGitHubImportEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminMcpProviderEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminRepositoryEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminRoleEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminSettingsEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminStatisticsEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminToolsEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/Admin/AdminUserEndpoints.cs`
