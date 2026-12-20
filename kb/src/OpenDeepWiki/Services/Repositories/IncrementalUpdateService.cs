using System.Diagnostics;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using OpenDeepWiki.EFCore;
using OpenDeepWiki.Entities;
using OpenDeepWiki.Cache.Abstractions;
using OpenDeepWiki.Services.Notifications;
using OpenDeepWiki.Services.Wiki;

namespace OpenDeepWiki.Services.Repositories;

/// <summary>
/// Core incremental update service implementation.
/// </summary>
public class IncrementalUpdateService : IIncrementalUpdateService
{
    internal const int MaxMergePingChangedPaths = 1000;
    internal const int MaxMergePingPathLength = 1024;
    internal const int MaxMergePingSourceLength = 200;

    private readonly IRepositoryAnalyzer _repositoryAnalyzer;
    private readonly IWikiGenerator _wikiGenerator;
    private readonly IRepositorySkillMarkdownBuilder _skillMarkdownBuilder;
    private readonly ISubscriberNotificationService _notificationService;
    private readonly IContext _context;
    private readonly IncrementalUpdateOptions _options;
    private readonly RepositoryAnalyzerOptions _analyzerOptions;
    private readonly ILogger<IncrementalUpdateService> _logger;
    private readonly IBranchGenerationTaskService? _branchGenerationTaskService;
    private readonly ICache? _cache;
    private readonly WikiPageGenerationRecordService _recordService;

    public IncrementalUpdateService(
        IRepositoryAnalyzer repositoryAnalyzer,
        IWikiGenerator wikiGenerator,
        IRepositorySkillMarkdownBuilder skillMarkdownBuilder,
        ISubscriberNotificationService notificationService,
        IContext context,
        IOptions<IncrementalUpdateOptions> options,
        ILogger<IncrementalUpdateService> logger,
        IOptions<RepositoryAnalyzerOptions>? analyzerOptions = null,
        IBranchGenerationTaskService? branchGenerationTaskService = null,
        ICache? cache = null)
    {
        _repositoryAnalyzer = repositoryAnalyzer;
        _wikiGenerator = wikiGenerator;
        _skillMarkdownBuilder = skillMarkdownBuilder;
        _notificationService = notificationService;
        _context = context;
        _options = options.Value;
        _analyzerOptions = analyzerOptions?.Value ?? new RepositoryAnalyzerOptions();
        _logger = logger;
        _branchGenerationTaskService = branchGenerationTaskService;
        _cache = cache;
        _recordService = new WikiPageGenerationRecordService(context);
    }

    /// <inheritdoc />
    public async Task<UpdateCheckResult> CheckForUpdatesAsync(
        string repositoryId,
        string branchId,
        CancellationToken cancellationToken = default)
    {
        var stopwatch = Stopwatch.StartNew();

        _logger.LogInformation(
            "Checking for updates. RepositoryId: {RepositoryId}, BranchId: {BranchId}",
            repositoryId, branchId);

        var repository = await _context.Repositories
            .FirstOrDefaultAsync(r => r.Id == repositoryId && !r.IsDeleted, cancellationToken);

        if (repository == null)
        {
            _logger.LogWarning("Repository not found. RepositoryId: {RepositoryId}", repositoryId);
            return new UpdateCheckResult { NeedsUpdate = false };
        }

        var branch = await _context.RepositoryBranches
            .FirstOrDefaultAsync(b => b.Id == branchId && !b.IsDeleted, cancellationToken);

        if (branch == null)
        {
            _logger.LogWarning("Branch not found. BranchId: {BranchId}", branchId);
            return new UpdateCheckResult { NeedsUpdate = false };
        }

        var previousCommitId = branch.LastCommitId;

        try
        {
            var workspace = await PrepareWorkspaceWithRetryAsync(
                repository, branch.BranchName, previousCommitId, cancellationToken);

            var currentCommitId = workspace.CommitId;

            if (previousCommitId == currentCommitId)
            {
                _logger.LogInformation(
                    "No changes detected. RepositoryId: {RepositoryId}, CommitId: {CommitId}",
                    repositoryId, currentCommitId);

                return new UpdateCheckResult
                {
                    NeedsUpdate = false,
                    PreviousCommitId = previousCommitId,
                    CurrentCommitId = currentCommitId,
                    ChangedFiles = Array.Empty<string>()
                };
            }

            var changedPaths = await _repositoryAnalyzer.GetChangedPathsAsync(
                workspace, previousCommitId, currentCommitId, cancellationToken);

            var changedFiles = changedPaths
                .Where(p => p.Status != ChangedPathStatus.Deleted)
                .Select(p => p.Path)
                .ToArray();

            stopwatch.Stop();

            _logger.LogInformation(
                "Update check completed. RepositoryId: {RepositoryId}, PreviousCommit: {PreviousCommit}, CurrentCommit: {CurrentCommit}, ChangedFiles: {ChangedFilesCount}, Duration: {Duration}ms",
                repositoryId, previousCommitId ?? "none", currentCommitId, changedFiles.Length, stopwatch.ElapsedMilliseconds);

            return new UpdateCheckResult
            {
                NeedsUpdate = changedPaths.Count > 0 || string.IsNullOrEmpty(previousCommitId),
                PreviousCommitId = previousCommitId,
                CurrentCommitId = currentCommitId,
                ChangedFiles = changedFiles,
                ChangedPaths = changedPaths
            };
        }
        catch (Exception ex)
        {
            stopwatch.Stop();
            _logger.LogError(ex,
                "Failed to check for updates. RepositoryId: {RepositoryId}, BranchId: {BranchId}, Duration: {Duration}ms",
                repositoryId, branchId, stopwatch.ElapsedMilliseconds);
            throw;
        }
    }

    /// <inheritdoc />
    public async Task<IncrementalUpdateResult> ProcessIncrementalUpdateAsync(
        string repositoryId,
        string branchId,
        string? taskId = null,
        CancellationToken cancellationToken = default)
    {
        var stopwatch = Stopwatch.StartNew();

        _logger.LogInformation(
            "Processing incremental update. RepositoryId: {RepositoryId}, BranchId: {BranchId}, TaskId: {TaskId}",
            repositoryId, branchId, taskId ?? "none");

        string? currentLanguageId = null;
        var knownLanguageIds = new List<string>();
        var succeededLanguageIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            var repository = await _context.Repositories
                .FirstOrDefaultAsync(r => r.Id == repositoryId && !r.IsDeleted, cancellationToken);

            var branch = await _context.RepositoryBranches
                .FirstOrDefaultAsync(b => b.Id == branchId && !b.IsDeleted, cancellationToken);

            if (repository == null || branch == null)
            {
                throw new InvalidOperationException(
                    $"Repository or branch not found. RepositoryId: {repositoryId}, BranchId: {branchId}");
            }

            if (repository.Status is RepositoryStatus.Pending or RepositoryStatus.Processing)
            {
                return new IncrementalUpdateResult
                {
                    Success = false,
                    ErrorMessage = "Repository generation is active"
                };
            }

            var task = string.IsNullOrEmpty(taskId)
                ? null
                : await _context.IncrementalUpdateTasks
                    .FirstOrDefaultAsync(t => t.Id == taskId && !t.IsDeleted, cancellationToken);

            var previousCommitId = branch.LastCommitId;

            var branchLanguages = await _context.BranchLanguages
                .Where(bl => bl.RepositoryBranchId == branchId && !bl.IsDeleted)
                .ToListAsync(cancellationToken);

            // Recorded drift turns this run into the operator-path full regen
            // (DESIGN §3.2): the incremental engine must not run at all.
            var branchLanguageIds = branchLanguages.Select(bl => bl.Id).ToList();
            knownLanguageIds.AddRange(branchLanguageIds);

            var driftedStates = await _context.WikiRegenerationStates
                .Where(s => !s.IsDeleted && s.DriftFlag && branchLanguageIds.Contains(s.BranchLanguageId))
                .ToListAsync(cancellationToken);

            if (driftedStates.Count > 0)
            {
                return await EscalateDriftToFullRegenAsync(
                    repository, branch, driftedStates, stopwatch, cancellationToken);
            }

            // F-8: a duplicate ping may have enriched a finished task's payload
            // after completion; only short-circuit if that exact payload was applied.
            var pingPathsForReplay = WikiImpactMapper.DeserializeChangedPaths(task?.ChangedPathsJson);
            var payloadAlreadyApplied = true;
            if (task?.MergeCommitSha is { Length: > 0 } replayMergeSha
                && !string.IsNullOrEmpty(previousCommitId)
                && string.Equals(previousCommitId, replayMergeSha, StringComparison.OrdinalIgnoreCase)
                && pingPathsForReplay.Count > 0)
            {
                var ledgerJsons = await _context.WikiPageGenerationRecords
                    .AsNoTracking()
                    .Where(r => !r.IsDeleted && branchLanguageIds.Contains(r.BranchLanguageId)
                                && (r.MergeCommitSha == replayMergeSha
                                    || (task.PreviousCommitId != null && r.PreviousCommitSha == task.PreviousCommitId))
                                && r.ChangedPathsJson != null)
                    .Select(r => r.ChangedPathsJson!).Distinct().ToListAsync(cancellationToken);
                // No ledger rows (e.g. a zero-impact run that advanced the
                // baseline wrote none): the baseline already equals this
                // merge SHA, so the payload is already applied. Only a
                // non-empty ledger with no matching payload is enriched.
                payloadAlreadyApplied = ledgerJsons.Count == 0
                    || ledgerJsons.Any(j => ChangedPathSetsEqual(WikiImpactMapper.DeserializeChangedPaths(j), pingPathsForReplay));
            }
            var enrichedReplay = !payloadAlreadyApplied;

            // Replay short-circuit: this merge is already applied (DESIGN §5.1/AC-IDEM).
            if (payloadAlreadyApplied && task?.MergeCommitSha is { Length: > 0 } mergeSha
                && !string.IsNullOrEmpty(previousCommitId)
                && string.Equals(previousCommitId, mergeSha, StringComparison.OrdinalIgnoreCase))
            {
                // F-5: a successful replay is a successful run for streak
                // purposes — otherwise two non-consecutive capped/failed
                // runs could falsely cross the >=2 drift threshold.
                foreach (var branchLanguage in branchLanguages)
                {
                    await ApplyRunOutcomeToStateAsync(branchLanguage.Id, task.Id, mergeSha, needsFollowUp: false, cancellationToken);
                }

                stopwatch.Stop();
                _logger.LogInformation(
                    "Merge ping already applied; replay is a no-op. RepositoryId: {RepositoryId}, MergeSha: {MergeSha}, Duration: {Duration}ms",
                    repositoryId, mergeSha, stopwatch.ElapsedMilliseconds);

                return new IncrementalUpdateResult
                {
                    Success = true,
                    PreviousCommitId = previousCommitId,
                    CurrentCommitId = mergeSha,
                    ChangedFilesCount = 0,
                    UpdatedDocumentsCount = 0,
                    RunId = task.Id,
                    Duration = stopwatch.Elapsed
                };
            }

            var workspace = await PrepareWorkspaceWithRetryAsync(
                repository, branch.BranchName, previousCommitId, cancellationToken);
            var currentCommitId = workspace.CommitId;

            var pingPathsEarly = WikiImpactMapper.DeserializeChangedPaths(task?.ChangedPathsJson);
            var pendingSkippedPaths = await LoadPendingSkippedChangedPathsAsync(branchLanguageIds, currentCommitId, previousCommitId, cancellationToken);

            if (previousCommitId == currentCommitId && pendingSkippedPaths.Count == 0
                && (pingPathsEarly.Count == 0
                    || (payloadAlreadyApplied && task?.MergeCommitSha is { Length: > 0 } replaySha
                        && string.Equals(previousCommitId, replaySha, StringComparison.OrdinalIgnoreCase))))
            {
                // F-5: successful no-change return also resets streaks.
                var noChangeRunId = task?.Id ?? Guid.NewGuid().ToString();
                foreach (var branchLanguage in branchLanguages)
                {
                    await ApplyRunOutcomeToStateAsync(branchLanguage.Id, noChangeRunId, currentCommitId, needsFollowUp: false, cancellationToken);
                }

                stopwatch.Stop();
                _logger.LogInformation(
                    "No update needed. RepositoryId: {RepositoryId}, Duration: {Duration}ms",
                    repositoryId, stopwatch.ElapsedMilliseconds);

                return new IncrementalUpdateResult
                {
                    Success = true,
                    PreviousCommitId = previousCommitId,
                    CurrentCommitId = currentCommitId,
                    ChangedFilesCount = 0,
                    UpdatedDocumentsCount = 0,
                    Duration = stopwatch.Elapsed
                };
            }

            // Ping-carried change sets win over local diff derivation (DESIGN §5.3),
            // but only when the ping's merge SHA is the workspace tip. A fat ping
            // queued for an older SHA must not mask newer commits: advancing the
            // baseline to the tip on the older path set would swallow them.
            var pingShaMatches = pingPathsEarly.Count > 0
                && !string.IsNullOrEmpty(task?.MergeCommitSha)
                && string.Equals(task.MergeCommitSha, currentCommitId, StringComparison.OrdinalIgnoreCase);
            if (pingPathsEarly.Count > 0 && !pingShaMatches)
            {
                _logger.LogWarning(
                    "Ignoring ping-carried ChangedPathsJson: task MergeCommitSha {PingSha} does not match workspace tip {CurrentSha}; deriving changes from git diff.",
                    task?.MergeCommitSha, currentCommitId);
            }

            // F-5: SHA equality alone never trusts a fat ping — its path set must
            // match the actual git diff for that SHA, otherwise use the diff.
            List<ChangedPath> changedPaths;
            if (pingShaMatches && enrichedReplay && previousCommitId == currentCommitId)
            {
                // F-8: baseline already at tip, so git diff is empty; the enriched
                // ping payload (not yet applied per ledger) is the change set.
                changedPaths = pingPathsEarly.ToList();
                workspace.PingDriven = true;
            }
            else if (pingShaMatches)
            {
                var diffPaths = await _repositoryAnalyzer.GetChangedPathsAsync(
                    workspace, previousCommitId, currentCommitId, cancellationToken);
                if (ChangedPathSetsEqual(pingPathsEarly, diffPaths))
                {
                    changedPaths = pingPathsEarly.ToList();
                    workspace.PingDriven = true;
                }
                else
                {
                    _logger.LogWarning(
                        "Ping-carried ChangedPathsJson does not match git diff for {CurrentSha}; using git diff.",
                        currentCommitId);
                    changedPaths = diffPaths.ToList();
                }
            }
            else if (previousCommitId != currentCommitId)
            {
                changedPaths = (await _repositoryAnalyzer.GetChangedPathsAsync(
                    workspace,
                    previousCommitId,
                    currentCommitId,
                    cancellationToken)).ToList();
            }
            else
            {
                changedPaths = new List<ChangedPath>();
            }

            // Re-queue beyond-cap pages skipped by the run that set this baseline:
            // their changed paths would never be diffed again after advancement.
            if (pendingSkippedPaths.Count > 0)
            {
                var union = changedPaths.ToList();
                // F-3: source paths are case-sensitive (Ordinal, like GitTool/DocTool).
                // F-5: key by path only — the current diff supersedes an older
                // pending entry for the same path (e.g. Deleted beats Modified).
                var keys = new HashSet<string>(union.Select(p => WikiCatalogLeaf.NormalizePath(p.Path)), StringComparer.Ordinal);
                foreach (var pending in pendingSkippedPaths)
                {
                    if (keys.Add(WikiCatalogLeaf.NormalizePath(pending.Path)))
                    {
                        union.Add(pending);
                    }
                }

                changedPaths = union;
            }

            var changedFiles = changedPaths
                .Where(p => p.Status != ChangedPathStatus.Deleted)
                .Select(p => p.Path)
                .ToArray();

            // Deterministic impact mapping per branch language (DESIGN §1.3).
            var mapper = new WikiImpactMapper();
            var impactsByLanguage = new Dictionary<string, IReadOnlyList<PageImpact>>();
            var orphansByLanguage = new Dictionary<string, IReadOnlyList<string>>();
            var metadataLessByLanguage = new Dictionary<string, bool>();
            foreach (var branchLanguage in branchLanguages)
            {
                var leaves = await WikiPageGenerationRecordService.LoadLeavesAsync(
                    _context, branchLanguage.Id, cancellationToken);
                impactsByLanguage[branchLanguage.Id] =
                    mapper.Compute(leaves, changedPaths, out var orphans);
                orphansByLanguage[branchLanguage.Id] = orphans;
                // F-10: pages with null/unparseable SourceFiles are never mapped;
                // track them so a zero-impact run cannot silently swallow them.
                metadataLessByLanguage[branchLanguage.Id] =
                    WikiImpactMapper.HasMetadataLessDocPage(leaves);
            }

            var totalImpacts = impactsByLanguage.Values.Sum(list => list.Count);
            // F-3: any orphan addition runs the scout in this run; never
            // withhold the baseline pending accumulation (a single orphan
            // would otherwise strand LastCommitId forever).
            var scoutMayRun = WikiImpactMapper.HasTopLevelDirectoryRename(changedPaths)
                || orphansByLanguage.Values.Any(o => WikiImpactMapper.ShouldRunStructuralScout(o.Count, false, _options.MaxOrphanAddsBeforeScout));
            var hasUnhandledOrphans = false;

            // §3.1.4 hash-ledger detector: a page the last run wrote whose stored
            // content has since moved without belonging to this run's impact set is an
            // out-of-band mutation of the wiki store -> record drift for next pickup.
            await DetectOutOfBandMutationAsync(branchLanguages, impactsByLanguage, cancellationToken);

            // Zero mapped impacts fall through to the documented zero-model-call
            // advance below even when metadata-less (legacy) pages exist:
            // empty SourceFiles is the normal pre-provenance-repair state, so
            // recording drift for it would block every uncovered docs/config
            // change and escalate the next run to full regeneration (F-2).

            if (totalImpacts == 0 && !scoutMayRun && !hasUnhandledOrphans && changedPaths.Count == 0 && !string.IsNullOrEmpty(previousCommitId))
            {
                // Successful zero-impact run: reset per-language streaks/state
                // (mirrors RepositoryBranchProcessor) before advancing.
                var zeroImpactRunId = task?.Id ?? Guid.NewGuid().ToString();
                foreach (var branchLanguage in branchLanguages)
                {
                    await ApplyRunOutcomeToStateAsync(branchLanguage.Id, zeroImpactRunId, currentCommitId, needsFollowUp: false, cancellationToken);
                }

                await AdvanceBranchStateAsync(repository, branch, currentCommitId, cancellationToken);

                stopwatch.Stop();
                _logger.LogInformation(
                    "Commit advanced without document changes. RepositoryId: {RepositoryId}, PreviousCommit: {PreviousCommit}, CurrentCommit: {CurrentCommit}, Duration: {Duration}ms",
                    repositoryId, previousCommitId, currentCommitId, stopwatch.ElapsedMilliseconds);

                return new IncrementalUpdateResult
                {
                    Success = true,
                    PreviousCommitId = previousCommitId,
                    CurrentCommitId = currentCommitId,
                    ChangedFilesCount = 0,
                    UpdatedDocumentsCount = 0,
                    Duration = stopwatch.Elapsed
                };
            }

            var runId = task?.Id ?? Guid.NewGuid().ToString();
            var updatedLanguagesCount = 0;
            var affectedPagesCount = 0;
            var needsFollowUp = false;

            foreach (var branchLanguage in branchLanguages)
            {
                cancellationToken.ThrowIfCancellationRequested();

                impactsByLanguage.TryGetValue(branchLanguage.Id, out var impacts);
                impacts ??= Array.Empty<PageImpact>();

                orphansByLanguage.TryGetValue(branchLanguage.Id, out var orphans);
                var languageScoutMayRun = WikiImpactMapper.ShouldRunStructuralScout(orphans?.Count ?? 0, WikiImpactMapper.HasTopLevelDirectoryRename(changedPaths), _options.MaxOrphanAddsBeforeScout);

                // Re-check recorded drift per language before deciding to skip:
                // a zero-impact language must still escalate rather than silently
                // keep the catalog (and, when languageScoutMayRun, the generator
                // below runs the structural scout even with zero mapped impacts).
                var driftState = await _context.WikiRegenerationStates
                    .FirstOrDefaultAsync(s => !s.IsDeleted && s.DriftFlag && s.BranchLanguageId == branchLanguage.Id, cancellationToken);
                if (driftState is not null)
                {
                    return await EscalateDriftToFullRegenAsync(
                        repository, branch, new List<WikiRegenerationState> { driftState }, stopwatch, cancellationToken);
                }

                if (impacts.Count == 0 && !languageScoutMayRun)
                {
                    // DESIGN §2 step 1: empty impacts & no scout → zero model calls,
                    // but still a successful run for this language: reset its
                    // failure/follow-up streaks and record this run/merge.
                    await ApplyRunOutcomeToStateAsync(branchLanguage.Id, runId, currentCommitId, needsFollowUp: false, cancellationToken);
                    succeededLanguageIds.Add(branchLanguage.Id);
                    continue;
                }

                currentLanguageId = branchLanguage.Id;
                _logger.LogInformation(
                    "Updating wiki for language {LanguageCode}. RepositoryId: {RepositoryId}, AffectedPages: {AffectedPagesCount}",
                    branchLanguage.LanguageCode, repositoryId, impacts.Count);

                var pageResult = await _wikiGenerator.IncrementalUpdatePagesAsync(
                    workspace,
                    branchLanguage,
                    changedPaths,
                    impacts,
                    runId,
                    cancellationToken);

                affectedPagesCount += pageResult.PagesWritten;
                needsFollowUp |= pageResult.NeedsFollowUp;
                hasUnhandledOrphans |= pageResult.HasUnhandledOrphans;

                await ApplyRunOutcomeToStateAsync(branchLanguage.Id, runId, currentCommitId, pageResult.NeedsFollowUp, cancellationToken, pagesWritten: pageResult.PagesWritten, hasUnhandledOrphans: pageResult.HasUnhandledOrphans);

                if (repository.GenerateSkill)
                {
                    await _skillMarkdownBuilder.RefreshSkillMarkdownAsync(
                        _context,
                        repository,
                        branch,
                        branchLanguage,
                        cancellationToken);
                }

                // Clear only after skill generation: a failure there must be
                // recorded against this language alone, not every language (F-3).
                currentLanguageId = null;
                succeededLanguageIds.Add(branchLanguage.Id);
                updatedLanguagesCount++;
            }

            if (hasUnhandledOrphans)
            {
                // Distinct from a cap deferral: an orphan addition is still
                // represented by no generated page (permanent-orphan risk),
                // so withhold the baseline and requeue, with a diagnostic
                // that separates it from ordinary beyond-cap follow-ups.
                _logger.LogWarning(
                    "Withholding baseline advance for unhandled orphan additions (not a cap deferral). RepositoryId: {RepositoryId}, CurrentCommit: {CurrentCommit}, NeedsFollowUp: {NeedsFollowUp}",
                    repositoryId, currentCommitId, needsFollowUp);
                await EnqueueFollowUpTaskAsync(repository, branch, currentCommitId, changedPaths, task?.Id, cancellationToken);
            }
            else if (needsFollowUp)
            {
                // Do not advance the baseline past capped (Skipped) pages and do
                // not rely on a future unrelated commit to requeue them: enqueue
                // a follow-up task now. At the un-advanced baseline the follow-up
                // re-derives the full change set (or its verified ping set) and
                // the pending-skipped load can still find the Skipped rows.
                await EnqueueFollowUpTaskAsync(repository, branch, currentCommitId, changedPaths, task?.Id, cancellationToken);
            }
            else
            {
                await AdvanceBranchStateAsync(repository, branch, currentCommitId, cancellationToken);
            }

            await RotatePublicReadCacheAsync(repository, cancellationToken);

            await NotifySubscribersSafelyAsync(
                repository,
                branch,
                new UpdateCheckResult
                {
                    NeedsUpdate = true,
                    PreviousCommitId = previousCommitId,
                    CurrentCommitId = currentCommitId,
                    ChangedFiles = changedFiles
                },
                cancellationToken);

            stopwatch.Stop();

            _logger.LogInformation(
                "Incremental update completed. RepositoryId: {RepositoryId}, ChangedFiles: {ChangedFilesCount}, AffectedPages: {AffectedPagesCount}, UpdatedLanguages: {UpdatedLanguagesCount}, NeedsFollowUp: {NeedsFollowUp}, Duration: {Duration}ms",
                repositoryId, changedFiles.Length, affectedPagesCount, updatedLanguagesCount, needsFollowUp, stopwatch.ElapsedMilliseconds);

            return new IncrementalUpdateResult
            {
                Success = true,
                PreviousCommitId = previousCommitId,
                CurrentCommitId = currentCommitId,
                ChangedFilesCount = changedFiles.Length,
                UpdatedDocumentsCount = affectedPagesCount,
                RunId = runId,
                AffectedPagesCount = affectedPagesCount,
                NeedsFollowUp = needsFollowUp,
                Duration = stopwatch.Elapsed
            };
        }
        catch (Exception ex)
        {
            stopwatch.Stop();
            _logger.LogError(ex,
                "Incremental update failed. RepositoryId: {RepositoryId}, BranchId: {BranchId}, Duration: {Duration}ms",
                repositoryId, branchId, stopwatch.ElapsedMilliseconds);

            // AC-ATOMIC: the branch baseline never advances on failure; the ledger and
            // state rows record the failure so retries converge and the escalation
            // threshold counts consecutive misses (DESIGN §3.1.1 / §4.1).
            if (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
            {
                var failureLanguageIds = currentLanguageId is not null
                    ? new List<string> { currentLanguageId }
                    : knownLanguageIds.Count > 0
                        ? knownLanguageIds.Where(id => !succeededLanguageIds.Contains(id)).ToList()
                        : null;
                await RecordRunFailureSafelyAsync(branchId, ex.Message, cancellationToken, failureLanguageIds);
            }

            return new IncrementalUpdateResult
            {
                Success = false,
                ErrorMessage = ex.Message,
                Duration = stopwatch.Elapsed
            };
        }
    }

    /// <inheritdoc />
    public async Task<string> TriggerManualUpdateAsync(
        string repositoryId,
        string branchId,
        CancellationToken cancellationToken = default)
    {
        _logger.LogInformation(
            "Manual update triggered. RepositoryId: {RepositoryId}, BranchId: {BranchId}",
            repositoryId, branchId);

        var existingTask = await _context.IncrementalUpdateTasks
            .Where(t => !t.IsDeleted &&
                        t.RepositoryId == repositoryId &&
                        t.BranchId == branchId &&
                        (t.Status == IncrementalUpdateStatus.Pending
                            || t.Status == IncrementalUpdateStatus.Processing))
            .FirstOrDefaultAsync(cancellationToken);

        if (existingTask != null)
        {
            _logger.LogInformation(
                "Existing task found. TaskId: {TaskId}, Status: {Status}",
                existingTask.Id, existingTask.Status);
            return existingTask.Id;
        }

        var activeBranchGenerationTask = await _context.BranchGenerationTasks
            .AnyAsync(t => !t.IsDeleted &&
                           t.RepositoryId == repositoryId &&
                           t.BranchId == branchId &&
                           (t.Status == BranchGenerationTaskStatus.Pending ||
                            t.Status == BranchGenerationTaskStatus.Processing),
                cancellationToken);

        if (activeBranchGenerationTask)
        {
            throw new InvalidOperationException("该分支已有 full generation 任务正在排队或处理中");
        }

        var branch = await _context.RepositoryBranches
            .FirstOrDefaultAsync(b => b.Id == branchId && !b.IsDeleted, cancellationToken);

        var task = new IncrementalUpdateTask
        {
            Id = Guid.NewGuid().ToString(),
            RepositoryId = repositoryId,
            BranchId = branchId,
            PreviousCommitId = branch?.LastCommitId,
            Status = IncrementalUpdateStatus.Pending,
            Priority = _options.ManualTriggerPriority,
            IsManualTrigger = true,
            CreatedAt = DateTime.UtcNow
        };

        _context.IncrementalUpdateTasks.Add(task);
        await _context.SaveChangesAsync(cancellationToken);

        _logger.LogInformation(
            "Manual update task created. TaskId: {TaskId}, Priority: {Priority}",
            task.Id, task.Priority);

        return task.Id;
    }

    /// <inheritdoc />
    public async Task<string> TriggerMergePingAsync(
        string repositoryId,
        string branchId,
        string mergeSha,
        IReadOnlyList<ChangedPath>? changedPaths,
        string? source,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(mergeSha))
        {
            throw new ArgumentException("mergeSha is required", nameof(mergeSha));
        }

        if (mergeSha.Trim().Length > 40)
        {
            throw new ArgumentException("mergeSha length cannot exceed 40", nameof(mergeSha));
        }

        // F-9: bound the persisted ping payload before serialization.
        if (changedPaths is { Count: > MaxMergePingChangedPaths })
        {
            throw new ArgumentException($"changedPaths count cannot exceed {MaxMergePingChangedPaths}", nameof(changedPaths));
        }

        if (changedPaths is not null && changedPaths.Any(p =>
                p is null
                || p.Path is { Length: > MaxMergePingPathLength }
                || p.OldPath is { Length: > MaxMergePingPathLength }))
        {
            throw new ArgumentException($"changed path length cannot exceed {MaxMergePingPathLength}", nameof(changedPaths));
        }

        if (source is { Length: > MaxMergePingSourceLength })
        {
            throw new ArgumentException($"source length cannot exceed {MaxMergePingSourceLength}", nameof(source));
        }

        _logger.LogInformation(
            "Merge ping received. RepositoryId: {RepositoryId}, BranchId: {BranchId}, MergeSha: {MergeSha}, ChangedPaths: {ChangedPathsCount}, Source: {Source}",
            repositoryId, branchId, mergeSha, changedPaths?.Count ?? 0, source ?? "unknown");

        // Idempotence: one task per (branch, mergeSha) — duplicate pings return the
        // existing task id and create zero new rows (DESIGN §5.1 / AC-TRIGGER).
        var normalizedSha = mergeSha.Trim().ToLowerInvariant();
        var existing = await _context.IncrementalUpdateTasks
            .FirstOrDefaultAsync(t => !t.IsDeleted
                                      && t.RepositoryId == repositoryId
                                      && t.BranchId == branchId
                                      && t.MergeCommitSha == normalizedSha,
                cancellationToken);

        if (existing != null)
        {
            // F-5: never discard a richer incoming payload — union it into the
            // existing task whether it is finished or still Pending/Processing.
            string? mergedJson = null;
            var payloadChanged = false;
            if (changedPaths is { Count: > 0 })
            {
                var existingPaths = WikiImpactMapper.DeserializeChangedPaths(existing.ChangedPathsJson);
                var merged = MergeChangedPathSets(existingPaths, changedPaths);
                mergedJson = WikiImpactMapper.SerializeChangedPaths(merged);
                payloadChanged = !ChangedPathSetsEqual(existingPaths, merged);
            }

            if (existing.Status is IncrementalUpdateStatus.Completed or IncrementalUpdateStatus.Failed)
            {
                // F-12: an identical replay must not requeue a finished task;
                // only a richer payload earns reprocessing.
                if (payloadChanged)
                {
                    existing.Status = IncrementalUpdateStatus.Pending;
                    existing.CompletedAt = null;
                    existing.ErrorMessage = null;
                    existing.UpdatedAt = DateTime.UtcNow;
                    existing.ChangedPathsJson = mergedJson;
                    await _context.SaveChangesAsync(cancellationToken);
                    _logger.LogInformation("Duplicate merge ping requeued finished task with enriched payload. TaskId: {TaskId}", existing.Id);
                }
                else
                {
                    _logger.LogInformation("Duplicate merge ping with identical payload; finished task not requeued. TaskId: {TaskId}, Status: {Status}", existing.Id, existing.Status);
                }
            }
            else if (payloadChanged)
            {
                existing.ChangedPathsJson = mergedJson;
                existing.UpdatedAt = DateTime.UtcNow;
                await _context.SaveChangesAsync(cancellationToken);
                _logger.LogInformation("Duplicate merge ping enriched pending task. TaskId: {TaskId}, Status: {Status}", existing.Id, existing.Status);
            }
            else
            {
                _logger.LogInformation("Duplicate merge ping; reusing task. TaskId: {TaskId}, Status: {Status}", existing.Id, existing.Status);
            }

            return existing.Id;
        }

        var branch = await _context.RepositoryBranches
            .FirstOrDefaultAsync(b => b.Id == branchId && b.RepositoryId == repositoryId && !b.IsDeleted,
                cancellationToken);
        if (branch is null)
        {
            throw new InvalidOperationException($"Branch not found. RepositoryId: {repositoryId}, BranchId: {branchId}");
        }

        var task = new IncrementalUpdateTask
        {
            Id = Guid.NewGuid().ToString(),
            RepositoryId = repositoryId,
            BranchId = branchId,
            PreviousCommitId = branch.LastCommitId,
            MergeCommitSha = normalizedSha,
            ChangedPathsJson = changedPaths is { Count: > 0 }
                ? WikiImpactMapper.SerializeChangedPaths(changedPaths)
                : null,
            Status = IncrementalUpdateStatus.Pending,
            Priority = _options.ManualTriggerPriority,
            IsManualTrigger = false,
            CreatedAt = DateTime.UtcNow
        };

        _context.IncrementalUpdateTasks.Add(task);
        try
        {
            await _context.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateException)
        {
            // Concurrent duplicate ping won the unique (RepositoryId,BranchId,MergeCommitSha) index.
            if (_context is DbContext db) { db.ChangeTracker.Clear(); }
            var winner = await _context.IncrementalUpdateTasks
                .AsNoTracking()
                .FirstOrDefaultAsync(t => !t.IsDeleted && t.RepositoryId == repositoryId && t.BranchId == branchId && t.MergeCommitSha == normalizedSha, cancellationToken);
            if (winner is not null)
            {
                return winner.Id;
            }

            throw;
        }

        _logger.LogInformation(
            "Merge-ping task created. TaskId: {TaskId}, ThinPing: {IsThin}",
            task.Id, task.ChangedPathsJson is null);

        return task.Id;
    }

    /// <inheritdoc />
    public async Task<bool> RecordDriftAsync(
        string repositoryId,
        string branchId,
        string reason,
        string recordedBy,
        CancellationToken cancellationToken = default)
    {
        // F-4: drift is per-branch; never fan out to every branch.
        if (string.IsNullOrWhiteSpace(branchId))
        {
            return false;
        }

        var branchLanguageIds = await _context.BranchLanguages
            .Where(bl => bl.RepositoryBranchId == branchId && !bl.IsDeleted)
            .Select(bl => bl.Id)
            .ToListAsync(cancellationToken);

        if (branchLanguageIds.Count == 0)
        {
            return false;
        }

        foreach (var branchLanguageId in branchLanguageIds)
        {
            await _recordService.RecordDriftAsync(branchLanguageId, reason, recordedBy, cancellationToken);
        }

        _logger.LogInformation(
            "External drift recorded. RepositoryId: {RepositoryId}, BranchId: {BranchId}, Reason: {Reason}, By: {RecordedBy}",
            repositoryId, branchId, reason, recordedBy);

        return true;
    }

    /// <summary>
    /// Escalates a branch with recorded drift to the full-regeneration operator path
    /// (DESIGN §3.2): enqueue full generation, clear the state rows, complete the
    /// incremental task without running the incremental engine.
    /// </summary>
    private async Task<IncrementalUpdateResult> EscalateDriftToFullRegenAsync(
        Repository repository,
        RepositoryBranch branch,
        List<WikiRegenerationState> driftedStates,
        Stopwatch stopwatch,
        CancellationToken cancellationToken)
    {
        var driftReason = driftedStates.FirstOrDefault(s => !string.IsNullOrEmpty(s.DriftReason))?.DriftReason
                          ?? "unknown";

        _logger.LogWarning(
            "Recorded drift on branch; escalating incremental task to full regeneration. RepositoryId: {RepositoryId}, BranchId: {BranchId}, Reason: {DriftReason}",
            repository.Id, branch.Id, driftReason);

        if (_branchGenerationTaskService is null)
        {
            return new IncrementalUpdateResult
            {
                Success = false,
                ErrorMessage = $"Recorded drift ({driftReason}) but full-regeneration service is unavailable"
            };
        }

        var enqueueResult = await _branchGenerationTaskService.EnqueueFullGenerationAsync(
            repository.Id,
            branch.Id,
            requestedBy: "drift:" + driftReason,
            // F-4: drift escalation is not a manual trigger — do not starve
            // interactive work at ManualTriggerPriority.
            priority: 0,
            cancellationToken: cancellationToken);

        if (!enqueueResult.Success && enqueueResult.ErrorCode is not "BRANCH_GENERATION_ACTIVE")
        {
            _logger.LogError(
                "Drift escalation failed to enqueue full generation. RepositoryId: {RepositoryId}, BranchId: {BranchId}, ErrorCode: {ErrorCode}",
                repository.Id, branch.Id, enqueueResult.ErrorCode);
            return new IncrementalUpdateResult
            {
                Success = false,
                ErrorMessage = $"Drift escalation enqueue failed: {enqueueResult.ErrorCode ?? enqueueResult.ErrorMessage}"
            };
        }

        // F-5: escalation is not a successful incremental run, so streaks are
        // intentionally not reset here; the drift flag (and its gating) is
        // retained until the enqueued full generation completes.

        // Drift flag is intentionally NOT cleared here: it clears only when the
        // enqueued full generation completes successfully (RepositoryBranchProcessor),
        // so a failed/cancelled full task retains the drift signal.

        stopwatch.Stop();
        return new IncrementalUpdateResult
        {
            Success = true,
            PreviousCommitId = branch.LastCommitId,
            ChangedFilesCount = 0,
            UpdatedDocumentsCount = 0,
            EscalatedToFullRegen = true,
            Duration = stopwatch.Elapsed
        };
    }

    /// <summary>
    /// Post-run state maintenance for one language: success clears the failure streak,
    /// records the run, and escalates two consecutive NeedsFollowUp runs to drift
    /// (DESIGN §2 step 3 / §3.1.1 / §3.3).
    /// </summary>
    /// <summary>Only a capped run that made no progress counts toward drift
    /// escalation. A run that wrote pages (e.g. 25 impacted pages at cap 12:
    /// 12 written, 12 more on the follow-up) is draining normally and must
    /// not be recorded as drift and downgraded to unrestricted full
    /// regeneration. Unhandled-orphan follow-ups never count: an orphan is
    /// attacker-controlled input (a dropped new file), and counting it would
    /// deterministically escalate confined scoped generation to unrestricted
    /// full regeneration.</summary>
    internal static bool IsFollowUpStall(bool needsFollowUp, int pagesWritten)
        => IsFollowUpStall(needsFollowUp, pagesWritten, hasUnhandledOrphans: false);

    internal static bool IsFollowUpStall(bool needsFollowUp, int pagesWritten, bool hasUnhandledOrphans)
    {
        // Unhandled orphans count too: exempting them livelocked forever
        // (baseline withheld, follow-up re-enqueued, never escalated).
        // Zero-write follow-ups now escalate to drift/full regen in 2 runs,
        // which is the terminal path for an orphan the scout cannot represent.
        _ = hasUnhandledOrphans;
        return needsFollowUp && pagesWritten == 0;
    }

    /// <summary>F-5: drift escalation once consecutive failures reach the configured threshold.</summary>
    internal static bool IsDriftEscalationThresholdReached(int consecutiveFailures, int threshold) =>
        threshold > 0 && consecutiveFailures >= threshold;

    private async Task ApplyRunOutcomeToStateAsync(
        string branchLanguageId,
        string runId,
        string currentCommitId,
        bool needsFollowUp,
        CancellationToken cancellationToken,
        int pagesWritten = 0,
        bool hasUnhandledOrphans = false)
    {
        try
        {
            // Create the state row on a fresh branch-language so streaks,
            // LastIncremental* and drift escalation are recorded from run 1.
            var state = await _recordService.GetOrCreateStateAsync(branchLanguageId, cancellationToken);
            state.LastIncrementalRunId = runId;
            state.LastIncrementalMergeSha = currentCommitId;
            state.ConsecutiveFailures = 0;

            if (IsFollowUpStall(needsFollowUp, pagesWritten, hasUnhandledOrphans))
            {
                state.NeedsFollowUpCount++;
                if (state.NeedsFollowUpCount >= 2 && !state.DriftFlag)
                {
                    state.DriftFlag = true;
                    state.DriftReason = "follow-up-escalation";
                    state.DriftRecordedAt = DateTime.UtcNow;
                    state.DriftRecordedBy = "internal:detector";
                    _logger.LogWarning(
                        "Two consecutive capped runs recorded drift; next task escalates to full regeneration. BranchLanguageId: {BranchLanguageId}",
                        branchLanguageId);
                }
            }
            else
            {
                state.NeedsFollowUpCount = 0;
            }

            state.UpdateTimestamp();
            await _context.SaveChangesAsync(cancellationToken);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex,
                "Failed to update regeneration state. BranchLanguageId: {BranchLanguageId}", branchLanguageId);
        }
    }

    /// <summary>
    /// Failure accounting for the drift threshold (DESIGN §3.1.1). Best-effort: a
    /// failed bookkeeping write must not mask the original failure.
    /// </summary>
    private async Task RecordRunFailureSafelyAsync(
        string branchId,
        string error,
        CancellationToken cancellationToken,
        IReadOnlyList<string>? onlyLanguageIds = null)
    {
        try
        {
            // F-6: empty/null means the failure happened before any language was
            // attempted (workspace/diff/leaf-load) — count every branch language
            // instead of silently skipping the streak. A non-empty list is the
            // single language that actually failed.

            // Drop possibly-failed tracked entities from the original exception.
            if (_context is DbContext dbContext)
            {
                dbContext.ChangeTracker.Clear();
            }

            // null = failure before any language was identified (all languages);
            // an empty list = every attempted language already succeeded.
            var branchLanguageIds = onlyLanguageIds is not null
                ? onlyLanguageIds.ToList()
                : await _context.BranchLanguages
                    .Where(bl => bl.RepositoryBranchId == branchId && !bl.IsDeleted)
                    .Select(bl => bl.Id)
                    .ToListAsync(CancellationToken.None);

            foreach (var branchLanguageId in branchLanguageIds)
            {
                var state = await _recordService.GetOrCreateStateAsync(branchLanguageId, CancellationToken.None);
                if (!IsAttackerControllableScopedFailure(error)) state.ConsecutiveFailures++;
                if (!IsAttackerControllableScopedFailure(error) && IsDriftEscalationThresholdReached(state.ConsecutiveFailures, _options.DriftEscalationFailureThreshold) && !state.DriftFlag)
                {
                    state.DriftFlag = true;
                    state.DriftReason = "failure-escalation";
                    state.DriftRecordedAt = DateTime.UtcNow;
                    state.DriftRecordedBy = "internal:detector";
                    _logger.LogWarning(
                        "Consecutive failure threshold reached; recording drift for full-regeneration escalation. BranchLanguageId: {BranchLanguageId}, ConsecutiveFailures: {Count}",
                        branchLanguageId, state.ConsecutiveFailures);
                }
                _logger.LogWarning(
                    "Incremental run failed. BranchLanguageId: {BranchLanguageId}, ConsecutiveFailures: {Count}, LastError: {Error}",
                    branchLanguageId, state.ConsecutiveFailures, error);

                state.UpdateTimestamp();
                try
                {
                    await _context.SaveChangesAsync(CancellationToken.None);
                }
                catch (Exception saveEx)
                {
                    _logger.LogWarning(saveEx, "Failed to persist failure streak for BranchLanguageId: {BranchLanguageId}", branchLanguageId);
                    if (_context is DbContext db) { db.ChangeTracker.Clear(); }
                }
            }
        }
        catch (Exception bookkeepingEx)
        {
            _logger.LogWarning(bookkeepingEx,
                "Failed to record incremental failure streak. BranchId: {BranchId}", branchId);
        }
    }

    /// <summary>
    /// DESIGN §3.1.4 hash-ledger detector: content moved on a page the last run wrote
    /// (and nothing since) means an out-of-band mutation of the wiki store.
    /// </summary>
    private async Task DetectOutOfBandMutationAsync(
        List<BranchLanguage> branchLanguages,
        Dictionary<string, IReadOnlyList<PageImpact>> impactsByLanguage,
        CancellationToken cancellationToken)
    {
        foreach (var branchLanguage in branchLanguages)
        {
            var state = await _context.WikiRegenerationStates
                .FirstOrDefaultAsync(s => !s.IsDeleted && s.BranchLanguageId == branchLanguage.Id, cancellationToken);

            if (state?.DriftFlag == true)
            {
                continue;
            }

            // Pages about to be regenerated legitimately for this merge are exempt:
            // their content moving since the last run is expected work, not drift.
            var impactedPaths = impactsByLanguage.TryGetValue(branchLanguage.Id, out var impacts)
                ? impacts.Select(i => i.CatalogPath).ToHashSet(StringComparer.Ordinal)
                : new HashSet<string>(StringComparer.Ordinal);
            var impactedPathList = impactedPaths.ToList();

            // F-3: latest Written row per page across ALL runs, not only the
            // last run — a mutation of a page written in an earlier run (or
            // never in the last run) must still be detected. PruneLedgerAsync
            // preserves these latest-per-page rows.
            // F-7: set-based latest-per-page (DB-side GROUP BY/MAX, then one
            // joined fetch of those rows and one bulk content fetch) instead
            // of loading every retained row and querying per page.
            // F-6: exclude impacted pages in the database (NOT IN) instead of
            // materializing every Written page's latest row and filtering here.
            var latestPerPage = await _context.WikiPageGenerationRecords
                .AsNoTracking()
                .Where(r => !r.IsDeleted
                            && r.BranchLanguageId == branchLanguage.Id
                            && r.Status == WikiPageGenerationRecordStatus.Written
                            && r.AfterContentSha256 != null
                            && (impactedPathList.Count == 0 || !impactedPathList.Contains(r.CatalogPath)))
                .GroupBy(r => r.CatalogPath)
                .Select(g => new { CatalogPath = g.Key, Latest = g.Max(r => r.CreatedAt) })
                .ToListAsync(cancellationToken);

            var candidates = latestPerPage
                .Where(l => !impactedPaths.Contains(l.CatalogPath))
                .ToList();
            if (candidates.Count == 0)
            {
                continue;
            }

            var candidatePaths = candidates.Select(c => c.CatalogPath).ToList();
            var writtenRows = await _context.WikiPageGenerationRecords
                .AsNoTracking()
                .Where(r => !r.IsDeleted
                            && r.BranchLanguageId == branchLanguage.Id
                            && r.Status == WikiPageGenerationRecordStatus.Written
                            && r.AfterContentSha256 != null
                            && candidatePaths.Contains(r.CatalogPath))
                .Join(candidates,
                    r => new { r.CatalogPath, r.CreatedAt },
                    l => new { l.CatalogPath, CreatedAt = l.Latest },
                    (r, _) => new { r.CatalogPath, r.AfterContentSha256 })
                .ToListAsync(cancellationToken);

            var contents = await _context.DocCatalogs
                .AsNoTracking()
                .Where(c => c.BranchLanguageId == branchLanguage.Id && candidatePaths.Contains(c.Path) && !c.IsDeleted)
                .Join(_context.DocFiles.Where(d => !d.IsDeleted),
                    catalog => catalog.DocFileId,
                    doc => doc.Id,
                    (catalog, doc) => new { catalog.Path, doc.Content })
                .ToListAsync(cancellationToken);
            var groupedContents = contents.GroupBy(c => c.Path, StringComparer.Ordinal).ToList();
            var contentByPath = groupedContents.ToDictionary(g => g.Key, g => g.First().Content, StringComparer.Ordinal);
            var ambiguousPaths = groupedContents.Where(g => g.Select(c => c.Content).Distinct(StringComparer.Ordinal).Count() > 1).Select(g => g.Key).ToHashSet(StringComparer.Ordinal);

            foreach (var row in writtenRows)
            {
                var currentSha = contentByPath.GetValueOrDefault(row.CatalogPath);

                if (ambiguousPaths.Contains(row.CatalogPath)
                    || (currentSha is not null
                    && !string.Equals(row.AfterContentSha256, WikiContentHash.Sha256Hex(currentSha), StringComparison.Ordinal)))
                {
                    // F-12: hash-ledger inconsistency is a recorded-drift
                    // trigger (Phase 192 docs): record drift so the next
                    // pickup escalates to full regeneration, instead of
                    // re-logging the mismatch on every subsequent run.
                    _logger.LogWarning(
                        "Hash-ledger mismatch: recording drift. BranchLanguageId: {BranchLanguageId}, Path: {Path}",
                        branchLanguage.Id, row.CatalogPath);
                    var driftReason = $"hash-ledger-mismatch:{row.CatalogPath}";
                    if (driftReason.Length > 500) driftReason = driftReason[..500];
                    await _recordService.RecordDriftAsync(branchLanguage.Id, driftReason, "internal:detector", cancellationToken);
                    break;
                }
            }
        }
    }

    /// <summary>
    /// Rotates the public-read cache version key after a successful publish so readers
    /// stop seeing ≤2-minute-stale pages (DESIGN §4.5).
    /// </summary>
    private async Task RotatePublicReadCacheAsync(Repository repository, CancellationToken cancellationToken)
    {
        if (_cache is null)
        {
            return;
        }

        try
        {
            await _cache.SetAsync(
                RepositoryPublicReadCache.BuildVersionKey(repository.OrgName, repository.RepoName),
                Guid.NewGuid().ToString("N"),
                new CacheEntryOptions
                {
                    AbsoluteExpirationRelativeToNow = RepositoryPublicReadCache.VersionTtl
                },
                cancellationToken);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex,
                "Failed to rotate repository cache version. RepositoryId: {RepositoryId}", repository.Id);
        }
    }

    private async Task<List<ChangedPath>> LoadPendingSkippedChangedPathsAsync(
        IReadOnlyList<string> branchLanguageIds,
        string? currentCommitId,
        string? previousCommitId,
        CancellationToken cancellationToken)
    {
        var result = new List<ChangedPath>();
        if (string.IsNullOrEmpty(currentCommitId) || branchLanguageIds.Count == 0)
        {
            return result;
        }

        // F-2: key on the withheld baseline, not only the exact tip. Rows
        // from a capped run carry PreviousCommitSha == the (unadvanced)
        // baseline, so they stay pending when a newer merge moves the tip;
        // MergeCommitSha == current covers the exact-tip case.
        var skippedRows = await _context.WikiPageGenerationRecords
            .AsNoTracking()
            .Where(r => !r.IsDeleted
                        && r.Status == WikiPageGenerationRecordStatus.Skipped
                        && (r.MergeCommitSha == currentCommitId
                            || (previousCommitId != null && r.PreviousCommitSha == previousCommitId))
                        && branchLanguageIds.Contains(r.BranchLanguageId)
                        && r.ChangedPathsJson != null)
            .Select(r => new { r.CatalogPath, r.ChangedPathsJson! })
            .ToListAsync(cancellationToken);

        if (skippedRows.Count == 0)
        {
            return result;
        }

        // Exclude pages already Written for this exact tip (like
        // SelectWrittenPathsForTip): chain-wide exclusion dropped a page
        // written at an older tip whose source changed again at this tip.
        var writtenPaths = new HashSet<string>(
            await _context.WikiPageGenerationRecords
                .AsNoTracking()
                .Where(r => !r.IsDeleted
                            && r.Status == WikiPageGenerationRecordStatus.Written
                            && r.MergeCommitSha == currentCommitId
                            && branchLanguageIds.Contains(r.BranchLanguageId))
                .Select(r => r.CatalogPath)
                .ToListAsync(cancellationToken),
            StringComparer.OrdinalIgnoreCase);

        // F-11: do not union Written pages' paths back in. Their full-run
        // ChangedPathsJson re-added the first cap's paths when the tip moved,
        // re-selecting already-written pages ahead of the beyond-cap pages.
        // Written pages are re-selected by the cumulative baseline->tip diff
        // (or excluded baseline-chain-wide in the generator) as appropriate.
        var jsons = skippedRows
            .Where(r => !writtenPaths.Contains(r.CatalogPath))
            .Select(r => r.ChangedPathsJson)
            .Distinct()
            .ToList();

        foreach (var json in jsons)
        {
            result.AddRange(WikiImpactMapper.DeserializeChangedPaths(json));
        }

        return result;
    }

    internal static IReadOnlyList<ChangedPath> MergeChangedPathSets(
        IReadOnlyList<ChangedPath> existing, IReadOnlyList<ChangedPath> incoming)
    {
        // Key by path only: a later ping supersedes an earlier status for the
        // same path (Deleted beats Modified), never resurrecting both.
        var indexByPath = new Dictionary<string, int>(StringComparer.Ordinal);
        var result = new List<ChangedPath>();
        foreach (var p in existing.Concat(incoming))
        {
            if (p is null) continue;
            var key = WikiCatalogLeaf.NormalizePath(p.Path);
            if (indexByPath.TryGetValue(key, out var idx)) result[idx] = p;
            else { indexByPath[key] = result.Count; result.Add(p); }
        }
        return result;
    }

    internal static bool ChangedPathSetsEqual(
        IReadOnlyList<ChangedPath> left, IReadOnlyList<ChangedPath> right)
    {
        static string Key(ChangedPath p) =>
            $"{WikiCatalogLeaf.NormalizePath(p.Path)}\n{(int)p.Status}\n{WikiCatalogLeaf.NormalizePath(p.OldPath ?? string.Empty)}";
        return new HashSet<string>(left.Where(p => p is not null).Select(Key), StringComparer.Ordinal)
            .SetEquals(right.Where(p => p is not null).Select(Key));
    }

    /// <summary>Scoped-content failures are attacker-controllable (crafted names,
    /// unreadable symlinks): they must never count toward drift escalation to
    /// unrestricted full regeneration.</summary>
    internal static bool IsAttackerControllableScopedFailure(string? error)
    {
        if (string.IsNullOrWhiteSpace(error)) return false;
        string[] markers = ["no readable attributed source", "symlink target outside", "outside its attributed source set", "outside this page's attributed source set", "no attributed source provenance", "source-unreadable-symlink", "produced no attributed source provenance", "wrote no document", "did not persist a write", "WriteDoc did not persist content"];
        return markers.Any(m => error.Contains(m, StringComparison.OrdinalIgnoreCase));
    }

    private async Task EnqueueFollowUpTaskAsync(
        Repository repository,
        RepositoryBranch branch,
        string currentCommitId,
        IReadOnlyList<ChangedPath> changedPaths,
        string? currentTaskId,
        CancellationToken cancellationToken)
    {
        // F-3: exclude the currently executing ping/follow-up task itself.
        var alreadyPending = await _context.IncrementalUpdateTasks
            .AnyAsync(t => !t.IsDeleted
                           && t.RepositoryId == repository.Id
                           && t.BranchId == branch.Id
                           && t.MergeCommitSha == currentCommitId
                           && t.Id != currentTaskId
                           && (t.Status == IncrementalUpdateStatus.Pending
                               || t.Status == IncrementalUpdateStatus.Processing),
                cancellationToken);
        if (alreadyPending)
        {
            return;
        }

        var newTask = new IncrementalUpdateTask
        {
            Id = Guid.NewGuid().ToString(),
            RepositoryId = repository.Id,
            BranchId = branch.Id,
            PreviousCommitId = branch.LastCommitId,
            MergeCommitSha = currentCommitId,
            ChangedPathsJson = changedPaths.Count > 0
                ? WikiImpactMapper.SerializeChangedPaths(changedPaths)
                : null,
            Status = IncrementalUpdateStatus.Pending,
            Priority = 0,
            IsManualTrigger = false,
            CreatedAt = DateTime.UtcNow
        };
        _context.IncrementalUpdateTasks.Add(newTask);
        try
        {
            await _context.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateException)
        {
            // Unique (RepositoryId,BranchId,MergeCommitSha) index: the executing
            // ping task holds this SHA — requeue that row as the follow-up.
            // Detach only the failed insert; Clear() would detach Repository/Branch/state tracked earlier.
            if (_context is DbContext db)
            {
                var entry = db.ChangeTracker.Entries<IncrementalUpdateTask>().FirstOrDefault(e => ReferenceEquals(e.Entity, newTask));
                if (entry is not null) entry.State = EntityState.Detached;
            }
            var existing = await _context.IncrementalUpdateTasks
                .FirstOrDefaultAsync(t => !t.IsDeleted && t.RepositoryId == repository.Id
                    && t.BranchId == branch.Id && t.MergeCommitSha == currentCommitId, CancellationToken.None);
            if (existing is null) throw;
            existing.Status = IncrementalUpdateStatus.Pending;
            existing.Priority = 0;
            existing.CompletedAt = null;
            existing.ErrorMessage = null;
            existing.UpdatedAt = DateTime.UtcNow;
            existing.ChangedPathsJson = changedPaths.Count > 0
                ? WikiImpactMapper.SerializeChangedPaths(changedPaths) : existing.ChangedPathsJson;
            await _context.SaveChangesAsync(CancellationToken.None);
        }
        _logger.LogInformation(
            "Enqueued follow-up incremental task for capped pages. RepositoryId: {RepositoryId}, BranchId: {BranchId}, MergeSha: {MergeSha}",
            repository.Id, branch.Id, currentCommitId);
    }

    private async Task AdvanceBranchStateAsync(
        Repository repository,
        RepositoryBranch branch,
        string currentCommitId,
        CancellationToken cancellationToken)
    {
        branch.LastCommitId = currentCommitId;
        branch.LastProcessedAt = DateTime.UtcNow;
        branch.UpdatedAt = DateTime.UtcNow;

        repository.LastUpdateCheckAt = DateTime.UtcNow;
        repository.UpdatedAt = DateTime.UtcNow;

        await _context.SaveChangesAsync(cancellationToken);
    }

    private async Task<RepositoryWorkspace> PrepareWorkspaceWithRetryAsync(
        Repository repository,
        string branchName,
        string? previousCommitId,
        CancellationToken cancellationToken)
    {
        var retryCount = 0;
        Exception? lastException = null;

        while (retryCount < _options.MaxRetryAttempts)
        {
            cancellationToken.ThrowIfCancellationRequested();

            try
            {
                return await _repositoryAnalyzer.PrepareWorkspaceAsync(
                    repository, branchName, previousCommitId, cancellationToken);
            }
            catch (Exception ex)
            {
                lastException = ex;
                retryCount++;

                _logger.LogWarning(ex,
                    "Workspace preparation failed. Attempt {Attempt}/{MaxAttempts}, Repository: {Org}/{Repo}",
                    retryCount, _options.MaxRetryAttempts, repository.OrgName, repository.RepoName);

                if (retryCount < _options.MaxRetryAttempts)
                {
                    if (IsWorkspaceCorrupted(ex))
                    {
                        _logger.LogInformation(
                            "Workspace appears corrupted, cleaning up. Repository: {Org}/{Repo}",
                            repository.OrgName, repository.RepoName);

                        await CleanupCorruptedWorkspaceAsync(repository, branchName, cancellationToken);
                    }

                    var delay = _options.RetryBaseDelayMs * (int)Math.Pow(2, retryCount - 1);
                    _logger.LogInformation(
                        "Retrying in {Delay}ms. Repository: {Org}/{Repo}",
                        delay, repository.OrgName, repository.RepoName);

                    await Task.Delay(delay, cancellationToken);
                }
            }
        }

        throw new InvalidOperationException(
            $"Failed to prepare workspace after {_options.MaxRetryAttempts} attempts",
            lastException);
    }

    private static bool IsWorkspaceCorrupted(Exception ex)
    {
        var message = ex.Message.ToLowerInvariant();
        return message.Contains("corrupt")
               || message.Contains("invalid")
               || message.Contains("not a git repository")
               || message.Contains("bad object")
               || message.Contains("broken");
    }

    private async Task CleanupCorruptedWorkspaceAsync(
        Repository repository,
        string branchName,
        CancellationToken cancellationToken)
    {
        try
        {
            var workspace = new RepositoryWorkspace
            {
                Organization = repository.OrgName,
                RepositoryName = repository.RepoName,
                BranchName = branchName,
                WorkingDirectory = RepositoryWorkspacePath.ForBranch(
                    _analyzerOptions,
                    repository.OrgName,
                    repository.RepoName,
                    branchName)
            };

            await _repositoryAnalyzer.CleanupWorkspaceAsync(workspace, cancellationToken);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex,
                "Failed to cleanup corrupted workspace. Repository: {Org}/{Repo}",
                repository.OrgName, repository.RepoName);
        }
    }

    private async Task NotifySubscribersSafelyAsync(
        Repository repository,
        RepositoryBranch branch,
        UpdateCheckResult checkResult,
        CancellationToken cancellationToken)
    {
        try
        {
            var notification = new RepositoryUpdateNotification
            {
                RepositoryId = repository.Id,
                RepositoryName = $"{repository.OrgName}/{repository.RepoName}",
                BranchName = branch.BranchName,
                Summary = $"Updated with {checkResult.ChangedFiles?.Length ?? 0} changed files",
                ChangedFilesCount = checkResult.ChangedFiles?.Length ?? 0,
                UpdatedAt = DateTime.UtcNow,
                CommitId = checkResult.CurrentCommitId ?? string.Empty
            };

            await _notificationService.NotifySubscribersAsync(notification, cancellationToken);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex,
                "Failed to notify subscribers. RepositoryId: {RepositoryId}",
                repository.Id);
        }
    }
}
