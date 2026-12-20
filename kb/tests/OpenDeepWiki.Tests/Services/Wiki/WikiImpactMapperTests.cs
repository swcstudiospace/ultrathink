using OpenDeepWiki.Services.Wiki;
using Xunit;

namespace OpenDeepWiki.Tests.Services.Wiki;

/// <summary>
/// Phase 192 / KB-42-03: deterministic changed-paths → affected-pages mapping
/// (DESIGN §1.3). Pure unit tests — no DB, no model calls (SC2 core).
/// </summary>
public class WikiImpactMapperTests
{
    private static readonly WikiImpactMapper Mapper = new();

    private static WikiCatalogLeaf Leaf(string path, int order, string? docFileId, params string[] sources)
    {
        var json = sources.Length == 0
            ? null
            : System.Text.Json.JsonSerializer.Serialize(sources);
        return new WikiCatalogLeaf(path, path, order, docFileId, json);
    }

    [Fact]
    public void Compute_ModifiedPath_SelectsOnlyPagesRecordingThatSource()
    {
        var leaves = new[]
        {
            Leaf("1-auth", 1, "doc-1", "src/auth/login.cs"),
            Leaf("2-billing", 2, "doc-2", "src/billing/pay.cs"),
            Leaf("3-overview", 3, "doc-3", "README.md")
        };
        var changes = new[] { new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified) };

        var impacts = Mapper.Compute(leaves, changes, out var orphans);

        var impact = Assert.Single(impacts);
        Assert.Equal("1-auth", impact.CatalogPath);
        Assert.Equal("doc-1", impact.DocFileId);
        Assert.Equal(ImpactReason.SourceMatch, impact.Reason);
        Assert.Empty(orphans);
    }

    [Fact]
    public void Compute_AddedPathReferencedByPage_SelectsThatPage()
    {
        var leaves = new[] { Leaf("1-new", 1, "doc-1", "src/new/feature.cs") };
        var changes = new[] { new ChangedPath("src/new/feature.cs", ChangedPathStatus.Added) };

        var impacts = Mapper.Compute(leaves, changes, out var orphans);

        Assert.Single(impacts);
        Assert.Equal(ImpactReason.SourceMatch, impacts[0].Reason);
        // Referenced additions are not orphans.
        Assert.Empty(orphans);
    }

    [Fact]
    public void Compute_DeletedPath_SelectsReferencingPageWithDeletedReason()
    {
        var leaves = new[]
        {
            Leaf("1-auth", 1, "doc-1", "src/auth/legacy.cs"),
            Leaf("2-billing", 2, "doc-2", "src/billing/pay.cs")
        };
        var changes = new[] { new ChangedPath("src/auth/legacy.cs", ChangedPathStatus.Deleted) };

        var impacts = Mapper.Compute(leaves, changes, out var orphans);

        var impact = Assert.Single(impacts);
        Assert.Equal("1-auth", impact.CatalogPath);
        Assert.Equal(ImpactReason.DeletedSourceMatch, impact.Reason);
        Assert.Empty(orphans);
    }

    [Fact]
    public void Compute_DeletedDirectoryPrefix_SelectsPageViaDirectoryRemoval()
    {
        var leaves = new[]
        {
            Leaf("1-sub", 1, "doc-1", "src/sub/a.cs", "src/sub/b.cs"),
            Leaf("2-other", 2, "doc-2", "src/other/c.cs")
        };
        // Tree delete reported as one path with children still recorded on the page.
        var changes = new[] { new ChangedPath("src/sub", ChangedPathStatus.Deleted) };

        var impacts = Mapper.Compute(leaves, changes, out _);

        var impact = Assert.Single(impacts);
        Assert.Equal("1-sub", impact.CatalogPath);
        Assert.Equal(ImpactReason.DirectoryRemoval, impact.Reason);
    }

    [Fact]
    public void Compute_Rename_SelectsPageViaOldPath()
    {
        var leaves = new[] { Leaf("1-auth", 1, "doc-1", "src/auth/old.cs") };
        var changes = new[] { new ChangedPath("src/auth/new.cs", ChangedPathStatus.Renamed, "src/auth/old.cs") };

        var impacts = Mapper.Compute(leaves, changes, out var orphans);

        var impact = Assert.Single(impacts);
        Assert.Equal("1-auth", impact.CatalogPath);
        Assert.Equal(ImpactReason.RenamedSourceMatch, impact.Reason);
        Assert.Empty(orphans);
    }

    [Fact]
    public void Compute_Rename_WithNewSideAlreadyRecorded_SelectsViaSourceMatch()
    {
        var leaves = new[] { Leaf("1-auth", 1, "doc-1", "src/auth/new.cs") };
        var changes = new[] { new ChangedPath("src/auth/new.cs", ChangedPathStatus.Renamed, "src/auth/old.cs") };

        var impacts = Mapper.Compute(leaves, changes, out _);

        Assert.Equal(ImpactReason.SourceMatch, Assert.Single(impacts).Reason);
    }

    [Fact]
    public void Compute_RenameBackslashNewPath_SelectsViaNormalizedSourceMatch()
    {
        var leaves = new[] { Leaf("1-auth", 1, "doc-1", "src/auth/new.cs") };
        var changes = new[] { new ChangedPath("src\\auth\\new.cs", ChangedPathStatus.Renamed, "src/auth/old.cs") };

        var impacts = Mapper.Compute(leaves, changes, out _);

        Assert.Equal(ImpactReason.SourceMatch, Assert.Single(impacts).Reason);
    }

    [Fact]
    public void Compute_UnreferencedAddition_CollectedAsOrphanNotSelected()
    {
        var leaves = new[] { Leaf("1-home", 1, "doc-1", "src/home.cs") };
        var changes = new[] { new ChangedPath("src/unseen/new-module.cs", ChangedPathStatus.Added) };

        var impacts = Mapper.Compute(leaves, changes, out var orphans);

        Assert.Empty(impacts);
        Assert.Equal(new[] { "src/unseen/new-module.cs" }, orphans);
    }

    [Fact]
    public void Compute_NullOrUnparseableSourceFiles_NotSelectedDeterministically()
    {
        var leaves = new[]
        {
            new WikiCatalogLeaf("1-null", "1-null", 1, "doc-1", null),
            new WikiCatalogLeaf("2-broken", "2-broken", 2, "doc-2", "not-json"),
            new WikiCatalogLeaf("3-ok", "3-ok", 3, "doc-3", "[\"src/app.cs\"]")
        };
        var changes = new[] { new ChangedPath("src/app.cs", ChangedPathStatus.Modified) };

        var impacts = Mapper.Compute(leaves, changes, out _);

        Assert.Equal("3-ok", Assert.Single(impacts).CatalogPath);
    }

    [Fact]
    public void Compute_MatchingIsCaseSensitiveAcrossNormalizedForms()
    {
        var leaves = new[] { Leaf("1-auth", 1, "doc-1", "src/Auth/Login.cs") };
        var changes = new[] { new ChangedPath("SRC/auth/login.cs", ChangedPathStatus.Modified) };

        var impacts = Mapper.Compute(leaves, changes, out var orphans);

        Assert.Empty(impacts);
        Assert.Empty(orphans);
    }

    [Fact]
    public void Compute_BackslashPaths_NormalizedAndMatched()
    {
        var leaves = new[] { Leaf("1-auth", 1, "doc-1", "src\\auth\\login.cs") };
        var changes = new[] { new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified) };

        var impacts = Mapper.Compute(leaves, changes, out _);

        Assert.Single(impacts);
    }

    [Fact]
    public void Compute_ResultOrderedByCatalogOrder()
    {
        var leaves = new[]
        {
            Leaf("3-later", 3, "doc-3", "src/shared.cs"),
            Leaf("1-first", 1, "doc-1", "src/shared.cs"),
            Leaf("2-second", 2, "doc-2", "src/shared.cs")
        };
        var changes = new[] { new ChangedPath("src/shared.cs", ChangedPathStatus.Modified) };

        var impacts = Mapper.Compute(leaves, changes, out _);

        Assert.Equal(new[] { "1-first", "2-second", "3-later" }, impacts.Select(i => i.CatalogPath).ToArray());
    }

    [Fact]
    public void Compute_EmptyChanges_ReturnsEmptySet()
    {
        var leaves = new[] { Leaf("1-home", 1, "doc-1", "src/home.cs") };

        var impacts = Mapper.Compute(leaves, Array.Empty<ChangedPath>(), out var orphans);

        Assert.Empty(impacts);
        Assert.Empty(orphans);
    }

    [Fact]
    public void Compute_EmptyLeaves_CollectsAddedPathsAsOrphans()
    {
        var changes = new[]
        {
            new ChangedPath("src/new/a.cs", ChangedPathStatus.Added),
            new ChangedPath("src/new/b.cs", ChangedPathStatus.Added)
        };

        var impacts = Mapper.Compute(Array.Empty<WikiCatalogLeaf>(), changes, out var orphans);

        Assert.Empty(impacts);
        Assert.Equal(2, orphans.Count);
    }

    [Fact]
    public void AttributePathsForPage_ReturnsOnlyThatPagesChanges()
    {
        var changes = new[]
        {
            new ChangedPath("src/auth/login.cs", ChangedPathStatus.Modified),
            new ChangedPath("src/billing/pay.cs", ChangedPathStatus.Modified),
            new ChangedPath("src/auth/logout.cs", ChangedPathStatus.Deleted)
        };

        var attributed = WikiImpactMapper.AttributePathsForPage(["src/auth/login.cs", "src/auth/logout.cs"], changes);

        Assert.Equal(2, attributed.Count);
        Assert.Contains(attributed, c => c.Path == "src/auth/login.cs");
        Assert.Contains(attributed, c => c.Path == "src/auth/logout.cs");
    }

    [Fact]
    public void SerializeDeserializeChangedPaths_RoundTripsIncludingOldPath()
    {
        var changes = new[]
        {
            new ChangedPath("a.cs", ChangedPathStatus.Added, null),
            new ChangedPath("b.cs", ChangedPathStatus.Modified, null),
            new ChangedPath("c.cs", ChangedPathStatus.Deleted, null),
            new ChangedPath("d-new.cs", ChangedPathStatus.Renamed, "d-old.cs")
        };

        var json = WikiImpactMapper.SerializeChangedPaths(changes);
        var round = WikiImpactMapper.DeserializeChangedPaths(json);

        Assert.Equal(changes, round);
    }

    [Fact]
    public void DeserializeChangedPaths_NullOrGarbage_ReturnsEmpty()
    {
        Assert.Empty(WikiImpactMapper.DeserializeChangedPaths(null));
        Assert.Empty(WikiImpactMapper.DeserializeChangedPaths(""));
        Assert.Empty(WikiImpactMapper.DeserializeChangedPaths("{not a list"));
    }

    [Fact]
    public void ShouldRunStructuralScout_TriggersExactlyAboveThreshold()
    {
        // F-5: Phase 192 contract — ANY orphan addition runs the scout.
        Assert.True(WikiImpactMapper.ShouldRunStructuralScout(1, false, 3));
        Assert.True(WikiImpactMapper.ShouldRunStructuralScout(3, false, 3));
        Assert.True(WikiImpactMapper.ShouldRunStructuralScout(4, false, 3));
        Assert.True(WikiImpactMapper.ShouldRunStructuralScout(0, true, 3));
        Assert.False(WikiImpactMapper.ShouldRunStructuralScout(0, false, 3));
    }

    [Fact]
    public void HasTopLevelDirectoryRename_DetectsCrossDirectoryMoves()
    {
        Assert.True(WikiImpactMapper.HasTopLevelDirectoryRename(
            [new ChangedPath("newtop/file.cs", ChangedPathStatus.Renamed, "oldtop/file.cs")]));
        Assert.False(WikiImpactMapper.HasTopLevelDirectoryRename(
            [new ChangedPath("src/auth/new.cs", ChangedPathStatus.Renamed, "src/auth/old.cs")]));
        Assert.False(WikiImpactMapper.HasTopLevelDirectoryRename(
            [new ChangedPath("src/a.cs", ChangedPathStatus.Renamed, null)]));
        Assert.False(WikiImpactMapper.HasTopLevelDirectoryRename(
            [new ChangedPath("src/a.cs", ChangedPathStatus.Modified, null)]));
    }
}
