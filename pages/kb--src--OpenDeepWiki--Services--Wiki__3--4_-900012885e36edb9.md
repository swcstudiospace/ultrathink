<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Wiki (3/4)","sourcesHash":"b073f084d1b021bbfaf0a80b0da67ab485c70c220eeb373b9f86585238461cbd","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptions.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptionsConfigurator.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiImpactMapper.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiLanguageNames.cs"]} -->
# kb/src/OpenDeepWiki/Services/Wiki (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase generates and translates wiki pages, maps changed source files to affected pages, and holds the generator's configuration and language rules.

## Interface

- `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs` (part 2 of 2 only): public `TranslateWikiAsync(workspace, sourceBranchLanguage, targetLanguageCode, cancellationToken)`; internal static `BuildScopedChangeSection`, `BuildScopedCatalogTitleSection`, `BuildForcedWriteGroundingSection`, and `AttributePagePaths`. `AttributePagePaths` calls `WikiImpactMapper.AttributePathsForPage` when the leaf has sources. No external caller is shown in the provided source.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiImpactMapper.cs`: enums `ChangedPathStatus` and `ImpactReason`; records `ChangedPath`, `PageImpact`, and `WikiCatalogLeaf`; `WikiImpactMapper.Compute` (with `out orphanAdditions`), `HasMetadataLessDocPage`, `SerializeChangedPaths`, `DeserializeChangedPaths`, `TryDeserializeChangedPaths`, `ShouldRunStructuralScout`, `HasTopLevelDirectoryRename`, and `AttributePathsForPage`; `WikiCatalogLeaf.ParseSourceFiles` and `NormalizePath`.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptions.cs`: `WikiGeneratorOptions` with model, retry, parallelism, token, timeout, and tree-scan properties, plus `GetMaxConcurrentGenerations`, `GetGenerationLeaseTimeoutSeconds`, `GetGenerationHeartbeatIntervalSeconds`, `GetTranslationLanguages`, and `GetTranslationModel`.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptionsConfigurator.cs`: static `Apply(options, configuration)`, called by no code shown here.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiLanguageNames.cs`: `UnsupportedWikiLanguageException`; `WikiLanguageNames.GuardLanguageCode`, `Normalize`, and `GetEnglishName`, with constants `DefaultLanguageCode` (`en-au`) and `DefaultLanguages`. `TranslateWikiAsync` and `WikiGeneratorOptions.GetTranslationLanguages` call into it.

## Contracts

- Path handling in `WikiImpactMapper.cs` is ordinal and case-sensitive after `NormalizePath` replaces `\` with `/` and strips leading `/`. `ParseSourceFiles` returns an empty list for null, blank, or unparsable JSON. `Compute` returns no impacts for empty `changedPaths`, skips leaves with no sources, orders by `Order` then `Path`, and picks the first matching reason in the order source, deleted, renamed-old-path, directory-removal. A deleted path is removed from the added/modified set. Orphan additions are unreferenced, non-deleted `Added` paths, deduplicated and sorted. `ShouldRunStructuralScout` returns `orphanCount > 0 || hasTopLevelDirectoryRename` and ignores its threshold argument. `TryDeserializeChangedPaths` returns `true` with an empty list for blank input, `false` for a null DTO list or `JsonException`, and defaults unknown statuses to `Modified`.
- In `WikiGenerator.cs`, the merge fragment returns `null` for blank merged JSON or an empty filtered result, removes entries equal to or under a removed path, and serializes sorted ordinally. `BuildScopedChangeSection` returns `string.Empty` for empty input. `GenerateDocumentContentAsync` throws `InvalidOperationException` when no source can be read or when `WriteDoc` does not change the persisted snapshot (id, SHA, or timestamps with non-empty content). `ExecuteAgentWithRetryAsync` retries only transient exceptions up to `MaxRetryAttempts`, rethrows non-transient and cancellation exceptions, and otherwise throws `InvalidOperationException` wrapping the last error; delays are exponential with jitter, capped at 60000 ms. `TranslateWikiAsync` applies `GuardLanguageCode` before creating the target `BranchLanguage`; per-document cancellation by the caller rethrows, timeouts and other failures increment the failure count and are skipped, and mind-map failure sets `MindMapStatus.Failed` without aborting. Title translation keeps the original title on timeout, error, or empty result.
- `WikiGeneratorOptions.GetTranslationLanguages` returns an empty list only when the normalized primary is `en-au`, otherwise a list containing only `en-au`. `GetTranslationModel` falls back to `ContentModel`. The concurrency getters clamp to 1–32, a 60-second minimum, and 5–60 seconds respectively.
- `WikiGeneratorOptionsConfigurator.Apply` throws `ArgumentNullException` for null arguments, overrides strings only from non-blank configuration values, falls back on unparsable integers, and unconditionally sets `Languages` to `DefaultLanguages`.
- `WikiLanguageNames.GuardLanguageCode` maps blank input and `en`, `en-us`, `en-gb`, `en-au` to `en-au` and throws `UnsupportedWikiLanguageException` for anything else. `GetEnglishName` returns the trimmed input for unknown codes and `English` for blank input.

## Connections

- `WikiGenerator.cs` depends on EF Core contexts (`_context`, `_contextFactory`) over `DocCatalogs`, `DocFiles`, `BranchLanguages`, `SkillConfigs`, `Repositories`, and `TokenUsages`; on `GitTool`, `CatalogTool`/`CatalogStorage`, `DocTool`, and `DocumentSourceToolBudget`; on `_promptPlugin`, `_aiProviderResolver`, `_agentFactory`, `_skillToolConverter`, `_processingLogService`, and `_scanPlanResolver`; and on `WikiContentHash`, `WikiPromptCacheKeyBuilder`, `AiUsageAccounting`, `MermaidMarkdownNormalizer`, `RepositoryFileFilter`, `ToonSerializer`, `WikiCatalogLeaf`, and `WikiImpactMapper`.
- `WikiGeneratorOptionsConfigurator.cs` depends only on `IConfiguration` and `WikiLanguageNames`. `WikiImpactMapper.cs` depends only on `System.Text.Json`. `WikiLanguageNames.cs` has no dependencies shown.

## Review notes

- Check any change to path normalization or comparison: mapper logic is ordinal, while several lookups and snapshots in `WikiGenerator.cs` use `OrdinalIgnoreCase` dictionaries, and restore/scout-cleanup paths use `IgnoreQueryFilters` with soft-delete flags.
- Check scoped-run tool construction: `RunStructuralScoutAsync` and `GenerateDocumentContentAsync` filter tool names, call `GitTool.RestrictReadsTo`, and fence paths via `SanitizeUntrustedPath`, `BuildScopedCatalogTitleSection`, and `GitTool.WrapUntrustedSourceContent`; definitions of the allowlist predicates and sanitizer are outside the provided part.
- Check snapshot/restore changes against `CatalogId`-scoped restore, scout-inserted-row deletion, and the persisted-write verification in `WasDocumentWrittenAfterSnapshotAsync`.
- Check retry changes against `IsTransientException`, which also matches substrings in exception messages, and against the parallel translation loops in `TranslateWikiAsync` and `TranslateCatalogAsync`, which mutate shared counters and collect results in a `ConcurrentBag` before a single-threaded save.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptions.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptionsConfigurator.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiImpactMapper.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiLanguageNames.cs`
