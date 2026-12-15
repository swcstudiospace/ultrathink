using System.Diagnostics;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using OpenDeepWiki.EFCore;
using OpenDeepWiki.Entities;
using OpenDeepWiki.Services.Wiki;

namespace OpenDeepWiki.Services.Repositories;

public interface IRepositoryBranchProcessor
{
    Task<string?> ProcessBranchAsync(
        IContext context,
        Repository repository,
        RepositoryBranch branch,
        string? generationTaskId,
        bool forceFullGeneration,
        CancellationToken cancellationToken = default);
}

public sealed class RepositoryBranchProcessor(
    IRepositoryAnalyzer repositoryAnalyzer,
    IWikiGenerator wikiGenerator,
    IRepositorySkillMarkdownBuilder? skillMarkdownBuilder,
    IRepositoryScanPlanResolver? scanPlanResolver,
    IProcessingLogService? processingLogService,
    ILogger<RepositoryBranchProcessor> logger,
    Microsoft.Extensions.Options.IOptions<IncrementalUpdateOptions>? incrementalOptions = null) : IRepositoryBranchProcessor
{
    public async Task<string?> ProcessBranchAsync(
        IContext context,
        Repository repository,
        RepositoryBranch branch,
        string? generationTaskId,
        bool forceFullGeneration,
        CancellationToken cancellationToken = default)
    {
        var branchStopwatch = Stopwatch.StartNew();
        logger.LogInformation(
            "Starting branch processing. BranchId: {BranchId}, Branch: {BranchName}, Repository: {Org}/{Repo}, LastCommitId: {LastCommitId}, TaskId: {TaskId}, ForceFull: {ForceFull}",
            branch.Id, branch.BranchName, repository.OrgName, repository.RepoName, branch.LastCommitId ?? "none", generationTaskId ?? "none", forceFullGeneration);

        var wikiGeneratorImpl = wikiGenerator as WikiGenerator;
        if (wikiGeneratorImpl is not null)
        {
            wikiGeneratorImpl.SetCurrentRepository(repository.Id, $"{repository.OrgName}/{repository.RepoName}");
            wikiGeneratorImpl.SetCurrentGenerationContext(branch.Id, generationTaskId);
        }

        await LogAsync(repository.Id, branch.Id, generationTaskId, ProcessingStep.Workspace,
            $"Preparing workspace, branch: {branch.BranchName}", cancellationToken);

        var previousCommitId = forceFullGeneration ? null : branch.LastCommitId;
        var workspace = await repositoryAnalyzer.PrepareWorkspaceAsync(
            repository,
            branch.BranchName,
            previousCommitId,
            cancellationToken);

        try
        {
            await ResolveScanPlanAsync(context, repository, workspace.WorkingDirectory, branch.Id, generationTaskId, cancellationToken);

            await LogAsync(repository.Id, branch.Id, generationTaskId, ProcessingStep.Workspace,
                $"Workspace ready, Commit: {workspace.CommitId[..Math.Min(7, workspace.CommitId.Length)]}", cancellationToken);

            if (string.IsNullOrEmpty(repository.PrimaryLanguage))
            {
                var detectedLanguage = await repositoryAnalyzer.DetectPrimaryLanguageAsync(workspace, cancellationToken);
                if (!string.IsNullOrEmpty(detectedLanguage))
                {
                    repository.PrimaryLanguage = detectedLanguage;
                    context.Repositories.Update(repository);
                    await context.SaveChangesAsync(cancellationToken);

                    await LogAsync(repository.Id, branch.Id, generationTaskId, ProcessingStep.Workspace,
                        $"Primary language detected: {detectedLanguage}", cancellationToken);
                }
            }

            var languages = await context.BranchLanguages
                .Where(l => l.RepositoryBranchId == branch.Id && !l.IsDeleted)
                .ToListAsync(cancellationToken);

            if (languages.Count == 0)
            {
                logger.LogWarning(
                    "No languages found for branch. BranchId: {BranchId}, Branch: {BranchName}",
                    branch.Id, branch.BranchName);
                return workspace.CommitId;
            }

            // Recorded drift escalates this pass to full generation (F-5):
            // never run incremental work over a drifted language.
            var driftRequiresFullGeneration = false;
            if (!forceFullGeneration)
            {
                var languageIds = languages.Select(l => l.Id).ToList();
                driftRequiresFullGeneration = await context.WikiRegenerationStates
                    .AnyAsync(s => !s.IsDeleted && s.DriftFlag && languageIds.Contains(s.BranchLanguageId), cancellationToken);
                if (driftRequiresFullGeneration)
                {
                    logger.LogWarning(
                        "Recorded drift on branch; escalating branch pass to full generation. BranchId: {BranchId}", branch.Id);
                }
            }

            var isIncremental = !forceFullGeneration && !driftRequiresFullGeneration &&
                                workspace.IsIncremental &&
                                workspace.PreviousCommitId != workspace.CommitId;

            IReadOnlyList<ChangedPath>? changedPaths = null;
            Dictionary<string, IReadOnlyList<PageImpact>>? impactsByLanguage = null;
            Dictionary<string, bool>? scoutMayRunByLanguage = null;
            Dictionary<string, bool>? metadataLessByLanguage = null;
            Dictionary<string, int>? orphansByLanguage = null;
            var scoutMayRunAny = false;
            if (isIncremental)
            {
                changedPaths = await repositoryAnalyzer.GetChangedPathsAsync(
                    workspace,
                    workspace.PreviousCommitId,
                    workspace.CommitId,
                    cancellationToken);

                // Deterministic affected-page mapping per language (Phase 192 /
                // DESIGN §1.3) — same contract the incremental task path uses.
                var mapper = new WikiImpactMapper();
                impactsByLanguage = new Dictionary<string, IReadOnlyList<PageImpact>>();
                scoutMayRunByLanguage = new Dictionary<string, bool>();
                metadataLessByLanguage = new Dictionary<string, bool>();
                orphansByLanguage = new Dictionary<string, int>();
                var maxOrphans = incrementalOptions?.Value.MaxOrphanAddsBeforeScout ?? 3;
                var topLevelRename = WikiImpactMapper.HasTopLevelDirectoryRename(changedPaths);
                foreach (var language in languages)
                {
                    var leaves = await WikiPageGenerationRecordService.LoadLeavesAsync(
                        context, language.Id, cancellationToken);
                    // F-4: retain orphan information instead of discarding it.
                    impactsByLanguage[language.Id] = mapper.Compute(leaves, changedPaths, out var orphans);
                    orphansByLanguage[language.Id] = orphans.Count;
                    scoutMayRunByLanguage[language.Id] = topLevelRename || orphans.Count > maxOrphans;
                    metadataLessByLanguage[language.Id] = WikiImpactMapper.HasMetadataLessDocPage(leaves);
                }
                scoutMayRunAny = scoutMayRunByLanguage.Values.Any(v => v);
            }

            var incrementalRunId = Guid.NewGuid().ToString();

            var anyNeedsFollowUp = false;
            var followUpLanguageIds = new List<string>();
            foreach (var language in languages)
            {
                cancellationToken.ThrowIfCancellationRequested();

                var langNeedsFollowUp = await ProcessLanguageAsync(
                    context,
                    repository,
                    branch,
                    workspace,
                    language,
                    isIncremental,
                    changedPaths,
                    impactsByLanguage?.GetValueOrDefault(language.Id),
                    scoutMayRunByLanguage?.GetValueOrDefault(language.Id) ?? false,
                    incrementalRunId,
                    cancellationToken);
                anyNeedsFollowUp |= langNeedsFollowUp;
                if (langNeedsFollowUp) followUpLanguageIds.Add(language.Id);
            }

            // Zero impacts over metadata-less (legacy) pages use the documented
            // zero-model-call advance: empty SourceFiles is the normal
            // pre-provenance-repair state, not drift evidence (F-2).

            // F-2: record capped-run state/drift and enqueue a follow-up task so
            // scheduled scans progress (via F-1 exclusion) and escalate after
            // two consecutive capped runs instead of looping on the first cap.
            // Languages without follow-up reset their failure/follow-up streaks
            // on this successful pass (F-4).
            {
                var followUpSet = new HashSet<string>(followUpLanguageIds, StringComparer.OrdinalIgnoreCase);
                foreach (var language in languages.Where(l => !followUpSet.Contains(l.Id)))
                {
                    var resetService = new WikiPageGenerationRecordService(context);
                    var resetState = await resetService.GetOrCreateStateAsync(language.Id, cancellationToken);
                    resetState.LastIncrementalRunId = incrementalRunId;
                    resetState.LastIncrementalMergeSha = workspace.CommitId;
                    resetState.ConsecutiveFailures = 0;
                    resetState.NeedsFollowUpCount = 0;
                    resetState.UpdateTimestamp();
                    await context.SaveChangesAsync(cancellationToken);
                }
            }
            if (followUpLanguageIds.Count > 0)
            {
                var stateService = new WikiPageGenerationRecordService(context);
                foreach (var langId in followUpLanguageIds)
                {
                    var state = await stateService.GetOrCreateStateAsync(langId, cancellationToken);
                    state.LastIncrementalRunId = incrementalRunId;
                    state.LastIncrementalMergeSha = workspace.CommitId;
                    state.ConsecutiveFailures = 0;
                    state.NeedsFollowUpCount++;
                    if (state.NeedsFollowUpCount >= 2 && !state.DriftFlag)
                    {
                        state.DriftFlag = true;
                        state.DriftReason = "follow-up-escalation";
                        state.DriftRecordedAt = DateTime.UtcNow;
                        state.DriftRecordedBy = "internal:detector";
                    }
                    state.UpdateTimestamp();
                    await context.SaveChangesAsync(cancellationToken);
                }

                var hasPendingFollowUp = await context.IncrementalUpdateTasks.AnyAsync(
                    t => !t.IsDeleted && t.RepositoryId == repository.Id && t.BranchId == branch.Id
                        && t.MergeCommitSha == workspace.CommitId
                        && (t.Status == IncrementalUpdateStatus.Pending || t.Status == IncrementalUpdateStatus.Processing),
                    cancellationToken);
                if (!hasPendingFollowUp)
                {
                    context.IncrementalUpdateTasks.Add(new IncrementalUpdateTask
                    {
                        Id = Guid.NewGuid().ToString(),
                        RepositoryId = repository.Id,
                        BranchId = branch.Id,
                        PreviousCommitId = branch.LastCommitId,
                        MergeCommitSha = workspace.CommitId,
                        ChangedPathsJson = changedPaths is { Count: > 0 }
                            ? WikiImpactMapper.SerializeChangedPaths(changedPaths) : null,
                        Status = IncrementalUpdateStatus.Pending,
                        Priority = incrementalOptions?.Value.ManualTriggerPriority ?? 100,
                        IsManualTrigger = false,
                        CreatedAt = DateTime.UtcNow
                    });
                    try { await context.SaveChangesAsync(cancellationToken); }
                    catch (DbUpdateException)
                    {
                        if (context is DbContext db) { db.ChangeTracker.Clear(); }
                        // A finished task holding this SHA must be requeued, not
                        // merely logged: otherwise no pending follow-up remains
                        // while the baseline is withheld (F-5).
                        var existingTask = await context.IncrementalUpdateTasks
                            .FirstOrDefaultAsync(t => !t.IsDeleted && t.RepositoryId == repository.Id && t.BranchId == branch.Id && t.MergeCommitSha == workspace.CommitId, CancellationToken.None);
                        if (existingTask is not null
                            && existingTask.Status is IncrementalUpdateStatus.Completed or IncrementalUpdateStatus.Failed)
                        {
                            existingTask.Status = IncrementalUpdateStatus.Pending;
                            existingTask.CompletedAt = null;
                            existingTask.ErrorMessage = null;
                            existingTask.UpdatedAt = DateTime.UtcNow;
                            if (changedPaths is { Count: > 0 })
                            {
                                existingTask.ChangedPathsJson = WikiImpactMapper.SerializeChangedPaths(changedPaths);
                            }
                            await context.SaveChangesAsync(CancellationToken.None);
                            logger.LogInformation("Requeued finished task as follow-up. BranchId: {BranchId}, TaskId: {TaskId}", branch.Id, existingTask.Id);
                        }
                        else
                        {
                            logger.LogWarning("Follow-up enqueue hit unique MergeCommitSha index; existing task will be reprocessed. BranchId: {BranchId}", branch.Id);
                        }
                    }
                }
            }

            if (forceFullGeneration || driftRequiresFullGeneration)
            {
                var recordService = new WikiPageGenerationRecordService(context);
                foreach (var language in languages)
                {
                    await recordService.ClearDriftAsync(language.Id, cancellationToken);
                }
            }

            // F-8: sub-threshold orphans withhold the baseline so later
            // merges accumulate them past MaxOrphanAddsBeforeScout.
            var hasUnhandledOrphans = orphansByLanguage is not null
                && languages.Any(l => orphansByLanguage.GetValueOrDefault(l.Id) > 0
                    && !(scoutMayRunByLanguage?.GetValueOrDefault(l.Id) ?? false));
            if (!anyNeedsFollowUp && !hasUnhandledOrphans)
            {
                branch.LastCommitId = workspace.CommitId;
            }
            branch.LastProcessedAt = DateTime.UtcNow;
            context.RepositoryBranches.Update(branch);
            await context.SaveChangesAsync(cancellationToken);

            branchStopwatch.Stop();
            logger.LogInformation(
                "Branch processing completed. BranchId: {BranchId}, Branch: {BranchName}, CommitId: {CommitId}, Duration: {Duration}ms",
                branch.Id, branch.BranchName, workspace.CommitId, branchStopwatch.ElapsedMilliseconds);

            return workspace.CommitId;
        }
        finally
        {
            if (wikiGeneratorImpl is not null)
            {
                wikiGeneratorImpl.SetCurrentGenerationContext(null, null);
            }

            await repositoryAnalyzer.CleanupWorkspaceAsync(workspace, cancellationToken);
        }
    }

    private async Task ResolveScanPlanAsync(
        IContext context,
        Repository repository,
        string workingDirectory,
        string branchId,
        string? generationTaskId,
        CancellationToken cancellationToken)
    {
        if (scanPlanResolver is null)
        {
            return;
        }

        var scanPlan = await scanPlanResolver.ResolveAndEnsureAsync(
            context,
            repository,
            workingDirectory,
            cancellationToken);

        await LogAsync(
            repository.Id,
            branchId,
            generationTaskId,
            ProcessingStep.Workspace,
            $"Resolved scan plan: {scanPlan.Source}, directoryDepth={scanPlan.DirectoryTreeDepth}, fileDepth={scanPlan.FileListDepth}, maxNodes={scanPlan.MaxTreeNodes}, maxFilesPerDirectory={scanPlan.MaxFilesPerDirectory}, maxTotalFiles={scanPlan.MaxTotalFiles}, profileHash={scanPlan.ProfileHash ?? "none"}",
            cancellationToken);
    }

    private async Task<bool> ProcessLanguageAsync(
        IContext context,
        Repository repository,
        RepositoryBranch branch,
        RepositoryWorkspace workspace,
        BranchLanguage language,
        bool isIncremental,
        IReadOnlyList<ChangedPath>? changedPaths,
        IReadOnlyList<PageImpact>? impacts,
        bool scoutMayRun,
        string incrementalRunId,
        CancellationToken cancellationToken)
    {
        var needsFollowUp = false;
        // F-4: run the generator (and thus the structural scout) even with zero
        // mapped impacts when orphans/renames require it.
        if (isIncremental && changedPaths is { Count: > 0 } && ((impacts is { Count: > 0 }) || scoutMayRun))
        {
            var pageResult = await wikiGenerator.IncrementalUpdatePagesAsync(
                workspace, language, changedPaths, impacts, incrementalRunId, cancellationToken);
            needsFollowUp = pageResult.NeedsFollowUp;
        }
        else if (isIncremental && changedPaths is { Count: > 0 })
        {
            logger.LogInformation(
                "Incremental branch pass found no mapped page impacts; keeping catalog/documents intact. BranchId: {BranchId}, Language: {Language}",
                branch.Id, language.LanguageCode);
        }
        else
        {
            await wikiGenerator.GenerateCatalogAsync(workspace, language, cancellationToken);
            await wikiGenerator.GenerateDocumentsAsync(workspace, language, cancellationToken);
        }

        if (repository.GenerateSkill && skillMarkdownBuilder is not null)
        {
            await skillMarkdownBuilder.RefreshSkillMarkdownAsync(
                context,
                repository,
                branch,
                language,
                cancellationToken);
        }

        return needsFollowUp;
    }

    private Task LogAsync(
        string repositoryId,
        string branchId,
        string? generationTaskId,
        ProcessingStep step,
        string message,
        CancellationToken cancellationToken)
    {
        return processingLogService is null
            ? Task.CompletedTask
            : processingLogService.LogAsync(
                repositoryId,
                branchId,
                generationTaskId,
                step,
                message,
                cancellationToken: cancellationToken);
    }
}
