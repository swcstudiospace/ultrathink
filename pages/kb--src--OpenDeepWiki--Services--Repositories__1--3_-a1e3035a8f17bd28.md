<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Repositories (1/3)","sourcesHash":"d1abd69d361af57a555b08ff09123c165852cc7a4ee8d2c4be890c6ae7dd2e3e","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Services/Repositories/BranchFullGenerationCleaner.cs","kb/src/OpenDeepWiki/Services/Repositories/BranchGenerationTaskService.cs","kb/src/OpenDeepWiki/Services/Repositories/BranchGenerationWorker.cs","kb/src/OpenDeepWiki/Services/Repositories/EfContextCapabilities.cs","kb/src/OpenDeepWiki/Services/Repositories/EfContextTransaction.cs","kb/src/OpenDeepWiki/Services/Repositories/GitPlatformService.cs","kb/src/OpenDeepWiki/Services/Repositories/IGitPlatformService.cs","kb/src/OpenDeepWiki/Services/Repositories/IIncrementalUpdateService.cs","kb/src/OpenDeepWiki/Services/Repositories/IProcessingLogService.cs","kb/src/OpenDeepWiki/Services/Repositories/IRepositoryAnalyzer.cs","kb/src/OpenDeepWiki/Services/Repositories/IRepositorySkillMarkdownBuilder.cs","kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateOptions.cs","kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateService.cs"]} -->
# kb/src/OpenDeepWiki/Services/Repositories (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module orchestrates full and incremental wiki regeneration for repository branches and queries external git platforms for repository metadata.

## Interface (exported names and what calls them)

- `kb/src/OpenDeepWiki/Services/Repositories/BranchFullGenerationCleaner.cs`: `IBranchFullGenerationCleaner.CleanAsync(IContext, RepositoryBranch)` and `BranchFullGenerationCleaner`; called by `BranchGenerationTaskService.RetryAsync`.
- `kb/src/OpenDeepWiki/Services/Repositories/BranchGenerationTaskService.cs`: `IBranchGenerationTaskService` with `EnqueueFullGenerationAsync`, `RetryAsync`, `CancelAsync`, returning `BranchGenerationTaskResult`; called by `IncrementalUpdateService` for drift escalation.
- `kb/src/OpenDeepWiki/Services/Repositories/BranchGenerationWorker.cs`: `BranchGenerationWorker : BackgroundService`; internally claims tasks and calls `IRepositoryBranchProcessor.ProcessBranchAsync`.
- `kb/src/OpenDeepWiki/Services/Repositories/IGitPlatformService.cs` and `kb/src/OpenDeepWiki/Services/Repositories/GitPlatformService.cs`: `IGitPlatformService.GetRepoStatsAsync`, `GetBranchesAsync`, `CheckRepoExistsAsync`, plus records `GitRepoStats`, `GitBranchInfo`, `GitBranchesResult`, `GitRepoInfo`.
- `kb/src/OpenDeepWiki/Services/Repositories/IIncrementalUpdateService.cs` and `kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateService.cs`: `ProcessIncrementalUpdateAsync`, `TriggerMergePingAsync`, `RecordDriftAsync`, `CheckForUpdatesAsync`, `TriggerManualUpdateAsync`, returning `IncrementalUpdateResult`/`UpdateCheckResult`.
- `kb/src/OpenDeepWiki/Services/Repositories/IProcessingLogService.cs`, `kb/src/OpenDeepWiki/Services/Repositories/IRepositoryAnalyzer.cs`, `kb/src/OpenDeepWiki/Services/Repositories/IRepositorySkillMarkdownBuilder.cs`: interfaces and DTOs only in this slice (`ProcessingLogResponse`, `RepositoryWorkspace`, skill-markdown/archive methods); their implementations are not shown.
- `kb/src/OpenDeepWiki/Services/Repositories/IncrementalUpdateOptions.cs`: `IncrementalUpdateOptions` with `SectionName = "IncrementalUpdate"`.
- `kb/src/OpenDeepWiki/Services/Repositories/EfContextCapabilities.cs`, `kb/src/OpenDeepWiki/Services/Repositories/EfContextTransaction.cs`: internal helpers `SupportsExecuteUpdate`, `BeginIfSupportedAsync`, `ClearPendingChanges`.

## Contracts (invariants and failure behaviour the code enforces)

- `CleanAsync` stages deletions of `DocCatalogs` and their distinct `DocFiles` for non-deleted branch languages, deletes `Pending`/`Processing` incremental tasks, resets branch generation fields, and calls `UpdateTimestamp()`; it does not call `SaveChangesAsync`.
- `EnqueueFullGenerationAsync` returns failure results with codes `REPOSITORY_NOT_FOUND`, `BRANCH_NOT_FOUND`, `REPOSITORY_GENERATION_ACTIVE`, `BRANCH_GENERATION_ACTIVE`, or `GENERATION_LOCK_CONFLICT`; on save failure it rolls back, or clears pending changes and releases the lock when no transaction exists, then rethrows.
- `RetryAsync` only accepts `Failed`/`Cancelled` tasks, increments `RetryCount`, cleans the branch, and re-acquires the branch lock; `CancelAsync` only cancels `Pending` tasks.
- `BranchGenerationWorker` polls every 15 seconds, takes up to 20 pending tasks ordered by priority then creation, claims a task as `Processing` only from `Pending`, and marks failures through `MarkTaskFailedAsync`; processing tasks without a matching lock are failed during recovery.
- `GitPlatformService.ParseGitUrl` accepts only `github.com`, `gitee.com`, and `gitlab.com`; platform methods catch exceptions and return `null` or empty branch results.
- `IncrementalUpdateService` validates merge-ping inputs, treats duplicate `(RepositoryId, BranchId, MergeCommitSha)` pings as idempotent, escalates recorded drift to full regeneration, withholds baseline advancement on follow-up/orphan/failure paths, and returns `Success = false` from `ProcessIncrementalUpdateAsync` on caught exceptions while `CheckForUpdatesAsync` rethrows.

## Connections (what it depends on)

- EF Core via `IContext` sets for repositories, branches, branch languages, catalogs, doc files, generation tasks, incremental tasks, locks, regeneration states, and generation records.
- `IRepositoryGenerationLockService`, `IWikiGenerationCoordinator`, `WikiGenerationHeartbeat`, and `IOptionsMonitor<​WikiGeneratorOptions>` for locking, leasing, and concurrency.
- `IRepositoryAnalyzer`, `IWikiGenerator`, `IRepositorySkillMarkdownBuilder`, `ISubscriberNotificationService`, optional `ICache`, and `WikiPageGenerationRecordService`/`WikiImpactMapper` in the incremental path.
- `IHttpClientFactory`, `IConfiguration` tokens for GitHub/Gitee/GitLab, and `ILogger` implementations.

## Review notes (what to check when it changes)

- Check that `FindActiveBranchTaskAsync` filters by `repositoryId` and status but not by its `branchId` parameter when changing enqueue/retry blocking behaviour.
- Check lock release/rollback ordering in `RetryAsync` when the branch is missing after lock acquisition, and in `CancelAsync`, where the lock is released before `SaveChangesAsync`.
- Check that `CleanAsync` deleting `DocFiles` by IDs collected from old catalogs does not affect other catalogs, and that callers persist staged deletions.
- Check the two claim paths in the worker (`ExecuteUpdate` versus fallback) and the InMemory-provider branches in `EfContextCapabilities`/`EfContextTransaction` for divergent behaviour.
- Check git parsing (`.git` replacement, first two path segments), the 100-branch page size, token transport differences per platform, and that `CheckRepoExistsAsync` always checks GitHub.
- Check incremental baseline advancement, pending-skipped requeueing, drift thresholds, and ping-versus-diff precedence when changing changed-path handling.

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
