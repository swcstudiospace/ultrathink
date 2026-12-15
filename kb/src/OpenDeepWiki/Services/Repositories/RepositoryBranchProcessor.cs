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
    ILogger<RepositoryBranchProcessor> logger) : IRepositoryBranchProcessor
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

            var isIncremental = !forceFullGeneration &&
                                workspace.IsIncremental &&
                                workspace.PreviousCommitId != workspace.CommitId;

            IReadOnlyList<ChangedPath>? changedPaths = null;
            Dictionary<string, IReadOnlyList<PageImpact>>? impactsByLanguage = null;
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
                foreach (var language in languages)
                {
                    var leaves = await WikiPageGenerationRecordService.LoadLeavesAsync(
                        context, language.Id, cancellationToken);
                    impactsByLanguage[language.Id] = mapper.Compute(leaves, changedPaths, out _);
                }
            }

            var incrementalRunId = Guid.NewGuid().ToString();

            var anyNeedsFollowUp = false;
            foreach (var language in languages)
            {
                cancellationToken.ThrowIfCancellationRequested();

                anyNeedsFollowUp |= await ProcessLanguageAsync(
                    context,
                    repository,
                    branch,
                    workspace,
                    language,
                    isIncremental,
                    changedPaths,
                    impactsByLanguage?.GetValueOrDefault(language.Id),
                    incrementalRunId,
                    cancellationToken);
            }

            if (forceFullGeneration)
            {
                var recordService = new WikiPageGenerationRecordService(context);
                foreach (var language in languages)
                {
                    await recordService.ClearDriftAsync(language.Id, cancellationToken);
                }
            }

            if (!anyNeedsFollowUp)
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
        string incrementalRunId,
        CancellationToken cancellationToken)
    {
        var needsFollowUp = false;
        if (isIncremental && changedPaths is { Count: > 0 } && impacts is { Count: > 0 })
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
