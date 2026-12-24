<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Wiki (2/4)","sourcesHash":"a320273390c6e6961c839cdb87a30637c2fcfd56ab7ef1817fc88976a1a9823d","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs"]} -->
# kb/src/OpenDeepWiki/Services/Wiki (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs` implements AI-agent generation of wiki mind maps, catalogs, document pages, single-page regeneration, and scoped incremental page updates for a repository branch language.

## Interface

- `WikiGenerator` implements `IWikiGenerator`; its public entry points in this part are `SetCurrentRepository`, `SetCurrentGenerationContext`, `GenerateMindMapAsync`, `GenerateCatalogAsync`, `GenerateDocumentsAsync`, `RegenerateDocumentAsync`, and `IncrementalUpdatePagesAsync`.
- `SetCurrentRepository` and `SetCurrentGenerationContext` write repository, branch, and generation-task identifiers into static `AsyncLocal` fields.
- `GenerateMindMapAsync` and `GenerateCatalogAsync` each resolve the catalog model, load a named prompt template, build tools, and invoke one agent run; `GenerateCatalogAsync` then counts persisted `DocCatalogs`.
- `GenerateDocumentsAsync` loads the stored catalog, generates missing pages with bounded parallelism, then generates any `scout-review-pending` pages through the scoped path.
- `IncrementalUpdatePagesAsync` takes changed paths, page impacts, and a run ID, optionally runs a structural scout, applies a per-run page cap, and returns `IncrementalPageUpdateResult`.
- Numerous `internal static` helpers are exposed for ordering, attribution, provenance filtering, path sanitization, and retirement decisions, including `OrderImpactsForRun`, `ExcludeAlreadyWritten`, `IsScopedReadAllowed`, `FilterReadFilesForProvenance`, `ScoutLeafCorresponds`, `HasUnhandledOrphans`, `SanitizeUntrustedPath`, and `MergeSourceFilesJson`.
- No external callers are shown in this part; several private helpers it calls, such as `GenerateDocumentContentAsync` and `ExecuteAgentWithRetryAsync`, are only referenced here, so their behaviour is not described.

## Contracts

- The constructor throws `ArgumentNullException` for every required dependency; only `IOptions<​IncrementalUpdateOptions>` may be omitted, in which case a default instance is used.
- `GenerateMindMapAsync` sets `MindMapStatus` to `Processing` before the run and to `Failed` on exception, rethrowing either way after saving.
- `GenerateCatalogAsync` throws `InvalidOperationException` if the agent run leaves zero non-deleted catalog items.
- `GenerateDocumentsAsync` throws `InvalidOperationException` when no catalog items exist; duplicate paths are deduplicated case-insensitively, already-persisted and `scout-review-pending` paths are excluded from the unrestricted pass, parallelism is clamped to at least 1, and each page runs under a timeout derived from `DocumentGenerationTimeoutMinutes`.
- Per-page failures in `GenerateDocumentsAsync` are counted and logged without stopping other pages, except caller cancellation, which is rethrown; overall failure is raised only when `ShouldFailDocumentGeneration` holds (failures with zero successes) and, in that case, only thrown when `ThrowOnPartialFailure` is set.
- `RegenerateDocumentAsync` throws `ArgumentException` for a blank path and `InvalidOperationException` when no matching non-deleted catalog row exists.
- In `IncrementalUpdatePagesAsync`, scoped pages may use only the tools in `ScopedPageAllowedTools`, reads outside the attributed set cause rejection, a write is refused when an established page's content hash and timestamp are unchanged, and pages requiring provenance are refused when no attributed provenance results.
- Fully deleted or unreadable attributed sources lead to retirement of the catalog row, linked `DocFile`, and pending marker, recorded as `Written` with an explanatory error string; a repeated failure of a previously failed orphan page is likewise retired, while a first such failure aborts the run.

## Connections

- Constructor-injected dependencies: `AgentFactory`, `IPromptPlugin`, `IOptionsMonitor<​WikiGeneratorOptions>`, `IContext`, `IContextFactory`, `ILogger<​WikiGenerator>`, `IProcessingLogService`, `ISkillToolConverter`, `IAiProviderResolver`, `IRepositoryScanPlanResolver`, and optional `IncrementalUpdateOptions`.
- It reads and writes `DocCatalogs`, `DocFiles`, and `WikiPageGenerationRecords` through `IContext`, and constructs `GitTool`, `MindMapTool`, `CatalogTool`, `CatalogStorage`, `DocumentSourceToolBudget`, and `WikiPageGenerationRecordService` directly.
- It relies on `WikiImpactMapper`, `WikiCatalogLeaf`, `WikiContentHash`, and `EfContextTransaction` for impact mapping, path normalization, hashing, and clearing pending changes.

## Review notes

- Check any change to path comparison: the code mixes `Ordinal`, `OrdinalIgnoreCase`, and normalized-path comparisons across attribution, provenance, and correspondence checks.
- Check marker and ledger lifecycles together: `scout-review-pending`, `scout-attempted`, `Skipped`, `Failed`, and `Written` rows gate exclusion, re-adding, retirement, and baseline-relevant result flags.
- Check the structural-scout block for snapshot/revert ordering, since pre-existing catalog and `DocFile` rows are restored and colliding inserts are deleted before later queries run.
- Check cap and ordering changes against `OrderImpactsForRun` prioritization, because deferred pages are deliberately drained before fresh impacts.
- Check cancellation and timeout paths separately: caller cancellation rethrows, while per-page timeouts are converted into counted failures.
- Only part 1 of 2 of `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs` was provided; the remainder, including the bodies of the private generation helpers, is outside this description.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Wiki/WikiGenerator.cs`
