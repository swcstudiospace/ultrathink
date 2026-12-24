<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Chat","sourcesHash":"e5e1901aceec306640396110ffb8d7fe286f59518bece85bd9df650d0d613881","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Chat/Abstractions/ChatMessage.cs","kb/src/OpenDeepWiki/Chat/Abstractions/ChatMessageType.cs","kb/src/OpenDeepWiki/Chat/Abstractions/IChatMessage.cs","kb/src/OpenDeepWiki/Chat/Callbacks/CallbackManager.cs","kb/src/OpenDeepWiki/Chat/Callbacks/IMessageCallback.cs","kb/src/OpenDeepWiki/Chat/ChatServiceExtensions.cs","kb/src/OpenDeepWiki/Chat/Exceptions/ChatErrorCodes.cs","kb/src/OpenDeepWiki/Chat/Exceptions/ChatException.cs","kb/src/OpenDeepWiki/Chat/Exceptions/MessageSendException.cs","kb/src/OpenDeepWiki/Chat/Exceptions/ProviderException.cs","kb/src/OpenDeepWiki/Chat/Exceptions/RateLimitException.cs","kb/src/OpenDeepWiki/Chat/Exceptions/SSEErrorResponse.cs","kb/src/OpenDeepWiki/Chat/Execution/AgentExecutor.cs","kb/src/OpenDeepWiki/Chat/Execution/AgentExecutorOptions.cs","kb/src/OpenDeepWiki/Chat/Execution/AgentResponse.cs","kb/src/OpenDeepWiki/Chat/Execution/ChatUserResolver.cs","kb/src/OpenDeepWiki/Chat/Execution/IAgentExecutor.cs","kb/src/OpenDeepWiki/Chat/Processing/ChatMessageProcessingWorker.cs","kb/src/OpenDeepWiki/Chat/Processing/ChatProcessingOptions.cs","kb/src/OpenDeepWiki/Chat/Processing/DeadLetterProcessor.cs","kb/src/OpenDeepWiki/Chat/ProviderInitializationService.cs","kb/src/OpenDeepWiki/Chat/Queue/DatabaseMessageQueue.cs","kb/src/OpenDeepWiki/Chat/Queue/DeadLetterMessage.cs","kb/src/OpenDeepWiki/Chat/Queue/IMessageMerger.cs","kb/src/OpenDeepWiki/Chat/Queue/IMessageQueue.cs","kb/src/OpenDeepWiki/Chat/Queue/MessageQueueOptions.cs","kb/src/OpenDeepWiki/Chat/Queue/QueuedMessage.cs","kb/src/OpenDeepWiki/Chat/Queue/QueuedMessageType.cs","kb/src/OpenDeepWiki/Chat/Queue/TextMessageMerger.cs","kb/src/OpenDeepWiki/Chat/Routing/IMessageRouter.cs","kb/src/OpenDeepWiki/Chat/Routing/MessageRouter.cs","kb/src/OpenDeepWiki/Chat/Sessions/ChatSessionImpl.cs","kb/src/OpenDeepWiki/Chat/Sessions/IChatSession.cs","kb/src/OpenDeepWiki/Chat/Sessions/ISessionManager.cs","kb/src/OpenDeepWiki/Chat/Sessions/SessionManager.cs","kb/src/OpenDeepWiki/Chat/Sessions/SessionManagerOptions.cs","kb/src/OpenDeepWiki/Chat/Sessions/SessionState.cs"]} -->
# kb/src/OpenDeepWiki/Chat

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module bridges external messaging platforms to the Agent pipeline, persisting queued messages and sessions and routing replies back through platform providers.

## Interface

- `kb/src/OpenDeepWiki/Chat/Abstractions/IChatMessage.cs`, `kb/src/OpenDeepWiki/Chat/Abstractions/ChatMessage.cs`, and `kb/src/OpenDeepWiki/Chat/Abstractions/ChatMessageType.cs` define the platform-neutral message: `MessageId`, `SenderId`, nullable `ReceiverId`, `Content`, `MessageType`, `Platform`, `Timestamp`, and mutable `Metadata`. All other components consume `IChatMessage`.
- `kb/src/OpenDeepWiki/Chat/Routing/IMessageRouter.cs` / `MessageRouter.cs`: `RouteIncomingAsync`, `RouteOutgoingAsync`, `GetProvider`, `GetAllProviders`, `RegisterProvider`, `UnregisterProvider`, `HasProvider`. Called by `ProviderInitializationService`, `CallbackManager` (via the injected provider resolver), and `ChatUserResolver`.
- `kb/src/OpenDeepWiki/Chat/Queue/IMessageQueue.cs` / `DatabaseMessageQueue.cs`, with `QueuedMessage`, `QueuedMessageType`, and `DeadLetterMessage`: enqueue/dequeue/complete/fail/retry plus dead-letter query, reprocess, delete, clear, and move operations. Called by the router, worker, callback manager, and dead-letter processor.
- `kb/src/OpenDeepWiki/Chat/Queue/IMessageMerger.cs` / `TextMessageMerger.cs`: `TryMerge` and `CanMerge`, returning `MergeResult`. Registered in DI; no caller is shown in the given sources.
- `kb/src/OpenDeepWiki/Chat/Sessions/ISessionManager.cs` / `SessionManager.cs` and `IChatSession.cs` / `ChatSessionImpl.cs`: session lookup/creation, update, close, expiry cleanup, and history mutation. Called by `ChatMessageProcessingWorker`.
- `kb/src/OpenDeepWiki/Chat/Execution/IAgentExecutor.cs` / `AgentExecutor.cs`: `ExecuteAsync` and `ExecuteStreamAsync`, returning `AgentResponse` / `AgentResponseChunk`. Called by the worker. `IChatUserResolver` / `ChatUserResolver` maps a platform user to a DeepWiki user ID.
- `kb/src/OpenDeepWiki/Chat/Callbacks/IMessageCallback.cs` / `CallbackManager.cs`: `SendAsync`, `SendBatchAsync`, `SendStreamAsync`, `GetSendStatusAsync`, with `SendStatus`. Called by the router and worker.
- `kb/src/OpenDeepWiki/Chat/Processing/ChatMessageProcessingWorker.cs` polls `IMessageQueue`, runs the executor, and sends via `IMessageCallback`. `IDeadLetterProcessor` / `DeadLetterProcessor` exposes dead-letter statistics and management over `IMessageQueue`.
- `kb/src/OpenDeepWiki/Chat/ChatServiceExtensions.cs`: `AddChatServices(IServiceCollection, IConfiguration)` registers options, core services, the four named providers, hosted services, and startup validation. `kb/src/OpenDeepWiki/Chat/ProviderInitializationService.cs` initializes providers and registers them with the router.
- `kb/src/OpenDeepWiki/Chat/Exceptions/ChatException.cs`, `ProviderException.cs`, `MessageSendException.cs`, and `RateLimitException.cs` carry `ErrorCode`, `ShouldRetry`, `Platform`, `MessageId`, and `RetryAfter`; `ChatErrorCodes.cs` and `SSEErrorResponse.cs` map codes to default messages, retryability, and retry delays.

## Contracts

- `CallbackManager` throws on null/blank `platform` or `userId` and null message(s); unknown or disabled providers return failed `SendResult` values (`PROVIDER_NOT_FOUND`, `PROVIDER_DISABLED`) rather than throwing for single, batch, and stream sends. Provider exceptions in `SendAsync` are enqueued for retry and returned as `SEND_ERROR` with `ShouldRetry: true`; retryable failures set status `Retrying` and enqueue a `QueuedMessage` of type `Retry` with `RetryCount: 1` scheduled after `RetryDelaySeconds` (default 30).
- `MessageRouter.RouteIncomingAsync` and `RouteOutgoingAsync` throw `ArgumentException` for a blank platform and `InvalidOperationException` when no provider is registered; a disabled provider causes a silent return with no enqueue or send. Incoming messages are enqueued as `Incoming` with an empty `SessionId`; outgoing messages are sent directly through `IMessageCallback`.
- `DatabaseMessageQueue.DequeueAsync` returns the oldest due `Pending` row (FIFO by `CreatedAt`), marks it `Processing`, and returns `null` when none is due or deserialization fails (marking that row `Failed`). `FailAsync` and `RetryAsync` increment `RetryCount` and move the row to `DeadLetter` once `RetryCount >= MessageQueueOptions.MaxRetryCount` (default 3); `RetryAsync` otherwise resets the row to `Pending` with type `Retry` and a scheduled time. Invalid GUID IDs are logged and ignored, returning `false` from dead-letter reprocess/delete.
- `TextMessageMerger.CanMerge` requires at least two messages, all `Text`, same `SenderId` and `Platform`, total content length at most `MergeThreshold` (default 500), and a first-to-last timestamp span at most `MergeWindowMs` (default 2000); otherwise `TryMerge` returns the input unchanged.
- `ChatSessionImpl.AddMessage` caps history at `MaxHistoryCount` (default 100, trimming oldest) and refreshes `LastActivityAt`; `SessionManager.GetOrCreateSessionAsync` reuses a non-`Closed` database session or creates one, caching by `platform:userId`, and `UpdateSessionAsync` persists only messages whose `MessageId` is not already stored, then deletes oldest rows beyond `MaxHistoryCount`.
- `AgentExecutor` throws on null message/session, rethrows caller cancellation, converts other `ExecuteAsync` failures to a friendly failure response, and applies a linked timeout of `TimeoutSeconds` (default 120). In `ExecuteStreamAsync`, tool-creation failure continues with no tools, session-creation or streaming failure yields an error chunk, and token-usage recording failures are logged and swallowed after streaming completes.
- The worker throws from `ProcessOutgoingMessageAsync` when a send fails with `ShouldRetry`, so its caller retries with exponential delay `BaseRetryDelaySeconds * 2^RetryCount` (base default 30) up to `MaxRetryCount` (default 3), then calls `FailAsync`.

## Connections

- Persistence goes through `IContext` / `IContextFactory` and the `ChatMessageQueues`, `ChatSessions`, `ChatMessageHistories`, `Users`, and `TokenUsages` sets in `kb/src/OpenDeepWiki/Chat/Queue/DatabaseMessageQueue.cs`, `Sessions/SessionManager.cs`, and `Execution/AgentExecutor.cs`.
- Execution depends on `AgentFactory`, `ChatMultiRepoDocTool`, `AiExecutionScope`, and `AiUsageAccounting` from outside this module; provider implementations are only referenced by name (`FeishuProvider`, `QQProvider`, `WeChatProvider`, `SlackProvider`) in `ChatServiceExtensions.cs`. `ChatUserResolver` additionally calls the Slack `users.info` endpoint via `HttpClient` using the live `SlackProvider` obtained from `IMessageRouter`.
- Configuration is bound from `IConfiguration` sections for chat, encryption, session, queue, agent executor, processing, and each provider; several hosted services are registered only when their `Enabled`/`EnableHotReload`/`ValidateOnStartup` flags are not false.

## Review notes

- Check unbounded growth: `CallbackManager._sendStatusCache` and `ChatUserResolver._cache` (30-minute entries, including negative results) have no eviction besides expiry checks on read.
- Check batch/stream alignment in `CallbackManager`: the batch loop stops at the shorter of message and result lists, leaving remaining messages in `Pending`; the stream flush is evaluated only when a new chunk arrives, and streamed `ChatMessage` values are created without `SenderId`/`ReceiverId`.
- Check queue races and status handling: `DequeueAsync` selects then updates without a shown atomic claim, deserialization failure marks `Failed` rather than dead-letter, and the worker creates one DI scope per consumer for its whole lifetime.
- Check session revival and trimming: `GetOrCreateSessionAsync` matches any state other than `Closed` (including `Expired`), and `UpdateSessionAsync` reloads and trims database history after inserting.
- Check retry duplication: `CallbackManager` enqueues a new retry `QueuedMessage` while the worker/`DatabaseMessageQueue` also retry by mutating the original row, so a change in one path can double-schedule the same message.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Chat/Abstractions/ChatMessage.cs`
- `kb/src/OpenDeepWiki/Chat/Abstractions/ChatMessageType.cs`
- `kb/src/OpenDeepWiki/Chat/Abstractions/IChatMessage.cs`
- `kb/src/OpenDeepWiki/Chat/Callbacks/CallbackManager.cs`
- `kb/src/OpenDeepWiki/Chat/Callbacks/IMessageCallback.cs`
- `kb/src/OpenDeepWiki/Chat/ChatServiceExtensions.cs`
- `kb/src/OpenDeepWiki/Chat/Exceptions/ChatErrorCodes.cs`
- `kb/src/OpenDeepWiki/Chat/Exceptions/ChatException.cs`
- `kb/src/OpenDeepWiki/Chat/Exceptions/MessageSendException.cs`
- `kb/src/OpenDeepWiki/Chat/Exceptions/ProviderException.cs`
- `kb/src/OpenDeepWiki/Chat/Exceptions/RateLimitException.cs`
- `kb/src/OpenDeepWiki/Chat/Exceptions/SSEErrorResponse.cs`
- `kb/src/OpenDeepWiki/Chat/Execution/AgentExecutor.cs`
- `kb/src/OpenDeepWiki/Chat/Execution/AgentExecutorOptions.cs`
- `kb/src/OpenDeepWiki/Chat/Execution/AgentResponse.cs`
- `kb/src/OpenDeepWiki/Chat/Execution/ChatUserResolver.cs`
- `kb/src/OpenDeepWiki/Chat/Execution/IAgentExecutor.cs`
- `kb/src/OpenDeepWiki/Chat/Processing/ChatMessageProcessingWorker.cs`
- `kb/src/OpenDeepWiki/Chat/Processing/ChatProcessingOptions.cs`
- `kb/src/OpenDeepWiki/Chat/Processing/DeadLetterProcessor.cs`
- `kb/src/OpenDeepWiki/Chat/ProviderInitializationService.cs`
- `kb/src/OpenDeepWiki/Chat/Queue/DatabaseMessageQueue.cs`
- `kb/src/OpenDeepWiki/Chat/Queue/DeadLetterMessage.cs`
- `kb/src/OpenDeepWiki/Chat/Queue/IMessageMerger.cs`
- `kb/src/OpenDeepWiki/Chat/Queue/IMessageQueue.cs`
- `kb/src/OpenDeepWiki/Chat/Queue/MessageQueueOptions.cs`
- `kb/src/OpenDeepWiki/Chat/Queue/QueuedMessage.cs`
- `kb/src/OpenDeepWiki/Chat/Queue/QueuedMessageType.cs`
- `kb/src/OpenDeepWiki/Chat/Queue/TextMessageMerger.cs`
- `kb/src/OpenDeepWiki/Chat/Routing/IMessageRouter.cs`
- `kb/src/OpenDeepWiki/Chat/Routing/MessageRouter.cs`
- `kb/src/OpenDeepWiki/Chat/Sessions/ChatSessionImpl.cs`
- `kb/src/OpenDeepWiki/Chat/Sessions/IChatSession.cs`
- `kb/src/OpenDeepWiki/Chat/Sessions/ISessionManager.cs`
- `kb/src/OpenDeepWiki/Chat/Sessions/SessionManager.cs`
- `kb/src/OpenDeepWiki/Chat/Sessions/SessionManagerOptions.cs`
- `kb/src/OpenDeepWiki/Chat/Sessions/SessionState.cs`
