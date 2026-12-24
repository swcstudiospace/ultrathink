<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Chat/Providers","sourcesHash":"5fcd8a86f698fb7a092a6fdb0c5d9bda1dd1811bc68891889d1cd86207134e73","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Chat/Providers/BaseMessageProvider.cs","kb/src/OpenDeepWiki/Chat/Providers/Feishu/FeishuModels.cs","kb/src/OpenDeepWiki/Chat/Providers/Feishu/FeishuProvider.cs","kb/src/OpenDeepWiki/Chat/Providers/Feishu/FeishuProviderOptions.cs","kb/src/OpenDeepWiki/Chat/Providers/IConfigurableProvider.cs","kb/src/OpenDeepWiki/Chat/Providers/IMessageProvider.cs","kb/src/OpenDeepWiki/Chat/Providers/ProviderOptions.cs","kb/src/OpenDeepWiki/Chat/Providers/SendResult.cs","kb/src/OpenDeepWiki/Chat/Providers/Slack/SlackModels.cs","kb/src/OpenDeepWiki/Chat/Providers/Slack/SlackProvider.cs","kb/src/OpenDeepWiki/Chat/Providers/Slack/SlackProviderOptions.cs","kb/src/OpenDeepWiki/Chat/Providers/WebhookValidationResult.cs"]} -->
# kb/src/OpenDeepWiki/Chat/Providers

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the common contract and base behaviour for chat-platform message providers, plus concrete Feishu and Slack implementations.

## Interface

`kb/src/OpenDeepWiki/Chat/Providers/IMessageProvider.cs` exports `IMessageProvider` with `PlatformId`, `DisplayName`, `IsEnabled`, `InitializeAsync`, `ParseMessageAsync`, `SendMessageAsync`, `SendMessagesAsync`, `ValidateWebhookAsync`, and `ShutdownAsync`. No external caller is shown in the given sources.

`kb/src/OpenDeepWiki/Chat/Providers/BaseMessageProvider.cs` exports abstract `BaseMessageProvider : IMessageProvider`, supplying default `IsEnabled`, `InitializeAsync`, `SendMessagesAsync`, `ValidateWebhookAsync`, and `ShutdownAsync`, plus protected `DegradeMessage`; `ParseMessageAsync` and `SendMessageAsync` remain abstract.

`kb/src/OpenDeepWiki/Chat/Providers/Feishu/FeishuProvider.cs` exports `FeishuProvider` (`PlatformId` `feishu`), its public `ConvertToFeishuFormat`, and static `CreateTextCard` and `CreateMultiSectionCard`. `kb/src/OpenDeepWiki/Chat/Providers/Slack/SlackProvider.cs` exports `SlackProvider` (`PlatformId` `slack`), public `ActiveBotToken` and `ActiveApiBaseUrl`, and static `CreateTextBlocks` and `CreateMultiSectionBlocks`.

`kb/src/OpenDeepWiki/Chat/Providers/IConfigurableProvider.cs` exports `IConfigurableProvider` with `ApplyConfig`, `ResetToDefaults`, and `ConfigSource`; only `SlackProvider` implements it in the given sources. `kb/src/OpenDeepWiki/Chat/Providers/SendResult.cs` is the `SendResult` record and `kb/src/OpenDeepWiki/Chat/Providers/WebhookValidationResult.cs` is the `WebhookValidationResult` record returned by the interface methods. DTOs live in `kb/src/OpenDeepWiki/Chat/Providers/Feishu/FeishuModels.cs` and `kb/src/OpenDeepWiki/Chat/Providers/Slack/SlackModels.cs`.

## Contracts

`BaseMessageProvider.IsEnabled` returns `Options.Value.Enabled`. Its `SendMessagesAsync` sends sequentially, appends each result, breaks on a failure where `ShouldRetry` is false, and otherwise waits `MessageInterval` after each message. Its default `ValidateWebhookAsync` returns valid for every request. `DegradeMessage` returns text or supported types unchanged, treats a null supported set as text-only, and otherwise creates a text `ChatMessage` with content `[{MessageType}] {Content}`, copying the other shown fields.

`FeishuProvider.ParseMessageAsync` returns null on deserialisation failure, decryption failure, non-message event types, missing message content, or any exception; it maps `text`, `image`, `post`, and `interactive` to `Text`, `Image`, `RichText`, and `Card`, and anything else to `Unknown`. `SlackProvider.ParseMessageAsync` returns null unless the envelope is `event_callback` with a `message` or `app_mention` event; channel/group `message` events, events with a bot id, events from its own resolved bot user, and listed ignored subtypes are also dropped.

Both senders degrade against `{Text, Image, RichText, Card}` before converting. Retry helpers retry only retryable failures or exceptions before the final attempt, with delay `RetryDelayBase * 2^attempt`; an exception on the final attempt propagates rather than returning `MAX_RETRIES_EXCEEDED`.

`SlackProvider.ValidateWebhookAsync` returns the challenge for `url_verification` before signature checks, returns valid when the signing secret is empty, and otherwise requires both Slack headers, rejects timestamps outside `WebhookTimestampToleranceSeconds`, and compares the `v0=` HMAC-SHA256 signature with `FixedTimeEquals`. `FeishuProvider.ValidateWebhookAsync` resets the request body position after reading, returns the challenge for `url_verification`, and skips each token comparison when `VerificationToken` is empty.

## Connections

Code depends on `Microsoft.AspNetCore.Http`, `Microsoft.Extensions.Logging`, `Microsoft.Extensions.Options`, `HttpClient`, `System.Text.Json`, and cryptography types. It uses `IChatMessage`, `ChatMessage`, and `ChatMessageType` from `OpenDeepWiki.Chat.Abstractions`, and `ProviderConfigDto` from `OpenDeepWiki.Chat.Config` in `IConfigurableProvider.cs` and `SlackProvider.cs`. Defaults in `kb/src/OpenDeepWiki/Chat/Providers/ProviderOptions.cs`, `kb/src/OpenDeepWiki/Chat/Providers/Feishu/FeishuProviderOptions.cs`, and `kb/src/OpenDeepWiki/Chat/Providers/Slack/SlackProviderOptions.cs` include the Feishu and Slack API base URLs.

## Review notes

Check changes to subtype, event-type, and bot filtering in `SlackProvider`, token caching and locking in `FeishuProvider`, and `SlackProvider.ApplyConfig`, which replaces the active options object, preserves `RetryDelayBase` and `RequestTimeout` from the previous active options, sets `ConfigSource`, and starts re-initialisation without awaiting it. Verify degraded messages still reach a supported wire format, and note that `RequestTimeout` is copied in Slack options but never applied to an HTTP call in the shown code.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Chat/Providers/BaseMessageProvider.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/Feishu/FeishuModels.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/Feishu/FeishuProvider.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/Feishu/FeishuProviderOptions.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/IConfigurableProvider.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/IMessageProvider.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/ProviderOptions.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/SendResult.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/Slack/SlackModels.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/Slack/SlackProvider.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/Slack/SlackProviderOptions.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/WebhookValidationResult.cs`
