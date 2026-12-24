<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Repositories (3/3)","sourcesHash":"ed96d04e3a7407a55ac2fb0972b0a951467380b3ba6c9a6db4dc619a069ae955","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Services/Repositories/RepositoryDocsService.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryFullRegenerationCleaner.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryGenerationLockService.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryProcessingWorker.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryPublicReadCache.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryScanPlan.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryScanPlanResolver.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryService.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositorySkillMarkdownBuilder.cs","kb/src/OpenDeepWiki/Services/Repositories/RepositoryWorkspacePath.cs","kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationConcurrencyService.cs","kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationHeartbeat.cs","kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationInstanceIdentity.cs"]} -->
# kb/src/OpenDeepWiki/Services/Repositories (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module handles repository submission, public documentation reads, skill export, and the coordinated background generation of wiki content.

## Interface

- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryDocsService.cs`: MiniApi at `/api/v1/repos` exporting `GetBranchesAsync`, `GetTreeAsync`, `GetDocAsync`, `CheckRepoAsync`, `GetGraphifyAsync`, `GetGraphifyReportAsync`, and `[Authorize]` `ExportAsync`; called over HTTP.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryService.cs`: MiniApi at `/api/v1/repositories` exporting `SubmitAsync`, `SubmitLocalDirectoryAsync`, `AssignAsync`, `GetListAsync`, `UpdateVisibilityAsync`, `RegenerateAsync`, `GetBranchesAsync`; `SubmitArchiveAsync` has no route attribute and is mapped elsewhere.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryFullRegenerationCleaner.cs`: `IRepositoryFullRegenerationCleaner.CleanAsync(IContext, Repository)`.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryGenerationLockService.cs`: `IRepositoryGenerationLockService` with `GetLockAsync`, `TryAcquireAsync`, `HeartbeatAsync`, `UnbindAsync`, `ReleaseAsync`, `RecoverStaleLocksAsync`.
- `kb/src/OpenDeepWiki/Services/Repositories/WikiGenerationConcurrencyService.cs`: `IWikiGenerationCoordinator.TryBeginAsync` returning `WikiGenerationAcquireStatus` (`Acquired`/`RepositoryBusy`/`ClusterFull`) and `WikiGenerationWorkLease`; plus `HeartbeatAsync`, `ReleaseAsync`, `RecoverStaleWorkAsync`.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryScanPlan.cs` / `RepositoryScanPlanResolver.cs`: `IRepositoryScanPlanResolver.Resolve`, `ResolveAndEnsureAsync`, `ReevaluateAsync`, and records `ResolvedRepositoryScanPlan`, `RepositoryStructureProfile`.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryProcessingWorker.cs`: `BackgroundService` polling and dispatching generation jobs.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositorySkillMarkdownBuilder.cs`: `IRepositorySkillMarkdownBuilder.BuildSkillMarkdown`, `AddDocumentsToArchiveAsync`, `RefreshSkillMarkdownAsync`.
- `kb/src/OpenDeepWiki/Services/Repositories/RepositoryPublicReadCache.cs`, `RepositoryWorkspacePath.cs`, `WikiGenerationInstanceIdentity.cs`, `WikiGenerationHeartbeat.cs`: static cache-key/TTL helpers, workspace path resolution, per-process `InstanceId`, and internal heartbeat loop.

## Contracts

- Branch fallback in docs reads is `main`, then `master`, then earliest `CreatedAt`; language fallback is explicit match, then `IsDefault`, then `zh`, then earliest. Repository lookup tries exact `OrgName`/`RepoName`, then lower-cased comparison; soft-deleted rows are excluded.
- `GetTreeAsync`/`GetDocAsync` return `Exists=false` or empty nodes for missing repository, branch, language, catalog, or leaf without `DocFileId`; `FilterToReadyWithAncestors` keeps only leaf catalogs with content plus their ancestors. Malformed `DocFile.SourceFiles` JSON yields an empty list.
- Public-read caching: entry keys embed a per-repository version from `RepositoryPublicReadCache.BuildVersionKey`/`BuildEntryKey`; responses are written only when `IsCacheable` (`repository.IsPublic`, or `true` for not-found), with `StableTtl` 2 minutes when `Status==Completed` and `VolatileTtl` 30 seconds otherwise; `VersionTtl` is 1 hour. `CheckRepoAsync` caches Git-platform results for 10 minutes regardless.
- `ExportAsync` returns 404 for missing repository/branch/language or empty catalogs, 400 when `GenerateSkill` is false, when the same owner/repo/branch/language was exported within 5 minutes, or when 10 concurrent exports are held; the slot is released in `finally`. Filenames are sanitized via `SanitizeDownloadFileName`.
- `RepositoryService.SubmitAsync` rejects duplicate `GitUrl`+branch and private-without-credentials, and overrides requested visibility from `CheckRepoExistsAsync` when the repo exists; `RegenerateAsync` requires owner or `Admin`, `Failed`/`Completed` status, and a generation lock, then bumps the read-cache version.
- Generation locking: `TryAcquireAsync` returns `false` on `DbUpdateException` for a new lock or on owner mismatch; stale locks (bound instance, heartbeat older than lease timeout) are taken over after resetting `Processing` work to `Pending`. `TryBeginAsync` releases the lock on `ClusterFull`, or unbinds it if the caller already held a reservation.
- Scan plans are clamped: directory depth 2–4, tree nodes ≤1500, files per directory ≤30, total files ≤800; `ReevaluateAsync` persists overrides, profile hash, reason, and confidence onto the repository.

## Connections

Depends on `IContext` (EF Core entities: `Repository`, `RepositoryBranch`, `BranchLanguage`, `DocCatalog`, `DocFiles`, `GraphifyArtifacts`, locks, slots, tasks), `ICache`, `IGitPlatformService`, `IGraphifyArtifactService`, `IRepositorySkillMarkdownBuilder`, `IWikiGenerationCoordinator`, `IWikiGenerator`, `IRepositoryBranchProcessor`, `IProcessingLogService`, `IUserContext`, `IOrganizationService`, and `WikiGeneratorOptions`/`RepositoryAnalyzerOptions` via `IOptionsMonitor`/`IOptions`.

## Review notes

- Check any new read endpoint for the versioned cache key, `IsPublic`-gated write, and stable/volatile TTL selection; check `RegenerateAsync` still rotates the version after cleaning.
- Check lock/slot changes keep acquire, heartbeat (instance-matched), stale recovery, and release paired, including the `hadReservation` branch in `TryBeginAsync`.
- Check `RepositoryFullRegenerationCleaner.cs` scope: it deletes catalogs, doc files, processing logs, and pending/processing incremental tasks and resets branch generation fields, but does not itself save changes.
- Check path handling differences: `RepositoryWorkspacePath.Sanitize` replaces `/`, `\`, `..` with `_`, while export/skill builders sanitize zip segments and deduplicate names per level.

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
