<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Repositories (2/3)","sourcesHash":"11ae2c9944f493759609eb9c404f83f28590d59e9dcad31acb54be4fbfe072b2","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateWorker.cs","kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogApiService.cs","kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogService.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryAnalyzer.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryBranchProcessor.cs"]} -->
# kb/src/OpenDeepWiki/Services/Repositories (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase polls and executes incremental wiki updates, prepares repository workspaces, generates branch content, and records and serves processing progress.

## Interface

- `kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateWorker.cs` exports `IncrementalUpdateWorker : BackgroundService`; its constructor takes `IServiceScopeFactory`, `ILogger<​IncrementalUpdateWorker>`, and `IOptions<​IncrementalUpdateOptions>`, and its polling loop is `ExecuteAsync(CancellationToken)`. Internally it calls `IWikiGenerationCoordinator`, `IIncrementalUpdateService.ProcessIncrementalUpdateAsync`, `IGitPlatformService.CheckRepoExistsAsync`, and `IRepositoryAnalyzer.GetRemoteBranchHeadCommitAsync`.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryAnalyzer.cs` exports `RepositoryAnalyzerOptions` and `RepositoryAnalyzer : IRepositoryAnalyzer` with `GetRemoteBranchHeadCommitAsync`, `PrepareWorkspaceAsync`, `CleanupWorkspaceAsync`, `GetChangedFilesAsync`, `GetChangedPathsAsync`, and `DetectPrimaryLanguageAsync`. It is called by `IncrementalUpdateWorker` and `RepositoryBranchProcessor` in the given source.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryBranchProcessor.cs` exports `IRepositoryBranchProcessor.ProcessBranchAsync(IContext, Repository, RepositoryBranch, string?, bool, CancellationToken)` and `RepositoryBranchProcessor`, which calls `IRepositoryAnalyzer`, `IWikiGenerator`, optional `IRepositorySkillMarkdownBuilder`, `IRepositoryScanPlanResolver`, and `IProcessingLogService`.
- `kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogService.cs` exports `ProcessingLogService : IProcessingLogService` with `LogAsync` overloads, `GetLogsAsync` overloads, and `ClearLogsAsync`, using `IServiceScopeFactory` to resolve `IContext` per call.
- `kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogApiService.cs` exports `ProcessingLogApiService` as a MiniApi at `/api/v1/repos` with `GET /{owner}/{repo}/processing-logs`, plus `ProcessingLogApiResponse` and `ProcessingLogApiItem`; it calls `IProcessingLogService.GetLogsAsync`.

## Contracts

- `IncrementalUpdateWorker` delays 10 seconds, then loops until cancellation; each cycle fetches at most 20 non-deleted `Pending` tasks ordered by descending `Priority` then ascending `CreatedAt`. A task is processed only after `TryBeginAsync` acquires a lease, except `ClusterFull` stops the batch and other non-acquired statuses skip the task; claiming changes `Pending` to `Processing` with `StartedAt` set and `CompletedAt`/`ErrorMessage` cleared, using `ExecuteUpdateAsync` when `EfContextCapabilities.SupportsExecuteUpdate(context)` is true and otherwise a tracked save.
- On success the worker sets `TargetCommitId` and marks `Completed`; on a false result or exception it marks `Failed`, and `UpdateTaskStatusAsync` increments `RetryCount` for `Failed`. On cancellation during a task it resets that task to `Pending` and rethrows. Before marking `Completed`, it re-reads the persisted row and preserves `Pending` if the row is already `Pending` or its `ChangedPathsJson` differs from the claimed payload, clearing the change tracker in that branch.
- Scheduled scans run only when `IncrementalUpdateOptions.Enabled` is true, select non-deleted `Completed` repositories whose interval has elapsed, capped by `MaxRepositoriesPerPoll`, skip branches with an existing `Pending`/`Processing` incremental task or branch-generation task, skip unchanged remote HEAD, and create `Pending` tasks with `Priority = 0` and `IsManualTrigger = false`.
- `RepositoryAnalyzer.PrepareWorkspaceAsync` dispatches by `RepositorySource.Parse(repository.GitUrl)`: Git clone/pull, archive extraction, local-Git preparation, or local-directory copy/link fallback. `GetChangedFilesAsync` excludes `Deleted`; `GetChangedPathsAsync` includes deletions and rename old paths, reports copies as `Added`, `TypeChanged` as `Modified`, and with no previous commit returns all tracked files as `Added`. Empty path components throw `ArgumentException` in `SanitizePathComponent`.
- `RepositoryBranchProcessor` returns the workspace commit without generation when a branch has no languages; drift or `forceFullGeneration` disables incremental mode. It advances `branch.LastCommitId` only when no language needs follow-up, and enqueues or requeues a follow-up task keyed by `MergeCommitSha`.
- `ProcessingLogService.LogAsync` returns without writing when `isAiOutput` is true or `toolName` is non-empty, and drops messages that `NormalizeProgressMessage` maps to null. `ProcessingLogApiService` clamps `limit` to 100–500 and returns `NotFound` when the repository is absent.

## Connections

- Persistence goes through `IContext` and EF Core sets including `IncrementalUpdateTasks`, `Repositories`, `RepositoryBranches`, `BranchGenerationTasks`, `RepositoryProcessingLogs`, `BranchLanguages`, `WikiRegenerationStates`, `WikiPageGenerationRecords`, `DocCatalogs`, and `DocFiles`.
- `RepositoryAnalyzer` depends on LibGit2Sharp, the `git` CLI process, `System.IO.Compression`, and SHA-256 snapshot hashing; `RepositoryBranchProcessor` depends on `WikiImpactMapper`, `WikiPageGenerationRecordService`, `WikiCatalogLeaf`, and `WikiContentHash`.
- `IncrementalUpdateWorker` depends on `WikiGenerationHeartbeat`, `WikiPageGenerationRecordService.PruneLedgerAsync`, `RepositorySource`, and `EfContextCapabilities`.

## Review notes

- Check lease and heartbeat release paths in `IncrementalUpdateWorker`: both use `CancellationToken.None` in `finally`, and the completion guard calls `db.ChangeTracker.Clear()` when the context is a `DbContext`.
- Check the two claiming paths in `TryClaimIncrementalTaskAsync` for equivalent status, timestamp, and error-field updates.
- In `RepositoryAnalyzer`, check `CertificateCheck = (_, _, _) => true` in clone and fetch options, credential construction from `AuthAccount`/`AuthPassword`, git-CLI `safe.directory` argument building, and the guards in `DeleteWorkspaceDirectoryWithinRepositoryRoot` before any recursive delete.
- Check `ComputeDirectorySnapshotId`, which hashes relative paths with file length and `LastWriteTimeUtc.Ticks` only.
- In `ProcessingLogService`, check that progress parsing depends on exact message patterns in `ParseDocumentProgress` and `NormalizeProgressMessage`, and that `LogAsync` silently discards AI-output and tool-named entries.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateWorker.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogApiService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/ProcessingLogService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryAnalyzer.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryBranchProcessor.cs`
