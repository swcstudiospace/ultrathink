using Microsoft.EntityFrameworkCore;
using OpenDeepWiki.EFCore;
using OpenDeepWiki.Entities;

namespace OpenDeepWiki.Services.Wiki;

/// <summary>
/// 页面生成台账与再生状态行的读写服务（DESIGN §4.2 / §3.1 / §6）。
/// 无状态：直接围绕 IContext 操作，调用方负责 SaveChanges 语义。
/// </summary>
public sealed class WikiPageGenerationRecordService
{
    private readonly IContext _context;

    public WikiPageGenerationRecordService(IContext context)
    {
        _context = context ?? throw new ArgumentNullException(nameof(context));
    }

    /// <summary>
    /// 服务层加载：某分支语言的叶子目录 + DocFile.SourceFiles（DESIGN §1.3 尾注）。
    /// 单次 DocCatalogs ⋈ DocFiles 批查询，与 WikiService.GetCatalogAsync 同形。
    /// </summary>
    public static async Task<IReadOnlyList<WikiCatalogLeaf>> LoadLeavesAsync(
        IContext context,
        string branchLanguageId,
        CancellationToken cancellationToken = default)
    {
        var rows = await context.DocCatalogs
            .AsNoTracking()
            .Where(c => c.BranchLanguageId == branchLanguageId && !c.IsDeleted)
            .OrderBy(c => c.Order)
            .Select(c => new { c.Path, c.Title, c.Order, c.DocFileId })
            .ToListAsync(cancellationToken);

        var docFileIds = rows
            .Where(r => !string.IsNullOrEmpty(r.DocFileId))
            .Select(r => r.DocFileId!)
            .Distinct()
            .ToList();

        var sourceFiles = new Dictionary<string, string?>();
        if (docFileIds.Count > 0)
        {
            var docs = await context.DocFiles
                .AsNoTracking()
                .Where(f => docFileIds.Contains(f.Id))
                .Select(f => new { f.Id, f.SourceFiles })
                .ToListAsync(cancellationToken);
            foreach (var doc in docs)
            {
                sourceFiles[doc.Id] = doc.SourceFiles;
            }
        }

        return rows
            .Select(r => new WikiCatalogLeaf(
                r.Path,
                r.Title,
                r.Order,
                r.DocFileId,
                string.IsNullOrEmpty(r.DocFileId) ? null : sourceFiles.GetValueOrDefault(r.DocFileId)))
            .ToList();
    }

    /// <summary>
    /// 追加一行台账（不落盘 —— 由调用方 SaveChanges，便于与页面写同事务边界）。
    /// </summary>
    public WikiPageGenerationRecord Append(
        string runId,
        string repositoryBranchId,
        string branchLanguageId,
        string? mergeCommitSha,
        string? previousCommitSha,
        string? changedPathsJson,
        string catalogPath,
        ImpactReason? impactReason,
        WikiPageGenerationRecordStatus status,
        string? beforeContentSha256 = null,
        string? afterContentSha256 = null,
        string? modelId = null,
        int? toolCallCount = null,
        string? error = null)
    {
        // F-1: RunId is varchar(36); a 'scout:'+Guid marker (42 chars) would
        // fail on Postgres. Strip the prefix so marker rows store the Guid.
        var normalizedRunId = runId.StartsWith("scout:", StringComparison.OrdinalIgnoreCase) ? runId[6..] : runId;
        var record = new WikiPageGenerationRecord
        {
            Id = Guid.NewGuid().ToString(),
            RunId = normalizedRunId,
            RepositoryBranchId = repositoryBranchId,
            BranchLanguageId = branchLanguageId,
            MergeCommitSha = mergeCommitSha,
            PreviousCommitSha = previousCommitSha,
            ChangedPathsJson = changedPathsJson,
            CatalogPath = catalogPath,
            ImpactReason = impactReason?.ToString(),
            BeforeContentSha256 = beforeContentSha256,
            AfterContentSha256 = afterContentSha256,
            ModelId = modelId,
            ToolCallCount = toolCallCount,
            Status = status,
            Error = error,
            CreatedAt = DateTime.UtcNow
        };

        _context.WikiPageGenerationRecords.Add(record);
        return record;
    }

    /// <summary>
    /// 读取某次运行的全部台账行（页面级差异证据，GET impact 端点用）。
    /// </summary>
    public async Task<List<WikiPageGenerationRecord>> GetRunRecordsAsync(
        string runId,
        CancellationToken cancellationToken = default)
    {
        return await _context.WikiPageGenerationRecords
            .AsNoTracking()
            .Where(r => !r.IsDeleted && r.RunId == runId)
            .OrderBy(r => r.CreatedAt)
            .ThenBy(r => r.CatalogPath)
            .ToListAsync(cancellationToken);
    }

    /// <summary>
    /// 加载或创建分支语言的再生状态行（不落盘）。
    /// </summary>
    public async Task<WikiRegenerationState> GetOrCreateStateAsync(
        string branchLanguageId,
        CancellationToken cancellationToken = default)
    {
        var state = await _context.WikiRegenerationStates
            .FirstOrDefaultAsync(s => !s.IsDeleted && s.BranchLanguageId == branchLanguageId, cancellationToken);

        if (state is not null)
        {
            return state;
        }

        // Revive a soft-deleted row instead of inserting a duplicate that the
        // unique index on BranchLanguageId would reject.
        var deleted = await _context.WikiRegenerationStates
            .FirstOrDefaultAsync(s => s.IsDeleted && s.BranchLanguageId == branchLanguageId, cancellationToken);
        if (deleted is not null)
        {
            deleted.IsDeleted = false;
            deleted.DeletedAt = null;
            return deleted;
        }

        state = new WikiRegenerationState
        {
            Id = Guid.NewGuid().ToString(),
            BranchLanguageId = branchLanguageId,
            CreatedAt = DateTime.UtcNow
        };

        _context.WikiRegenerationStates.Add(state);
        return state;
    }

    /// <summary>
    /// 记录漂移（DESIGN §3.1）——幂等：已记录时保留首次记录者/时间，仅刷新原因。
    /// </summary>
    public async Task<WikiRegenerationState> RecordDriftAsync(
        string branchLanguageId,
        string reason,
        string recordedBy,
        CancellationToken cancellationToken = default)
    {
        var state = await GetOrCreateStateAsync(branchLanguageId, cancellationToken);

        if (!state.DriftFlag)
        {
            state.DriftFlag = true;
            state.DriftRecordedAt = DateTime.UtcNow;
            state.DriftRecordedBy = recordedBy;
        }

        state.DriftReason = reason;
        state.UpdateTimestamp();
        await _context.SaveChangesAsync(cancellationToken);
        return state;
    }

    /// <summary>
    /// 清除漂移标志并重置失败/跟进计数（全量再生升级后调用，DESIGN §3.2）。
    /// </summary>
    public async Task ClearDriftAsync(
        string branchLanguageId,
        CancellationToken cancellationToken = default)
    {
        var state = await _context.WikiRegenerationStates
            .FirstOrDefaultAsync(s => !s.IsDeleted && s.BranchLanguageId == branchLanguageId, cancellationToken);

        if (state is null)
        {
            // Ledger rows are committed per page during generation, before the
            // state row is created afterwards; a crash in between leaves
            // Written rows with no state. Still drop this language's ledger
            // so stale AfterContentSha256 rows are not flagged as drift.
            var orphanLedgerAll = await _context.WikiPageGenerationRecords
                .Where(r => !r.IsDeleted && r.BranchLanguageId == branchLanguageId)
                .ToListAsync(cancellationToken);
            var latestWrittenIdsOrphan = orphanLedgerAll
                .Where(r => r.Status == WikiPageGenerationRecordStatus.Written && r.AfterContentSha256 != null)
                .GroupBy(r => (r.BranchLanguageId, r.CatalogPath), new LatestWrittenKeyComparer())
                .Select(g => g.OrderByDescending(r => r.CreatedAt).First().Id)
                .ToHashSet(StringComparer.OrdinalIgnoreCase);
            var orphanLedger = orphanLedgerAll.Where(r => !latestWrittenIdsOrphan.Contains(r.Id))
                // F-2: preserve scout-review-pending markers across the epoch
                // reset; dropping them would legitimize the leaf for
                // unrestricted generation on the next full pass.
                .Where(r => !(r.Status == WikiPageGenerationRecordStatus.Pending && r.Error == "scout-review-pending")).ToList();
            _context.WikiPageGenerationRecords.RemoveRange(orphanLedger);
            await _context.SaveChangesAsync(cancellationToken);
            return;
        }

        state.DriftFlag = false;
        state.DriftReason = null;
        state.DriftRecordedAt = null;
        state.DriftRecordedBy = null;
        state.ConsecutiveFailures = 0;
        state.NeedsFollowUpCount = 0;
        // Full regeneration rewrites content outside any incremental run: drop
        // the pre-regeneration ledger pointer so the hash-ledger detector does
        // not keep comparing stale AfterContentSha256 values (and re-logging
        // mismatches) for languages the next incremental run does not attempt.
        state.LastIncrementalRunId = null;
        state.LastIncrementalMergeSha = null;
        // F-3: full regeneration establishes a new content baseline outside
        // the incremental ledger; stale Written hashes would otherwise make
        // the (now all-runs) detector re-flag every page. Drop this
        // language's ledger rows as the new epoch starts.
        // Epoch reset (both branches): drop the stale ledger but preserve
        // scout-review-pending markers. Preserving keeps a still-pending
        // scout leaf scoped-only (never legitimized for unrestricted full
        // generation); the full pass that just ran generated it scoped or
        // withheld the baseline via follow-up, so its marker is retried
        // scoped on the next pass rather than stranded.
        var staleLedgerAll = await _context.WikiPageGenerationRecords
            .Where(r => !r.IsDeleted && r.BranchLanguageId == branchLanguageId)
            .ToListAsync(cancellationToken);
        var latestWrittenIds = staleLedgerAll
            .Where(r => r.Status == WikiPageGenerationRecordStatus.Written && r.AfterContentSha256 != null)
            .GroupBy(r => (r.BranchLanguageId, r.CatalogPath), new LatestWrittenKeyComparer())
            .Select(g => g.OrderByDescending(r => r.CreatedAt).First().Id)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        var staleLedger = staleLedgerAll
            .Where(r => !latestWrittenIds.Contains(r.Id) && !(r.Status == WikiPageGenerationRecordStatus.Pending && r.Error == "scout-review-pending")).ToList();
        _context.WikiPageGenerationRecords.RemoveRange(staleLedger);
        state.UpdateTimestamp();
        await _context.SaveChangesAsync(cancellationToken);
    }

    /// <summary>
    /// 台账保留策略：每个分支只保留最近 N 次运行（DESIGN §6 Retention）。
    /// 返回删除行数。
    /// </summary>
    public async Task<int> PruneLedgerAsync(
        string repositoryBranchId,
        int retentionRuns,
        CancellationToken cancellationToken = default)
    {
        if (retentionRuns < 0)
        {
            retentionRuns = 0;
        }

        var recentRuns = await _context.WikiPageGenerationRecords
            .AsNoTracking()
            .Where(r => !r.IsDeleted && r.RepositoryBranchId == repositoryBranchId)
            .GroupBy(r => r.RunId)
            .Select(g => new { RunId = g.Key, LastSeen = g.Max(r => r.CreatedAt) })
            .OrderByDescending(x => x.LastSeen)
            .Skip(retentionRuns)
            .Select(x => x.RunId)
            .ToListAsync(cancellationToken);

        if (recentRuns.Count == 0)
        {
            return 0;
        }

        var stale = await _context.WikiPageGenerationRecords
            .Where(r => r.RepositoryBranchId == repositoryBranchId && recentRuns.Contains(r.RunId))
            .ToListAsync(cancellationToken);

        if (stale.Count == 0)
        {
            return 0;
        }

        // F-3: never prune the latest Written row per page — the hash-ledger
        // detector compares against it long after its run ages out.
        var latestWrittenIds = (await _context.WikiPageGenerationRecords
            .AsNoTracking()
            .Where(r => !r.IsDeleted && r.RepositoryBranchId == repositoryBranchId
                        && r.Status == WikiPageGenerationRecordStatus.Written
                        && r.AfterContentSha256 != null)
            .Select(r => new { r.Id, r.BranchLanguageId, r.CatalogPath, r.CreatedAt })
            .ToListAsync(cancellationToken))
            .GroupBy(r => (r.BranchLanguageId, r.CatalogPath), new LatestWrittenKeyComparer())
            .Select(g => g.OrderByDescending(r => r.CreatedAt).First().Id)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        // F-12: scout-review-pending markers are the only persisted
        // pending-review gate for scout-created leaves; pruning them would
        // legitimize those leaves (and their provenance) permanently.
        stale = stale.Where(r => !latestWrittenIds.Contains(r.Id)
                                 && !(r.Status == WikiPageGenerationRecordStatus.Pending && r.Error == "scout-review-pending")).ToList();
        if (stale.Count == 0)
        {
            return 0;
        }

        _context.WikiPageGenerationRecords.RemoveRange(stale);
        await _context.SaveChangesAsync(cancellationToken);
        return stale.Count;
    }

    private sealed class LatestWrittenKeyComparer : IEqualityComparer<(string BranchLanguageId, string CatalogPath)>
    {
        public bool Equals((string BranchLanguageId, string CatalogPath) x, (string BranchLanguageId, string CatalogPath) y) =>
            string.Equals(x.BranchLanguageId, y.BranchLanguageId, StringComparison.OrdinalIgnoreCase)
            && string.Equals(x.CatalogPath, y.CatalogPath, StringComparison.OrdinalIgnoreCase);

        public int GetHashCode((string BranchLanguageId, string CatalogPath) obj) =>
            HashCode.Combine(
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.BranchLanguageId ?? string.Empty),
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.CatalogPath ?? string.Empty));
    }
}
