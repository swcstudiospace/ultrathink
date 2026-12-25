<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Repositories (1/3)","sourcesHash":"c0e054f0227917c228d3879a332f77ea805e9b832c1da0a5bd7acf360e3ca596","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Services/Repositories/BranchFullGenerationCleaner.cs","kb/src/OpenDeepWiki/Services/Repositories/BranchGenerationTaskService.cs","kb/src/OpenDeepWiki/Services/Repositories/BranchGenerationWorker.cs","kb/src/OpenDeepWiki/Services/Repositories/EfContextCapabilities.cs","kb/src/OpenDeepWiki/Services/Repositories/EfContextTransaction.cs","kb/src/OpenDeepWiki/Services/Repositories/GitPlatformService.cs","kb/src/OpenDeepWiki/Services/Repositories/IGitPlatformService.cs","kb/src/OpenDeepWiki/Services/Repositories/IIncrementalUpdateService.cs","kb/src/OpenDeepWiki/Services/Repositories/IProcessingLogService.cs","kb/src/OpenDeepWiki/Services/Repositories/IRepositoryAnalyzer.cs","kb/src/OpenDeepWiki/Services/Repositories/IRepositorySkillMarkdownBuilder.cs","kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateOptions.cs","kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateService.cs"]} -->
# kb/src/OpenDeepWiki/Services/Repositories (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase enqueues, executes, and recovers full branch generation and incremental wiki updates, and queries external Git hosting platforms.

## Interface

`kb/src/OpenDeepWiki/Services/Repositories/BranchGenerationTaskService.cs` exports `IBranchGenerationTaskService` (`EnqueueFullGenerationAsync`, `RetryAsync`, `CancelAsync`), `BranchGenerationTaskResult`, and `BranchFullGenerationCleaner` is exposed via `IBranchFullGenerationCleaner.CleanAsync` in `kb/src/OpenDeepWiki/Services/Repositories/BranchFullGenerationCleaner.cs`; `BranchGenerationWorker` in `kb/src/OpenDeepWiki/Services/Repositories/BranchGenerationWorker.cs` is a `BackgroundService` with no public method besides its constructor. `kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateService.cs` implements `IIncrementalUpdateService` from `kb/src/OpenDeepWiki/Services/Repositories/IIncrementalUpdateService.cs` (`ProcessIncrementalUpdateAsync`, `TriggerMergePingAsync`, `RecordDriftAsync`, `CheckForUpdatesAsync`, `TriggerManualUpdateAsync`). Interface-only definitions shown are `IGitPlatformService` in `kb/src/OpenDeepWiki/Services/Repositories/IGitPlatformService.cs` (implemented by `GitPlatformService` in `kb/src/OpenDeepWiki/Services/Repositories/GitPlatformService.cs`), `IProcessingLogService` in `kb/src/OpenDeepWiki/Services/Repositories/IProcessingLogService.cs`, `IRepositoryAnalyzer` in `kb/src/OpenDeepWiki/Services/Repositories/IRepositoryAnalyzer.cs`, and `IRepositorySkillMarkdownBuilder` in `kb/src/OpenDeepWiki/Services/Repositories/IRepositorySkillMarkdownBuilder.cs`; `IncrementalUpdateOptions` in `kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateOptions.cs` holds polling, retry, page-cap, and drift thresholds.

## Contracts

`BranchGenerationTaskService` returns `Success=false` with error codes instead of throwing for missing repository/branch/task, active generation, repository `Pending`/`Processing`, lock conflict, and invalid retry/cancel status; retry is only `Failed`/`Cancelled`, cancel is only `Pending`, and save failures rethrow after transaction rollback or, without a transaction, change-tracker clearing plus lock release. `FindActiveBranchTaskAsync` filters by repository and `Pending`/`Processing` status ordered by priority then creation time, without using its `branchId` argument. `BranchFullGenerationCleaner.CleanAsync` removes catalogs and referenced doc files for non-deleted branch languages, removes `Pending`/`Processing` incremental tasks for the branch, and resets branch commit/generation fields, but performs no `SaveChangesAsync` itself. `BranchGenerationWorker` polls every 15 seconds, takes at most 20 pending tasks, claims via `ExecuteUpdate` when `EfContextCapabilities.SupportsExecuteUpdate` allows it (otherwise a tracked fallback), marks processing-without-lock tasks failed, and on exception or shutdown-cancellation marks tasks `Failed` and increments `RetryCount`. `EfContextTransaction.BeginIfSupportedAsync` in `kb/src/OpenDeepWiki/Services/Repositories/EfContextTransaction.cs` and `kb/src/OpenDeepWiki/Services/Repositories/EfContextCapabilities.cs` both disable transactions/`ExecuteUpdate` for the EF Core InMemory provider. `IncrementalUpdateService` does not advance `LastCommitId` on failure, withheld follow-up, or unhandled orphans; merge pings are validated (SHA, 1000 paths, 1024 path length, 200 source length) and deduplicated by normalized SHA per repository/branch, with richer payloads merged and finished tasks requeued only when enriched. `GitPlatformService` returns `null` or empty unsupported results for unparseable or non-GitHub/Gitee/GitLab URLs and for HTTP failures, and `CheckRepoExistsAsync` only queries GitHub.

## Connections

These files depend on `IContext` and EF Core entities for repositories, branches, languages, catalogs, tasks, locks, and regeneration state. The worker and task service depend on `IRepositoryGenerationLockService`, `IWikiGenerationCoordinator`, `IRepositoryBranchProcessor`, `WikiGenerationHeartbeat`, and optionally `IProcessingLogService`. `IncrementalUpdateService` depends on `IRepositoryAnalyzer`, `IWikiGenerator`, `IRepositorySkillMarkdownBuilder`, subscriber notifications, optional cache, `WikiImpactMapper`, and `WikiPageGenerationRecordService`. `GitPlatformService` depends on `IHttpClientFactory`, configuration tokens for GitHub/Gitee/GitLab, and the platform HTTP APIs.

## Review notes

Check that lock acquisition, transaction commit/rollback, and lease release stay paired across enqueue, retry, cancel, dispatch, and failure paths, especially `RetryAsync` returning after lock acquisition when the branch is missing. Verify the repository-wide active-task lookup in `FindActiveBranchTaskAsync` is intended despite the branch parameter. Check `CleanAsync` callers always save changes and that its unfiltered catalog deletion is intended. For the worker, check `_inFlight` pruning, duplicate-claim handling, and shutdown waiting. For incremental updates, check baseline advancement, pending-skipped requeueing, drift escalation thresholds, and the string-marker list in `IsAttackerControllableScopedFailure`.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Repositories/BranchFullGenerationCleaner.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/BranchGenerationTaskService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/BranchGenerationWorker.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/EfContextCapabilities.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/EfContextTransaction.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/GitPlatformService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/IGitPlatformService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/IIncrementalUpdateService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/IProcessingLogService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/IRepositoryAnalyzer.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/IRepositorySkillMarkdownBuilder.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateOptions.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateService.cs`
