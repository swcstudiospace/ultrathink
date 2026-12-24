<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Agents/Tools","sourcesHash":"f6661601e5e998db42e496a34538582f5840f2e8483156ada565f32ddd2db9a7","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Agents/Tools/CatalogTool.cs","kb/src/OpenDeepWiki/Agents/Tools/ChatDocReaderTool.cs","kb/src/OpenDeepWiki/Agents/Tools/ChatMultiRepoDocTool.cs","kb/src/OpenDeepWiki/Agents/Tools/DocReadTool.cs","kb/src/OpenDeepWiki/Agents/Tools/DocTool.cs","kb/src/OpenDeepWiki/Agents/Tools/DocumentSourceToolBudget.cs","kb/src/OpenDeepWiki/Agents/Tools/GitIgnoreRule.cs","kb/src/OpenDeepWiki/Agents/Tools/GitTool.cs","kb/src/OpenDeepWiki/Agents/Tools/GrepResult.cs","kb/src/OpenDeepWiki/Agents/Tools/MindMapTool.cs","kb/src/OpenDeepWiki/Agents/Tools/RepositoryFileFilter.cs"]} -->
# kb/src/OpenDeepWiki/Agents/Tools

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides AI-callable tools for generating and reading wiki catalogs, documents, mind maps, and repository source files.

## Interface

- `kb/src/OpenDeepWiki/Agents/Tools/CatalogTool.cs`: `CatalogTool(CatalogStorage)` exposes `ReadAsync`, `WriteAsync(string)`, and `EditAsync(string, string)`; `GetTools()` registers them as `ReadCatalog`, `WriteCatalog`, and `EditCatalog`.
- `kb/src/OpenDeepWiki/Agents/Tools/DocTool.cs`: `DocTool(IContext, string, string?, GitTool?, int?, IEnumerable<​string>?)` exposes `WriteAsync`, `AppendAsync`, `EditAsync`, `ReadAsync`, and `ExistsAsync`; `GetTools()` registers them as `WriteDoc`, `AppendDoc`, `EditDoc`, `ReadDoc`, and `DocExists`.
- `kb/src/OpenDeepWiki/Agents/Tools/DocReadTool.cs`: `DocReadTool(IContext?, string, string, string, string)` exposes `Owner`, `Repo`, `Branch`, `Language`, `ReadDocumentAsync(string)`, `ListDocumentsAsync()`, and `ValidateAccess(string, string, string)`; `GetTools()` registers `ReadDocument` and `ListDocuments`.
- `kb/src/OpenDeepWiki/Agents/Tools/ChatDocReaderTool.cs`: fixed-context `ReadAsync(string, int, int)` registered by `GetTool()` as `ReadDoc`, with the document catalog embedded in its description; `CreateAsync` loads that catalog from the database.
- `kb/src/OpenDeepWiki/Agents/Tools/ChatMultiRepoDocTool.cs`: `ListRepositoriesAsync`, `ListDocumentsAsync(string, string)`, and `ReadDocAsync(string, string, string, int, int)` registered by `GetTools()` as `ListRepositories`, `ListDocuments`, and `ReadDoc`; `CreateAsync` preloads a repository summary.
- `kb/src/OpenDeepWiki/Agents/Tools/GitTool.cs`: `ReadAsync`, `ListFilesAsync`, and `GrepAsync` registered as `ReadFile`, `ListFiles`, and `Grep`; also exposes `GetReadFiles()`, `ClearReadFiles()`, `RestrictReadsTo(IEnumerable<​string>)`, `IsReadAllowed(string?)`, and `WrapUntrustedSourceContent(string, string)`.
- `kb/src/OpenDeepWiki/Agents/Tools/DocumentSourceToolBudget.cs`: wraps a `GitTool` with bounded `ReadAsync`, `ListFilesAsync`, and `GrepAsync`, registered under the same tool names as `GitTool`.
- `kb/src/OpenDeepWiki/Agents/Tools/MindMapTool.cs`: `WriteMindMapAsync(string)` returned by `GetTools()` without an explicit name in the shown factory call.
- `kb/src/OpenDeepWiki/Agents/Tools/GrepResult.cs` defines `FilePath`, `LineNumber`, `LineContent`, and `Context`; `kb/src/OpenDeepWiki/Agents/Tools/GitIgnoreRule.cs` defines `Pattern`, `IsNegation`, `DirectoryOnly`, and `OriginalPattern`; `kb/src/OpenDeepWiki/Agents/Tools/RepositoryFileFilter.cs` exposes `IsIgnored`, `IsLowValueFile`, `GetRelativePath`, `IsBinaryFile`, and `ParseGitIgnore`.

## Contracts

- Constructors reject null required dependencies or identifiers with `ArgumentNullException`; `GitTool` also throws `ArgumentException` for an empty working directory and `DirectoryNotFoundException` for a missing directory. Most tool methods otherwise catch exceptions and return `ERROR:`-prefixed strings or JSON objects with `error: true`.
- `CatalogTool.WriteAsync` and `EditAsync` reject empty input, deserialize JSON before storage, and recursively require non-empty `Title` and `Path` and `Order >= 0` for every catalog item.
- `DocTool` writes, appends, and edits only leaf catalog items; when constructed with a catalog path, a different requested path is rejected for writes and yields `null`/`false` from `ReadAsync`/`ExistsAsync`. When `allowedReadFiles` is supplied, writes require recorded `GitTool` reads whose paths correspond to exactly one allowed entry. `AppendAsync` stops incrementing after `maxAppendOperations` is reached and returns a success message stating the budget was reached.
- `ChatDocReaderTool.ReadAsync` and `ChatMultiRepoDocTool.ReadDocAsync` require `startLine >= 1`, `endLine >= startLine`, and `endLine - startLine <​= 200`, and clamp `endLine` to the document length. `ChatMultiRepoDocTool` returns private repositories only when the supplied user ID maps through user departments to repository assignments; public repositories are always accessible in its checks.
- `GitTool.ReadAsync` rejects paths resolving outside the working directory and, when restricted, paths not resolved to the allowed set; canonical symlink targets are compared against the working directory and allowed set. Scoped reads, grep results, and list entries are transformed by `WrapUntrustedSourceContent` or `SanitizeScopedListEntry` in the shown code.
- `DocumentSourceToolBudget` clamps reads to 240 lines, lists to 20 results, grep results to 12, and grep context to at most 1 line; each delegated call first consumes one unit of the optional source-call budget.

## Connections

- `CatalogTool` depends on `CatalogStorage` and `OpenDeepWiki.Entities` catalog types.
- `DocTool`, `DocReadTool`, `ChatDocReaderTool`, `ChatMultiRepoDocTool`, and `MindMapTool` depend on `IContext` or `IContextFactory` from `OpenDeepWiki.EFCore` and query repositories, branches, branch languages, catalogs, and document files.
- `DocTool` depends on `GitTool.GetReadFiles()`, `MermaidMarkdownNormalizer.Normalize`, and `WikiGenerator.SanitizeUntrustedPath`; `GitTool` depends on `RepositoryFileFilter` for binary-file checks and `.gitignore` parsing.
- All tool classes depend on `Microsoft.Extensions.AI` `AIFunctionFactory` to produce `AITool` instances.

## Review notes

- Check that any new restricted-read path still goes through `ResolveAllowedPath`, canonical-path checks, and scoped-output transformation in `GitTool`, and through `DisallowedReadError` before `DocTool` persists content.
- Check both `.gitignore` implementations when changing ignore behaviour: `RepositoryFileFilter.ParseGitIgnore` scans nested `.gitignore` files, while the private parser in `GitTool` reads only the root file and is not the constructor's source of rules.
- Verify line-range, append-budget, and catalog-path edge cases against the exact comparisons in code, especially empty paths, mismatched scoped paths, non-leaf catalog items, and `startLine` beyond the document length.
- When adding a tool method, confirm it is registered in the corresponding `GetTools()`/`GetTool()` with the intended name and that failures return the same string or JSON error shape as sibling methods.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Agents/Tools/CatalogTool.cs`
- `kb/src/OpenDeepWiki/Agents/Tools/ChatDocReaderTool.cs`
- `kb/src/OpenDeepWiki/Agents/Tools/ChatMultiRepoDocTool.cs`
- `kb/src/OpenDeepWiki/Agents/Tools/DocReadTool.cs`
- `kb/src/OpenDeepWiki/Agents/Tools/DocTool.cs`
- `kb/src/OpenDeepWiki/Agents/Tools/DocumentSourceToolBudget.cs`
- `kb/src/OpenDeepWiki/Agents/Tools/GitIgnoreRule.cs`
- `kb/src/OpenDeepWiki/Agents/Tools/GitTool.cs`
- `kb/src/OpenDeepWiki/Agents/Tools/GrepResult.cs`
- `kb/src/OpenDeepWiki/Agents/Tools/MindMapTool.cs`
- `kb/src/OpenDeepWiki/Agents/Tools/RepositoryFileFilter.cs`
