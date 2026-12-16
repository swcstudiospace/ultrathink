using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Moq;
using OpenDeepWiki.EFCore;
using OpenDeepWiki.Entities;
using OpenDeepWiki.Endpoints;
using OpenDeepWiki.Services.Auth;
using OpenDeepWiki.Services.Notifications;
using OpenDeepWiki.Services.Repositories;
using OpenDeepWiki.Services.Wiki;
using Xunit;

namespace OpenDeepWiki.Tests.Services.Repositories;

/// <summary>
/// Phase 192 / KB-42-03: merge-ping endpoint semantics without WebApplicationFactory
/// (none exists in this suite) — the service trigger is exercised directly and the
/// owner-or-admin authorization predicate is unit-tested (DESIGN §5.1; AC-TRIGGER).
/// </summary>
public class IncrementalUpdateMergePingTests
{
    [Fact]
    public async Task ThinPing_CreatesOneTask_FallbackDiffFlaggedByAbsence()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        await context.SaveChangesAsync();

        var service = CreateService(context);

        var taskId = await service.TriggerMergePingAsync(repository.Id, branch.Id, "sha1234", null, "operator-curl");

        var tasks = await context.IncrementalUpdateTasks.Where(t => t.BranchId == branch.Id).ToListAsync();
        var task = Assert.Single(tasks);
        Assert.Equal(taskId, task.Id);
        Assert.Null(task.ChangedPathsJson); // §5.3: empty → git-range diff fallback
        Assert.Equal(IncrementalUpdateStatus.Pending, task.Status);
        Assert.Equal(100, task.Priority); // manual-trigger priority
    }

    [Fact]
    public async Task SameMergeShaFromDifferentSources_StillIdempotent()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        await context.SaveChangesAsync();

        var service = CreateService(context);

        var fromCi = await service.TriggerMergePingAsync(
            repository.Id, branch.Id, "abcdef", [new ChangedPath("a.cs", ChangedPathStatus.Added)], "github-ci");
        var fromDaemon = await service.TriggerMergePingAsync(
            repository.Id, branch.Id, "ABCDEF", [new ChangedPath("a.cs", ChangedPathStatus.Added)], "kb-sync");

        Assert.Equal(fromCi, fromDaemon);
        Assert.Equal(1, await context.IncrementalUpdateTasks.CountAsync());
    }

    [Fact]
    public async Task DifferentMergeSha_CreatesDistinctTasks()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        var branch = SeedBranch(context, repository.Id, "old-sha");
        await context.SaveChangesAsync();

        var service = CreateService(context);

        await service.TriggerMergePingAsync(repository.Id, branch.Id, "sha-a", null, "ci");
        await service.TriggerMergePingAsync(repository.Id, branch.Id, "sha-b", null, "ci");

        Assert.Equal(2, await context.IncrementalUpdateTasks.CountAsync());
    }

    [Fact]
    public async Task BlankMergeSha_IsRejected()
    {
        using var context = CreateContext();
        var service = CreateService(context);

        await Assert.ThrowsAsync<ArgumentException>(
            () => service.TriggerMergePingAsync("repo-1", "branch-1", "  ", null, "ci"));
    }

    [Fact]
    public async Task AnonymousCaller_GetUnauthorizedResult()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context);
        await context.SaveChangesAsync();

        var anonymous = new Mock<IUserContext>();
        anonymous.SetupGet(u => u.IsAuthenticated).Returns(false);
        anonymous.SetupGet(u => u.UserId).Returns((string?)null);
        anonymous.SetupGet(u => u.User).Returns((ClaimsPrincipal?)null);

        var denied = await IncrementalUpdateEndpoints.AuthorizeOwnerOrAdminAsync(
            context, anonymous.Object, repository.Id, CancellationToken.None);

        var statusResult = Assert.IsAssignableFrom<IStatusCodeHttpResult>(denied);
        // F-1/F-8: uniform 404 — anonymous callers learn nothing about existence.
        Assert.Equal(StatusCodes.Status404NotFound, statusResult.StatusCode);
    }

    [Fact]
    public async Task NonOwnerNonAdmin_GetForbiddenResult()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context, ownerUserId: "owner-1");
        await context.SaveChangesAsync();

        var other = AuthenticatedUser("intruder", admin: false);

        var denied = await IncrementalUpdateEndpoints.AuthorizeOwnerOrAdminAsync(
            context, other, repository.Id, CancellationToken.None);

        var statusResult = Assert.IsAssignableFrom<IStatusCodeHttpResult>(denied);
        // F-1/F-8: uniform 404 — non-owners cannot distinguish missing from forbidden.
        Assert.Equal(StatusCodes.Status404NotFound, statusResult.StatusCode);
    }

    [Fact]
    public async Task RepositoryOwner_IsGranted()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context, ownerUserId: "owner-1");
        await context.SaveChangesAsync();

        var denied = await IncrementalUpdateEndpoints.AuthorizeOwnerOrAdminAsync(
            context, AuthenticatedUser("owner-1", admin: false), repository.Id, CancellationToken.None);

        Assert.Null(denied);
    }

    [Fact]
    public async Task Admin_IsGrantedOnForeignRepository()
    {
        using var context = CreateContext();
        var repository = SeedRepository(context, ownerUserId: "owner-1");
        await context.SaveChangesAsync();

        var denied = await IncrementalUpdateEndpoints.AuthorizeOwnerOrAdminAsync(
            context, AuthenticatedUser("admin-1", admin: true), repository.Id, CancellationToken.None);

        Assert.Null(denied);
    }

    [Fact]
    public async Task UnknownRepository_GetNotFoundForAuthenticatedUser()
    {
        using var context = CreateContext();
        await context.SaveChangesAsync();

        var denied = await IncrementalUpdateEndpoints.AuthorizeOwnerOrAdminAsync(
            context, AuthenticatedUser("owner-1", admin: true), "missing-repo", CancellationToken.None);

        var notFound = Assert.IsAssignableFrom<IStatusCodeHttpResult>(denied);
        Assert.Equal(StatusCodes.Status404NotFound, notFound.StatusCode);
    }

    // ---- helpers ----------------------------------------------------------

    private static IUserContext AuthenticatedUser(string userId, bool admin)
    {
        var identity = new ClaimsIdentity(
            admin ? [new Claim(ClaimTypes.Role, "Admin")] : [],
            authenticationType: "Test");
        var user = new Mock<IUserContext>();
        user.SetupGet(u => u.IsAuthenticated).Returns(true);
        user.SetupGet(u => u.UserId).Returns(userId);
        user.SetupGet(u => u.User).Returns(new ClaimsPrincipal(identity));
        return user.Object;
    }

    private static IncrementalUpdateService CreateService(TestDbContext context)
    {
        return new IncrementalUpdateService(
            new Mock<IRepositoryAnalyzer>(MockBehavior.Strict).Object,
            new Mock<IWikiGenerator>(MockBehavior.Strict).Object,
            Mock.Of<IRepositorySkillMarkdownBuilder>(),
            Mock.Of<ISubscriberNotificationService>(),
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

    private static Repository SeedRepository(TestDbContext context, string ownerUserId = "owner-1")
    {
        var repository = new Repository
        {
            Id = Guid.NewGuid().ToString(),
            OwnerUserId = ownerUserId,
            GitUrl = "https://github.com/demo/repo.git",
            OrgName = "demo",
            RepoName = "repo",
            Status = RepositoryStatus.Completed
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

    private sealed class TestDbContext(DbContextOptions<TestDbContext> options) : MasterDbContext(options);
}
