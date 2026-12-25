<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Repositories (2/3)","sourcesHash":"2115e646583aca67b1d7e167d9b1d85b65a9ae22ebc926b2ee040664427c60a9","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateWorker.cs","kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogApiService.cs","kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogService.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryAnalyzer.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryBranchProcessor.cs"]} -->
# kb/src/OpenDeepWiki/Services/Repositories (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part polls and executes incremental wiki updates, prepares repository workspaces, processes branches into wiki content, and stores and serves normalized processing logs.

## Interface

- `kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateWorker.cs` exports `IncrementalUpdateWorker : BackgroundService`; its constructor takes `IServiceScopeFactory`, `ILogger<​IncrementalUpdateWorker>`, and `IOptions<​IncrementalUpdateOptions>`. No caller is shown in the supplied source.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryAnalyzer.cs` exports `RepositoryAnalyzerOptions` and `RepositoryAnalyzer : IRepositoryAnalyzer` with `GetRemoteBranchHeadCommitAsync`, `PrepareWorkspaceAsync`, `CleanupWorkspaceAsync`, `GetChangedFilesAsync`, `GetChangedPathsAsync`, and `DetectPrimaryLanguageAsync`. Within the supplied source, `IncrementalUpdateWorker` calls the remote-head method and `RepositoryBranchProcessor` calls the workspace, changed-path, language, and cleanup methods.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryBranchProcessor.cs` exports `IRepositoryBranchProcessor.ProcessBranchAsync` and `RepositoryBranchProcessor`, which takes `IRepositoryAnalyzer`, `IWikiGenerator`, optional `IRepositorySkillMarkdownBuilder`, `IRepositoryScanPlanResolver`, `IProcessingLogService`, logger, and options. No caller is shown.
- `kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogService.cs` exports `ProcessingLogService : IProcessingLogService` with `LogAsync` overloads, `GetLogsAsync` overloads, and `ClearLogsAsync`; `RepositoryBranchProcessor` calls one `LogAsync` overload when its optional log service is present.
- `kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogApiService.cs` is annotated `[MiniApi(Route = "/api/v1/repos")]` and exposes `GET /{owner}/{repo}/processing-logs` returning `ProcessingLogApiResponse` items as `ProcessingLogApiItem`; it calls `IProcessingLogService.GetLogsAsync`.

## Contracts

- `IncrementalUpdateWorker` waits 10 seconds, then loops until cancellation; non-cancellation polling exceptions are logged and the loop continues after `PollingIntervalSeconds`. Pending tasks are non-deleted, ordered by descending `Priority` then `CreatedAt`, and capped at 20 per poll.
- A task is processed only after `TryBeginAsync` returns `Acquired` with a lease; `ClusterFull` stops the batch, other non-acquired results skip that task. Claiming changes only a non-deleted `Pending` row to `Processing`, using `ExecuteUpdateAsync` when supported and otherwise load-and-save; a claim that does not update exactly one row releases the lease and skips work. Cancellation during processing resets the task to `Pending` and rethrows; other exceptions mark it `Failed`, and `Failed` increments `RetryCount`. Heartbeat and lease are disposed or released in `finally`, with release using `CancellationToken.None`.
- When marking `Completed`, `UpdateTaskStatusAsync` re-reads the persisted row: if it is already `Pending`, or its deserialized changed-path set differs from the claimed task's set or either side fails to deserialize, it preserves or persists `Pending` instead of writing `Completed`, clearing the change tracker when the context is a `DbContext`.
- Scheduled scans run only when options are enabled, select non-deleted `Completed` repositories whose interval has elapsed, clamp intervals and batch size, skip branches with pending or processing incremental or branch-generation tasks, skip unchanged remote heads, and create `Priority = 0`, non-manual tasks. For `LocalDirectory` sources, a 40-hex remote commit replaces a 64-hex snapshot baseline without creating a task; an empty remote head creates a task only for non-`Git` sources.
- `RepositoryAnalyzer.PrepareWorkspaceAsync` dispatches by source type: `Git` clones or pulls, `Archive` extracts a zip, an exact local Git workdir is cloned, fetched, or pulled, and other local directories are copied or linked. `GetChangedFilesAsync` excludes deletions; `GetChangedPathsAsync` includes deletions, maps type-changed to `Modified`, copied to `Added`, keeps rename old paths when present, returns all tracked files as `Added` when the from-commit is missing or absent, and throws when the to-commit is missing. Unsupported incremental sources return empty change results.
- `ProcessingLogService.LogAsync` writes nothing when `isAiOutput` is true, `toolName` is non-empty, or normalization returns null; non-`Content` steps become `Step progress ({step})`, and `Content` keeps only matched document-progress forms. `GetLogsAsync` filters by repository and optional branch, task, and `since`, takes the newest `limit`, reverses to ascending order, and derives step and progress from those returned logs. The API clamps `limit` to 100 when non-positive and 500 above that, returns 404 when no repository matches exactly or case-insensitively, and `RepositoryBranchProcessor` returns the workspace commit without language processing when a branch has no languages, advancing `branch.LastCommitId` only when no follow-up is needed.

## Connections

- Persistence uses `IContext` sets for repositories, branches, languages, incremental tasks, branch-generation tasks, generation records and states, catalogs, files, and processing logs, with Entity Framework Core queries and `SaveChangesAsync`.
- Wiki work depends on `IWikiGenerationCoordinator`, `IWikiGenerator`, `IIncrementalUpdateService`, `WikiImpactMapper`, `WikiPageGenerationRecordService`, `WikiCatalogLeaf`, `WikiContentHash`, and `WikiGenerationHeartbeat`; git work depends on LibGit2Sharp, the `git` process, `RepositorySource`, and `RepositoryWorkspacePath`.
- Platform and file behaviour uses `IGitPlatformService`, `RepositoryRouteDecoder`, `System.IO.Compression`, SHA-256 snapshot hashing, and filesystem copy, link, and delete operations.

## Review notes

- Check lease acquisition, claim atomicity, `ClusterFull` batch stop, heartbeat disposal, and that every exit path releases the lease without overwriting a requeued `Pending` row or an enriched changed-path payload.
- Check baseline handling: `LastCommitId` must not advance when follow-up, unhandled orphans, or scout-pending work remains, and scheduled-task deduplication by repository, branch, status, and `MergeCommitSha` must stay aligned between the worker and branch processor.
- Check path handling in `RepositoryAnalyzer`: sanitization throwing on empty components, delete guards refusing the source path and paths outside `RepositoriesDirectory`, symlink and broken-link skipping, git-CLI `safe.directory` construction, and the clone and pull `CertificateCheck` callbacks that return `true`.
- Check log loss by design of the code paths: AI-output and tool-named messages are dropped, most messages normalize to null or generic step text, and progress parsing depends on exact English and Chinese message patterns in the returned window.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateWorker.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogApiService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryAnalyzer.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryBranchProcessor.cs`
