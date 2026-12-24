<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Services/Graphify","sourcesHash":"c62b90509f8fac036aa5360220e5fa8e6d000626f1182b6c978c90a6c87f9d24","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Services/Graphify/GraphifyArtifactService.cs","kb/src/OpenDeepWiki/Services/Graphify/GraphifyArtifactWorker.cs","kb/src/OpenDeepWiki/Services/Graphify/GraphifyCliRunner.cs","kb/src/OpenDeepWiki/Services/Graphify/UnderstandQuicklyPublisher.cs"]} -->
# kb/src/OpenDeepWiki/Services/Graphify

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module queues, runs, and optionally publishes per-branch Graphify knowledge-graph generation for repositories.

## Interface

`kb/src/OpenDeepWiki/Services/Graphify/GraphifyArtifactService.cs` exports `IGraphifyArtifactService` with `EnqueueGenerationAsync(repositoryId, branchId)`, `GetRepositoryArtifactsAsync(repositoryId)`, and `GetCompletedArtifactAsync(owner, repo, branch)`, implemented by `GraphifyArtifactService`; no caller of these methods is shown in the given source. `kb/src/OpenDeepWiki/Services/Graphify/GraphifyArtifactWorker.cs` exports `GraphifyArtifactWorker`, a `BackgroundService` with no public methods beyond its constructor. `kb/src/OpenDeepWiki/Services/Graphify/GraphifyCliRunner.cs` exports `GraphifyOptions`, `GraphifyRunResult`, `IGraphifyCliRunner.GenerateAsync(workspace)`, and `GraphifyCliRunner` with two constructors, one without AI-resolution services and one with them; the worker resolves and calls `IGraphifyCliRunner` from a DI scope. `kb/src/OpenDeepWiki/Services/Graphify/UnderstandQuicklyPublisher.cs` exports `UnderstandQuicklyOptions` (`SectionName = "UnderstandQuickly"`), `UnderstandQuicklyPublishResult`, `IUnderstandQuicklyPublisher.PublishAsync(result, repoSlug)`, `UnderstandQuicklyPublisher`, and static `ToRepoRelativePath(outputRoot, graphJsonPath)`; the worker resolves `IUnderstandQuicklyPublisher` optionally via `GetService` and calls it after generation.

## Contracts

`EnqueueGenerationAsync` returns `Success = false` when the repository is missing or deleted, when its status is `Pending` or `Processing`, or when the branch cannot be resolved; when an artifact for the branch is already `Processing` it returns `Success = true` without modifying it. Otherwise it creates or reuses the non-deleted artifact for that `RepositoryBranchId`, resets it to `Pending`, nulls `CommitId`, path fields, `ErrorMessage`, `StartedAt`, and `CompletedAt`, and saves. Branch resolution matches a non-empty argument against `Id` or `BranchName`, otherwise picks `main`, then `master` (both case-insensitive), then the earliest-created branch. `GetRepositoryArtifactsAsync` inner-joins artifacts to branches, so artifacts with no matching branch produce no row, ordered by `BranchName`. `GetCompletedArtifactAsync` returns null for missing repository or branch and only returns a `Completed`, non-deleted artifact. The worker resets all `Processing` artifacts to `Pending` on startup, polls every 30 seconds, processes `Pending` artifacts in `CreatedAt` order one at a time, and marks failures `Failed` with the exception message truncated to 4000 characters. `GraphifyCliRunner.GenerateAsync` throws `DirectoryNotFoundException` for a missing workspace and `FileNotFoundException` if `graph.json`, `GRAPH_REPORT.md`, or `graph.html` is absent after its commands; a non-zero process exit throws `InvalidOperationException` containing the trimmed log. `UnderstandQuicklyPublisher.PublishAsync` returns `(false, false)` when disabled, `(false, false, error)` when `graph.json` is missing or metadata stamping throws, and `(true, false)` or `(true, false, error)` after stamping when dispatch is skipped, returns 404, or returns another non-success status.

## Connections

All four files depend on EF Core via `IContext` (`Repositories`, `RepositoryBranches`, `GraphifyArtifacts`) except the publisher, which has no database access. The worker depends on `IServiceScopeFactory`, `IRepositoryAnalyzer` (`PrepareWorkspaceAsync`, `CleanupWorkspaceAsync`), `IGraphifyCliRunner`, and optionally `IUnderstandQuicklyPublisher` and `IProcessingLogService`. The runner depends on `IOptions<​GraphifyOptions>`, `HttpClient`, and optionally `IAiProviderResolver` and `IAdminSettingsService` to resolve the configured Graphify provider and model; it launches an external `graphify` command (default) or `python3` process and can call an OpenAI-compatible `/chat/completions` endpoint for community labels. The publisher depends on `IOptions<​UnderstandQuicklyOptions>`, `HttpClient`, and the executing assembly version, and posts to `[link removed]`.

## Review notes

Check that enqueue reuse stays keyed by branch and that re-queueing a `Failed` or `Completed` artifact fully clears stale paths and timestamps. Check branch fallback order and case handling when adding branch-selection rules. In the worker, check that a single DI scope is reused across the whole pending drain, that `SaveChangesAsync` after `ProcessArtifactAsync` persists both success and failure states, and that workspace cleanup runs even when the runner throws. In the runner, check timeout linkage, process kill on cancellation, log truncation at `MaxLogBytes`, path sanitisation in `ResolveArtifactRoot`, and that label fallbacks never emit `Community N` strings that later pass `HasMeaningfulCommunityLabelsAsync`. In the publisher, check that stamping rewrites `graph.json` in place before dispatch, that `ToRepoRelativePath` never leaks an absolute or `..` path into the payload, and that 404 is distinguished from other HTTP errors.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Services/Graphify/GraphifyArtifactService.cs`
- `kb/src/OpenDeepWiki/Services/Graphify/GraphifyArtifactWorker.cs`
- `kb/src/OpenDeepWiki/Services/Graphify/GraphifyCliRunner.cs`
- `kb/src/OpenDeepWiki/Services/Graphify/UnderstandQuicklyPublisher.cs`
