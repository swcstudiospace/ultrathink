using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using OpenDeepWiki.Entities;
using OpenDeepWiki.Services.Repositories;
using OpenDeepWiki.Services.Wiki;
using Xunit;
using GitCommitOptions = LibGit2Sharp.CommitOptions;
using GitCommands = LibGit2Sharp.Commands;
using GitRepository = LibGit2Sharp.Repository;
using GitSignature = LibGit2Sharp.Signature;

namespace OpenDeepWiki.Tests.Services.Repositories;

/// <summary>
/// Phase 192 / KB-42-03: RepositoryAnalyzer.GetChangedPathsAsync detail surface —
/// deletions included, rename OldPath preserved, baseline-less all-added semantics,
/// and unchanged legacy GetChangedFilesAsync behavior (DESIGN §1.2 / AC-DEL-REN).
/// </summary>
public class RepositoryAnalyzerChangedPathsTests : IDisposable
{
    private readonly List<string> _tempDirectories = [];

    public void Dispose()
    {
        foreach (var directory in _tempDirectories)
        {
            try
            {
                if (Directory.Exists(directory))
                {
                    Directory.Delete(directory, recursive: true);
                }
            }
            catch (IOException)
            {
                // Best-effort temp cleanup.
            }
        }
    }

    [Fact]
    public async Task GetChangedPathsAsync_IncludesDeletedPaths()
    {
        var repoRoot = CreateTempDirectory();
        var (baseCommit, headCommit) = CreateRepositoryWithChange(repoRoot, added: true, modified: false, deleted: true, renamed: false);
        var analyzer = CreateAnalyzer(repoRoot);
        var workspace = CreateWorkspace(repoRoot);

        var paths = await analyzer.GetChangedPathsAsync(workspace, baseCommit, headCommit);

        Assert.Contains(paths, p => p.Status == ChangedPathStatus.Added && p.Path == "src/new.cs");
        Assert.Contains(paths, p => p.Status == ChangedPathStatus.Deleted && p.Path == "src/gone.cs");
    }

    [Fact]
    public async Task GetChangedPathsAsync_RenameCarriesOldPath()
    {
        var repoRoot = CreateTempDirectory();
        var (baseCommit, headCommit) = CreateRepositoryWithChange(repoRoot, added: false, modified: false, deleted: false, renamed: true);
        var analyzer = CreateAnalyzer(repoRoot);
        var workspace = CreateWorkspace(repoRoot);

        var paths = await analyzer.GetChangedPathsAsync(workspace, baseCommit, headCommit);

        var renamed = Assert.Single(paths, p => p.Status == ChangedPathStatus.Renamed);
        Assert.Equal("src/renamed-target.cs", renamed.Path);
        Assert.Equal("src/renamed-source.cs", renamed.OldPath);
    }

    [Fact]
    public async Task GetChangedPathsAsync_Baselineless_ReturnsAllTrackedAsAdded()
    {
        var repoRoot = CreateTempDirectory();
        CreateRepositoryWithChange(repoRoot, added: true, modified: true, deleted: false, renamed: false);
        var analyzer = CreateAnalyzer(repoRoot);
        var workspace = CreateWorkspace(repoRoot);
        var head = HeadSha(repoRoot);

        var paths = await analyzer.GetChangedPathsAsync(workspace, null, head);

        Assert.Contains("src/keep.cs", paths.Select(p => p.Path));
        Assert.All(paths, p => Assert.Equal(ChangedPathStatus.Added, p.Status));
    }

    [Fact]
    public async Task GetChangedFilesAsync_RegressionSemantics_UnchangedByDetailSurface()
    {
        var repoRoot = CreateTempDirectory();
        var (baseCommit, headCommit) = CreateRepositoryWithChange(repoRoot, added: true, modified: true, deleted: true, renamed: true);
        var analyzer = CreateAnalyzer(repoRoot);
        var workspace = CreateWorkspace(repoRoot);

        var legacy = await analyzer.GetChangedFilesAsync(workspace, baseCommit, headCommit);
        var detailed = await analyzer.GetChangedPathsAsync(workspace, baseCommit, headCommit);

        // Legacy surface: never deletions, renames keyed on the new path only.
        Assert.DoesNotContain("src/gone.cs", legacy);
        Assert.Contains("src/keep.cs", legacy);
        Assert.Contains("src/renamed-target.cs", legacy);
        Assert.DoesNotContain("src/renamed-source.cs", legacy);

        // Same paths modulo status detail: legacy set == detailed set minus deletions.
        Assert.Equal(
            detailed.Where(p => p.Status != ChangedPathStatus.Deleted).Select(p => p.Path).OrderBy(p => p),
            legacy.OrderBy(p => p));
    }

    [Fact]
    public async Task GetChangedPathsAsync_WhenWorkspaceDoesNotSupportIncremental_ReturnsEmpty()
    {
        var analyzer = CreateAnalyzer(CreateTempDirectory());
        var workspace = CreateWorkspace("/nonexistent");
        workspace.SupportsIncrementalUpdates = false;

        var paths = await analyzer.GetChangedPathsAsync(workspace, "from-sha", "to-sha");

        Assert.Empty(paths);
    }

    private static (string BaseCommit, string HeadCommit) CreateRepositoryWithChange(
        string repositoryPath,
        bool added,
        bool modified,
        bool deleted,
        bool renamed)
    {
        GitRepository.Init(repositoryPath);
        using var repository = new GitRepository(repositoryPath);
        var signature = new GitSignature("Phase192 Tests", "tests@opendeepwiki.local", DateTimeOffset.UtcNow);

        Directory.CreateDirectory(Path.Combine(repositoryPath, "src"));
        File.WriteAllText(Path.Combine(repositoryPath, "src", "keep.cs"), "original");
        File.WriteAllText(Path.Combine(repositoryPath, "src", "gone.cs"), "deleted later");
        File.WriteAllText(Path.Combine(repositoryPath, "src", "renamed-source.cs"), "renamed later");
        GitCommands.Stage(repository, "src/keep.cs");
        GitCommands.Stage(repository, "src/gone.cs");
        GitCommands.Stage(repository, "src/renamed-source.cs");
        var baseCommit = repository.Commit("base", signature, signature, new GitCommitOptions());

        if (added)
        {
            File.WriteAllText(Path.Combine(repositoryPath, "src", "new.cs"), "brand new");
            GitCommands.Stage(repository, "src/new.cs");
        }

        if (modified)
        {
            File.WriteAllText(Path.Combine(repositoryPath, "src", "keep.cs"), "modified content");
            GitCommands.Stage(repository, "src/keep.cs");
        }

        if (deleted)
        {
            File.Delete(Path.Combine(repositoryPath, "src", "gone.cs"));
            GitCommands.Stage(repository, "src/gone.cs");
        }

        if (renamed)
        {
            var oldPath = Path.Combine(repositoryPath, "src", "renamed-source.cs");
            var newPath = Path.Combine(repositoryPath, "src", "renamed-target.cs");
            File.Move(oldPath, newPath);
            GitCommands.Stage(repository, "src/renamed-source.cs");
            GitCommands.Stage(repository, "src/renamed-target.cs");
        }

        var headCommit = repository.Commit("head", signature, signature, new GitCommitOptions());
        return (baseCommit.Sha, headCommit.Sha);
    }

    private static string HeadSha(string repositoryPath)
    {
        using var repository = new GitRepository(repositoryPath);
        return repository.Head.Tip.Sha;
    }

    private static RepositoryWorkspace CreateWorkspace(string workingDirectory) => new()
    {
        Organization = "test-org",
        RepositoryName = "test-repo",
        BranchName = "main",
        WorkingDirectory = workingDirectory,
        SupportsIncrementalUpdates = true
    };

    private static RepositoryAnalyzer CreateAnalyzer(string repositoriesRoot)
    {
        return new RepositoryAnalyzer(
            Options.Create(new RepositoryAnalyzerOptions
            {
                RepositoriesDirectory = repositoriesRoot,
                AllowedLocalPathRoots = []
            }),
            NullLogger<RepositoryAnalyzer>.Instance);
    }

    private string CreateTempDirectory()
    {
        var path = Path.Combine(Path.GetTempPath(), "ut192-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(path);
        _tempDirectories.Add(path);
        return path;
    }
}
