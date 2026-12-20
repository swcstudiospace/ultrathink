using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Moq;
using OpenDeepWiki.Cache.Abstractions;
using OpenDeepWiki.EFCore;
using OpenDeepWiki.Entities;
using OpenDeepWiki.Services.Notifications;
using OpenDeepWiki.Services.Repositories;
using OpenDeepWiki.Services.Wiki;
using Xunit;

namespace OpenDeepWiki.Tests.Services.Repositories;

/// <summary>
/// Phase 192 / KB-42-03: end-to-end service rewiring over the deterministic mapping —
/// ping task → mapped impact → generator receives ONLY affected pages → ledger rows →
/// advance gated (DESIGN §1/§3/§4; AC-MAP, AC-SKIP, AC-IDEM, AC-ATOMIC, AC-DRIFT).
/// Strict mocks + seeded in-memory context, exactly the IncrementalUpdateServiceTests
/// house style. No live model calls.
/// </summary>
public class IncrementalUpdateServiceImpactTests
{
    [Fact]
    public async Task PingTaskWithChangedPaths_GeneratorReceivesOnlyMappedImpacts()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");

        // Fixture catalog: three pages with recorded SourceFiles; only page-1 references
        // the changed path.
        SeedPage(context, language.Id, "1-auth", 1, "doc-auth", content: "auth doc", "src/auth/login.cs");
        SeedPage(context, language.Id, "2-billing", 2, "doc-billing", content: "billing doc", "src/billing/pay.cs");
        SeedPage(context, language.Id, "3-overview", 3, "doc-overview", content: "overview doc", "README.md");

        var taskId = Guid.NewGuid().ToString();
        SeedMergePingTask(context, repository.Id, branch.Id, taskId, "new-sha",
            new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified));
        await context.SaveChangesAsync();

        var analyzer = new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        analyzer
            .Setup(x => x.PrepareWorkspaceAsync(repository, branch.BranchName, "old-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync(Workspace(repository, branch, "old-sha", "new-sha"));
        analyzer
            .Setup(x => x.GetChangedPathsAsync(It.IsAny<RepositoryWorkspace>(), "old-sha", "new-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync([new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified)]);

        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);
        IReadOnlyList<PageImpact>? receivedImpacts = null;
        wikiGenerator
            .Setup(x => x.IncrementalUpdatePagesAsync(
                It.IsAny<RepositoryWorkspace>(),
                It.IsAny<BranchLanguage>(),
                It.IsAny<IReadOnlyList<ChangedPath>>(),
                It.IsAny<IReadOnlyList<PageImpact>>(),
                It.IsAny<string>(),
                It.IsAny<CancellationToken>()))
            .Callback<RepositoryWorkspace, BranchLanguage, IReadOnlyList<ChangedPath>, IReadOnlyList<PageImpact>, string, CancellationToken>(
                (_, _, _, impacts, _, _) => receivedImpacts = impacts)
            .ReturnsAsync(new IncrementalPageUpdateResult { PagesConsidered = 1, PagesWritten = 1 });

        var service = CreateService(context, analyzer, wikiGenerator);

        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);

        Assert.True(result.Success);
        Assert.Equal(1, result.AffectedPagesCount);
        // AC-MAP: exactly one page, the one whose recorded source intersected.
        var impact = Assert.Single(receivedImpacts!);
        Assert.Equal("1-auth", impact.CatalogPath);
        Assert.Equal(ImpactReason.SourceMatch, impact.Reason);
        // AC-ATOMIC (success side): publish gate advanced exactly at end of run.
        Assert.Equal("new-sha", (await context.RepositoryBranches.SingleAsync(b => b.Id == branch.Id)).LastCommitId);
        wikiGenerator.VerifyAll();
    }

    [Fact]
    public async Task ZeroImpactsAndNoScout_GeneratorNeverCalled_BranchStillAdvances()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        SeedPage(context, language.Id, "1-auth", 1, "doc-auth", content: "auth doc", "src/auth/login.cs");

        var taskId = Guid.NewGuid().ToString();
        // docs-only change: page exists but nothing references the changed path, and
        // it is a Modified change so no orphan-addition scout either.
        SeedMergePingTask(context, repository.Id, branch.Id, taskId, "new-sha",
            new ChangedPath("docs/unrelated.md", ChangedPathStatus.Modified));
        await context.SaveChangesAsync();

        var analyzer = StrictAnalyzer(repository, branch, "old-sha", "new-sha");
        analyzer
            .Setup(x => x.GetChangedPathsAsync(It.IsAny<RepositoryWorkspace>(), "old-sha", "new-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync([new ChangedPath("docs/unrelated.md", ChangedPathStatus.Modified)]);
        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);

        var service = CreateService(context, analyzer, wikiGenerator);

        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);

        Assert.True(result.Success);
        Assert.Equal(0, result.AffectedPagesCount);
        Assert.Equal(0, result.UpdatedDocumentsCount);
        // AC-SKIP / DESIGN §2 step 1: zero model calls, yet commit advances.
        Assert.Equal("new-sha", (await context.RepositoryBranches.SingleAsync(b => b.Id == branch.Id)).LastCommitId);
        wikiGenerator.Verify(
            x => x.IncrementalUpdatePagesAsync(
                It.IsAny<RepositoryWorkspace>(), It.IsAny<BranchLanguage>(), It.IsAny<IReadOnlyList<ChangedPath>>(),
                It.IsAny<IReadOnlyList<PageImpact>>(), It.IsAny<string>(), It.IsAny<CancellationToken>()),
            Times.Never);
    }

    [Fact]
    public async Task ReplayOfAppliedMergeSha_IsNoOpWithoutWorkspacePreparation()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "merged-sha");
        SeedBranchLanguage(context, branch.Id, "zh");
        var taskId = Guid.NewGuid().ToString();
        SeedMergePingTask(context, repository.Id, branch.Id, taskId, "merged-sha");
        await context.SaveChangesAsync();

        // AC-IDEM: the replay short-circuit runs before any workspace preparation —
        // a strict analyzer with no setups proves it.
        var analyzer = new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);

        var service = CreateService(context, analyzer, wikiGenerator);

        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);

        Assert.True(result.Success);
        Assert.Equal(0, result.ChangedFilesCount);
        Assert.Equal(taskId, result.RunId);
    }

    [Fact]
    public async Task ReplayResetsStreaks()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "merged-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        context.WikiRegenerationStates.Add(new WikiRegenerationState { Id = Guid.NewGuid().ToString(), BranchLanguageId = language.Id, ConsecutiveFailures = 1, NeedsFollowUpCount = 1 });
        var taskId = Guid.NewGuid().ToString();
        SeedMergePingTask(context, repository.Id, branch.Id, taskId, "merged-sha");
        await context.SaveChangesAsync();
        var service = CreateService(context, new Mock<IRepositoryAnalyzer>(MockBehavior.Strict), new Mock<IWikiGenerator>(MockBehavior.Strict));
        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);
        Assert.True(result.Success);
        var state = await context.WikiRegenerationStates.SingleAsync(s => s.BranchLanguageId == language.Id);
        Assert.Equal(0, state.ConsecutiveFailures);
        Assert.Equal(0, state.NeedsFollowUpCount);
    }

    [Fact]
    public async Task GeneratorFailure_LeavesBranchBaselineUnadvanced_AndRecordsFailureStreak()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        SeedPage(context, language.Id, "1-auth", 1, "doc-auth", content: "auth doc", "src/auth/login.cs");

        var taskId = Guid.NewGuid().ToString();
        SeedMergePingTask(context, repository.Id, branch.Id, taskId, "new-sha",
            new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified));
        await context.SaveChangesAsync();

        var analyzer = StrictAnalyzer(repository, branch, "old-sha", "new-sha");
        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);
        wikiGenerator
            .Setup(x => x.IncrementalUpdatePagesAsync(
                It.IsAny<RepositoryWorkspace>(),
                It.IsAny<BranchLanguage>(),
                It.IsAny<IReadOnlyList<ChangedPath>>(),
                It.IsAny<IReadOnlyList<PageImpact>>(),
                It.IsAny<string>(),
                It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InvalidOperationException("page generation exploded"));

        var service = CreateService(context, analyzer, wikiGenerator);

        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);

        // AC-ATOMIC: failed update never advances the wiki baseline.
        Assert.False(result.Success);
        Assert.Equal("old-sha", (await context.RepositoryBranches.SingleAsync(b => b.Id == branch.Id)).LastCommitId);

        // §3.1.1: failure streak counted; first failure below the drift threshold (2).
        var state = await context.WikiRegenerationStates.SingleAsync(s => s.BranchLanguageId == language.Id);
        Assert.Equal(1, state.ConsecutiveFailures);
        Assert.False(state.DriftFlag);
    }

    [Fact]
    public async Task RecordedDrift_EscalatesToFullRegeneration_IncrementalEngineNeverRuns()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        SeedPage(context, language.Id, "1-auth", 1, "doc-auth", content: "auth doc", "src/auth/login.cs");
        context.WikiRegenerationStates.Add(new WikiRegenerationState
        {
            Id = Guid.NewGuid().ToString(),
            BranchLanguageId = language.Id,
            DriftFlag = true,
            DriftReason = "hash-mismatch",
            DriftRecordedAt = DateTime.UtcNow,
            DriftRecordedBy = "internal:detector"
        });
        var taskId = Guid.NewGuid().ToString();
        SeedMergePingTask(context, repository.Id, branch.Id, taskId, "new-sha",
            new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified));
        await context.SaveChangesAsync();

        // AC-DRIFT: escalation happens before workspace prep; no analyzer calls at all.
        var analyzer = new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);
        var branchTasks = new Mock<IBranchGenerationTaskService>(MockBehavior.Strict);
        branchTasks
            .Setup(x => x.EnqueueFullGenerationAsync(
                repository.Id,
                branch.Id,
                "drift:hash-mismatch",
                0,
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(new BranchGenerationTaskResult(true, new BranchGenerationTask
            {
                Id = Guid.NewGuid().ToString(),
                RepositoryId = repository.Id,
                BranchId = branch.Id
            }));

        var service = CreateService(context, analyzer, wikiGenerator, branchTasks: branchTasks);

        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);

        Assert.True(result.Success);
        Assert.True(result.EscalatedToFullRegen);
        Assert.Equal(0, result.ChangedFilesCount);
        // Drift flag retained until full generation completes successfully.
        var state = await context.WikiRegenerationStates.SingleAsync(s => s.BranchLanguageId == language.Id);
        Assert.True(state.DriftFlag);
        branchTasks.VerifyAll();
    }

    [Fact]
    public async Task TwoConsecutiveFailures_DoNotRecordDriftOnState_RecordsDriftAtThreshold()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        SeedPage(context, language.Id, "1-auth", 1, "doc-auth", content: "auth doc", "src/auth/login.cs");
        var taskId = Guid.NewGuid().ToString();
        SeedMergePingTask(context, repository.Id, branch.Id, taskId, "new-sha",
            new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified));
        await context.SaveChangesAsync();

        var analyzer = StrictAnalyzer(repository, branch, "old-sha", "new-sha");
        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);
        wikiGenerator
            .Setup(x => x.IncrementalUpdatePagesAsync(
                It.IsAny<RepositoryWorkspace>(),
                It.IsAny<BranchLanguage>(),
                It.IsAny<IReadOnlyList<ChangedPath>>(),
                It.IsAny<IReadOnlyList<PageImpact>>(),
                It.IsAny<string>(),
                It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InvalidOperationException("boom"));

        var service = CreateService(context, analyzer, wikiGenerator);

        await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);
        await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);

        var state = await context.WikiRegenerationStates.SingleAsync(s => s.BranchLanguageId == language.Id);
        Assert.Equal(2, state.ConsecutiveFailures);
        // DriftEscalationFailureThreshold (default 2) records drift at threshold.
        Assert.True(state.DriftFlag);
        Assert.Equal("failure-escalation", state.DriftReason);
    }

    [Fact]
    public async Task NeedsFollowUpTwiceConsecutiveRecordsDrift()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        SeedPage(context, language.Id, "1-auth", 1, "doc-auth", content: "auth doc", "src/auth/login.cs");

        var analyzer = StrictAnalyzer(repository, branch, "old-sha", "new-sha");
        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);
        wikiGenerator
            .Setup(x => x.IncrementalUpdatePagesAsync(
                It.IsAny<RepositoryWorkspace>(),
                It.IsAny<BranchLanguage>(),
                It.IsAny<IReadOnlyList<ChangedPath>>(),
                It.IsAny<IReadOnlyList<PageImpact>>(),
                It.IsAny<string>(),
                It.IsAny<CancellationToken>()))
            // F-1: only a capped run that wrote nothing is a stall.
            .ReturnsAsync(new IncrementalPageUpdateResult { PagesConsidered = 20, PagesWritten = 0, PagesSkipped = 20, NeedsFollowUp = true });

        var service = CreateService(context, analyzer, wikiGenerator);
        var taskId1 = Guid.NewGuid().ToString();
        SeedMergePingTask(context, repository.Id, branch.Id, taskId1, "new-sha",
            new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified));
        await context.SaveChangesAsync();

        await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId1);

        var state = await context.WikiRegenerationStates.SingleAsync(s => s.BranchLanguageId == language.Id);
        Assert.Equal(1, state.NeedsFollowUpCount);
        Assert.False(state.DriftFlag);
        // Capped run must not advance past skipped pages; a follow-up task is
        // enqueued so the skipped work is reprocessed without a new commit.
        Assert.Equal("old-sha", (await context.RepositoryBranches.SingleAsync(b => b.Id == branch.Id)).LastCommitId);
        Assert.True(await context.IncrementalUpdateTasks.AnyAsync(t => t.MergeCommitSha == "new-sha"
            && t.Status == IncrementalUpdateStatus.Pending && t.Id != taskId1));

        // Second consecutive follow-up run escalates to recorded drift (§3.3).
        var taskId2 = Guid.NewGuid().ToString();
        SeedMergePingTask(context, repository.Id, branch.Id, taskId2, "newer-sha",
            new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified));
        // Baseline was NOT advanced by the capped first run, so the second
        // run still diffs from old-sha (now to newer-sha).
        analyzer
            .Setup(x => x.PrepareWorkspaceAsync(repository, branch.BranchName, "old-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync(Workspace(repository, branch, "old-sha", "newer-sha"));
        analyzer
            .Setup(x => x.GetChangedPathsAsync(It.IsAny<RepositoryWorkspace>(), "old-sha", "newer-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync([new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified)]);
        await context.SaveChangesAsync();

        await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId2);

        state = await context.WikiRegenerationStates.SingleAsync(s => s.BranchLanguageId == language.Id);
        Assert.Equal(2, state.NeedsFollowUpCount);
        Assert.True(state.DriftFlag);
        Assert.Equal("follow-up-escalation", state.DriftReason);
    }

    [Fact]
    public async Task TriggerMergePingAsync_DuplicateMergeSha_ReturnsSameTask_ZeroNewRows()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        await context.SaveChangesAsync();

        var service = CreateService(context);

        var first = await service.TriggerMergePingAsync(
            repository.Id, branch.Id, "abc123",
            [new ChangedPath("src/a.cs", ChangedPathStatus.Modified)], "ci");
        var second = await service.TriggerMergePingAsync(
            repository.Id, branch.Id, "ABC123",
            [new ChangedPath("src/a.cs", ChangedPathStatus.Modified)], "ci");

        Assert.Equal(first, second);
        Assert.Equal(1, await context.IncrementalUpdateTasks.CountAsync(t => t.BranchId == branch.Id));

        var task = await context.IncrementalUpdateTasks.SingleAsync(t => t.Id == first);
        Assert.Equal("abc123", task.MergeCommitSha); // normalized lowercase
        Assert.NotNull(task.ChangedPathsJson);
        Assert.Equal("old-sha", task.PreviousCommitId);
    }

    [Fact]
    public async Task TriggerMergePingAsync_WithoutChangedPaths_CreatesThinTask()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        await context.SaveChangesAsync();

        var service = CreateService(context);

        var taskId = await service.TriggerMergePingAsync(repository.Id, branch.Id, "deadbeef", null, "operator-curl");

        var task = await context.IncrementalUpdateTasks.SingleAsync(t => t.Id == taskId);
        Assert.Null(task.ChangedPathsJson); // diff fallback flagged by absence (§5.3)
        Assert.Equal("deadbeef", task.MergeCommitSha);
    }

    [Fact]
    public async Task RecordDriftAsync_SetsFlagForEveryBranchLanguage()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        var zh = SeedBranchLanguage(context, branch.Id, "zh");
        var en = SeedBranchLanguage(context, branch.Id, "en");
        await context.SaveChangesAsync();

        var service = CreateService(context);

        var recorded = await service.RecordDriftAsync(repository.Id, branch.Id, "counts-mismatch", "kb-sync-daemon");

        Assert.True(recorded);
        var states = await context.WikiRegenerationStates.Where(s => !s.IsDeleted).ToListAsync();
        Assert.Equal(2, states.Count);
        Assert.All(states, s =>
        {
            Assert.True(s.DriftFlag);
            Assert.Equal("counts-mismatch", s.DriftReason);
            Assert.Equal("kb-sync-daemon", s.DriftRecordedBy);
        });
        Assert.Contains(states, s => s.BranchLanguageId == zh.Id);
        Assert.Contains(states, s => s.BranchLanguageId == en.Id);
    }

    [Fact]
    public async Task SuccessfulRun_AdvancesStateLedgerPointerAndClearsStreak()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        SeedPage(context, language.Id, "1-auth", 1, "doc-auth", content: "auth doc", "src/auth/login.cs");
        context.WikiRegenerationStates.Add(new WikiRegenerationState
        {
            Id = Guid.NewGuid().ToString(),
            BranchLanguageId = language.Id,
            ConsecutiveFailures = 1,
            NeedsFollowUpCount = 1
        });
        var taskId = Guid.NewGuid().ToString();
        SeedMergePingTask(context, repository.Id, branch.Id, taskId, "new-sha",
            new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified));
        await context.SaveChangesAsync();

        var analyzer = StrictAnalyzer(repository, branch, "old-sha", "new-sha");
        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);
        wikiGenerator
            .Setup(x => x.IncrementalUpdatePagesAsync(
                It.IsAny<RepositoryWorkspace>(),
                It.IsAny<BranchLanguage>(),
                It.IsAny<IReadOnlyList<ChangedPath>>(),
                It.IsAny<IReadOnlyList<PageImpact>>(),
                taskId,
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(new IncrementalPageUpdateResult { PagesConsidered = 1, PagesWritten = 1 });

        var service = CreateService(context, analyzer, wikiGenerator);

        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);

        Assert.True(result.Success);
        Assert.Equal(taskId, result.RunId);
        var state = await context.WikiRegenerationStates.SingleAsync(s => s.BranchLanguageId == language.Id);
        Assert.Equal(taskId, state.LastIncrementalRunId);
        Assert.Equal("new-sha", state.LastIncrementalMergeSha);
        Assert.Equal(0, state.ConsecutiveFailures);
        Assert.Equal(0, state.NeedsFollowUpCount);
    }

    [Fact]
    public async Task DiffDerivedTaskWithoutPaths_UsesGetChangedPathsAsyncAndMaps()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        SeedPage(context, language.Id, "1-auth", 1, "doc-auth", content: "auth doc", "src/auth/login.cs");
        var taskId = Guid.NewGuid().ToString();
        // Scheduled-scan style task: no MergeCommitSha, no ChangedPathsJson.
        context.IncrementalUpdateTasks.Add(new IncrementalUpdateTask
        {
            Id = taskId,
            RepositoryId = repository.Id,
            BranchId = branch.Id,
            PreviousCommitId = "old-sha",
            Status = IncrementalUpdateStatus.Pending
        });
        await context.SaveChangesAsync();

        var analyzer = new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        analyzer
            .Setup(x => x.PrepareWorkspaceAsync(repository, branch.BranchName, "old-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync(Workspace(repository, branch, "old-sha", "new-sha"));
        analyzer
            .Setup(x => x.GetChangedPathsAsync(
                It.IsAny<RepositoryWorkspace>(), "old-sha", "new-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync([new ChangedPath("src/billing/pay.cs", ChangedPathStatus.Modified)]);

        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);
        wikiGenerator
            .Setup(x => x.IncrementalUpdatePagesAsync(
                It.IsAny<RepositoryWorkspace>(),
                It.IsAny<BranchLanguage>(),
                It.IsAny<IReadOnlyList<ChangedPath>>(),
                It.Is<IReadOnlyList<PageImpact>>(impacts => impacts.Count == 0),
                It.IsAny<string>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(new IncrementalPageUpdateResult());

        var service = CreateService(context, analyzer, wikiGenerator);

        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);

        Assert.True(result.Success);
        // Unrelated page changed: mapper selected nothing, generator skipped (zero model
        // work) — the diff path itself was exercised via GetChangedPathsAsync.
        Assert.Equal(0, result.AffectedPagesCount);
        analyzer.Verify(x => x.GetChangedPathsAsync(
            It.IsAny<RepositoryWorkspace>(), "old-sha", "new-sha", It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task ReplayOfAppliedFatPing_IsNoOpWithoutWorkspacePreparation()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "merged-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        SeedPage(context, language.Id, "1-auth", 1, "doc-auth", content: "auth doc", "src/auth/login.cs");
        var taskId = Guid.NewGuid().ToString();
        // Fat ping (carries ChangedPathsJson) whose merge is already the baseline:
        // replay must be a no-op even though the path set is non-empty.
        SeedMergePingTask(context, repository.Id, branch.Id, taskId, "merged-sha",
            new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified));
        await context.SaveChangesAsync();

        var analyzer = new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);

        var service = CreateService(context, analyzer, wikiGenerator);
        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);

        Assert.True(result.Success);
        Assert.Equal(0, result.ChangedFilesCount);
        Assert.Equal(taskId, result.RunId);
    }

    [Fact]
    public async Task StalePingPaths_AreIgnored_ChangesDerivedFromGitDiffToTip()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        SeedPage(context, language.Id, "1-stale", 1, "doc-stale", content: "stale doc", "src/stale.cs");
        SeedPage(context, language.Id, "2-new", 2, "doc-new", content: "new doc", "src/new.cs");

        var taskId = Guid.NewGuid().ToString();
        // Ping queued for stale-sha (path src/stale.cs) but workspace tip is new-sha:
        // the carried set must be ignored and the diff to the tip used instead.
        SeedMergePingTask(context, repository.Id, branch.Id, taskId, "stale-sha",
            new ChangedPath("src/stale.cs", ChangedPathStatus.Modified));
        await context.SaveChangesAsync();

        var analyzer = StrictAnalyzer(repository, branch, "old-sha", "new-sha");
        analyzer
            .Setup(x => x.GetChangedPathsAsync(
                It.IsAny<RepositoryWorkspace>(), "old-sha", "new-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync([new ChangedPath("src/new.cs", ChangedPathStatus.Modified)]);

        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);
        IReadOnlyList<PageImpact>? receivedImpacts = null;
        wikiGenerator
            .Setup(x => x.IncrementalUpdatePagesAsync(
                It.IsAny<RepositoryWorkspace>(),
                It.IsAny<BranchLanguage>(),
                It.IsAny<IReadOnlyList<ChangedPath>>(),
                It.IsAny<IReadOnlyList<PageImpact>>(),
                It.IsAny<string>(),
                It.IsAny<CancellationToken>()))
            .Callback<RepositoryWorkspace, BranchLanguage, IReadOnlyList<ChangedPath>, IReadOnlyList<PageImpact>, string, CancellationToken>(
                (_, _, _, impacts, _, _) => receivedImpacts = impacts)
            .ReturnsAsync(new IncrementalPageUpdateResult { PagesConsidered = 1, PagesWritten = 1 });

        var service = CreateService(context, analyzer, wikiGenerator);
        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id, taskId);

        Assert.True(result.Success);
        var impact = Assert.Single(receivedImpacts!);
        Assert.Equal("2-new", impact.CatalogPath);
        Assert.Equal("new-sha", (await context.RepositoryBranches.SingleAsync(b => b.Id == branch.Id)).LastCommitId);
    }

    [Fact]
    public async Task CheckForUpdates_DeletionOnlyRange_NeedsUpdate()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        SeedBranchLanguage(context, branch.Id, "zh");
        await context.SaveChangesAsync();

        var analyzer = StrictAnalyzer(repository, branch, "old-sha", "new-sha");
        analyzer
            .Setup(x => x.GetChangedPathsAsync(
                It.IsAny<RepositoryWorkspace>(), "old-sha", "new-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync([new ChangedPath("src/auth/login.cs", ChangedPathStatus.Deleted)]);

        var service = CreateService(context, analyzer, new Mock<IWikiGenerator>(MockBehavior.Strict));
        var result = await service.CheckForUpdatesAsync(repository.Id, branch.Id);

        Assert.True(result.NeedsUpdate);
    }

    // ---- helpers ----------------------------------------------------------

    private static Mock<IRepositoryAnalyzer> StrictAnalyzer(
        Repository repository, RepositoryBranch branch, string fromSha, string toSha)
    {
        var analyzer = new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        analyzer
            .Setup(x => x.PrepareWorkspaceAsync(repository, branch.BranchName, fromSha, It.IsAny<CancellationToken>()))
            .ReturnsAsync(Workspace(repository, branch, fromSha, toSha));
        // Fat-ping verification diff (default login path; later setups override).
        analyzer
            .Setup(x => x.GetChangedPathsAsync(It.IsAny<RepositoryWorkspace>(), fromSha, toSha, It.IsAny<CancellationToken>()))
            .ReturnsAsync([new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified)]);
        return analyzer;
    }

    private static RepositoryWorkspace Workspace(Repository repository, RepositoryBranch branch, string previous, string current)
        => new()
        {
            Organization = repository.OrgName,
            RepositoryName = repository.RepoName,
            BranchName = branch.BranchName,
            WorkingDirectory = "/tmp/ut192-workspace",
            CommitId = current,
            PreviousCommitId = previous
        };

    private static IncrementalUpdateService CreateService(
        TestDbContext context,
        Mock<IRepositoryAnalyzer>? analyzer = null,
        Mock<IWikiGenerator>? wikiGenerator = null,
        Mock<IBranchGenerationTaskService>? branchTasks = null)
    {
        analyzer ??= new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        wikiGenerator ??= new Mock<IWikiGenerator>(MockBehavior.Strict);

        var notifications = new Mock<ISubscriberNotificationService>(MockBehavior.Strict);
        notifications
            .Setup(x => x.NotifySubscribersAsync(It.IsAny<RepositoryUpdateNotification>(), It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);

        return new IncrementalUpdateService(
            analyzer.Object,
            wikiGenerator.Object,
            Mock.Of<IRepositorySkillMarkdownBuilder>(),
            notifications.Object,
            context,
            Options.Create(new IncrementalUpdateOptions()),
            Mock.Of<ILogger<IncrementalUpdateService>>(),
            analyzerOptions: null,
            branchGenerationTaskService: branchTasks?.Object,
            cache: Mock.Of<ICache>());
    }

    private static TestDbContext CreateContext()
    {
        var options = new DbContextOptionsBuilder<TestDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString())
            .Options;

        return new TestDbContext(options);
    }

    private static Repository SeedRepository(TestDbContext context)
    {
        var repository = new Repository
        {
            Id = Guid.NewGuid().ToString(),
            OwnerUserId = "user-1",
            GitUrl = "https://github.com/demo/repo.git",
            OrgName = "demo",
            RepoName = "repo",
            Status = RepositoryStatus.Completed,
            GenerateSkill = false
        };

        context.Repositories.Add(repository);
        return repository;
    }

    private static RepositoryBranch SeedBranch(TestDbContext context, string repositoryId, string? lastCommitId)
    {
        var branch = new RepositoryBranch
        {
            Id = Guid.NewGuid().ToString(),
            RepositoryId = repositoryId,
            BranchName = "main",
            LastCommitId = lastCommitId
        };

        context.RepositoryBranches.Add(branch);
        return branch;
    }

    private static BranchLanguage SeedBranchLanguage(TestDbContext context, string branchId, string code)
    {
        var language = new BranchLanguage
        {
            Id = Guid.NewGuid().ToString(),
            RepositoryBranchId = branchId,
            LanguageCode = code,
            IsDefault = true
        };

        context.BranchLanguages.Add(language);
        return language;
    }

    private static void SeedPage(
        TestDbContext context,
        string branchLanguageId,
        string path,
        int order,
        string docFileId,
        string content,
        params string[] sourceFiles)
    {
        context.DocFiles.Add(new DocFile
        {
            Id = docFileId,
            BranchLanguageId = branchLanguageId,
            Content = content,
            SourceFiles = sourceFiles.Length > 0
                ? System.Text.Json.JsonSerializer.Serialize(sourceFiles)
                : null
        });

        context.DocCatalogs.Add(new DocCatalog
        {
            Id = Guid.NewGuid().ToString(),
            BranchLanguageId = branchLanguageId,
            Path = path,
            Title = path,
            Order = order,
            DocFileId = docFileId
        });
    }

    private static void SeedMergePingTask(
        TestDbContext context,
        string repositoryId,
        string branchId,
        string taskId,
        string mergeSha,
        params ChangedPath[] changedPaths)
    {
        context.IncrementalUpdateTasks.Add(new IncrementalUpdateTask
        {
            Id = taskId,
            RepositoryId = repositoryId,
            BranchId = branchId,
            Status = IncrementalUpdateStatus.Pending,
            MergeCommitSha = mergeSha,
            ChangedPathsJson = changedPaths.Length > 0
                ? WikiImpactMapper.SerializeChangedPaths(changedPaths)
                : null
        });
    }

    private sealed class TestDbContext(DbContextOptions<TestDbContext> options) : MasterDbContext(options);
}
