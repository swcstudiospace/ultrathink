<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Wiki (3/4)","sourcesHash":"1c2d766c06cc7b1d8a08ee1f27bdf7e8ee3bffea5a4ca958c27a7e0ac330c2b1","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptions.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptionsConfigurator.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiImpactMapper.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiLanguageNames.cs"]} -->
# kb/src/OpenDeepWiki/Services/Wiki (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase generates, incrementally updates, and translates repository wiki pages, including deterministic mapping from changed source paths to affected pages.

## Interface

- In `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs` (part 2 only), `TranslateWikiAsync` is the public entry point shown; it creates a target `BranchLanguage`, translates the catalog, documents, and mind map, and returns the new `BranchLanguage`.
- Internal helpers in the same excerpt include `MergeSourceFilesJson`, `BuildScopedChangeSection`, `BuildScopedCatalogTitleSection`, `BuildForcedWriteGroundingSection`, and `AttributePagePaths`; `RepairSourceFilesAsync` calls the merge helper, and `GenerateDocumentContentAsync` calls the scoped-section helpers.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptions.cs` exports `WikiGeneratorOptions` with defaults and clamped getters `GetMaxConcurrentGenerations`, `GetGenerationLeaseTimeoutSeconds`, `GetGenerationHeartbeatIntervalSeconds`, plus `GetTranslationLanguages` and `GetTranslationModel`.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptionsConfigurator.cs` exports `WikiGeneratorOptionsConfigurator.Apply`, which overlays `IConfiguration` values onto an options instance.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiImpactMapper.cs` exports `ChangedPathStatus`, `ChangedPath`, `ImpactReason`, `PageImpact`, `WikiCatalogLeaf`, and `WikiImpactMapper` with `Compute`, `AttributePathsForPage`, serialization helpers, `HasMetadataLessDocPage`, `ShouldRunStructuralScout`, and `HasTopLevelDirectoryRename`.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiLanguageNames.cs` exports `WikiLanguageNames.Normalize`, `GetEnglishName`, and `DefaultLanguages`.

## Contracts

- `WikiImpactMapper.Compute` returns no impacts for empty input, skips leaves with no parseable `SourceFiles`, orders by `Order` then ordinal `Path`, and assigns the first matching reason in source, deleted, renamed-old-path, then directory-removal order.
- Path comparison in `kb/src/OpenDeepWiki/Services/Wiki/WikiImpactMapper.cs` normalizes backslashes and leading slashes but remains ordinal case-sensitive; a deleted path removes the same path from the added/modified set, and orphan additions exclude referenced and deleted paths.
- `WikiCatalogLeaf.ParseSourceFiles` returns an empty list for null, blank, null-deserializing, or invalid JSON; `TryDeserializeChangedPaths` returns `false` with an empty list for invalid non-empty JSON and maps unknown statuses to `Modified`.
- `MergeSourceFilesJson` in `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs` removes exact matches and descendants of removed paths, sorts ordinally, and returns `null` when nothing remains.
- `GenerateDocumentContentAsync` succeeds only when persisted content changes after its pre-write snapshot; otherwise it runs forced-read and forced-write fallbacks and then throws `InvalidOperationException`, while scoped runs restrict reads and filter tools through allow-list checks.
- `ExecuteAgentWithRetryAsync` retries only exceptions classified transient by `IsTransientException`, rethrows non-transient exceptions and cancellation, and throws `InvalidOperationException` after `MaxRetryAttempts`; delays are exponential with jitter, capped at 60000 ms.
- `TranslateWikiAsync` counts per-document failures without aborting except for caller cancellation, marks mind-map failure as `MindMapStatus.Failed`, and `TranslateCatalogAsync` keeps original titles after title timeouts or errors.
- `WikiGeneratorOptionsConfigurator.Apply` throws for null arguments, ignores blank configuration strings, and keeps fallback values when integer parsing fails.

## Connections

- `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs` depends on EF Core entities and contexts (`DocCatalog`, `DocFile`, `BranchLanguage`, `TokenUsage`), `_contextFactory`, `_promptPlugin`, `_aiProviderResolver`, `_agentFactory`, `_skillToolConverter`, `_processingLogService`, and `_scanPlanResolver`.
- The same file constructs `GitTool`, `CatalogTool`, `CatalogStorage`, `DocTool`, and `DocumentSourceToolBudget`, and uses `WikiContentHash`, `WikiCatalogLeaf`, `WikiImpactMapper`, `MermaidMarkdownNormalizer`, `ToonSerializer`, and `RepositoryFileFilter`.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiImpactMapper.cs` depends only on `System.Text.Json` types shown; `kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptionsConfigurator.cs` depends on `Microsoft.Extensions.Configuration`.

## Review notes

- Check any change to path normalization, case sensitivity, deleted-path supersession, or rename old/new-side handling in `kb/src/OpenDeepWiki/Services/Wiki/WikiImpactMapper.cs` against both `Compute` and `AttributePathsForPage`.
- Check scoped-generation changes for tool allow-listing, read restriction, fenced prompt sections, and persisted-write verification before assuming a model response was saved.
- Check snapshot and restore changes for exact `CatalogId` matching, soft-delete handling, and resurrection scope in `SnapshotPageContentsAsync`, `RestorePageContentsAsync`, `DeleteScoutInsertedRowsAsync`, and `RevertPreScoutMutationsAsync`.
- Check retry changes for cancellation exclusion, transient classification, and attempt counting; check translation changes for timeout-versus-cancellation handling and shared-context use during parallel work.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptions.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiGeneratorOptionsConfigurator.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiImpactMapper.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiLanguageNames.cs`
