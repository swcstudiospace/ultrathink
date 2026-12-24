<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Chat/Config","sourcesHash":"7cb8318b8b1446430c55875bf8b3605e8c5dd2564072cc3daed9f67744d07525","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Chat/Config/AesConfigEncryption.cs","kb/src/OpenDeepWiki/Chat/Config/ChatConfigOptions.cs","kb/src/OpenDeepWiki/Chat/Config/ChatConfigService.cs","kb/src/OpenDeepWiki/Chat/Config/ConfigChangeNotifier.cs","kb/src/OpenDeepWiki/Chat/Config/ConfigReloadService.cs","kb/src/OpenDeepWiki/Chat/Config/ConfigValidationStartupFilter.cs","kb/src/OpenDeepWiki/Chat/Config/IChatConfigService.cs","kb/src/OpenDeepWiki/Chat/Config/IConfigEncryption.cs","kb/src/OpenDeepWiki/Chat/Config/ProviderConfigApplicator.cs"]} -->
# kb/src/OpenDeepWiki/Chat/Config

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module stores per-platform chat provider configuration in the database, encrypts its sensitive payload, validates it, and propagates changes to live providers.

## Interface

- `kb/src/OpenDeepWiki/Chat/Config/IChatConfigService.cs` exports `IChatConfigService` (`GetConfigAsync`, `GetAllConfigsAsync`, `SaveConfigAsync`, `DeleteConfigAsync`, `ValidateConfig`, `ValidateAllConfigsAsync`, `OnConfigChanged`, `ReloadConfigAsync`), `ProviderConfigDto` (defaults: `IsEnabled=true`, `MessageInterval=500`, `MaxRetryCount=3`), and `ConfigValidationResult` with `Success`/`Failure` factories. Implemented by `ChatConfigService` in `kb/src/OpenDeepWiki/Chat/Config/ChatConfigService.cs`.
- `kb/src/OpenDeepWiki/Chat/Config/IConfigEncryption.cs` exports `IConfigEncryption` (`Encrypt`, `Decrypt`, `IsEncrypted`), implemented by `AesConfigEncryption` in `kb/src/OpenDeepWiki/Chat/Config/AesConfigEncryption.cs`; `ConfigEncryptionOptions.EncryptionKey` is defined in the same file.
- `kb/src/OpenDeepWiki/Chat/Config/ConfigChangeNotifier.cs` exports `IConfigChangeNotifier` (`Subscribe`, `NotifyChange`), `ConfigChangeEvent`, and `ConfigChangeType` (`Created`, `Updated`, `Deleted`, `Reloaded`).
- `kb/src/OpenDeepWiki/Chat/Config/ChatConfigOptions.cs` exports `ChatConfigOptions` with `SectionName = "Chat"`, `ValidateOnStartup=true`, `CacheExpirationSeconds=300`, `EnableHotReload=true`.
- `kb/src/OpenDeepWiki/Chat/Config/ConfigReloadService.cs` (`BackgroundService`), `kb/src/OpenDeepWiki/Chat/Config/ProviderConfigApplicator.cs` (`IHostedService`), and `kb/src/OpenDeepWiki/Chat/Config/ConfigValidationStartupFilter.cs` (`IStartupFilter` plus static `ConfigValidator.Validate`) are host-facing components. Within the shown sources, `ConfigReloadService`, `ProviderConfigApplicator`, and `ConfigValidationStartupFilter` resolve `IChatConfigService` from a created scope; `ChatConfigService` calls `IConfigEncryption` and `IConfigChangeNotifier`; `ProviderConfigApplicator` subscribes to `IConfigChangeNotifier`. No callers outside these files are shown.

## Contracts

- `AesConfigEncryption` uses AES-256-CBC with PKCS7 padding, prefix `ENC:`, a 32-byte key and 16-byte IV both produced by `DeriveKey` (SHA-256 of the UTF-8 key string, truncated; IV input is the key plus `"_IV"`), so the IV is fixed per key. It substitutes a hardcoded fallback key when the configured key is empty (fallback value redacted in the source shown). `Encrypt` returns null/empty or already-prefixed input unchanged and is therefore idempotent; `Decrypt` returns input without the prefix unchanged. Malformed prefixed data makes `Decrypt` throw from Base64 conversion or decryption — no exception handling is present.
- `ChatConfigService.SaveConfigAsync` upserts by exact `Platform` match, always re-encrypts `ConfigData`, stamps `UpdatedAt` (and `CreatedAt` plus a new `Guid` on insert), saves, then notifies with the default change type `Updated` even for inserts. `DeleteConfigAsync` is a no-op when no row exists; otherwise it removes, saves, and notifies `Deleted`. Reads use `AsNoTracking` and decrypt `ConfigData` in `MapToDto`, so a decrypt failure surfaces on reads. `SaveConfigAsync` does not call `ValidateConfig`.
- `ChatConfigService.ValidateConfig` requires non-blank `Platform`/`DisplayName` and non-negative `MessageInterval`/`MaxRetryCount`, and checks platform-required fields inside parsed `ConfigData` only when both are non-blank. `ParseConfigData` swallows all exceptions and returns an empty dictionary, so invalid JSON is reported as missing fields for known platforms and passes for unknown platforms. `ConfigValidator.Validate` in `kb/src/OpenDeepWiki/Chat/Config/ConfigValidationStartupFilter.cs` additionally rejects `MaxRetryCount > 10`, non-HTTP/HTTPS `WebhookUrl`, and invalid JSON, and reports a distinct invalid-JSON error.
- Both change-notification layers isolate subscribers: `ChatConfigService.NotifyConfigChanged` and `ConfigChangeNotifier.NotifyChange` copy the subscriber list under a lock, invoke each handler inside its own try/catch, and log failures instead of propagating them. Unsubscription happens through the returned `IDisposable`, guarded by a `_disposed` flag.
- `ConfigValidationStartupFilter` only logs validation failures; it calls `.Result` on `ValidateAllConfigsAsync`, never throws for invalid configs, and always calls `next(app)`. `ConfigReloadService` returns immediately when `EnableHotReload` is false, otherwise polls every `CacheExpirationSeconds / 2` seconds, breaks on cancellation, and logs and continues on other exceptions.

## Connections

- `ChatConfigService` depends on `IContext.ChatProviderConfigs` and `ChatProviderConfig` from `OpenDeepWiki.EFCore`/`OpenDeepWiki.Entities` (via EF Core), plus `IConfigEncryption`, `IConfigChangeNotifier`, and `ILogger`.
- `ProviderConfigApplicator` depends on `IMessageRouter` and `IConfigurableProvider` from `kb/src/OpenDeepWiki/Chat/Routing` and `kb/src/OpenDeepWiki/Chat/Providers` (shown only as imports/usages), applying `ProviderConfigDto` via `ApplyConfig`/`ResetToDefaults`.
- `ConfigReloadService`, `ProviderConfigApplicator`, and `ConfigValidationStartupFilter` depend on DI (`IServiceScopeFactory`, `IOptions<​ChatConfigOptions>`), hosting abstractions, and logging; `AesConfigEncryption` depends on `IOptions<​ConfigEncryptionOptions>`, `System.Security.Cryptography`, and SHA-256.

## Review notes

- Check divergence between the two validators: `ChatConfigService.RequiredFields` includes `slack` (`BotToken`, `SigningSecret`), while `ConfigValidator.GetRequiredFieldsForPlatform` covers only `feishu`, `qq`, and `wechat` and omits `slack`. Any platform or field change must be made in both places or the duplication removed.
- Check platform-string casing: required-field lookup lowercases the platform, but database lookup, `ConfigChangeNotifier` matching (`s.Platform == platform`), and provider lookup compare the string as given.
- `ConfigChangeType.Reloaded` is never emitted in the shown code: `SaveConfigAsync` inserts and `ReloadConfigAsync` both notify as `Updated`. Verify consumers in `ProviderConfigApplicator` (which special-cases only `Deleted`) still behave correctly if this changes.
- Changes to key derivation, the `ENC:` prefix, or the fixed IV affect all previously stored rows, since reads decrypt unconditionally via `MapToDto`; a mixed-format database will throw on `GetConfigAsync`/`GetAllConfigsAsync`.
- `ConfigReloadService.ComputeConfigHash` hashes the decrypted DTO fields including plaintext `ConfigData`, and snapshots are replaced before notifications are sent, so a failed `NotifyChange` consumer is not retried on the next poll. A `CacheExpirationSeconds` of 0 or 1 yields a zero-second poll interval.
- `ProviderConfigApplicator.OnConfigChanged` is fire-and-forget via `Task.Run`; ordering of successive changes for the same platform is not guaranteed by the shown code.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Chat/Config/AesConfigEncryption.cs`
- `kb/src/OpenDeepWiki/Chat/Config/ChatConfigOptions.cs`
- `kb/src/OpenDeepWiki/Chat/Config/ChatConfigService.cs`
- `kb/src/OpenDeepWiki/Chat/Config/ConfigChangeNotifier.cs`
- `kb/src/OpenDeepWiki/Chat/Config/ConfigReloadService.cs`
- `kb/src/OpenDeepWiki/Chat/Config/ConfigValidationStartupFilter.cs`
- `kb/src/OpenDeepWiki/Chat/Config/IChatConfigService.cs`
- `kb/src/OpenDeepWiki/Chat/Config/IConfigEncryption.cs`
- `kb/src/OpenDeepWiki/Chat/Config/ProviderConfigApplicator.cs`
