<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Wiki (2/4)","sourcesHash":"fe2446f7da5a509d2d898c244895c976230f94a1c5880bbb1c679702232f739f","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs"]} -->
# kb/src/OpenDeepWiki/Services/Wiki (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs` implements AI-driven generation of wiki mind maps, catalogs, individual documents, and scoped incremental page updates.

## Interface

`WikiGenerator` implements `IWikiGenerator`. Its constructor requires `AgentFactory`, `IPromptPlugin`, `IOptionsMonitor<​WikiGeneratorOptions>`, `IContext`, `IContextFactory`, `ILogger<​WikiGenerator>`, `IProcessingLogService`, `ISkillToolConverter`, `IAiProviderResolver`, and `IRepositoryScanPlanResolver`; `IncrementalUpdateOptions` is optional. No external callers are shown in the provided source.

Public methods shown are `SetCurrentRepository`, `SetCurrentGenerationContext`, `GenerateMindMapAsync`, `GenerateCatalogAsync`, `GenerateDocumentsAsync`, `RegenerateDocumentAsync`, and `IncrementalUpdatePagesAsync`, which returns `IncrementalPageUpdateResult`.

Internal static helpers shown include tool allowlist checks (`IsToolAllowedForScopedPage`, `IsToolAllowedForStructuralScout`), ordering and exclusion (`OrderImpactsForRun`, `ExcludeAlreadyWritten`, `SelectWrittenPathsForTip`), scoped-read and provenance checks (`IsScopedReadAllowed`, `FilterReadFilesForProvenance`, `HasSourceProvenance`), scout correspondence checks (`ScoutLeafCorresponds`, `HasUnrepresentedOrphan`, `HasUnhandledOrphans`, `IsRetiredRecreatedLeaf`), retirement checks (`IsFullyDeletedSourcePage`, `HasNoReadableAttributedSource`, `ShouldRetireForUnreadableSource`), `SanitizeUntrustedPath`, `DeriveCatalogTitleFromPath`, `HasSteeredCatalogTitle`, `FindOutOfBandMutations`, `ShouldFailDocumentGeneration`, and `MergeSourceFilesJson`.

## Contracts

The constructor throws `ArgumentNullException` for each required dependency that is null.

`GenerateMindMapAsync` sets `MindMapStatus.Processing` and saves before running the agent; on exception it sets `MindMapStatus.Failed`, saves, and rethrows.

`GenerateCatalogAsync` rethrows failures and throws `InvalidOperationException` if the agent run leaves zero non-deleted `DocCatalogs` for the `BranchLanguage`.

`GenerateDocumentsAsync` throws `InvalidOperationException` when no catalog items exist. It deduplicates catalog paths with `OrdinalIgnoreCase`, treats persisted document paths and `scout-review-pending` ledger paths as excluded, clamps effective parallelism to at least 1, and applies a per-document timeout from `DocumentGenerationTimeoutMinutes`. Per-document failures other than caller cancellation are counted and logged while other documents continue; caller cancellation increments the failure count and rethrows. At the end it throws only when `ShouldFailDocumentGeneration` is true — failures exist and successes are zero — and `ThrowOnPartialFailure` is enabled; otherwise it logs partial failure. Scout-pending failures are added to the failure count.

`RegenerateDocumentAsync` throws `ArgumentException` for an empty path, normalizes by trimming whitespace and `/`, and throws `InvalidOperationException` when no matching non-deleted catalog row exists.

`IncrementalUpdatePagesAsync` processes at most `MaxPagesPerIncremental` impacts, records beyond-cap impacts as `Skipped` with error `cap-exceeded`, excludes pages already `Written` for the exact current tip, and uses ledger statuses `Pending`, `Skipped`, `Written`, and `Failed`. Scoped generation is rejected when reads fall outside the attributed set, when an established page's content hash and update timestamp are unchanged, when no document was written where one is required, or when required provenance is empty after filtering to attributed paths. Fully deleted source pages and pages with no readable attributed source are retired by soft-deleting catalog and document rows and appending a `Written` record with an empty-content hash. A failed non-orphan page clears pending changes, restores only that page, appends a `Failed` record, and rethrows; scout-created orphan failures follow separate retry/retirement branches shown in the code.

The structural scout path snapshots pre-existing catalogs and linked `DocFiles`, reverts mutations to those rows, soft-deletes colliding inserted rows, drops scout leaves that do not correspond to orphan or changed paths, replaces retained leaf titles with `DeriveCatalogTitleFromPath`, and persists the `__structural-scout__` attempted marker after those side effects. If the scout block throws, markers for that baseline-to-tip pair are soft-deleted before rethrowing.

## Connections

This file depends on EF Core through `IContext` for `DocCatalogs`, `DocFiles`, and `WikiPageGenerationRecords`; on `CatalogStorage`, `WikiPageGenerationRecordService`, `WikiImpactMapper`, and `WikiCatalogLeaf` for catalog and impact state; on `GitTool`, `MindMapTool`, `CatalogTool`, `DocumentSourceToolBudget`, and `DocTool`-related tool names for agent tools; and on prompt loading, AI provider resolution, skill-tool conversion, processing logs, and repository scan-plan resolution through its injected services. Private helpers such as `GenerateDocumentContentAsync`, `CollectRepositoryContextAsync`, `ExecuteAgentWithRetryAsync`, and `RepairSourceFilesAsync` are called here but not defined in the provided part.

## Review notes

Check any change to path comparison: the code mixes `Ordinal`, `OrdinalIgnoreCase`, normalized paths, and sanitized-path fallbacks, and scoped-read acceptance depends on unambiguous matches. Check allowlist changes against `ScopedPageAllowedTools` and `StructuralScoutAllowedTools`, since both default to denial for unlisted names. Check ledger marker strings (`scout-review-pending`, `scout-attempted`, `__structural-scout__`) and status transitions together; several branches rely on exact matches. Check cap, ordering, and deferred-path logic as one unit, because `OrderImpactsForRun`, skipped/failed/pending sets, and exact-tip exclusion jointly determine whether a page is regenerated, deferred, or stranded. Check restore paths: failures use `EfContextTransaction.ClearPendingChanges` and single-page restore, while scout failures also delete inserted rows and clear attempted markers.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs`
