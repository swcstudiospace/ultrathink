<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Wiki (1/4)","sourcesHash":"748eb9666b1f897c5ef5aaabd74d07da0539b94c2c58754ea99c99b1e7694b9d","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/src/OpenDeepWiki/Services/Wiki/CatalogStorage.cs","kb/src/OpenDeepWiki/Services/Wiki/IWikiGenerator.cs","kb/src/OpenDeepWiki/Services/Wiki/MermaidFlowchartIdNormalizer.cs","kb/src/OpenDeepWiki/Services/Wiki/MermaidMarkdownNormalizer.cs","kb/src/OpenDeepWiki/Services/Wiki/WikiContentHash.cs"]} -->
# kb/src/OpenDeepWiki/Services/Wiki (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `kb/src/OpenDeepWiki/Services/Wiki` provides wiki catalog persistence, the wiki-generation contract, Mermaid repair in generated Markdown, and a shared content hash.

## Interface

`kb/src/OpenDeepWiki/Services/Wiki/CatalogStorage.cs` exports `CatalogStorage(IContext, string branchLanguageId)` with `GetCatalogJsonAsync`, `SetCatalogAsync(string catalogJson)`, `UpdateNodeAsync(string path, string nodeJson)`, and `GetNodeAsync(string path)`. All are scoped to the constructor-supplied branch language. No caller is shown in the given source.

`kb/src/OpenDeepWiki/Services/Wiki/IWikiGenerator.cs` exports interface `IWikiGenerator` with `GenerateMindMapAsync`, `GenerateCatalogAsync`, `GenerateDocumentsAsync`, `RegenerateDocumentAsync(string documentPath)`, `IncrementalUpdatePagesAsync(IReadOnlyList<​ChangedPath>, IReadOnlyList<​PageImpact>, string runId)` returning `IncrementalPageUpdateResult`, and `TranslateWikiAsync(string targetLanguageCode)` returning `BranchLanguage`. `IncrementalPageUpdateResult` is a sealed record with init-only `PagesConsidered`, `PagesWritten`, `PagesSkipped`, `NeedsFollowUp`, `ScoutRan`, `HasUnhandledOrphans`, and `ModelId`.

`kb/src/OpenDeepWiki/Services/Wiki/MermaidMarkdownNormalizer.cs` exports static `MermaidMarkdownNormalizer.Normalize(string)`. It calls internal `MermaidFlowchartIdNormalizer.Normalize(string)` in `kb/src/OpenDeepWiki/Services/Wiki/MermaidFlowchartIdNormalizer.cs` for flowchart code.

`kb/src/OpenDeepWiki/Services/Wiki/WikiContentHash.cs` exports static `WikiContentHash.Sha256Hex(string)`.

## Contracts

`CatalogStorage` throws `ArgumentNullException` for null constructor arguments. `SetCatalogAsync` and `UpdateNodeAsync` throw `ArgumentException` for empty or whitespace input, and for JSON that deserializes to null. JSON uses indented output and camel-case property naming. Reads filter `BranchLanguageId == _branchLanguageId && !IsDeleted` and order by `Order`. `GetNodeAsync` returns `null` when no matching non-deleted row exists. `UpdateNodeAsync` throws `InvalidOperationException` when the path is not found.

`SetCatalogAsync` counts all nested items recursively; when at least 10 non-deleted rows exist and the new count is below half the existing count, it throws `InvalidOperationException` before any deletion. Otherwise it marks existing rows deleted via `MarkAsDeleted()`, recreates items, then saves once. `CreateCatalogItemsAsync` reuses a row with the same `BranchLanguageId` and `Path`, including a soft-deleted row, resetting `IsDeleted`, `ParentId`, `Title`, and `Order`; otherwise it creates a `DocCatalog` with a new GUID string. When an item has children, `DocFileId` is set to null and children are created recursively under the parent ID. `UpdateNodeAsync` updates `Title` and `Order`, clears `DocFileId` when children are present, calls `UpdateTimestamp()`, and when children are supplied soft-deletes the existing children and recreates them.

`MermaidMarkdownNormalizer.Normalize` returns empty input unchanged and rewrites only ```mermaid fences matched by its compiled regex. Dispatch is by first non-empty, non-`%%` line: `flowchart`/`graph`, `erDiagram`, or `classDiagram`; other Mermaid code is returned unchanged. Flowchart normalization quotes unquoted square, diamond, and edge labels, escaping `\` and `"`; already quoted labels are left as-is. `MermaidFlowchartIdNormalizer` returns the input when no subgraph is declared, and renames a subgraph ID colliding with a node ID or a duplicate subgraph ID to `sg_<​id>`, then `sg_<​id>_2`, `_3`, etc., adding an explicit `["<​original>"]` label when none existed. Class-diagram normalization converts an `end` line inside a class block to `}`. ER normalization tracks entity-block state line by line and replaces `.` with `_` in dotted identifiers outside quotes.

`WikiContentHash.Sha256Hex` treats null as `string.Empty`, UTF-8 encodes, and returns lowercase hex SHA-256.

## Connections

`CatalogStorage.cs` depends on `OpenDeepWiki.EFCore.IContext`, `OpenDeepWiki.Entities.DocCatalog`, `Microsoft.EntityFrameworkCore`, and `System.Text.Json`; it uses `DocCatalogs`, `SaveChangesAsync`, `MarkAsDeleted()`, and `UpdateTimestamp()`.

`IWikiGenerator.cs` depends on `OpenDeepWiki.Entities.BranchLanguage` and `OpenDeepWiki.Services.Repositories` types `RepositoryWorkspace`, `ChangedPath`, and `PageImpact`.

`MermaidMarkdownNormalizer.cs` depends on `System.Text`, `System.Text.RegularExpressions` generated regexes, and `MermaidFlowchartIdNormalizer`. `MermaidFlowchartIdNormalizer.cs` has no external dependency beyond the base library. `WikiContentHash.cs` depends on `System.Security.Cryptography` and `System.Text`.

## Review notes

Check branch-language scoping on every `DocCatalogs` query, including the path-reuse lookup in `CreateCatalogItemsAsync`, which does not filter `IsDeleted`. Check the `SetCatalogAsync` shrink threshold, the recursive count, ordering by `Order`, soft-delete versus physical delete, and timestamp updates. Check that tree building in `BuildCatalogTree` and `BuildCatalogItemWithChildren` cannot loop on cyclic `ParentId` data.

For the Mermaid normalizers, check quote, backtick, escape, and `%%` comment handling in balanced-region skipping, `\r` preservation per line, detection from only the first content line, the regex label patterns, and ER token handling inside and outside entity blocks. For `IWikiGenerator.cs`, check that any implementation honours `PagesSkipped`/`NeedsFollowUp`/`HasUnhandledOrphans` semantics as recorded in `IncrementalPageUpdateResult`. For `WikiContentHash.cs`, check that callers needing a different input encoding or null behaviour are not silently relying on the null-to-empty coercion.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Wiki/CatalogStorage.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/IWikiGenerator.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/MermaidFlowchartIdNormalizer.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/MermaidMarkdownNormalizer.cs`
- `kb/src/OpenDeepWiki/Services/Wiki/WikiContentHash.cs`
