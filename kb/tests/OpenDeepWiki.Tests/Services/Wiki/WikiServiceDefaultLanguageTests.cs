using Microsoft.EntityFrameworkCore;
using OpenDeepWiki.EFCore;
using OpenDeepWiki.Entities;
using OpenDeepWiki.Services.Wiki;
using Xunit;

namespace OpenDeepWiki.Tests.Services.Wiki;

/// <summary>
/// Pins the W3 language fix (T-02): the wiki serving default must resolve to
/// the en-AU variant. Before the fix, WikiService preferred the zh variant
/// whenever one existed, ignoring the IsDefault flag entirely.
/// </summary>
public class WikiServiceDefaultLanguageTests
{
    private static TestDbContext CreateTestContext()
    {
        var options = new DbContextOptionsBuilder<TestDbContext>()
            .UseInMemoryDatabase(databaseName: Guid.NewGuid().ToString())
            .Options;
        return new TestDbContext(options);
    }

    /// <summary>
    /// Seeds one repository whose branch carries a zh variant created FIRST
    /// and an en-AU variant created second. Only the en-AU variant has the
    /// "overview" document. Returns the en-AU content marker.
    /// </summary>
    private static string SeedRepoWithZhAndEnAu(TestDbContext context, bool enAuIsDefault, bool zhIsDefault = false)
    {
        var repositoryId = Guid.NewGuid().ToString();
        var branchId = Guid.NewGuid().ToString();
        var zhLanguageId = Guid.NewGuid().ToString();
        var enAuLanguageId = Guid.NewGuid().ToString();
        var docFileId = Guid.NewGuid().ToString();
        const string enAuContent = "EN-AU OVERVIEW CONTENT";

        context.Repositories.Add(new Repository
        {
            Id = repositoryId,
            OrgName = "testorg",
            RepoName = "testrepo",
            GitUrl = "https://github.com/testorg/testrepo.git",
            OwnerUserId = Guid.NewGuid().ToString(),
            Status = RepositoryStatus.Completed
        });

        context.RepositoryBranches.Add(new RepositoryBranch
        {
            Id = branchId,
            RepositoryId = repositoryId,
            BranchName = "main"
        });

        // zh created first: the pre-fix resolver (and any earliest-created
        // fallback) picks it. The fix must not.
        context.BranchLanguages.Add(new BranchLanguage
        {
            Id = zhLanguageId,
            RepositoryBranchId = branchId,
            LanguageCode = "zh",
            IsDefault = zhIsDefault,
            CreatedAt = DateTime.UtcNow.AddDays(-2)
        });

        context.BranchLanguages.Add(new BranchLanguage
        {
            Id = enAuLanguageId,
            RepositoryBranchId = branchId,
            LanguageCode = "en-au",
            IsDefault = enAuIsDefault,
            CreatedAt = DateTime.UtcNow.AddDays(-1)
        });

        context.DocFiles.Add(new DocFile
        {
            Id = docFileId,
            BranchLanguageId = enAuLanguageId,
            Content = enAuContent
        });

        context.DocCatalogs.Add(new DocCatalog
        {
            Id = Guid.NewGuid().ToString(),
            BranchLanguageId = enAuLanguageId,
            Title = "Overview",
            Path = "overview",
            DocFileId = docFileId
        });

        context.SaveChanges();
        return enAuContent;
    }

    [Fact]
    public async Task GetDocAsync_ShouldServeEnAuVariant_WhenEnAuIsMarkedDefault()
    {
        using var context = CreateTestContext();
        var expected = SeedRepoWithZhAndEnAu(context, enAuIsDefault: true);
        var service = new WikiService(context);

        var doc = await service.GetDocAsync("testorg", "testrepo", "overview");

        Assert.Equal(expected, doc.Content);
    }

    [Fact]
    public async Task GetDocAsync_ShouldServeEnAuVariant_WhenNothingIsMarkedDefault()
    {
        using var context = CreateTestContext();
        var expected = SeedRepoWithZhAndEnAu(context, enAuIsDefault: false);
        var service = new WikiService(context);

        var doc = await service.GetDocAsync("testorg", "testrepo", "overview");

        Assert.Equal(expected, doc.Content);
    }

    [Fact]
    public async Task GetDocAsync_ShouldServeEnAuVariant_WhenLegacyZhIsMarkedDefault()
    {
        using var context = CreateTestContext();
        var expected = SeedRepoWithZhAndEnAu(context, enAuIsDefault: false, zhIsDefault: true);
        var service = new WikiService(context);

        var doc = await service.GetDocAsync("testorg", "testrepo", "overview");

        Assert.Equal(expected, doc.Content);
    }

    [Fact]
    public async Task GetDocAsync_ShouldServeLegacyDefaultVariant_WhenNoEnAuVariantExists()
    {
        using var context = CreateTestContext();
        var repositoryId = Guid.NewGuid().ToString();
        var branchId = Guid.NewGuid().ToString();
        var zhLanguageId = Guid.NewGuid().ToString();
        var docFileId = Guid.NewGuid().ToString();
        const string legacyContent = "LEGACY DEFAULT CONTENT";

        context.Repositories.Add(new Repository
        {
            Id = repositoryId,
            OrgName = "testorg",
            RepoName = "testrepo",
            GitUrl = "https://github.com/testorg/testrepo.git",
            OwnerUserId = Guid.NewGuid().ToString(),
            Status = RepositoryStatus.Completed
        });

        context.RepositoryBranches.Add(new RepositoryBranch
        {
            Id = branchId,
            RepositoryId = repositoryId,
            BranchName = "main"
        });

        // Only a legacy IsDefault variant; no en-AU variant exists.
        context.BranchLanguages.Add(new BranchLanguage
        {
            Id = zhLanguageId,
            RepositoryBranchId = branchId,
            LanguageCode = "zh",
            IsDefault = true,
            CreatedAt = DateTime.UtcNow.AddDays(-2)
        });

        context.DocFiles.Add(new DocFile
        {
            Id = docFileId,
            BranchLanguageId = zhLanguageId,
            Content = legacyContent
        });

        context.DocCatalogs.Add(new DocCatalog
        {
            Id = Guid.NewGuid().ToString(),
            BranchLanguageId = zhLanguageId,
            Title = "Overview",
            Path = "overview",
            DocFileId = docFileId
        });

        context.SaveChanges();
        var service = new WikiService(context);

        var doc = await service.GetDocAsync("testorg", "testrepo", "overview");

        Assert.Equal(legacyContent, doc.Content);
    }
}
