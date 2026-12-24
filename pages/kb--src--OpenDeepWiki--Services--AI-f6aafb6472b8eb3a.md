<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/AI","sourcesHash":"1668b28cf89292aa2fe98116f384c01174789a9fa8987a00377115a8434ffdd3","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Services/AI/AiConfigurationMigrationService.cs","kb/src/OpenDeepWiki/Services/AI/AiModelSelectionIds.cs","kb/src/OpenDeepWiki/Services/AI/AiProviderPresetCatalog.cs","kb/src/OpenDeepWiki/Services/AI/AiProviderPresetSeeder.cs","kb/src/OpenDeepWiki/Services/AI/AiProviderResolver.cs","kb/src/OpenDeepWiki/Services/AI/AiUsageAccounting.cs"]} -->
# kb/src/OpenDeepWiki/Services/AI

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module configures AI providers and models, migrates legacy settings into that configuration, resolves bindings for callers, and accounts for token usage and cost.

## Interface

- `kb/src/OpenDeepWiki/Services/AI/AiConfigurationMigrationService.cs` exports `IAiConfigurationMigrationService.MigrateAsync` and `AiConfigurationMigrationService`. Within the shown source, `MigrateAsync` calls `IAiProviderPresetSeeder.EnsureBuiltInProvidersAsync` before and relies on private helpers for bindings, settings, `ModelConfig` and `ChatApp` migration, and provider consolidation.
- `kb/src/OpenDeepWiki/Services/AI/AiProviderPresetCatalog.cs` exports `IAiProviderPresetCatalog.Presets`, `AiProviderPresetCatalog`, `AiProviderPreset`, and `AiModelPreset`.
- `kb/src/OpenDeepWiki/Services/AI/AiProviderPresetSeeder.cs` exports `IAiProviderPresetSeeder.EnsureBuiltInProvidersAsync` and `AiProviderPresetSeeder`.
- `kb/src/OpenDeepWiki/Services/AI/AiProviderResolver.cs` exports `ResolvedAiModel` with `ToRequestOptions()`, `IAiProviderResolver.ResolveAsync`/`ResolveModelConfigAsync`, and `AiProviderResolver` with static `NormalizeProviderType`, `NormalizeOptionalProviderType`, `NormalizeModelProviderType`, `ResolveEffectiveProviderType`, `IsOpenAIResponsesModelId`, and `ParseRequestType`. The migration and seeder files call the static normalizers; `AiUsageAccounting` calls `ResolveEffectiveProviderType`.
- `kb/src/OpenDeepWiki/Services/AI/AiModelSelectionIds.cs` exports static `AiModelSelectionIds.Create` and `TryParse`.
- `kb/src/OpenDeepWiki/Services/AI/AiUsageAccounting.cs` exports `AiUsageSnapshot`, `AiUsageCost`, `AiUsageModelAccounting`, `AiUsageAccumulator` (`Add` overloads, `Snapshot`, `InputTokens`, `OutputTokens`), and static `AiUsageAccounting.CalculateCost`, `FromResolvedModel`, `TryResolveModelAccountingAsync`, and `ApplyModelAccounting`.
- No callers outside these files are shown.

## Contracts

- `AiProviderResolver.ResolveAsync` throws `InvalidOperationException` for blank provider/model IDs, or when no active, non-deleted provider or matching model exists. Its constructor and `ResolveModelConfigAsync` throw `ArgumentNullException` for null arguments. It creates a context via `IContextFactory` per resolution.
- `AiProviderPresetCatalog` lazily loads an embedded resource whose name ends with `Services.AI.BuiltinProviderPresets.json`, throws `InvalidOperationException` if missing or unopenable, and drops presets with blank `BuiltinId`.
- `AiProviderPresetSeeder.EnsureBuiltInProvidersAsync` returns without saving when the catalog is empty. Existing providers are matched by `Name == BuiltinId`; sync forces `IsBuiltIn`, clears deletion, and overwrites descriptive fields, while preserving an existing `BaseUrl` and, for existing rows, `ApiKey`/`IsActive`. Models are matched by provider and `ModelId`; deprecated IDs are deactivated only when absent from current presets.
- `AiConfigurationMigrationService.MigrateAsync` seeds built-ins, consolidates task-scoped legacy providers, migrates `wiki-catalog`, `wiki-content`, `wiki-translation`, then `graphify` bindings in that order — translation and graphify fall back to the resolved content binding — upserts `SystemSettingDefaults` provider/model settings, migrates `ModelConfigs` and `ChatApps` with empty `AiProviderId`, consolidates again, and calls `SaveChangesAsync` once at the end (the seeder saves separately). Legacy providers are deduplicated by a generated name from normalized type, endpoint, and API-key hash; existing providers are restored from soft-delete and only missing API keys are filled.
- `UpsertSettingAsync` ignores blank values, fills blank existing values, and overwrites non-blank provider/model bindings only when repair predicates find the referenced provider missing/deleted/task-scoped or the model missing.
- Consolidation rewires `SystemSettings`, `ModelConfigs`, and `ChatApps` from a task-scoped provider (`legacy-wiki-catalog-`, `legacy-wiki-content-`, `legacy-wiki-translation-`, `legacy-graphify-` prefixes) to the shared target, moves or soft-deletes duplicate models, then soft-deletes the source.
- `AiModelSelectionIds.Create` formats `ai-model:{providerId}:{modelId}`; `TryParse` returns `false` for blank input, wrong prefix, or a missing/leading/trailing first colon, and otherwise splits at the first colon.
- `AiUsageAccumulator.Add` throws on null updates. Keyed snapshots merge by taking per-field maxima; anonymous snapshots accumulate separately; empty-usage snapshots are ignored, and token counts are clamped non-negative with cached/cache-creation tokens capped against input. `AiUsageAccounting.CalculateCost` clamps counts, treats null prices as zero, and falls back to the input price for cache-hit/cache-creation tokens. `TryResolveModelAccountingAsync` returns null for blank `modelId` or when the active, non-deleted model match count is not exactly one.

## Connections

- Persistence via `IContext`/`IContextFactory` and EF Core over `AiProviderConfigs`, `AiModelConfigs`, `SystemSettings`, `ModelConfigs`, and `ChatApps` in `kb/src/OpenDeepWiki/Services/AI/AiConfigurationMigrationService.cs`, `kb/src/OpenDeepWiki/Services/AI/AiProviderPresetSeeder.cs`, `kb/src/OpenDeepWiki/Services/AI/AiProviderResolver.cs`, and `kb/src/OpenDeepWiki/Services/AI/AiUsageAccounting.cs`.
- Configuration via `IConfiguration` keys (flat and colon-separated legacy spellings) and `SystemSettingDefaults` in the migration service; provider/request types via `AiProviderResolver`, `AiRequestType`, and `AiRequestOptions.ToRequestOptions`.
- Usage parsing depends on `Microsoft.Agents.AI`, `Microsoft.Extensions.AI`, OpenAI `StreamingChatCompletionUpdate`, and Anthropic `RawMessageStreamEvent` shapes.

## Review notes

- Check fallback ordering in `MigrateAsync`: catalog, content, then translation/graphify depend on earlier resolved values, and endpoint/API-key/request-type chains differ per binding.
- Changing `NormalizeEndpoint`, `BuildLegacyProviderName`, hashing, or provider-type normalization can orphan existing providers or create duplicates; check trailing-slash handling, the empty endpoint for `MuseCode`, default endpoints, and Anthropic `/v1` stripping in the resolver.
- In the seeder, verify which fields are intentionally overwritten versus preserved on existing providers/models, and that `DeprecatedModelIds` handling does not deactivate current models.
- For usage changes, test duplicate updates for one response ID, anonymous raw payloads, Anthropic `message_start`/`message_stop` sequencing, and cost fallbacks when cache prices are null.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/AI/AiConfigurationMigrationService.cs`
- `kb/src/OpenDeepWiki/Services/AI/AiModelSelectionIds.cs`
- `kb/src/OpenDeepWiki/Services/AI/AiProviderPresetCatalog.cs`
- `kb/src/OpenDeepWiki/Services/AI/AiProviderPresetSeeder.cs`
- `kb/src/OpenDeepWiki/Services/AI/AiProviderResolver.cs`
- `kb/src/OpenDeepWiki/Services/AI/AiUsageAccounting.cs`
