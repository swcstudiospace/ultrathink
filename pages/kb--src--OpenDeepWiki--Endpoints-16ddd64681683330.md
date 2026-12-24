<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Endpoints","sourcesHash":"9e5e8b30724d775f3371fdbc697bd81de31c3704ae321b1847266f67db66493c","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Endpoints/ApiKeyEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/AuthEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/BranchGenerationEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/ChatAppEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/ChatAssistantEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/ChatEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/EmbedEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/GitHubImportEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/IncrementalUpdateEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/McpProviderEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/OAuthEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/OrganizationEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/RepositoryUploadEndpoints.cs","kb/src/OpenDeepWiki/Endpoints/SystemEndpoints.cs"]} -->
# kb/src/OpenDeepWiki/Endpoints

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module registers the HTTP minimal-API routes for authentication, repositories, chat, embedding, and system information.

Interface

- `kb/src/OpenDeepWiki/Endpoints/ApiKeyEndpoints.cs`: `MapApiKeyEndpoints` registers `GET|POST /api/auth/api-keys` and `DELETE /api/auth/api-keys/{id}`; exports `CreateUserApiKeyRequest`.
- `kb/src/OpenDeepWiki/Endpoints/AuthEndpoints.cs`: `MapAuthEndpoints` registers `POST /api/auth/login|register` and `GET /api/auth/me`.
- `kb/src/OpenDeepWiki/Endpoints/OAuthEndpoints.cs`: `MapOAuthEndpoints` registers `GET /api/oauth/{provider}/authorize|callback` and `GET /api/oauth/github|gitee/login`.
- `kb/src/OpenDeepWiki/Endpoints/BranchGenerationEndpoints.cs`: `MapBranchGenerationEndpoints` registers `POST /api/v1/repositories/{repositoryId}/branches/{branchId}/generation-tasks/full`, `GET /api/v1/branch-generation-tasks/{taskId}`, and `POST .../{taskId}/retry|cancel`; exports `AuthorizeRepositoryMutationAsync`, `AuthorizeTaskMutationAsync`, `BranchGenerationTaskResponse`, `BranchGenerationErrorResponse`, and `BranchGenerationLockResponse`.
- `kb/src/OpenDeepWiki/Endpoints/IncrementalUpdateEndpoints.cs`: `MapIncrementalUpdateEndpoints` registers `POST .../incremental-update`, `POST .../merge-ping`, `GET /api/v1/incremental-updates/{taskId}`, `POST .../{taskId}/retry`, `GET .../{taskId}/impact`, and `POST /api/v1/incremental-updates/drift`; exports request and response types including `MergePingRequest`, `DriftRecordRequest`, and `IncrementalUpdateTaskResponse`.
- `kb/src/OpenDeepWiki/Endpoints/ChatAppEndpoints.cs`: `MapChatAppEndpoints` registers CRUD, secret regeneration, statistics, logs, AI provider, and AI model routes under `/api/v1/apps`.
- `kb/src/OpenDeepWiki/Endpoints/ChatAssistantEndpoints.cs` and `kb/src/OpenDeepWiki/Endpoints/EmbedEndpoints.cs`: `MapChatAssistantEndpoints` and `MapEmbedEndpoints` register config, models, share, and `POST .../stream` server-sent-event routes under `/api/v1/chat` and `/api/v1/embed`.
- `kb/src/OpenDeepWiki/Endpoints/ChatEndpoints.cs`: `MapChatEndpoints` registers anonymous webhook routes under `/api/chat/webhook` and provider and queue routes under `/api/chat/admin`; exports `ChatEndpointsLogger`, `ProviderStatusResponse`, `QueueStatusResponse`, `DeadLetterListResponse`, and `DeadLetterMessageResponse`.
- `kb/src/OpenDeepWiki/Endpoints/GitHubImportEndpoints.cs`, `kb/src/OpenDeepWiki/Endpoints/OrganizationEndpoints.cs`, `kb/src/OpenDeepWiki/Endpoints/McpProviderEndpoints.cs`, `kb/src/OpenDeepWiki/Endpoints/RepositoryUploadEndpoints.cs`, and `kb/src/OpenDeepWiki/Endpoints/SystemEndpoints.cs`: `MapGitHubImportEndpoints`, `MapOrganizationEndpoints`, `MapMcpProviderEndpoints`, `MapRepositoryUploadEndpoints`, and `MapSystemEndpoints` register `/api/github`, `/api/organizations`, `/api/mcp-providers`, `POST /api/v1/repositories/submit-archive`, and `GET /api/system/version`. No caller of these registration methods is shown in the given source.

Contracts

- Group-level `RequireAuthorization` is applied in `kb/src/OpenDeepWiki/Endpoints/ApiKeyEndpoints.cs`, `kb/src/OpenDeepWiki/Endpoints/ChatAppEndpoints.cs`, `kb/src/OpenDeepWiki/Endpoints/GitHubImportEndpoints.cs`, and `kb/src/OpenDeepWiki/Endpoints/OrganizationEndpoints.cs`; handlers additionally return `401` when the resolved user id is empty. Login, registration, OAuth, webhook, MCP provider, embed, and chat config/model/share-read routes are anonymous or have no authorization call in the shown code.
- `kb/src/OpenDeepWiki/Endpoints/BranchGenerationEndpoints.cs` mutation handlers return `401` when unauthenticated, `404` for a missing repository or task, and `403` when the caller is neither owner nor in role `Admin`; `GetTaskAsync` performs no such check in the shown code. Service error codes map to `404`, `409`, `400`, or `500` in `ToResult`.
- `kb/src/OpenDeepWiki/Endpoints/IncrementalUpdateEndpoints.cs` trigger, merge-ping, impact, retry, and drift handlers use owner-or-Admin checks; several paths return the same `404 REPOSITORY_NOT_FOUND` body for anonymous, missing-repository, and non-owner cases. Merge-ping rejects an empty or non-hex `7-40` character `MergeSha` and values exceeding `IncrementalUpdateService.MaxMergePingChangedPaths`, `MaxMergePingSourceLength`, or `MaxMergePingPathLength`. Retry only accepts `Failed` tasks, resets status to `Pending`, increments `RetryCount`, and clears error and start/completion times.
- Validation and failure shapes vary by file: `ArgumentException`, `InvalidOperationException`, and `UnauthorizedAccessException` map to `400` or `401` where caught; uncaught service exceptions propagate except where a handler catches `Exception` and returns `400` or `500`. Chat and embed streams write retryable SSE error events for timeout, connection, and other exceptions, and swallow `OperationCanceledException`.
- `kb/src/OpenDeepWiki/Endpoints/ChatAppEndpoints.cs` caps log `pageSize` at `100`; statistics default to the last 30 days. `kb/src/OpenDeepWiki/Endpoints/RepositoryUploadEndpoints.cs` rejects non-form requests with `400`, defaults an empty branch name to `main`, and parses `isPublic` and `generateSkill` as false unless parsing succeeds.

Connections

- Handlers depend on `IUserContext`, `IAdminApiKeyService`, `IAuthService`, `IOAuthService`, `IOrganizationService`, and `IUserGitHubImportService` for identity and account operations.
- Handlers depend on `IBranchGenerationTaskService`, `IIncrementalUpdateService`, `WikiPageGenerationRecordService`, `IChatAppService`, `IAppStatisticsService`, `IChatLogService`, `IChatAssistantService`, `IChatShareService`, `IEmbedService`, and `RepositoryService` for domain work.
- Several handlers query `IContext` directly with Entity Framework Core, including repositories, branches, tasks, generation records, AI provider/model configs, and MCP providers. `kb/src/OpenDeepWiki/Endpoints/ChatEndpoints.cs` also depends on `IMessageRouter`, `IChatConfigService`, `IMessageQueue`, and `ILogger<​ChatEndpointsLogger>`.

Review notes

- Check authorization on every new route, especially task reads, chat admin routes, webhooks, and any route that queries `IContext` directly without an owner check.
- Check that error bodies and status codes remain consistent across the differing `{success, data}`, `{error, message}`, and typed error-response shapes.
- Check SSE handlers for headers already sent, cancellation-token comparison, flushed error events, and the embed handler's wildcard CORS headers.
- Check webhook handling for the fire-and-forget `Task.Run` routing path, provider validation, challenge responses, and exposure of `ConfigData` in provider responses.
- Check incremental-update changes for branch matching, drift repository matching, redacted or filtered impact fields for non-owners, and the filtering in `PresentableRunRecords`.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Endpoints/ApiKeyEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/AuthEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/BranchGenerationEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/ChatAppEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/ChatAssistantEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/ChatEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/EmbedEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/GitHubImportEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/IncrementalUpdateEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/McpProviderEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/OAuthEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/OrganizationEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/RepositoryUploadEndpoints.cs`
- `kb/src/OpenDeepWiki/Endpoints/SystemEndpoints.cs`
