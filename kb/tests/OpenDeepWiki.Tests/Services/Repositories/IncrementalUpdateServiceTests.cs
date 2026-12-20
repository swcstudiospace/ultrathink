using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Moq;
using OpenDeepWiki.EFCore;
using OpenDeepWiki.Entities;
using OpenDeepWiki.Services.Notifications;
using OpenDeepWiki.Services.Repositories;
using OpenDeepWiki.Services.Wiki;
using Xunit;

namespace OpenDeepWiki.Tests.Services.Repositories;

public class IncrementalUpdateServiceTests
{
    [Fact]
    public async Task TriggerManualUpdateAsync_CreatesTaskEvenWhenNoRemoteChangeInformationExists()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context, generateSkill: false);
        var branch = SeedBranch(context, repository.Id, "main", "same-sha");
        await context.SaveChangesAsync();

        var service = CreateService(context);

        var taskId = await service.TriggerManualUpdateAsync(repository.Id, branch.Id);

        var task = await context.IncrementalUpdateTasks.SingleAsync(t => t.Id == taskId);
        Assert.True(task.IsManualTrigger);
        Assert.Equal(IncrementalUpdateStatus.Pending, task.Status);
        Assert.Equal("same-sha", task.PreviousCommitId);
    }

    [Fact]
    public async Task ProcessIncrementalUpdateAsync_WhenHeadUnchanged_ReturnsSuccessWithoutDocumentUpdates()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context, generateSkill: false);
        var branch = SeedBranch(context, repository.Id, "main", "same-sha");
        await context.SaveChangesAsync();

        var analyzer = new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        analyzer
            .Setup(x => x.PrepareWorkspaceAsync(repository, branch.BranchName, "same-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new RepositoryWorkspace
            {
                Organization = repository.OrgName,
                RepositoryName = repository.RepoName,
                BranchName = branch.BranchName,
                WorkingDirectory = "C:\\temp\\repo",
                CommitId = "same-sha",
                PreviousCommitId = "same-sha"
            });

        var service = CreateService(context, analyzer: analyzer);

        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id);

        Assert.True(result.Success);
        Assert.Equal(0, result.ChangedFilesCount);
        Assert.Equal(0, result.UpdatedDocumentsCount);
        analyzer.Verify(
            x => x.PrepareWorkspaceAsync(repository, branch.BranchName, "same-sha", It.IsAny<CancellationToken>()),
            Times.Once);
        analyzer.Verify(
            x => x.GetChangedPathsAsync(It.IsAny<RepositoryWorkspace>(), It.IsAny<string?>(), It.IsAny<string>(), It.IsAny<CancellationToken>()),
            Times.Never);
    }

    [Fact]
    public async Task ProcessIncrementalUpdateAsync_WhenCommitChanges_PreparesWorkspaceOnceAndUpdatesBranch()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context, generateSkill: false);
        var branch = SeedBranch(context, repository.Id, "main", "old-sha");
        SeedBranchLanguage(context, branch.Id, "zh");
        await context.SaveChangesAsync();

        var analyzer = new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        analyzer
            .Setup(x => x.PrepareWorkspaceAsync(repository, branch.BranchName, "old-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new RepositoryWorkspace
            {
                Organization = repository.OrgName,
                RepositoryName = repository.RepoName,
                BranchName = branch.BranchName,
                WorkingDirectory = "C:\\temp\\repo",
                CommitId = "new-sha",
                PreviousCommitId = "old-sha"
            });
        analyzer
            .Setup(x => x.GetChangedPathsAsync(
                It.IsAny<RepositoryWorkspace>(),
                "old-sha",
                "new-sha",
                It.IsAny<CancellationToken>()))
            .ReturnsAsync([new ChangedPath("src/app.cs", ChangedPathStatus.Modified)]);

        var wikiGenerator = new Mock<IWikiGenerator>(MockBehavior.Strict);
        wikiGenerator
            .Setup(x => x.IncrementalUpdatePagesAsync(
                It.IsAny<RepositoryWorkspace>(),
                It.IsAny<BranchLanguage>(),
                It.Is<IReadOnlyList<ChangedPath>>(paths => paths.SequenceEqual(new[] { new ChangedPath("src/app.cs", ChangedPathStatus.Modified) })),
                It.IsAny<IReadOnlyList<PageImpact>>(),
                It.IsAny<string>(),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(new IncrementalPageUpdateResult { PagesConsidered = 0, PagesWritten = 0 });

        var notificationService = new Mock<ISubscriberNotificationService>(MockBehavior.Strict);
        notificationService
            .Setup(x => x.NotifySubscribersAsync(
                It.Is<RepositoryUpdateNotification>(n => n.RepositoryId == repository.Id && n.CommitId == "new-sha"),
                It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);

        var service = CreateService(
            context,
            analyzer: analyzer,
            wikiGenerator: wikiGenerator,
            notificationService: notificationService);

        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id);

        Assert.True(result.Success);
        Assert.Equal(1, result.ChangedFilesCount);
        // No catalog pages exist for this branch language, so the deterministic mapper
        // selects nothing: zero model calls, but the commit still advances (DESIGN §2.1).
        Assert.Equal(0, result.UpdatedDocumentsCount);
        Assert.Equal(0, result.AffectedPagesCount);

        var updatedBranch = await context.RepositoryBranches.SingleAsync(b => b.Id == branch.Id);
        Assert.Equal("new-sha", updatedBranch.LastCommitId);
        Assert.NotNull(updatedBranch.LastProcessedAt);

        analyzer.Verify(
            x => x.PrepareWorkspaceAsync(repository, branch.BranchName, "old-sha", It.IsAny<CancellationToken>()),
            Times.Once);
        wikiGenerator.Verify(
            x => x.IncrementalUpdatePagesAsync(
                It.IsAny<RepositoryWorkspace>(),
                It.IsAny<BranchLanguage>(),
                It.IsAny<IReadOnlyList<ChangedPath>>(),
                It.IsAny<IReadOnlyList<PageImpact>>(),
                It.IsAny<string>(),
                It.IsAny<CancellationToken>()),
            Times.Never);
        notificationService.VerifyAll();
    }

    [Fact]
    public async Task ProcessIncrementalUpdateAsync_WhenCommitAdvancesWithoutChangedFiles_StillAdvancesStoredCommit()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context, generateSkill: false);
        var branch = SeedBranch(context, repository.Id, "main", "old-sha");
        await context.SaveChangesAsync();

        var analyzer = new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        analyzer
            .Setup(x => x.PrepareWorkspaceAsync(repository, branch.BranchName, "old-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new RepositoryWorkspace
            {
                Organization = repository.OrgName,
                RepositoryName = repository.RepoName,
                BranchName = branch.BranchName,
                WorkingDirectory = "C:\\temp\\repo",
                CommitId = "new-sha",
                PreviousCommitId = "old-sha"
            });
        analyzer
            .Setup(x => x.GetChangedPathsAsync(
                It.IsAny<RepositoryWorkspace>(),
                "old-sha",
                "new-sha",
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(Array.Empty<ChangedPath>());

        var service = CreateService(context, analyzer: analyzer);

        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id);

        Assert.True(result.Success);
        Assert.Equal(0, result.ChangedFilesCount);

        var updatedBranch = await context.RepositoryBranches.SingleAsync(b => b.Id == branch.Id);
        Assert.Equal("new-sha", updatedBranch.LastCommitId);
        Assert.NotNull(updatedBranch.LastProcessedAt);
    }

    [Fact]
    public async Task ProcessIncrementalUpdateAsync_ZeroImpactLanguage_ResetsRegenerationState()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context, generateSkill: false);
        var branch = SeedBranch(context, repository.Id, "main", "old-sha");
        var language = SeedBranchLanguage(context, branch.Id, "zh");
        context.WikiRegenerationStates.Add(new WikiRegenerationState
        {
            Id = Guid.NewGuid().ToString(),
            BranchLanguageId = language.Id,
            ConsecutiveFailures = 3,
            NeedsFollowUpCount = 1,
            LastIncrementalRunId = "old-run",
            LastIncrementalMergeSha = "old-sha"
        });
        await context.SaveChangesAsync();

        var analyzer = new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        analyzer
            .Setup(x => x.PrepareWorkspaceAsync(repository, branch.BranchName, "old-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new RepositoryWorkspace
            {
                Organization = repository.OrgName,
                RepositoryName = repository.RepoName,
                BranchName = branch.BranchName,
                WorkingDirectory = "C:\\temp\\repo",
                CommitId = "new-sha",
                PreviousCommitId = "old-sha"
            });
        analyzer
            .Setup(x => x.GetChangedPathsAsync(It.IsAny<RepositoryWorkspace>(), "old-sha", "new-sha", It.IsAny<CancellationToken>()))
            .ReturnsAsync([new ChangedPath("src/app.cs", ChangedPathStatus.Modified)]);

        var service = CreateService(context, analyzer: analyzer);
        var result = await service.ProcessIncrementalUpdateAsync(repository.Id, branch.Id);

        Assert.True(result.Success);
        var state = await context.WikiRegenerationStates.SingleAsync(s => s.BranchLanguageId == language.Id);
        Assert.Equal(0, state.ConsecutiveFailures);
        Assert.Equal(0, state.NeedsFollowUpCount);
        Assert.Equal("new-sha", state.LastIncrementalMergeSha);
        Assert.False(string.IsNullOrEmpty(state.LastIncrementalRunId));
        Assert.NotEqual("old-run", state.LastIncrementalRunId);
    }

    private static IncrementalUpdateService CreateService(
        TestDbContext context,
        Mock<IRepositoryAnalyzer>? analyzer = null,
        Mock<IWikiGenerator>? wikiGenerator = null,
        Mock<ISubscriberNotificationService>? notificationService = null)
    {
        analyzer ??= new Mock<IRepositoryAnalyzer>(MockBehavior.Strict);
        wikiGenerator ??= new Mock<IWikiGenerator>(MockBehavior.Strict);
        if (notificationService == null)
        {
            notificationService = new Mock<ISubscriberNotificationService>(MockBehavior.Strict);
            notificationService
                .Setup(x => x.NotifySubscribersAsync(It.IsAny<RepositoryUpdateNotification>(), It.IsAny<CancellationToken>()))
                .Returns(Task.CompletedTask);
        }

        return new IncrementalUpdateService(
            analyzer.Object,
            wikiGenerator.Object,
            Mock.Of<IRepositorySkillMarkdownBuilder>(),
            notificationService.Object,
            context,
            Options.Create(new IncrementalUpdateOptions()),
            Mock.Of<ILogger<IncrementalUpdateService>>());
    }

    private static TestDbContext CreateContext()
    {
        var options = new DbContextOptionsBuilder<TestDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString())
            .Options;

        return new TestDbContext(options);
    }

    private static Repository SeedRepository(TestDbContext context, bool generateSkill)
    {
        var repository = new Repository
        {
            Id = Guid.NewGuid().ToString(),
            OwnerUserId = "user-1",
            GitUrl = "https://github.com/demo/repo.git",
            OrgName = "demo",
            RepoName = "repo",
            Status = RepositoryStatus.Completed,
            GenerateSkill = generateSkill
        };

        context.Repositories.Add(repository);
        return repository;
    }

    private static RepositoryBranch SeedBranch(
        TestDbContext context,
        string repositoryId,
        string branchName,
        string? lastCommitId)
    {
        var branch = new RepositoryBranch
        {
            Id = Guid.NewGuid().ToString(),
            RepositoryId = repositoryId,
            BranchName = branchName,
            LastCommitId = lastCommitId
        };

        context.RepositoryBranches.Add(branch);
        return branch;
    }

    private static BranchLanguage SeedBranchLanguage(
        TestDbContext context,
        string branchId,
        string languageCode)
    {
        var language = new BranchLanguage
        {
            Id = Guid.NewGuid().ToString(),
            RepositoryBranchId = branchId,
            LanguageCode = languageCode,
            IsDefault = true
        };

        context.BranchLanguages.Add(language);
        return language;
    }

    private sealed class TestDbContext(DbContextOptions<TestDbContext> options) : MasterDbContext(options)
    {
    }
}
