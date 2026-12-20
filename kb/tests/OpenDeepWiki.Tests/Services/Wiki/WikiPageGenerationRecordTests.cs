using System.Security.Cryptography;
using System.Text;
using Microsoft.EntityFrameworkCore;
using OpenDeepWiki.EFCore;
using OpenDeepWiki.Entities;
using OpenDeepWiki.Services.Repositories;
using OpenDeepWiki.Services.Wiki;
using Xunit;

namespace OpenDeepWiki.Tests.Services.Wiki;

/// <summary>
/// Phase 192 / KB-42-03: run ledger + regeneration state service over EF InMemory
/// (DESIGN §4.2 ledger, §3.1 state, §6 retention; AC-EVID). Also cross-checks the
/// shared WikiContentHash recipe against the catalog API hash (DESIGN §3.1.4).
/// </summary>
public class WikiPageGenerationRecordTests : IDisposable
{
    private readonly TestDbContext _context;
    private readonly WikiPageGenerationRecordService _service;
    private readonly string _branchId = Guid.NewGuid().ToString();
    private readonly string _languageId = Guid.NewGuid().ToString();

    public WikiPageGenerationRecordTests()
    {
        var options = new DbContextOptionsBuilder<TestDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString())
            .Options;

        _context = new TestDbContext(options);
        _context.Database.EnsureCreated();
        _service = new WikiPageGenerationRecordService(_context);
    }

    public void Dispose() => _context.Dispose();

    [Fact]
    public async Task Append_WritesLedgerRowWithBeforeAfterShaPair()
    {
        const string before = "# Auth\nold body";
        const string after = "# Auth\nnew body";
        var expectedBefore = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(before))).ToLowerInvariant();
        var expectedAfter = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(after))).ToLowerInvariant();

        _service.Append(
            "run-1",
            _branchId,
            _languageId,
            mergeCommitSha: "head-sha",
            previousCommitSha: "base-sha",
            changedPathsJson: "[{\"Path\":\"src/a.cs\",\"Status\":\"Modified\"}]",
            catalogPath: "1-auth",
            impactReason: ImpactReason.SourceMatch,
            status: WikiPageGenerationRecordStatus.Written,
            beforeContentSha256: expectedBefore,
            afterContentSha256: expectedAfter,
            modelId: "muse-spark-1.3-contributor",
            toolCallCount: 4);
        await _context.SaveChangesAsync();

        var rows = await _service.GetRunRecordsAsync("run-1");
        var row = Assert.Single(rows);
        Assert.Equal("1-auth", row.CatalogPath);
        Assert.Equal("SourceMatch", row.ImpactReason);
        Assert.Equal(expectedBefore, row.BeforeContentSha256);
        Assert.Equal(expectedAfter, row.AfterContentSha256);
        Assert.Equal(WikiPageGenerationRecordStatus.Written, row.Status);
        Assert.Equal(4, row.ToolCallCount);
    }

    [Fact]
    public void WikiContentHash_MatchesCatalogApiRecipe()
    {
        // Same lowercase-hex SHA256 over UTF8 bytes as #510's catalog Hash (#WikiService).
        const string content = "wiki page body";
        var expected = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(content))).ToLowerInvariant();

        Assert.Equal(expected, WikiContentHash.Sha256Hex(content));
        Assert.Equal(64, WikiContentHash.Sha256Hex(string.Empty).Length);
    }

    [Fact]
    public async Task GetOrCreateState_IsIdempotentPerLanguage()
    {
        var first = await _service.GetOrCreateStateAsync(_languageId);
        await _context.SaveChangesAsync();
        var second = await _service.GetOrCreateStateAsync(_languageId);

        Assert.Equal(first.Id, second.Id);
        Assert.Single(_context.WikiRegenerationStates.Local);
    }

    [Fact]
    public async Task RecordDrift_IsIdempotentAndPreservesFirstRecorder()
    {
        await _service.RecordDriftAsync(_languageId, "hash-mismatch", "internal:detector");

        // A second recorder keeps the first attribution (auditable first cause).
        await _service.RecordDriftAsync(_languageId, "counts-mismatch", "kb-sync-daemon");

        var state = await _context.WikiRegenerationStates.SingleAsync(s => s.BranchLanguageId == _languageId);
        Assert.True(state.DriftFlag);
        Assert.Equal("counts-mismatch", state.DriftReason);
        Assert.Equal("internal:detector", state.DriftRecordedBy);
        Assert.NotNull(state.DriftRecordedAt);
    }

    [Fact]
    public async Task ClearDrift_ResetsFlagsAndCounters()
    {
        var state = await _service.GetOrCreateStateAsync(_languageId);
        state.ConsecutiveFailures = 3;
        state.NeedsFollowUpCount = 2;
        state.LastIncrementalRunId = "run-before-full-regen";
        state.LastIncrementalMergeSha = "pre-regen-sha";
        await _context.SaveChangesAsync();
        await _service.RecordDriftAsync(_languageId, "follow-up-escalation", "internal:detector");

        await _service.ClearDriftAsync(_languageId);

        var cleared = await _context.WikiRegenerationStates.SingleAsync(s => s.BranchLanguageId == _languageId);
        Assert.False(cleared.DriftFlag);
        Assert.Null(cleared.DriftReason);
        Assert.Null(cleared.DriftRecordedAt);
        Assert.Null(cleared.DriftRecordedBy);
        Assert.Equal(0, cleared.ConsecutiveFailures);
        Assert.Equal(0, cleared.NeedsFollowUpCount);
        // Pre-regeneration ledger pointer dropped so the hash detector does
        // not keep comparing post-regeneration content against stale hashes.
        Assert.Null(cleared.LastIncrementalRunId);
        Assert.Null(cleared.LastIncrementalMergeSha);
    }

    [Fact]
    public async Task ClearDrift_WithoutStateRow_StillDropsLedgerButPreservesScoutMarker()
    {
        _service.Append(_branchId, _branchId, _languageId, "sha", "prev", null, "1-auth", ImpactReason.SourceMatch, WikiPageGenerationRecordStatus.Written, afterContentSha256: "abc");
        _service.Append(_branchId, _branchId, _languageId, "sha", "prev", null, "2-scout", ImpactReason.OrphanAddition, WikiPageGenerationRecordStatus.Pending, error: "scout-review-pending");
        await _context.SaveChangesAsync();
        Assert.Empty(await _context.WikiRegenerationStates.ToListAsync());

        await _service.ClearDriftAsync(_languageId);

        // Epoch reset drops the Written ledger row but preserves the
        // scout-review-pending marker (consistent in both branches).
        var remaining = await _context.WikiPageGenerationRecords.ToListAsync();
        var marker = Assert.Single(remaining);
        Assert.Equal("2-scout", marker.CatalogPath);
        Assert.Equal("scout-review-pending", marker.Error);
    }

    [Fact]
    public async Task PruneKeepsLastNRuns_PerBranch()
    {
        // 5 runs, retention 2 → the three oldest runs' rows are hard-deleted.
        for (var run = 1; run <= 5; run++)
        {
            var created = new DateTime(2026, 12, run, 0, 0, 0, DateTimeKind.Utc);
            for (var page = 0; page < 2; page++)
            {
                var row = _service.Append(
                    $"run-{run}",
                    _branchId,
                    _languageId,
                    "sha",
                    "prev",
                    null,
                    $"page-{page}",
                    ImpactReason.SourceMatch,
                    WikiPageGenerationRecordStatus.Written,
                    beforeContentSha256: null,
                    afterContentSha256: null);
                // Stagger CreatedAt so "recency" is deterministic.
                row.CreatedAt = created;
            }
        }

        await _context.SaveChangesAsync();

        var pruned = await _service.PruneLedgerAsync(_branchId, retentionRuns: 2);

        Assert.Equal(6, pruned);
        var remaining = await _context.WikiPageGenerationRecords.CountAsync();
        Assert.Equal(4, remaining);
        Assert.Empty(await _service.GetRunRecordsAsync("run-1"));
        Assert.Equal(2, (await _service.GetRunRecordsAsync("run-5")).Count);
    }

    [Fact]
    public async Task Prune_IsScopedToBranch()
    {
        _service.Append("run-a", _branchId, _languageId, null, null, null, "p", ImpactReason.SourceMatch, WikiPageGenerationRecordStatus.Written);
        _service.Append("run-b", "other-branch", _languageId, null, null, null, "p", ImpactReason.SourceMatch, WikiPageGenerationRecordStatus.Written);
        await _context.SaveChangesAsync();

        var pruned = await _service.PruneLedgerAsync(_branchId, retentionRuns: 0);

        Assert.Equal(1, pruned);
        Assert.Single(await _context.WikiPageGenerationRecords.ToListAsync());
    }

    [Fact]
    public async Task LoadLeaves_JoinsCatalogsWithSourceFilesJson()
    {
        _context.BranchLanguages.Add(new BranchLanguage
        {
            Id = _languageId,
            RepositoryBranchId = _branchId,
            LanguageCode = "zh",
            IsDefault = true
        });
        _context.DocFiles.Add(new DocFile
        {
            Id = "doc-1",
            BranchLanguageId = _languageId,
            Content = "body",
            SourceFiles = "[\"src/a.cs\"]"
        });
        _context.DocCatalogs.Add(new DocCatalog
        {
            Id = Guid.NewGuid().ToString(),
            BranchLanguageId = _languageId,
            Path = "1-page",
            Title = "Page One",
            Order = 7,
            DocFileId = "doc-1"
        });
        // Navigation node without a doc file.
        _context.DocCatalogs.Add(new DocCatalog
        {
            Id = Guid.NewGuid().ToString(),
            BranchLanguageId = _languageId,
            Path = "2-empty",
            Title = "Empty",
            Order = 8
        });
        await _context.SaveChangesAsync();

        var leaves = await WikiPageGenerationRecordService.LoadLeavesAsync(_context, _languageId);

        Assert.Equal(2, leaves.Count);
        var page = leaves.Single(l => l.Path == "1-page");
        Assert.Equal("Page One", page.Title);
        Assert.Equal(7, page.Order);
        Assert.Equal(["src/a.cs"], page.ParseSourceFiles().ToArray());
        Assert.Empty(leaves.Single(l => l.Path == "2-empty").ParseSourceFiles());
    }

    [Fact]
    public async Task EfContextTransaction_IsNoOpOnInMemoryProvider()
    {
        // DESIGN §4.3: BeginIfSupportedAsync returns null for InMemory so the ledger
        // write path is test-identical to production SQLite/PG.
        await using var transaction = await EfContextTransaction.BeginIfSupportedAsync(_context, CancellationToken.None);

        Assert.Null(transaction);
    }

    private sealed class TestDbContext(DbContextOptions<TestDbContext> options) : MasterDbContext(options);
}
