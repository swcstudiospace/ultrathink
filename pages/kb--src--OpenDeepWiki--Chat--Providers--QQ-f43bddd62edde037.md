<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Chat/Providers/QQ","sourcesHash":"b5b226eb6266495ae7655f7c356073fc42d55f2fd64c7100ab0fa45705a8f7c3","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Chat/Providers/QQ/QQModels.cs","kb/src/OpenDeepWiki/Chat/Providers/QQ/QQProvider.cs","kb/src/OpenDeepWiki/Chat/Providers/QQ/QQProviderOptions.cs","kb/src/OpenDeepWiki/Chat/Providers/QQ/QQWebSocketManager.cs"]} -->
# kb/src/OpenDeepWiki/Chat/Providers/QQ

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the QQ bot channel for OpenDeepWiki chat, handling webhook and WebSocket ingress, message normalization, and outbound delivery to channel, group, and C2C targets.

## Interface

- `kb/src/OpenDeepWiki/Chat/Providers/QQ/QQProvider.cs` exports `QQProvider : BaseMessageProvider` with `PlatformId` (`"qq"`), `DisplayName`, and overrides `InitializeAsync`, `ParseMessageAsync(string)`, `SendMessageAsync(IChatMessage, string, CancellationToken)`, and `ValidateWebhookAsync(HttpRequest, CancellationToken)`. It also exposes `GetAccessTokenAsync(CancellationToken)` and `ConvertToQQFormat(IChatMessage)`, plus the `QQMessageTargetType` enum.
- `kb/src/OpenDeepWiki/Chat/Providers/QQ/QQWebSocketManager.cs` exports `QQWebSocketManager : IDisposable` with `ConnectAsync`, `DisconnectAsync`, `IdentifyAsync(int)`, `ResumeAsync`, `IsConnected`, `SessionId`, and the events `ConnectionStateChanged` and `MessageReceived`, plus `QQConnectionState`, `QQConnectionStateChangedEventArgs`, and `QQMessageReceivedEventArgs`. No supplied file instantiates it; its token source is an injected `Func<​Task<​string>>`.
- `kb/src/OpenDeepWiki/Chat/Providers/QQ/QQModels.cs` exports JSON DTOs (`QQWebhookEvent`, `QQEventData`, `QQAuthor`, `QQMember`, `QQMention`, `QQAttachment`, `QQC2CMessageEvent`, `QQGroupMessageEvent`, `QQApiResponse`, `QQTokenResponse`, `QQSendMessageResponse`, three send-request types, `QQEmbed`/`QQArk`/`QQMarkdown`/`QQMedia` and nested types, `QQGatewayResponse`, `QQIdentifyData`, `QQHeartbeatData`, `QQReadyData`) and constant classes `QQOpCode`, `QQEventType`, `QQMsgType`, all mapped with `JsonPropertyName`.
- `kb/src/OpenDeepWiki/Chat/Providers/QQ/QQProviderOptions.cs` exports `QQProviderOptions : ProviderOptions` carrying `AppId`, `AppSecret`, `Token`, API/sandbox URLs, `UseSandbox`, token/heartbeat/reconnect timing, and retry limits consumed by both other classes.

## Contracts

- `ParseMessageAsync` returns `null` on deserialization failure, null event, any exception, non-message event types, and unknown message types; only `GROUP_AT_MESSAGE_CREATE`, `C2C_MESSAGE_CREATE`, `AT_MESSAGE_CREATE`, `MESSAGE_CREATE`, and `DIRECT_MESSAGE_CREATE` produce a `ChatMessage`. Parsers return `null` when `Data` is null and populate `Metadata` with `event_type`, `raw_msg_id`, and target-specific keys (`group_openid`/`msg_seq`, `channel_id`/`guild_id`).
- `ValidateWebhookAsync` buffers and rewinds the body, returns failure for an undeserializable body or exception, returns `Challenge = Data?.Id` when `OpCode == 13`, and returns success for any other deserializable event.
- `SendMessageAsync` runs inside `SendWithRetryAsync`: attempts run `0..MaxRetryCount`, retrying only when `SendResult.ShouldRetry` is set or an exception is thrown before the last attempt, with delay `RetryDelayBase * 2^attempt`; final failure is `MAX_RETRIES_EXCEEDED`. Retryability is HTTP 429/500/502/503/504 or QQ codes 11281, 11282, 11264.
- `ParseTargetUserId` splits on `:`: `group:{groupOpenId}:{msgId}`, `c2c:{userOpenId}`, `channel:{channelId}`; an unmatched prefix yields `Unknown` and produces an `UNKNOWN_TARGET_TYPE` `SendResult`, and a target with no `:` defaults to `Channel`.
- `GetAccessTokenAsync` returns the cached token before expiry, serializes refreshes with a `SemaphoreSlim` and double-checks the cache inside the lock, and throws `InvalidOperationException` when the token response carries no token. `InitializeAsync` skips token fetch and only warns when `AppId`/`AppSecret` are empty, and catches initialization exceptions after logging them.
- `QQWebSocketManager.ConnectAsync` throws `ObjectDisposedException` after disposal, no-ops when already connected, and throws `InvalidOperationException` when no gateway URL is returned; `SendAsync` silently drops sends when the socket is not `Open`. `ResumeAsync` returns without sending when `_sessionId` is empty.

## Connections

- `QQProvider` depends on `BaseMessageProvider` and the `OpenDeepWiki.Chat.Abstractions` types (`IChatMessage`, `ChatMessage`, `ChatMessageType`, `SendResult`, `WebhookValidationResult`), `IOptions<​QQProviderOptions>`, `ILogger`, an injected `HttpClient`, `Microsoft.AspNetCore.Http.HttpRequest`, and `System.Text.Json`.
- `QQWebSocketManager` depends on `ClientWebSocket`, `HttpClient` for `GET {ApiBaseUrl|SandboxApiBaseUrl}/gateway`, `IOptions<​QQProviderOptions>`, logging, and the injected token delegate, which it invokes in `GetGatewayUrlAsync`, `IdentifyAsync`, and `ResumeAsync`.
- Models in `QQModels.cs` are shared: `QQProvider` deserializes `QQWebhookEvent`/`QQSendMessageResponse`/`QQApiResponse` and serializes the send-request DTOs; the manager reuses `QQWebhookEvent`, `QQGatewayResponse`, and the opcode/event constants.

## Review notes

- Check `Metadata` key coupling: group sending reads `msg_seq` as `int`, C2C/channel sending reads `raw_msg_id` as `string`; parsers write those keys with exactly those types, so changing either side breaks passive replies without a compile error.
- Check sender-ID fallbacks per parser: group and C2C use `Author.MemberOpenId ?? Author.Id`, channel/direct use `Author.Id`; the standalone `QQC2CMessageEvent`/`QQGroupMessageEvent` DTOs in `QQModels.cs` are not used by the provider, which parses everything through `QQEventData`.
- Check any change to `JsonPropertyName` values, `QQMsgType`/`QQOpCode` constants, or the `:`-separated target format in `ParseTargetUserId`, which outbound routing and the URLs `/v2/groups/{id}/messages`, `/v2/users/{id}/messages`, `/channels/{id}/messages` depend on.
- Check `DetermineMessageType`, which inspects only `Attachments[0]` and matches `ContentType` prefixes `image/`, `audio/`, `video/`, defaulting to `File`, and `CleanMentions`, whose regexes strip only `<​@​digits>`/`<​@​!digits>` before trimming.
- Check the WebSocket state machine: Hello sets `_heartbeatInterval` from `d.heartbeat_interval` (falling back to options), Ready/Resumed raise `Ready`, other dispatch events raise `MessageReceived`, `InvalidSession` clears `_sessionId`, and `HandleDisconnectionAsync` reconnects with delay `ReconnectInterval * attempts` up to `MaxReconnectAttempts`, then raises `Failed`.
- Check unused or duplicated shapes before editing: `QQIdentifyData`, `QQHeartbeatData`, and `QQReadyData` are defined but the manager builds anonymous payloads and parses Hello/Ready with `JsonDocument` instead.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Chat/Providers/QQ/QQModels.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/QQ/QQProvider.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/QQ/QQProviderOptions.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/QQ/QQWebSocketManager.cs`
