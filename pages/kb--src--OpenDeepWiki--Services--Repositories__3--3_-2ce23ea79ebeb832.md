<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Repositories (3/3)","sourcesHash":"dc695f65a9127de3b2f9528baa1e5219989234f316366918833619e1f381b3f9","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["kb/src/OpenDeepWiki/Services/Repositories/RepositoryDocsService.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryFullRegenerationCleaner.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryGenerationLockService.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryProcessingWorker.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryPublicReadCache.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryScanPlan.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryScanPlanResolver.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryService.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositorySkillMarkdownBuilder.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryWorkspacePath.cs","kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationConcurrencyService.cs","kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationHeartbeat.cs","kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationInstanceIdentity.cs"]} -->
# kb/src/OpenDeepWiki/Services/Repositories (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements repository submission and lifecycle management, public documentation reads and export, and the coordinated background generation of wiki content.

## Interface

- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryDocsService.cs` exposes `MiniApi` routes under `/api/v1/repos`: `GetBranchesAsync`, `GetTreeAsync`, `GetGraphifyAsync`, `GetGraphifyReportAsync`, `GetDocAsync`, `CheckRepoAsync`, and authorized `ExportAsync`.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryService.cs` exposes routes under `/api/v1/repositories`: `SubmitAsync`, `SubmitLocalDirectoryAsync`, `AssignAsync`, `GetListAsync`, `UpdateVisibilityAsync`, `RegenerateAsync`, and `GetBranchesAsync`. `SubmitArchiveAsync` has no route attribute in the shown code.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryFullRegenerationCleaner.cs` exports `IRepositoryFullRegenerationCleaner.CleanAsync`. `kb/src/OpenDeepWiki/Services/Repositories/RepositoryGenerationLockService.cs` exports `IRepositoryGenerationLockService` with `GetLockAsync`, `TryAcquireAsync`, `HeartbeatAsync`, `UnbindAsync`, `ReleaseAsync`, and `RecoverStaleLocksAsync`.
- `kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationConcurrencyService.cs` exports `IWikiGenerationCoordinator.TryBeginAsync`, `HeartbeatAsync`, `ReleaseAsync`, `RecoverStaleWorkAsync`, plus `WikiGenerationWorkLease` and `WikiGenerationAcquireStatus`.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryScanPlan.cs` defines `ResolvedRepositoryScanPlan`, `RepositoryStructureProfile`, and `IRepositoryScanPlanResolver`; `kb/src/OpenDeepWiki/Services/Repositories/RepositoryScanPlanResolver.cs` implements resolution and persistence.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositorySkillMarkdownBuilder.cs` implements `IRepositorySkillMarkdownBuilder` (`BuildSkillMarkdown`, `AddDocumentsToArchiveAsync`, `RefreshSkillMarkdownAsync`). `kb/src/OpenDeepWiki/Services/Repositories/RepositoryWorkspacePath.cs` provides `ForBranch` and `Resolve`. `kb/src/OpenDeepWiki/Services/Repositories/RepositoryProcessingWorker.cs` is a `BackgroundService`. `kb/src/OpenDeepWiki/Services/Repositories/RepositoryPublicReadCache.cs` provides cache-key builders and TTL constants.

## Contracts

- Public reads in `RepositoryDocsService` set `isCacheable` from `Repository.IsPublic`; missing repositories return empty or `Exists=false` responses that are cacheable as volatile. Branch and language selection prefers exact case-insensitive matches, then `main`/`master` or earliest branch, and for language the fallback code before `IsDefault` after an explicit match. Tree and doc reads exclude nodes with children or empty `DocFileId`; malformed `SourceFiles` JSON yields an empty list.
- `ExportAsync` requires `GenerateSkill`, enforces a 5-minute per owner/repo/branch/language rate limit and a maximum of 10 concurrent exports guarded by a 2-second cache lock, releasing the slot in `finally`.
- `RepositoryService.CreateRepositoryAsync` rejects duplicate `GitUrl` plus branch, hard-deletes soft-deleted same-name repositories after nulling token/activity references, and creates one branch and one default `BranchLanguage` using `GuardLanguageCode`. Local-directory submission rejects paths outside configured allowed roots. `RegenerateAsync` requires owner or Admin, only allows `Failed` or `Completed`, acquires the generation lock, cleans, resets to `Pending`, and rotates the public-read cache version; on exception it releases the lock and rethrows.
- `RepositoryGenerationLockService.TryAcquireAsync` returns `false` on `DbUpdateException` during insert or when a non-stale lock has a different owner; stale recovery resets `Processing` work to `Pending`. Heartbeats and unbind are filtered by current `InstanceId`. `WikiGenerationCoordinator` acquires the lock before claiming a slot below `GetMaxConcurrentGenerations()`; on `ClusterFull` it unbinds a pre-existing reservation or releases a new lock.
- `RepositoryFullRegenerationCleaner` removes catalogs and their distinct doc files, processing logs, and unfinished incremental tasks, then nulls branch generation fields. `RepositoryScanPlanResolver` clamps directory depth to 2–4, tree nodes to 1500, files per directory to 30, and total files to 800, and filters excluded directories that are rooted, contain `..`, or have invalid path characters.

## Connections

These files depend on `IContext` and EF Core sets for repositories, branches, languages, catalogs, files, locks, slots, tasks, and logs; `ICache` for read, git-check, rate-limit, and concurrency state; `IGitPlatformService` for platform checks and stats; `IGraphifyArtifactService` and `IRepositorySkillMarkdownBuilder` for docs endpoints; `IWikiGenerationCoordinator`, `IWikiGenerator`, `IRepositoryBranchProcessor`, and `IProcessingLogService` in the worker; `IOptionsMonitor<​WikiGeneratorOptions>` for scan, lease, heartbeat, and concurrency settings; and `RepositoryAnalyzerOptions` for workspace and upload paths.

## Review notes

- Check any change to branch/language fallback order, cache version rotation, `IsPublic` cacheability, stable versus volatile TTL selection, and slug normalization.
- Check export changes for slot leaks, rate-limit key scope, filename and zip-entry sanitization, and unique-name handling.
- Check lock/slot changes for stale-boundary comparisons, instance filtering, the 50-item recovery caps, and rollback on failed slot claims.
- Check scan-plan clamping, excluded-directory filtering, workspace path sanitization in `RepositoryWorkspacePath`, and status transitions in the worker (`Processing` to `Completed`/`Failed`/`Pending` on cancellation).

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryDocsService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryFullRegenerationCleaner.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryGenerationLockService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryProcessingWorker.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryPublicReadCache.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryScanPlan.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryScanPlanResolver.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositorySkillMarkdownBuilder.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryWorkspacePath.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationConcurrencyService.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationHeartbeat.cs`
- `kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationInstanceIdentity.cs`
