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

                // F-3: union pending Skipped paths from a capped run that
                // withheld the baseline — a byte-for-byte revert would
                // otherwise net to an empty diff and strand them.
                var pendingSkipped = await LoadPendingSkippedChangedPathsAsync(
                    context, languages.Select(l => l.Id).ToList(), workspace.CommitId, workspace.PreviousCommitId, cancellationToken);
                if (pendingSkipped.Count > 0)
                {
                    var union = changedPaths.ToList();
                    // F-3: source paths are case-sensitive (Ordinal, like
                    // GitTool/DocTool); IgnoreCase would drop a genuine
                    // case-variant file from the union.
                    var keys = new HashSet<string>(union.Select(p => WikiCatalogLeaf.NormalizePath(p.Path)), StringComparer.Ordinal);
                    foreach (var pending in pendingSkipped)
                    {
                        if (keys.Add(WikiCatalogLeaf.NormalizePath(pending.Path))) union.Add(pending);
                    }
                    changedPaths = union;
                }

                // Deterministic affected-page mapping per language (Phase 192 /
                // DESIGN §1.3) — same contract the incremental task path uses.
                var mapper = new WikiImpactMapper();
                impactsByLanguage = new Dictionary<string, IReadOnlyList<PageImpact>>();
                scoutMayRunByLanguage = new Dictionary<string, bool>();
                metadataLessByLanguage = new Dictionary<string, bool>();
                orphansByLanguage = new Dictionary<string, int>();
                var topLevelRename = WikiImpactMapper.HasTopLevelDirectoryRename(changedPaths);
                foreach (var language in languages)
                {
                    var leaves = await WikiPageGenerationRecordService.LoadLeavesAsync(
                        context, language.Id, cancellationToken);
                    // F-4: retain orphan information instead of discarding it.
                    impactsByLanguage[language.Id] = mapper.Compute(leaves, changedPaths, out var orphans);
                    orphansByLanguage[language.Id] = orphans.Count;
                    // F-3: any orphan addition runs the scout; withholding the
                    // baseline for sub-threshold orphans stranded a single
                    // orphan forever when no further orphan merges arrived.
                    scoutMayRunByLanguage[language.Id] = WikiImpactMapper.ShouldRunStructuralScout(orphans.Count, topLevelRename, (incrementalOptions?.Value ?? new IncrementalUpdateOptions()).MaxOrphanAddsBeforeScout);
                    metadataLessByLanguage[language.Id] = WikiImpactMapper.HasMetadataLessDocPage(leaves);
                }
                scoutMayRunAny = scoutMayRunByLanguage.Values.Any(v => v);
                await DetectOutOfBandMutationAsync(context, languages, impactsByLanguage!, cancellationToken);
                var langIdsNow = languages.Select(l => l.Id).ToList();
                var driftNow = await context.WikiRegenerationStates
                    .AnyAsync(s => !s.IsDeleted && s.DriftFlag && langIdsNow.Contains(s.BranchLanguageId), cancellationToken);
                if (driftNow) { driftRequiresFullGeneration = true; isIncremental = false; }
            }

            var incrementalRunId = Guid.NewGuid().ToString();

            var anyNeedsFollowUp = false;
            var followUpLanguageIds = new List<string>();
            var outcomeByLanguage = new Dictionary<string, (bool NeedsFollowUp, int PagesWritten, bool HasUnhandledOrphans)>();
            // F-2: scout-review-pending markers are deliberately retained
            // through non-incremental passes. GenerateDocumentsAsync excludes
            // those leaves from the unrestricted pass and generates them
            // scoped (fences/allowlist/provenance repair) from the marker's
            // stored changed-path set; deleting the markers here previously
            // fed them into unrestricted generation with empty SourceFiles,
            // after which the mapper skipped them permanently.
            foreach (var language in languages)
            {
                cancellationToken.ThrowIfCancellationRequested();

                var (langNeedsFollowUp, langPagesWritten, langHasUnhandledOrphans) = await ProcessLanguageAsync(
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
                    driftRequiresFullGeneration,
                    cancellationToken);
                outcomeByLanguage[language.Id] = (langNeedsFollowUp, langPagesWritten, langHasUnhandledOrphans);
                anyNeedsFollowUp |= langNeedsFollowUp || langHasUnhandledOrphans;
                if (langNeedsFollowUp || langHasUnhandledOrphans) followUpLanguageIds.Add(language.Id);
            }

            // Zero impacts over metadata-less (legacy) pages use the documented
            // zero-model-call advance: empty SourceFiles is the normal
            // pre-provenance-repair state, not drift evidence (F-2).

            // F-2: record capped-run state/drift and enqueue a follow-up task so
            // scheduled scans progress (via F-1 exclusion) and escalate after
            // two consecutive capped runs instead of looping on the first cap.
            // Languages without follow-up reset their failure/follow-up streaks
            // on this successful pass (F-4).
            // F-1: same stall semantics as IncrementalUpdateService — a capped
            // pass that wrote pages made progress and resets the counter; only
            // a capped pass with zero pages written counts toward drift.
            // F-7: only incremental passes touch LastIncremental* state, and
            // only on rows that already exist — full-generation passes must
            // not create rows or pollute the incremental run pointer.
            if (isIncremental)
            {
                foreach (var language in languages)
                {
                    var (needsFollowUp, pagesWritten, hasUnhandledOrphans) = outcomeByLanguage.GetValueOrDefault(language.Id);
                    var state = await new WikiPageGenerationRecordService(context).GetOrCreateStateAsync(language.Id, cancellationToken);
                    state.LastIncrementalRunId = incrementalRunId;
                    state.LastIncrementalMergeSha = workspace.CommitId;
                    state.ConsecutiveFailures = 0;
                    if (IncrementalUpdateService.IsFollowUpStall(needsFollowUp, pagesWritten, hasUnhandledOrphans))
                    {
                        state.NeedsFollowUpCount++;
                        if (state.NeedsFollowUpCount >= 2 && !state.DriftFlag)
                        {
                            state.DriftFlag = true;
                            state.DriftReason = "follow-up-escalation";
                            state.DriftRecordedAt = DateTime.UtcNow;
                            state.DriftRecordedBy = "internal:detector";
                        }
                    }
                    else
                    {
                        state.NeedsFollowUpCount = 0;
                    }
                    state.UpdateTimestamp();
                    await context.SaveChangesAsync(cancellationToken);
                }
            }
            if (followUpLanguageIds.Count > 0)
            {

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
                        Priority = 0,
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
                            existingTask.Priority = 0;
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

            // F-3: orphans are handled by the scout in this same pass (any
            // count), so no baseline is ever withheld pending accumulation.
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

    private async Task<List<ChangedPath>> LoadPendingSkippedChangedPathsAsync(
        IContext context, IReadOnlyList<string> languageIds, string? currentCommitId, string? previousCommitId, CancellationToken cancellationToken)
    {
        var result = new List<ChangedPath>();
        if (string.IsNullOrEmpty(currentCommitId) || languageIds.Count == 0) return result;
        var skippedRows = await context.WikiPageGenerationRecords.AsNoTracking()
            .Where(r => !r.IsDeleted && r.Status == WikiPageGenerationRecordStatus.Skipped
                        && (r.MergeCommitSha == currentCommitId || (previousCommitId != null && r.PreviousCommitSha == previousCommitId))
                        && languageIds.Contains(r.BranchLanguageId) && r.ChangedPathsJson != null)
            .Select(r => new { r.CatalogPath, r.ChangedPathsJson! }).ToListAsync(cancellationToken);
        if (skippedRows.Count == 0) return result;
        // F-10: mirror IncrementalUpdateService — do not re-add paths for
        // pages already Written for this baseline/tip. Unioning every
        // Written row's paths re-mapped already-written pages on a
        // revert-to-baseline merge whose exact-tip exclusion cannot match.
        // Exact-tip only (like SelectWrittenPathsForTip): a page Written at
        // an older chain tip may have its source changed again at the
        // current tip; chain-wide exclusion would drop its pending paths.
        var writtenPaths = new HashSet<string>(
            await context.WikiPageGenerationRecords.AsNoTracking()
                .Where(r => !r.IsDeleted && r.Status == WikiPageGenerationRecordStatus.Written
                            && r.MergeCommitSha == currentCommitId
                            && languageIds.Contains(r.BranchLanguageId))
                .Select(r => r.CatalogPath).ToListAsync(cancellationToken),
            StringComparer.OrdinalIgnoreCase);
        // F-11: mirror IncrementalUpdateService — never union Written pages'
        // paths back in; they re-selected the first cap when the tip moved.
        var pendingJsons = skippedRows.Where(r => !writtenPaths.Contains(r.CatalogPath)).Select(r => r.ChangedPathsJson);
        foreach (var json in pendingJsons.Distinct())
        {
            result.AddRange(WikiImpactMapper.DeserializeChangedPaths(json));
        }
        return result;
    }

    private async Task DetectOutOfBandMutationAsync(IContext context, List<BranchLanguage> languages, Dictionary<string, IReadOnlyList<PageImpact>> impactsByLanguage, CancellationToken cancellationToken)
    {
        var recordService = new WikiPageGenerationRecordService(context);
        foreach (var language in languages)
        {
            var state = await context.WikiRegenerationStates.FirstOrDefaultAsync(s => !s.IsDeleted && s.BranchLanguageId == language.Id, cancellationToken);
            if (state?.DriftFlag == true) continue;
            var impacted = impactsByLanguage.TryGetValue(language.Id, out var impacts) ? impacts.Select(i => i.CatalogPath).ToHashSet(StringComparer.Ordinal) : new HashSet<string>(StringComparer.Ordinal);
            var impactedList = impacted.ToList();
            // F-6: exclude impacted pages in the database instead of materializing/filtering all latest rows client-side.
            var latest = await context.WikiPageGenerationRecords.AsNoTracking().Where(r => !r.IsDeleted && r.BranchLanguageId == language.Id && r.Status == WikiPageGenerationRecordStatus.Written && r.AfterContentSha256 != null && (impactedList.Count == 0 || !impactedList.Contains(r.CatalogPath))).GroupBy(r => r.CatalogPath).Select(g => new { CatalogPath = g.Key, Latest = g.Max(r => r.CreatedAt) }).ToListAsync(cancellationToken);
            var candidates = latest.Where(l => !impacted.Contains(l.CatalogPath)).ToList();
            if (candidates.Count == 0) continue;
            var paths = candidates.Select(c => c.CatalogPath).ToList();
            var rows = await context.WikiPageGenerationRecords.AsNoTracking().Where(r => !r.IsDeleted && r.BranchLanguageId == language.Id && r.Status == WikiPageGenerationRecordStatus.Written && r.AfterContentSha256 != null && paths.Contains(r.CatalogPath)).Join(candidates, r => new { r.CatalogPath, r.CreatedAt }, l => new { l.CatalogPath, CreatedAt = l.Latest }, (r, _) => new { r.CatalogPath, r.AfterContentSha256 }).ToListAsync(cancellationToken);
            var contents = await context.DocCatalogs.AsNoTracking().Where(c => c.BranchLanguageId == language.Id && paths.Contains(c.Path) && !c.IsDeleted).Join(context.DocFiles.Where(d => !d.IsDeleted), c => c.DocFileId, d => d.Id, (c, d) => new { c.Path, d.Content }).ToListAsync(cancellationToken);
            var groupedContents = contents.GroupBy(c => c.Path, StringComparer.Ordinal).ToList();
            var byPath = groupedContents.ToDictionary(g => g.Key, g => g.First().Content, StringComparer.Ordinal);
            var ambiguousPaths = groupedContents.Where(g => g.Select(c => c.Content).Distinct(StringComparer.Ordinal).Count() > 1).Select(g => g.Key).ToHashSet(StringComparer.Ordinal);
            foreach (var row in rows)
            {
                var cur = byPath.GetValueOrDefault(row.CatalogPath);
                if (ambiguousPaths.Contains(row.CatalogPath) || (cur is not null && !string.Equals(row.AfterContentSha256, WikiContentHash.Sha256Hex(cur), StringComparison.Ordinal)))
                {
                    var reason = $"hash-ledger-mismatch:{row.CatalogPath}";
                    if (reason.Length > 500) reason = reason[..500];
                    await recordService.RecordDriftAsync(language.Id, reason, "internal:detector", cancellationToken);
                    break;
                }
            }
        }
    }

    private async Task<(bool NeedsFollowUp, int PagesWritten, bool HasUnhandledOrphans)> ProcessLanguageAsync(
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
        bool driftEscalated,
        CancellationToken cancellationToken)
    {
        var needsFollowUp = false;
        var pagesWritten = 0;
        var hasUnhandledOrphans = false;
        // F-4: run the generator (and thus the structural scout) even with zero
        // mapped impacts when orphans/renames require it.
        if (isIncremental && changedPaths is { Count: > 0 } && ((impacts is { Count: > 0 }) || scoutMayRun))
        {
            var pageResult = await wikiGenerator.IncrementalUpdatePagesAsync(
                workspace, language, changedPaths, impacts, incrementalRunId, cancellationToken);
            needsFollowUp = pageResult.NeedsFollowUp;
            pagesWritten = pageResult.PagesWritten;
            hasUnhandledOrphans = pageResult.HasUnhandledOrphans;
        }
        else if (isIncremental)
        {
            // Zero-impact or empty (tree-identical) diff: zero-model-call advance, never full regen.
            logger.LogInformation(
                "Incremental branch pass found no mapped page impacts; keeping catalog/documents intact. BranchId: {BranchId}, Language: {Language}",
                branch.Id, language.LanguageCode);
        }
        else
        {
            await wikiGenerator.GenerateCatalogAsync(workspace, language, cancellationToken);
            await wikiGenerator.GenerateDocumentsAsync(workspace, language, cancellationToken);
            // F-5: a scout-pending leaf whose scoped generation failed in the
            // full pass keeps its marker; withhold the baseline (follow-up)
            // instead of advancing past it stranded outside the next
            // incremental deferred window.
            var pendingRemains = await context.WikiPageGenerationRecords
                .AnyAsync(r => !r.IsDeleted && r.BranchLanguageId == language.Id
                               && r.Status == WikiPageGenerationRecordStatus.Pending && r.Error == "scout-review-pending", cancellationToken);
            if (pendingRemains && driftEscalated)
            {
                // F-3: this drift-escalated full pass already tried the scoped
                // path for every pending leaf; ones still pending failed it
                // deterministically. Retire them terminally (catalog +
                // marker + Written retire row) so drift clearing below does
                // not reset the counters into another full/follow-up cycle
                // and the baseline can advance.
                var pendingRows = await context.WikiPageGenerationRecords
                    .Where(r => !r.IsDeleted && r.BranchLanguageId == language.Id
                                && r.Status == WikiPageGenerationRecordStatus.Pending && r.Error == "scout-review-pending")
                    .ToListAsync(cancellationToken);
                var pendingPaths = pendingRows.Select(r => r.CatalogPath).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
                var pendingCatalogs = await context.DocCatalogs
                    .Where(c => c.BranchLanguageId == language.Id && !c.IsDeleted && pendingPaths.Contains(c.Path))
                    .ToListAsync(cancellationToken);
                foreach (var pendingCatalog in pendingCatalogs) { pendingCatalog.IsDeleted = true; pendingCatalog.DeletedAt = DateTime.UtcNow; pendingCatalog.UpdateTimestamp(); }
                foreach (var pendingRow in pendingRows) { pendingRow.IsDeleted = true; pendingRow.DeletedAt = DateTime.UtcNow; pendingRow.UpdateTimestamp(); }
                var retireService = new WikiPageGenerationRecordService(context);
                foreach (var pendingPath in pendingPaths)
                {
                    retireService.Append(incrementalRunId, branch.Id, language.Id, workspace.CommitId, workspace.PreviousCommitId, pendingRows.First(r => string.Equals(r.CatalogPath, pendingPath, StringComparison.OrdinalIgnoreCase)).ChangedPathsJson, pendingPath, ImpactReason.OrphanAddition, WikiPageGenerationRecordStatus.Written, afterContentSha256: WikiContentHash.Sha256Hex(string.Empty), error: "orphan-retired-unhandled");
                }
                await context.SaveChangesAsync(cancellationToken);
                logger.LogWarning(
                    "Drift-escalated full pass left {Count} scout-pending leaves ungenerated; retiring them terminally. LanguageId: {LanguageId}",
                    pendingPaths.Count, language.Id);
            }
            else if (pendingRemains)
            {
                needsFollowUp = true;
                hasUnhandledOrphans = true;
            }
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

        return (needsFollowUp, pagesWritten, hasUnhandledOrphans);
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
