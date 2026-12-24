<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Chat/Providers/WeChat","sourcesHash":"30d60e547abdf3feeb714db4d10522cd07fe3b3ac8f6d9079722a4b765390dc8","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatCrypto.cs","kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatModels.cs","kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatProvider.cs","kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatProviderOptions.cs"]} -->
# kb/src/OpenDeepWiki/Chat/Providers/WeChat

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements WeChat customer-service messaging, including webhook handling, message encryption, and conversion between WeChat formats and the unified chat model.

## Interface

- In `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatProvider.cs`, `WeChatProvider : BaseMessageProvider` exposes `PlatformId` (`wechat`), `DisplayName`, and overrides `InitializeAsync`, `ParseMessageAsync`, `SendMessageAsync`, and `ValidateWebhookAsync`; it also exposes `ConvertToWeChatFormat(IChatMessage)` and `GetCrypto()` for direct use. Its constructor takes `ILogger<​WeChatProvider>`, `IOptions<​WeChatProviderOptions>`, and `HttpClient`.
- In `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatCrypto.cs`, `WeChatCrypto` is constructed with token, EncodingAESKey, and AppID, and exposes `VerifySignature`, `CalculateSignature`, `Decrypt`, `Encrypt`, and `GenerateEncryptedXml`. Within the given source, `WeChatProvider` constructs it during initialization and calls `VerifySignature` and `Decrypt`.
- In `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatModels.cs`, exported XML/JSON DTOs are `WeChatXmlMessage`, `WeChatEncryptedMessage`, `WeChatApiResponse`, `WeChatTokenResponse`, `WeChatSendMessageResponse`, `WeChatCustomMessageRequest` plus nested content types, and the constant holders `WeChatMsgType` and `WeChatEventType`.
- In `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatProviderOptions.cs`, `WeChatProviderOptions : ProviderOptions` adds `AppId`, `AppSecret`, `Token`, `EncodingAesKey`, `ApiBaseUrl`, `TokenCacheSeconds`, and `EncryptMode`.

## Contracts

- `WeChatCrypto.CalculateSignature` sorts token, timestamp, nonce, and optional encrypted body with `StringComparer.Ordinal`, concatenates them, SHA1-hashes the UTF-8 bytes, and returns lowercase hex; `VerifySignature` compares case-insensitively.
- `Encrypt` builds `random(16) + big-endian length(4) + message + appId`, applies manual PKCS7 padding with a 32-byte block size, then AES-CBC encrypts with `PaddingMode.None` and IV equal to the first 16 key bytes. `Decrypt` reverses this layout, returns the UTF-8 message only if the trailing AppID equals the configured AppID, and returns `null` on AppID mismatch or any caught exception.
- `WeChatProvider.ParseMessageAsync` returns `null` for unparseable input, decryption failure, event messages, and caught exceptions; it maps text/image/voice/video/location/link/unknown WeChat types into `ChatMessage` and copies selected XML fields into `Metadata`.
- `SendMessageAsync` treats the send as successful only when the deserialized response has `ErrorCode == 0`; otherwise it returns a failed `SendResult` whose retry flag comes from codes `-1`, `40001`, `40014`, `42001`, and `45015`.
- The private plaintext `VerifySignature` in `WeChatProvider.cs` returns `true` when `Token` is empty. In `ValidateWebhookAsync`, a POST with `msg_signature` performs the encrypted check only when `_crypto != null`; a GET returns the `echostr` challenge only after plaintext signature verification passes.

## Connections

- `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatProvider.cs` depends on `OpenDeepWiki.Chat.Abstractions` types (`BaseMessageProvider`, `IChatMessage`, `ChatMessage`, `ChatMessageType`, `SendResult`, `WebhookValidationResult`), `Microsoft.AspNetCore.Http.HttpRequest`, `Microsoft.Extensions.Logging`, `Microsoft.Extensions.Options`, `HttpClient`, `System.Text.Json`, and `XmlSerializer`.
- `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatCrypto.cs` depends only on `System.Security.Cryptography` and `System.Text`.
- `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatModels.cs` depends on `System.Xml.Serialization` and `System.Text.Json.Serialization` attributes to bind WeChat field names.
- Outbound calls are `GET {ApiBaseUrl}/cgi-bin/token?...` for access tokens and `POST {ApiBaseUrl}/cgi-bin/message/custom/send?access_token=[redacted] for customer messages.

## Review notes

- Check any change to the token-empty and `_crypto == null` webhook paths, because both can let `ValidateWebhookAsync` return success without a signature check.
- Check `Decrypt` slice bounds and length handling: malformed lengths throw inside the method and are collapsed to `null`.
- Check retry changes in `SendWithRetryAsync`: token-error codes clear the cached token and retry immediately, other retryable failures use exponential delay, and an exception on the final attempt is not converted into the `MAX_RETRIES_EXCEEDED` result.
- Check that changes to `SupportedMessageTypes`, `DegradeMessage` behaviour in the base class, and `BuildCustomMessageRequest` stay consistent, since unsupported types fall back to text in the request builder.
- Check token caching changes around `_accessToken`, `_tokenExpireTime`, and `_tokenLock`, including the double-checked read inside the lock.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatCrypto.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatModels.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatProvider.cs`
- `kb/src/OpenDeepWiki/Chat/Providers/WeChat/WeChatProviderOptions.cs`
