using System.ComponentModel.DataAnnotations;

namespace OpenDeepWiki.Entities;

/// <summary>
/// 页面生成台账行的状态。
/// </summary>
public enum WikiPageGenerationRecordStatus
{
    /// <summary>已排队，尚未执行</summary>
    Pending = 0,

    /// <summary>页面内容已写入</summary>
    Written = 1,

    /// <summary>超出单次上限被跳过（NeedsFollowUp）</summary>
    Skipped = 2,

    /// <summary>页面再生失败</summary>
    Failed = 3
}

/// <summary>
/// Wiki 页面生成台账实体（Phase 192 / KB-42-03）。
/// 每次增量运行按受影响页面各写一行，作为页面级差异证据、
/// 漂移探测器输入与重放标识来源（DESIGN §4.2）。
/// </summary>
public class WikiPageGenerationRecord : AggregateRoot<string>
{
    /// <summary>
    /// 运行标识（增量任务 ID 或新生成的 GUID）
    /// </summary>
    [Required]
    [StringLength(36)]
    public string RunId { get; set; } = string.Empty;

    /// <summary>
    /// 仓库分支ID
    /// </summary>
    [Required]
    [StringLength(36)]
    public string RepositoryBranchId { get; set; } = string.Empty;

    /// <summary>
    /// 分支语言ID
    /// </summary>
    [Required]
    [StringLength(36)]
    public string BranchLanguageId { get; set; } = string.Empty;

    /// <summary>
    /// 触发本次运行的合并 Commit SHA
    /// </summary>
    [StringLength(40)]
    public string? MergeCommitSha { get; set; }

    /// <summary>
    /// 运行基线 Commit SHA
    /// </summary>
    [StringLength(40)]
    public string? PreviousCommitSha { get; set; }

    /// <summary>
    /// 本次运行使用的变更路径集（JSON）
    /// </summary>
    public string? ChangedPathsJson { get; set; }

    /// <summary>
    /// 受影响页面的目录路径
    /// </summary>
    [Required]
    [StringLength(1000)]
    public string CatalogPath { get; set; } = string.Empty;

    /// <summary>
    /// 影响原因（WikiImpactMapper.ImpactReason 的名称）
    /// </summary>
    [StringLength(64)]
    public string? ImpactReason { get; set; }

    /// <summary>
    /// 写入前页面内容的 sha256（小写十六进制）
    /// </summary>
    [StringLength(64)]
    public string? BeforeContentSha256 { get; set; }

    /// <summary>
    /// 写入后页面内容的 sha256（小写十六进制）
    /// </summary>
    [StringLength(64)]
    public string? AfterContentSha256 { get; set; }

    /// <summary>
    /// 使用的模型 ID
    /// </summary>
    [StringLength(200)]
    public string? ModelId { get; set; }

    /// <summary>
    /// 页面运行的工具调用次数（未知时为 null）
    /// </summary>
    public int? ToolCallCount { get; set; }

    /// <summary>
    /// 行状态
    /// </summary>
    public WikiPageGenerationRecordStatus Status { get; set; } = WikiPageGenerationRecordStatus.Pending;

    /// <summary>
    /// 错误信息
    /// </summary>
    public string? Error { get; set; }
}
