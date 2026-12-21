using System.ComponentModel.DataAnnotations;

namespace OpenDeepWiki.Entities;

/// <summary>
/// Wiki 再生状态实体（Phase 192 / KB-42-03）。
/// 每个 BranchLanguage 唯一一行，记录增量运行进度与已记录漂移
/// （recorded drift）状态；DriftFlag 为真时增量引擎让位于
/// 全量再生升级（DESIGN §3.1）。
/// </summary>
public class WikiRegenerationState : AggregateRoot<string>
{
    /// <summary>
    /// 分支语言ID（唯一）
    /// </summary>
    [Required]
    [StringLength(36)]
    public string BranchLanguageId { get; set; } = string.Empty;

    /// <summary>
    /// 最近一次增量运行的 RunId
    /// </summary>
    [StringLength(36)]
    public string? LastIncrementalRunId { get; set; }

    /// <summary>
    /// 最近一次增量运行的合并 Commit SHA
    /// </summary>
    [StringLength(40)]
    public string? LastIncrementalMergeSha { get; set; }

    /// <summary>
    /// 连续失败次数（达到阈值触发漂移记录）
    /// </summary>
    public int ConsecutiveFailures { get; set; }

    /// <summary>
    /// 是否已记录漂移
    /// </summary>
    public bool DriftFlag { get; set; }

    /// <summary>
    /// 漂移原因
    /// </summary>
    [StringLength(500)]
    public string? DriftReason { get; set; }

    /// <summary>
    /// 漂移记录时间
    /// </summary>
    public DateTime? DriftRecordedAt { get; set; }

    /// <summary>
    /// 漂移记录者（internal:detector / external:owner / operator 等）
    /// </summary>
    [StringLength(200)]
    public string? DriftRecordedBy { get; set; }

    /// <summary>
    /// 连续 NeedsFollowUp 运行计数（>=2 升级为漂移）
    /// </summary>
    public int NeedsFollowUpCount { get; set; }
}
