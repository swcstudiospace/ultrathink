<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Chat","sourcesHash":"bafcf1f371289872ba4eab6a7cb48d4f234223d0e8c064b1f164988c33918ad4","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Services/Chat/AppStatisticsService.cs","kb/src/OpenDeepWiki/Services/Chat/ChatAdminApiService.cs","kb/src/OpenDeepWiki/Services/Chat/ChatAppService.cs","kb/src/OpenDeepWiki/Services/Chat/ChatAssistantService.cs","kb/src/OpenDeepWiki/Services/Chat/ChatLogService.cs","kb/src/OpenDeepWiki/Services/Chat/ChatShareService.cs","kb/src/OpenDeepWiki/Services/Chat/ChatWebhookApiService.cs","kb/src/OpenDeepWiki/Services/Chat/EmbedService.cs","kb/src/OpenDeepWiki/Services/Chat/McpToolConverter.cs","kb/src/OpenDeepWiki/Services/Chat/SkillToolConverter.cs"]} -->
# kb/src/OpenDeepWiki/Services/Chat

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements chat applications, assistant and embedded chat streaming, platform webhooks and administration, and related logging, statistics, sharing, and tool conversion.

## Interface

- `kb/src/OpenDeepWiki/Services/Chat/ChatAppService.cs` exports `IChatAppService`/`ChatAppService` and `CreateChatAppDto`, `UpdateChatAppDto`, `ChatAppDto`: create, list, get by database id or public `AppId`, update, soft-delete, regenerate secret, and generate `AppId`/`AppSecret` for a `userId`.
- `kb/src/OpenDeepWiki/Services/Chat/ChatAssistantService.cs` exports `IChatAssistantService`/`ChatAssistantService`, `ChatRequest`, `ChatMessageDto`, `DocContextDto`, `SSEEvent`/`SSEEventType`: `GetConfigAsync`, `GetAvailableModelsAsync`, and `StreamChatAsync` returning `IAsyncEnumerable<​SSEEvent>`. It is called internally only via `IChatLogService` in the shown code; no external caller is shown.
- `kb/src/OpenDeepWiki/Services/Chat/EmbedService.cs` exports `IEmbedService`/`EmbedService`, `EmbedConfigDto`, `EmbedChatRequest`, and static `IsDomainMatch`: app/domain validation, embed config lookup, and `StreamEmbedChatAsync`, which calls `IChatAppService`, `IAppStatisticsService`, and `IChatLogService`.
- `kb/src/OpenDeepWiki/Services/Chat/AppStatisticsService.cs` exports `IAppStatisticsService`/`AppStatisticsService` with `RecordRequestAsync`, `GetStatisticsAsync`, and `GetDailyStatisticsAsync`; `kb/src/OpenDeepWiki/Services/Chat/ChatLogService.cs` exports `IChatLogService`/`ChatLogService` with record, paginated query, get-by-id, and `LogChatErrorAsync`.
- `kb/src/OpenDeepWiki/Services/Chat/ChatShareService.cs` exports `IChatShareService`/`ChatShareService`: `CreateShareAsync`, `GetShareAsync`, `RevokeShareAsync`.
- `kb/src/OpenDeepWiki/Services/Chat/ChatAdminApiService.cs` is a MiniApi at `/api/chat/admin` for provider CRUD/enable/disable/reload and queue/dead-letter operations; `kb/src/OpenDeepWiki/Services/Chat/ChatWebhookApiService.cs` is a MiniApi at `/api/chat/webhook` with named `feishu`/`qq`/`wechat`/`slack` endpoints plus a generic `/{platform}` endpoint.
- `kb/src/OpenDeepWiki/Services/Chat/McpToolConverter.cs` exports `IMcpToolConverter` and `kb/src/OpenDeepWiki/Services/Chat/SkillToolConverter.cs` exports `ISkillToolConverter`; both return `List<​AITool>` and are consumed by `ChatAssistantService` when ids are configured.

## Contracts

- `ChatAppService` scopes get/update/delete/regenerate by `Id`/`Guid` plus `UserId` and `!IsDeleted`; `DeleteAppAsync` sets `IsDeleted` instead of removing the row and returns `false` when no matching app exists, while update/regenerate return `null`. `GenerateAppId` returns `app_` plus 24 lowercase hex characters and `GenerateAppSecret` returns `sk_` plus 48. JSON array fields that fail to parse map to an empty list.
- `AppStatisticsService.RecordRequestAsync` keys aggregation on `AppId` and `DateTime.UtcNow.Date`, creating a row with count 1 or incrementing count and token totals, then saving. Daily queries filter `Date` between `startDate.Date` and `endDate.Date` inclusive and order by `Date`; aggregated totals sum the daily rows.
- `ChatAssistantService.GetConfigAsync` returns `IsEnabled = false` when no config row exists; `GetAvailableModelsAsync` returns an empty list when disabled or no models are enabled. `StreamChatAsync` emits a non-retryable `error` SSE event when disabled or when the requested/default model is not in `EnabledModelIds` or not resolvable, emits `Stream interrupted` after logging via `IChatLogService` on stream failure, and emits `done` with token counts at the end. Token-usage recording is skipped when both token counts are non-positive and its failures are caught and logged as warnings.
- `EmbedService` validation returns `INVALID_APP_ID`, `APP_INACTIVE`, `CONFIG_MISSING`, or `DOMAIN_NOT_ALLOWED` tuples; domain matching lowercases and strips protocol, trailing slash, and port, and treats `*.example.com` as matching subdomains and the base domain. Streaming rejects a requested model outside `AvailableModels` and otherwise falls back to `DefaultModel`, then the first available model, then `gpt-4o-mini` as written in the code.
- `ChatShareService.CreateShareAsync` throws `InvalidOperationException` for an empty message list, more than 400 messages, a missing `ModelId`, a serialized snapshot whose `Length` exceeds 512 * 1024, or failure to generate a unique share id in 5 attempts; `GetShareAsync` returns `null` for missing, revoked, expired, or unparsable snapshots; `RevokeShareAsync` returns `false` unless `CreatedBy` equals the supplied `userId` ordinally, and returns `true` if already revoked.
- `ChatAdminApiService` returns `NotFound` for unknown platforms on get/delete/enable/disable/reload, `BadRequest` with validation errors on save, clamps dead-letter `take` to 20 when non-positive and to 100 maximum, and floors `skip` at 0. `ChatWebhookApiService.HandlePlatformWebhookAsync` returns `NotFound` when no provider is registered, `BadRequest` when disabled or validation fails, `Ok` when parsing yields no message, and a 500 JSON error on unhandled exceptions; routing is started with `Task.Run` and its exceptions are only logged.
- `McpToolConverter` returns an empty list for null/empty ids, skips inactive or deleted configs, logs and continues past per-server connection failures, and disposes accumulated clients in `DisposeAsync`. `SkillToolConverter` returns an empty list for null/empty ids or no matching active configs, otherwise returns one `Skill` tool whose loader returns JSON error strings for empty, unknown, or missing-file skill names.

## Connections

- Persistence goes through `IContext` and, where a fresh context is created, `IContextFactory` from `kb/src/OpenDeepWiki/EFCore`, with entities including `ChatApp`, `AppStatistics`, `ChatLog`, `ChatShareSnapshot`, `TokenUsage`, `AiProviderConfig`, and `AiModelConfig`; queries use Entity Framework Core async methods.
- AI execution depends on `AgentFactory`, `IAiProviderResolver`, `AiExecutionScope`, `AiUsageAccumulator`, and `AiUsageAccounting` under `OpenDeepWiki.Services.AI` and `OpenDeepWiki.Agents`, plus `Microsoft.Extensions.AI` chat types. Repository access uses `RepositoryWorkspacePath`, `RepositoryAnalyzerOptions`, `GitTool`, `ChatDocReaderTool`, and LibGit2Sharp checkout in both streaming services.
- Platform integration depends on `IChatConfigService`, `IMessageRouter`, and `IMessageQueue` under `OpenDeepWiki.Chat.*` for admin and webhook handling. `McpToolConverter` uses `ModelContextProtocol.Client` over HTTP; `SkillToolConverter` reads `SKILL.md` files under a configured `Skills:BasePath`.

## Review notes

- Check secret and key exposure whenever `ChatAppService.MapToDto` or its `includeSecret` call sites change, and check ownership and `!IsDeleted` filtering on every new query.
- Check `RecordRequestAsync` under concurrent calls for the same `AppId` and day, since the shown code does a read-then-create-or-increment without an explicit transaction or retry.
- Check branch checkout side effects, missing-repository handling, base64 image decoding failures, and model-id parsing (`AiModelSelectionIds` versus legacy ids) when touching either streaming service.
- Check webhook fire-and-forget routing, challenge versus message handling, and the `AdminOnly` authorization attribute when changing the two MiniApi services.
- Check share expiry, revocation ownership, snapshot size accounting, MCP client lifetime and disposal, and `SkillToolConverter` path construction from `FolderPath` when changing those files.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Chat/AppStatisticsService.cs`
- `kb/src/OpenDeepWiki/Services/Chat/ChatAdminApiService.cs`
- `kb/src/OpenDeepWiki/Services/Chat/ChatAppService.cs`
- `kb/src/OpenDeepWiki/Services/Chat/ChatAssistantService.cs`
- `kb/src/OpenDeepWiki/Services/Chat/ChatLogService.cs`
- `kb/src/OpenDeepWiki/Services/Chat/ChatShareService.cs`
- `kb/src/OpenDeepWiki/Services/Chat/ChatWebhookApiService.cs`
- `kb/src/OpenDeepWiki/Services/Chat/EmbedService.cs`
- `kb/src/OpenDeepWiki/Services/Chat/McpToolConverter.cs`
- `kb/src/OpenDeepWiki/Services/Chat/SkillToolConverter.cs`
