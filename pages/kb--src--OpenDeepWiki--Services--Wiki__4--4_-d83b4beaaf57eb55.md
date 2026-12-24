<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Wiki (4/4)","sourcesHash":"7a037508ca7abe36388ae8dd2855a1d694a1463a42e1cc5dfeabf9997aaec1e3","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/src/OpenDeepWiki/Services/Wiki/WikiPageGenerationRecordService.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiPromptCacheKeyBuilder.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiService.cs"]} -->
# kb/src/OpenDeepWiki/Services/Wiki (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides public wiki read endpoints, prompt-cache key construction, and persistence for page-generation ledger and regeneration-drift state.

Interface

- `kb/src/OpenDeepWiki/Services/Wiki/WikiService.cs`: `WikiService(IContext)` exposes `GET /api/v1/wiki/{org}/{repo}/catalog` via `GetCatalogAsync(org, repo)` and `GET /api/v1/wiki/{org}/{repo}/doc/{*path}` via `GetDocAsync(org, repo, path)` under `[MiniApi(Route = "/api/v1/wiki")]`.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiPageGenerationRecordService.cs`: `WikiPageGenerationRecordService(IContext)` exposes static `LoadLeavesAsync(context, branchLanguageId)`, `Append(...)`, `GetRunRecordsAsync(runId)`, `GetOrCreateStateAsync(branchLanguageId)`, `RecordDriftAsync(branchLanguageId, reason, recordedBy)`, `ClearDriftAsync(branchLanguageId)`, and `PruneLedgerAsync(repositoryBranchId, retentionRuns)`. Callers of these methods are not shown in the given source.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiPromptCacheKeyBuilder.cs`: static `WikiPromptCacheKeyBuilder` exposes `EmptyToolsetHash`, `Build(ai, executionContext, toolsetHash)`, and `BuildToolsetHash(tools)`. Callers are not shown.

Contracts

- `WikiService` decodes `org`/`repo` with `RepositoryRouteDecoder.DecodeOwnerAndRepo`, selects `main` before `master` before earliest `CreatedAt` branch, and selects language code `zh` before earliest `CreatedAt` language. Missing repository, branch, or language throws `KeyNotFoundException`; an empty catalog throws `InvalidOperationException`. `GetDocAsync` trims whitespace and `/` from `path`, throws `KeyNotFoundException` for a missing catalog, a catalog with non-deleted children, an empty `DocFileId`, or a missing `DocFile`, and otherwise returns catalog `Title` with `DocFile.Content`.
- `GetCatalogAsync` loads non-deleted catalogs ordered by `Order`, hashes each referenced `DocFile.Content` (null as empty) with `WikiContentHash.Sha256Hex`, and builds the tree recursively by `ParentId`. A node has `HasContent` only when it has no children and a non-empty `DocFileId`; `DefaultPath` is the first ordered content path or empty.
- `WikiPageGenerationRecordService` constructor throws `ArgumentNullException` for a null `IContext`. `Append` strips a case-insensitive `scout:` prefix from `runId`, creates a GUID `Id`, stores `ImpactReason` as its string name, sets `CreatedAt` to `DateTime.UtcNow`, adds the record, and does not call `SaveChanges`. `GetOrCreateStateAsync` likewise adds or revives a row without saving: it returns a non-deleted state if present, else clears `IsDeleted`/`DeletedAt` on a deleted row for the same `BranchLanguageId`, else creates one.
- `LoadLeavesAsync` uses `AsNoTracking`, filters `DocCatalogs` by `BranchLanguageId` and `!IsDeleted`, orders by `Order`, batch-loads `DocFiles.SourceFiles` for distinct non-empty `DocFileId`s, and yields null source files for empty `DocFileId`s. `GetRunRecordsAsync` returns non-deleted rows for an exact `RunId`, ordered by `CreatedAt` then `CatalogPath`.
- `RecordDriftAsync` saves via `SaveChangesAsync`; it sets `DriftFlag`, `DriftRecordedAt`, and `DriftRecordedBy` only when `DriftFlag` was false, and always overwrites `DriftReason`. `ClearDriftAsync` saves, clears drift fields, zeroes `ConsecutiveFailures` and `NeedsFollowUpCount`, nulls `LastIncrementalRunId`/`LastIncrementalMergeSha` when a state exists, and deletes that language's ledger rows except the latest `Written` row with non-null `AfterContentSha256` per `(BranchLanguageId, CatalogPath)` (case-insensitive grouping) and rows with `Status == Pending && Error == "scout-review-pending"`. The same ledger deletion runs when no state row exists.
- `PruneLedgerAsync` clamps negative `retentionRuns` to 0, keeps that many most-recent runs per `RepositoryBranchId` by maximum `CreatedAt`, and deletes older-run rows except the same latest-`Written` and pending-marker rows above; it returns the deleted count. That latest-row computation is scoped by `RepositoryBranchId`, while `ClearDriftAsync`'s is scoped by `BranchLanguageId`.
- `WikiPromptCacheKeyBuilder.Build` throws `ArgumentNullException` for null `ai` or `executionContext` and joins `odw`, provider, model, business tag, `RepositoryId ?? Repository`, branch, language, and toolset hash with `:`. `NormalizeSegment` maps null/whitespace to `none`, lowercases, keeps letters, digits, `-`, `_`, `.`, collapses other runs to one `-`, trims `-`, and truncates segments over 48 chars to 32 chars plus `-` plus a 16-hex-char SHA-256 prefix. `BuildToolsetHash` returns `no-tools` for null or empty tool lists, otherwise hashes name/description (plus JSON schema raw text for `AIFunctionDeclaration`) entries sorted ordinally by name then description, joined with `\n` and `\u001f` separators, as the first 16 lowercase hex chars of SHA-256.

Connections

- `kb/src/OpenDeepWiki/Services/Wiki/WikiService.cs` depends on `IContext` sets `Repositories`, `RepositoryBranches`, `BranchLanguages`, `DocCatalogs`, `DocFiles`, plus `RepositoryRouteDecoder`, `WikiContentHash`, and response models `WikiCatalogResponse`, `WikiCatalogItemResponse`, `WikiDocResponse`.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiPageGenerationRecordService.cs` depends on `IContext` sets `DocCatalogs`, `DocFiles`, `WikiPageGenerationRecords`, `WikiRegenerationStates`, Entity Framework Core async queries, and types `WikiCatalogLeaf`, `WikiPageGenerationRecord`, `WikiRegenerationState`, `ImpactReason`, `WikiPageGenerationRecordStatus`.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiPromptCacheKeyBuilder.cs` depends on `ResolvedAiModel`, `AiExecutionContext`, `AITool`/`AIFunctionDeclaration` from `Microsoft.Extensions.AI`, and `System.Security.Cryptography` SHA-256.

Review notes

- Check the save boundary: `Append` and `GetOrCreateStateAsync` mutate the context without saving, while `RecordDriftAsync`, `ClearDriftAsync`, and `PruneLedgerAsync` save internally; changes must keep caller transaction expectations consistent.
- Check ledger-preservation changes against all three deletion paths (`ClearDriftAsync` with state, without state, and `PruneLedgerAsync`), especially the latest-`Written` selection and the `Pending`/`scout-review-pending` exception.
- Check case handling: ledger grouping uses a case-insensitive comparer for `(BranchLanguageId, CatalogPath)`, while `RunId`, catalog `Path`, and branch/language name lookups use the comparisons written at each query site.
- Check `WikiService` fallback and tree changes for repositories whose first branch/language is not the intended one, catalogs with parent cycles or childless navigation nodes, and `FindFirstPath` returning empty when the first ordered node has no content and no children.
- Check cache-key changes for collisions introduced by `NormalizeSegment` lowercasing, separator collapsing, the `none` fallback, and 48-char truncation, and for tool-order or schema-text changes altering `BuildToolsetHash`.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Wiki/WikiPageGenerationRecordService.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiPromptCacheKeyBuilder.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiService.cs`
