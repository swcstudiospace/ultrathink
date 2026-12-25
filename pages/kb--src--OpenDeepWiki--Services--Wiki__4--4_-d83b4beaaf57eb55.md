<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Wiki (4/4)","sourcesHash":"33fc43c274f78d294e115f508845f937f5f66e34594e0e587892671e6eec673f","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Services/Wiki/WikiPageGenerationRecordService.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiPromptCacheKeyBuilder.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiService.cs"]} -->
# kb/src/OpenDeepWiki/Services/Wiki (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module reads published wiki catalogues and documents over HTTP, builds prompt-cache keys for wiki generation, and maintains per-language generation ledgers and regeneration state.

## Interface

- `kb/src/OpenDeepWiki/Services/Wiki/WikiService.cs` exposes `WikiService` at route `/api/v1/wiki`: `GetCatalogAsync(org, repo)` handles `GET /{org}/{repo}/catalog`, and `GetDocAsync(org, repo, path)` handles `GET /{org}/{repo}/doc/{*path}`. No external callers are shown; both call private helpers `GetRepositoryAsync`, `GetDefaultBranchAsync`, and `GetDefaultLanguageAsync`.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiPromptCacheKeyBuilder.cs` exposes static `WikiPromptCacheKeyBuilder`, constant `EmptyToolsetHash` (`"no-tools"`), `Build(ai, executionContext, toolsetHash)`, and `BuildToolsetHash(tools)`. No callers are shown in the given source.
- `kb/src/OpenDeepWiki/Services/Wiki/WikiPageGenerationRecordService.cs` exposes sealed `WikiPageGenerationRecordService(IContext)`, static `LoadLeavesAsync(context, branchLanguageId, cancellationToken)`, `Append(...)`, `GetRunRecordsAsync(runId, cancellationToken)`, `GetOrCreateStateAsync(branchLanguageId, cancellationToken)`, `RecordDriftAsync(branchLanguageId, reason, recordedBy, cancellationToken)`, `ClearDriftAsync(branchLanguageId, cancellationToken)`, and `PruneLedgerAsync(repositoryBranchId, retentionRuns, cancellationToken)`. Within the file, `RecordDriftAsync` calls `GetOrCreateStateAsync`.

## Contracts

- `WikiService.GetCatalogAsync` decodes the route, resolves repository, branch, and language, then returns root catalogue items and the first content path. Branch selection prefers `main`, then `master`, then earliest `CreatedAt`; language selection prefers `WikiLanguageNames.DefaultLanguageCode`, then `IsDefault`, then earliest `CreatedAt`. An item has content only when it has no children and a non-empty `DocFileId`; its hash is the SHA-256 of the linked `DocFile.Content`, or empty when no hash is found.
- `WikiService` failure behaviour: missing repository, branch, or language throws `KeyNotFoundException`; an empty catalogue throws `InvalidOperationException`; a missing catalogue path, a path with children, a catalogue without `DocFileId`, or a missing `DocFile` throws `KeyNotFoundException`. `GetDocAsync` trims whitespace and `/` from `path` before lookup.
- `WikiPromptCacheKeyBuilder.Build` throws `ArgumentNullException` for null `ai` or `executionContext`, and joins `odw`, provider, model, business tag, repository (`RepositoryId` falling back to `Repository`), branch, language, and toolset hash with `:`. Each segment is trimmed, lowercased, reduced to letters, digits, `-`, `_`, `.` with other runs collapsed to one `-`, mapped to `none` when empty, and truncated to 32 characters plus `-` plus a 16-character lowercase SHA-256 prefix when longer than 48.
- `BuildToolsetHash` returns `EmptyToolsetHash` for null tools or an empty payload; otherwise it sorts by `Name` then `Description` using ordinal comparison, includes JSON schema raw text only for `AIFunctionDeclaration`, joins entries with `\n`, and returns the 16-character hash prefix.
- `WikiPageGenerationRecordService` constructor throws `ArgumentNullException` for null context. `Append` strips a leading `scout:` prefix (case-insensitive) from `runId`, creates a record with a new GUID string and `DateTime.UtcNow`, adds it to the context, and returns it without calling `SaveChangesAsync`.
- `LoadLeavesAsync` returns non-deleted catalogues for one `BranchLanguageId` ordered by `Order`, batch-loads `DocFiles.SourceFiles` for distinct non-empty `DocFileId` values, and supplies `null` source files when `DocFileId` is empty or absent from the loaded dictionary.
- `GetOrCreateStateAsync` returns the first non-deleted state, otherwise revives a soft-deleted state by clearing `IsDeleted` and `DeletedAt`, otherwise adds a new state; it does not save. `RecordDriftAsync` sets drift fields only when `DriftFlag` is not already set, always overwrites `DriftReason`, updates the timestamp, and saves.
- `ClearDriftAsync` and `PruneLedgerAsync` delete ledger rows but retain, per `(BranchLanguageId, CatalogPath)` compared case-insensitively, the latest `Written` row with non-null `AfterContentSha256`, and rows with `Status == Pending` and `Error == "scout-review-pending"`. `PruneLedgerAsync` clamps negative `retentionRuns` to 0 and returns the number of rows removed.

## Connections

- `WikiService.cs` depends on `IContext` sets `DocCatalogs`, `DocFiles`, `Repositories`, `RepositoryBranches`, and `BranchLanguages`, plus `RepositoryRouteDecoder`, `WikiContentHash`, `WikiLanguageNames`, and response models.
- `WikiPageGenerationRecordService.cs` depends on `IContext` sets `DocCatalogs`, `DocFiles`, `WikiPageGenerationRecords`, and `WikiRegenerationStates`, and on entities `WikiCatalogLeaf`, `WikiPageGenerationRecord`, `WikiRegenerationState`, `ImpactReason`, and `WikiPageGenerationRecordStatus`.
- `WikiPromptCacheKeyBuilder.cs` depends on `ResolvedAiModel`, `AiExecutionContext`, `AITool`/`AIFunctionDeclaration` from `Microsoft.Extensions.AI`, and SHA-256 from `System.Security.Cryptography`.

## Review notes

- Check the save boundary when changing callers: `Append` and `GetOrCreateStateAsync` mutate the context without saving, while `RecordDriftAsync`, `ClearDriftAsync`, and `PruneLedgerAsync` call `SaveChangesAsync`.
- Check the exact preservation predicates in `ClearDriftAsync` and `PruneLedgerAsync`, including case-insensitive page grouping and the exact pending-marker error string.
- Check that `PruneLedgerAsync` selects stale runs from non-deleted rows but loads removable rows without an `IsDeleted` filter.
- Check that `WikiService.GetDocAsync` looks up the catalogue by branch language and path without an `IsDeleted` condition on that catalogue row, while its child check does filter `IsDeleted`.
- Check cache-key changes against segment normalisation, the 48-character truncation rule, ordinal tool sorting, and the `RepositoryId`-to-`Repository` fallback.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Wiki/WikiPageGenerationRecordService.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiPromptCacheKeyBuilder.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiService.cs`
