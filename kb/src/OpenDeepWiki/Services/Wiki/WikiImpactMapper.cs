using System.Text.Json;
using System.Text.Json.Serialization;

namespace OpenDeepWiki.Services.Wiki;

/// <summary>
/// 变更路径的状态（Phase 192 / KB-42-03）。
/// </summary>
public enum ChangedPathStatus
{
    /// <summary>新增文件</summary>
    Added = 0,

    /// <summary>修改文件</summary>
    Modified = 1,

    /// <summary>删除文件</summary>
    Deleted = 2,

    /// <summary>重命名文件（Path 为新路径，OldPath 为旧路径）</summary>
    Renamed = 3
}

/// <summary>
/// 仓库中一个变更路径的明细，包含删除与重命名的旧路径。
/// </summary>
/// <param name="Path">相对路径（重命名时为新路径）。</param>
/// <param name="Status">变更状态。</param>
/// <param name="OldPath">重命名前的旧路径；非重命名时为 null。</param>
public sealed record ChangedPath(
    string Path,
    ChangedPathStatus Status,
    string? OldPath = null);

/// <summary>
/// 页面影响原因（DESIGN §1.3）。
/// </summary>
public enum ImpactReason
{
    /// <summary>页面记录的 SourceFiles 命中新增/修改路径</summary>
    SourceMatch = 0,

    /// <summary>页面记录的 SourceFiles 命中删除路径</summary>
    DeletedSourceMatch = 1,

    /// <summary>页面记录的 SourceFiles 命中重命名的旧路径</summary>
    RenamedSourceMatch = 2,

    /// <summary>删除的目录前缀命中页面记录的 SourceFiles</summary>
    DirectoryRemoval = 3,

    /// <summary>结构性探测新增的页面（无历史来源记录）</summary>
    OrphanAddition = 4
}

/// <summary>
/// 单个受影响页面的映射结果。
/// </summary>
/// <param name="CatalogPath">目录路径。</param>
/// <param name="DocFileId">关联文档 ID；无文档时为 null。</param>
/// <param name="Reason">首要影响原因（多原因时取先命中的规则）。</param>
public sealed record PageImpact(
    string CatalogPath,
    string? DocFileId,
    ImpactReason Reason);

/// <summary>
/// 参与映射的目录叶子快照（服务层从 DocCatalogs ⋈ DocFiles 加载）。
/// </summary>
/// <param name="Path">目录路径。</param>
/// <param name="Title">目录标题。</param>
/// <param name="Order">目录排序值，决定确定性处理顺序。</param>
/// <param name="DocFileId">关联文档 ID。</param>
/// <param name="SourceFilesJson">DocFile.SourceFiles 原始 JSON（可为 null）。</param>
public sealed record WikiCatalogLeaf(
    string Path,
    string Title,
    int Order,
    string? DocFileId,
    string? SourceFilesJson)
{
    /// <summary>
    /// 解析 SourceFiles JSON 数组。null / 空 / 不可解析时返回空列表 ——
    /// 缺失元数据的页面不会被确定性选中（DESIGN §1.3 规则 5）。
    /// </summary>
    public IReadOnlyList<string> ParseSourceFiles()
    {
        if (string.IsNullOrWhiteSpace(SourceFilesJson))
        {
            return Array.Empty<string>();
        }

        try
        {
            var parsed = JsonSerializer.Deserialize<List<string>>(SourceFilesJson);
            if (parsed is null)
            {
                return Array.Empty<string>();
            }

            return parsed
                .Where(p => !string.IsNullOrWhiteSpace(p))
                .Select(NormalizePath)
                .ToList();
        }
        catch (JsonException)
        {
            return Array.Empty<string>();
        }
    }

    internal static string NormalizePath(string path)
    {
        return path.Replace('\\', '/').TrimStart('/');
    }
}

/// <summary>
/// 变更路径 → 受影响 wiki 页面的确定性映射器（DESIGN §1.3）。
/// 纯函数，无 LLM、无数据库访问。
/// </summary>
public sealed class WikiImpactMapper
{
    /// <summary>
    /// 计算受影响页面集合（按目录 Order 确定性排序，原因按规则顺序取首个命中）。
    /// </summary>
    /// <param name="leaves">叶子目录快照（含 DocFile.SourceFiles JSON）。</param>
    /// <param name="changedPaths">本次合并的变更路径明细。</param>
    /// <param name="orphanAdditions">输出：未被任何页面引用的新增路径（DESIGN §1.3 规则 4）。</param>
    public IReadOnlyList<PageImpact> Compute(
        IReadOnlyList<WikiCatalogLeaf> leaves,
        IReadOnlyList<ChangedPath> changedPaths,
        out IReadOnlyList<string> orphanAdditions)
    {
        var impacts = new List<PageImpact>();
        orphanAdditions = Array.Empty<string>();

        if (changedPaths.Count == 0)
        {
            return impacts;
        }

        // 每个叶子只解析一次来源列表。
        var leafSources = leaves
            .Select(leaf => (Leaf: leaf, Sources: leaf.ParseSourceFiles()))
            .ToList();

        // 规则 4 的支撑集合：所有页面引用过的路径。
        var referencedPaths = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (_, sources) in leafSources)
        {
            foreach (var source in sources)
            {
                referencedPaths.Add(source);
            }
        }

        // Ordinal (case-sensitive): Linux git trees distinguish case-variant
        // files, matching GitTool/DocTool scoped-read checks. Normalization
        // handles only slashes; a case variant must not attribute to a page
        // recording the differently-cased genuine source.
        var modifiedOrAdded = new HashSet<string>(
            changedPaths
                .Where(p => p.Status is ChangedPathStatus.Added or ChangedPathStatus.Modified
                            || (p.Status == ChangedPathStatus.Renamed && referencedPaths.Contains(WikiCatalogLeaf.NormalizePath(p.Path))))
                .Select(p => WikiCatalogLeaf.NormalizePath(p.Path)),
            StringComparer.Ordinal);

        var deletedPaths = changedPaths
            .Where(p => p.Status == ChangedPathStatus.Deleted)
            .Select(p => WikiCatalogLeaf.NormalizePath(p.Path))
            .ToList();
        // F-5: a path deleted at the tip supersedes an older Added/Modified
        // entry for the same path (pending-skipped union); DeletedSourceMatch
        // must win over rule 1.
        foreach (var deleted in deletedPaths) modifiedOrAdded.Remove(deleted);

        var oldRenamedPaths = new HashSet<string>(
            changedPaths
                .Where(p => p.Status == ChangedPathStatus.Renamed && !string.IsNullOrEmpty(p.OldPath))
                .Select(p => WikiCatalogLeaf.NormalizePath(p.OldPath!)),
            StringComparer.Ordinal);

        foreach (var (leaf, sources) in leafSources.OrderBy(x => x.Leaf.Order).ThenBy(x => x.Leaf.Path, StringComparer.Ordinal))
        {
            if (sources.Count == 0)
            {
                // 规则 5：无来源元数据的页面不被确定性选中。
                continue;
            }

            // 规则 1：SourceMatch
            if (sources.Any(s => modifiedOrAdded.Contains(s)))
            {
                impacts.Add(new PageImpact(leaf.Path, leaf.DocFileId, ImpactReason.SourceMatch));
                continue;
            }

            // 规则 2a：DeletedSourceMatch
            if (sources.Any(s => deletedPaths.Any(d => string.Equals(d, s, StringComparison.Ordinal))))
            {
                impacts.Add(new PageImpact(leaf.Path, leaf.DocFileId, ImpactReason.DeletedSourceMatch));
                continue;
            }

            // 规则 2b：RenamedSourceMatch（旧路径命中）
            if (sources.Any(s => oldRenamedPaths.Contains(s)))
            {
                impacts.Add(new PageImpact(leaf.Path, leaf.DocFileId, ImpactReason.RenamedSourceMatch));
                continue;
            }

            // 规则 3：DirectoryRemoval（删除路径作为目录前缀命中）
            if (sources.Any(s => deletedPaths.Any(d =>
                    s.StartsWith(d + "/", StringComparison.Ordinal))))
            {
                impacts.Add(new PageImpact(leaf.Path, leaf.DocFileId, ImpactReason.DirectoryRemoval));
            }
        }

        // 规则 4：孤儿新增（被任何页面引用的新增路径除外）。
        orphanAdditions = changedPaths
            .Where(p => p.Status == ChangedPathStatus.Added && !referencedPaths.Contains(WikiCatalogLeaf.NormalizePath(p.Path)) && !deletedPaths.Contains(WikiCatalogLeaf.NormalizePath(p.Path)))
            .Select(p => WikiCatalogLeaf.NormalizePath(p.Path))
            .Distinct(StringComparer.Ordinal)
            .OrderBy(p => p, StringComparer.Ordinal)
            .ToList();

        return impacts;
    }

    /// <summary>
    /// True when a leaf is a document page (has a DocFile) but carries no
    /// parseable SourceFiles provenance. DocFile-less navigation nodes are
    /// excluded: they legitimately have no sources (F-2).
    /// </summary>
    public static bool HasMetadataLessDocPage(IReadOnlyList<WikiCatalogLeaf> leaves)
    {
        return leaves.Any(l => !string.IsNullOrEmpty(l.DocFileId) && l.ParseSourceFiles().Count == 0);
    }

    /// <summary>
    /// 序列化变更路径列表（台账 / 任务字段用）。
    /// </summary>
    public static string SerializeChangedPaths(IReadOnlyList<ChangedPath> changedPaths)
    {
        return JsonSerializer.Serialize(
            changedPaths.Select(p => new ChangedPathDto
            {
                Path = p.Path,
                Status = p.Status.ToString(),
                OldPath = p.OldPath
            }),
            new JsonSerializerOptions { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull });
    }

    /// <summary>
    /// 反序列化变更路径列表；null / 空 / 不可解析时返回空列表。
    /// </summary>
    public static IReadOnlyList<ChangedPath> DeserializeChangedPaths(string? json) =>
        TryDeserializeChangedPaths(json, out var paths) ? paths : Array.Empty<ChangedPath>();

    public static bool TryDeserializeChangedPaths(string? json, out IReadOnlyList<ChangedPath> paths)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            paths = Array.Empty<ChangedPath>();
            return true;
        }

        try
        {
            var dtos = JsonSerializer.Deserialize<List<ChangedPathDto>>(json);
            if (dtos is null)
            {
                paths = Array.Empty<ChangedPath>();
                return false;
            }

            paths = dtos
                .Where(d => !string.IsNullOrWhiteSpace(d.Path))
                .Select(d => new ChangedPath(
                    d.Path!,
                    Enum.TryParse<ChangedPathStatus>(d.Status, ignoreCase: true, out var status)
                        ? status
                        : ChangedPathStatus.Modified,
                    d.OldPath))
                .ToList();
            return true;
        }
        catch (JsonException)
        {
            paths = Array.Empty<ChangedPath>();
            return false;
        }
    }

    /// <summary>
    /// Scout trigger decision (DESIGN §1.4): orphan additions above the threshold,
    /// or a rename that moved a whole top-level directory.
    /// </summary>
    public static bool ShouldRunStructuralScout(int orphanCount, bool hasTopLevelDirectoryRename, int maxOrphanAddsBeforeScout)
    {
        // Phase 192 contract (incremental-updates.mdx): ANY orphan addition
        // runs the scout in that run; the baseline is never withheld for
        // orphan accumulation. maxOrphanAddsBeforeScout is retained only for
        // config compatibility and is intentionally not a setting surface:
        // it no longer gates the scout and must not be documented as a
        // tolerated-orphan count.
        _ = maxOrphanAddsBeforeScout;
        return orphanCount > 0 || hasTopLevelDirectoryRename;
    }

    /// <summary>
    /// True when a rename crossed top-level directories (first path segment differs).
    /// </summary>
    public static bool HasTopLevelDirectoryRename(IReadOnlyList<ChangedPath> changedPaths)
    {
        return changedPaths.Any(change =>
            change.Status == ChangedPathStatus.Renamed
            && !string.IsNullOrEmpty(change.OldPath)
            && !string.Equals(
                TopLevelSegment(change.Path),
                TopLevelSegment(change.OldPath!),
                StringComparison.Ordinal));
    }

    private static string TopLevelSegment(string path)
    {
        var normalized = path.Replace('\\', '/');
        var slash = normalized.IndexOf('/');
        return slash <= 0 ? normalized : normalized[..slash];
    }

    /// <summary>
    /// 计算单个页面记录的来源中，本次命中变更的路径子集（DESIGN §2 步骤4：
    /// per-page changed-paths prompt）。与 Compute 的规则 1-3 同判据。
    /// </summary>
    public static IReadOnlyList<ChangedPath> AttributePathsForPage(
        IReadOnlyList<string> pageSourcePaths,
        IReadOnlyList<ChangedPath> changedPaths)
    {
        var attributed = new List<ChangedPath>();
        // A Deleted entry for a path supersedes any older Added/Modified
        // entry for the same path in the union; never treat it as live.
        var deletedPaths = new HashSet<string>(
            changedPaths.Where(p => p.Status == ChangedPathStatus.Deleted).Select(p => WikiCatalogLeaf.NormalizePath(p.Path)),
            StringComparer.Ordinal);

        foreach (var change in changedPaths)
        {
            var newSide = WikiCatalogLeaf.NormalizePath(change.Path);
            var oldSide = change.OldPath is null ? null : WikiCatalogLeaf.NormalizePath(change.OldPath);

            var hitOldSide = oldSide is not null && pageSourcePaths.Any(s => string.Equals(s, oldSide, StringComparison.Ordinal));
            // F-13: a new-side path deleted later in the union supersedes live
            // entries for that path, but a Renamed entry whose old side hits
            // this page still attributes (RenamedSourceMatch) — the page
            // referenced the pre-rename source.
            if (change.Status != ChangedPathStatus.Deleted
                && deletedPaths.Contains(newSide)
                && !hitOldSide)
            {
                continue;
            }

            var hit = hitOldSide
                || pageSourcePaths.Any(s =>
                    string.Equals(s, newSide, StringComparison.Ordinal)
                    || (change.Status == ChangedPathStatus.Deleted
                        && s.StartsWith(newSide + "/", StringComparison.Ordinal)));

            if (hit)
            {
                attributed.Add(change);
            }
        }

        return attributed;
    }

    private sealed class ChangedPathDto
    {
        public string? Path { get; set; }
        public string? Status { get; set; }
        public string? OldPath { get; set; }
    }
}
