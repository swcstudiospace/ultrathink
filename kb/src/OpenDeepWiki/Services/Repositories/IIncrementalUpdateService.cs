namespace OpenDeepWiki.Services.Repositories;

/// <summary>
/// 增量更新服务接口
/// 封装增量更新的核心业务逻辑
/// </summary>
public interface IIncrementalUpdateService
{
    /// <summary>
    /// 处理单个仓库的增量更新。
    /// merge-ping 携带的变更集（task.ChangedPathsJson）优先于 git-range diff（DESIGN §5.3）。
    /// </summary>
    /// <param name="repositoryId">仓库ID</param>
    /// <param name="branchId">分支ID</param>
    /// <param name="taskId">增量任务ID（读取 MergeCommitSha / ChangedPathsJson）；null 表示无任务上下文</param>
    /// <param name="cancellationToken">取消令牌</param>
    /// <returns>更新结果</returns>
    Task<IncrementalUpdateResult> ProcessIncrementalUpdateAsync(
        string repositoryId,
        string branchId,
        string? taskId = null,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 合并 ping 触发（Phase 192 / KB-42-03，DESIGN §5.1）。
    /// 同一 mergeSha 幂等：重复 ping 返回既有任务 ID，零新行。
    /// </summary>
    /// <param name="repositoryId">仓库ID</param>
    /// <param name="branchId">分支ID</param>
    /// <param name="mergeSha">合并 Commit SHA</param>
    /// <param name="changedPaths">变更路径明细（可空 —— 空任务回退 git-range diff）</param>
    /// <param name="source">ping 来源标识（日志/审计用）</param>
    /// <param name="cancellationToken">取消令牌</param>
    /// <returns>任务ID</returns>
    Task<string> TriggerMergePingAsync(
        string repositoryId,
        string branchId,
        string mergeSha,
        IReadOnlyList<OpenDeepWiki.Services.Wiki.ChangedPath>? changedPaths,
        string? source,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 记录外部漂移（DESIGN §3.1.2）：置位该分支全部语言的 DriftFlag，
    /// 下一次增量处理将升级为全量再生。
    /// </summary>
    Task<bool> RecordDriftAsync(
        string repositoryId,
        string branchId,
        string reason,
        string recordedBy,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 检查仓库是否需要增量更新
    /// </summary>
    /// <param name="repositoryId">仓库ID</param>
    /// <param name="branchId">分支ID</param>
    /// <param name="cancellationToken">取消令牌</param>
    /// <returns>是否需要更新及变更信息</returns>
    Task<UpdateCheckResult> CheckForUpdatesAsync(
        string repositoryId,
        string branchId,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 手动触发增量更新
    /// </summary>
    /// <param name="repositoryId">仓库ID</param>
    /// <param name="branchId">分支ID</param>
    /// <param name="cancellationToken">取消令牌</param>
    /// <returns>创建的任务ID</returns>
    Task<string> TriggerManualUpdateAsync(
        string repositoryId,
        string branchId,
        CancellationToken cancellationToken = default);
}

/// <summary>
/// 增量更新结果
/// </summary>
public class IncrementalUpdateResult
{
    /// <summary>
    /// 是否成功
    /// </summary>
    public bool Success { get; set; }

    /// <summary>
    /// 错误信息
    /// </summary>
    public string? ErrorMessage { get; set; }

    /// <summary>
    /// 上次处理的 Commit ID
    /// </summary>
    public string? PreviousCommitId { get; set; }

    /// <summary>
    /// 当前 Commit ID
    /// </summary>
    public string? CurrentCommitId { get; set; }

    /// <summary>
    /// 变更文件数量
    /// </summary>
    public int ChangedFilesCount { get; set; }

    /// <summary>
    /// 更新的文档数量
    /// </summary>
    public int UpdatedDocumentsCount { get; set; }

    /// <summary>
    /// 处理耗时
    /// </summary>
    public TimeSpan Duration { get; set; }

    /// <summary>
    /// 本次运行的 RunId（台账查询键；Phase 192）
    /// </summary>
    public string? RunId { get; set; }

    /// <summary>
    /// 确定性映射出的受影响页面数（Phase 192）
    /// </summary>
    public int AffectedPagesCount { get; set; }

    /// <summary>
    /// 本分支存在已记录漂移，任务升级为全量再生（Phase 192，DESIGN §3.2）
    /// </summary>
    public bool EscalatedToFullRegen { get; set; }

    /// <summary>
    /// 超出单次页面再生上限，剩余页面记为 Skipped，需要后续运行（Phase 192，DESIGN §2 步骤3）
    /// </summary>
    public bool NeedsFollowUp { get; set; }
}

/// <summary>
/// 更新检查结果
/// </summary>
public class UpdateCheckResult
{
    /// <summary>
    /// 是否需要更新
    /// </summary>
    public bool NeedsUpdate { get; set; }

    /// <summary>
    /// 上次处理的 Commit ID
    /// </summary>
    public string? PreviousCommitId { get; set; }

    /// <summary>
    /// 当前 Commit ID
    /// </summary>
    public string? CurrentCommitId { get; set; }

    /// <summary>
    /// 变更文件列表
    /// </summary>
    public string[]? ChangedFiles { get; set; }

    /// <summary>
    /// 变更路径明细（含删除与重命名旧路径；Phase 192）
    /// </summary>
    public IReadOnlyList<OpenDeepWiki.Services.Wiki.ChangedPath>? ChangedPaths { get; set; }
}
