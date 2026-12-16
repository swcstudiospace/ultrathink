using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using OpenDeepWiki.EFCore;
using OpenDeepWiki.Entities;
using OpenDeepWiki.Services.Auth;
using OpenDeepWiki.Services.Repositories;
using OpenDeepWiki.Services.Wiki;

namespace OpenDeepWiki.Endpoints;

/// <summary>
/// 增量更新端点日志类（用于泛型日志记录器）
/// </summary>
public class IncrementalUpdateEndpointsLogger { }

/// <summary>
/// 增量更新 API 端点
/// 提供手动触发增量更新、查询任务状态和重试失败任务的功能
/// </summary>
public static class IncrementalUpdateEndpoints
{
    /// <summary>
    /// 注册所有增量更新相关端点
    /// </summary>
    public static IEndpointRouteBuilder MapIncrementalUpdateEndpoints(this IEndpointRouteBuilder app)
    {
        // 仓库增量更新触发端点
        var repoGroup = app.MapGroup("/api/v1/repositories")
            .WithTags("增量更新");

        repoGroup.MapPost("/{repositoryId}/branches/{branchId}/incremental-update", TriggerIncrementalUpdateAsync)
            .WithName("TriggerIncrementalUpdate")
            .WithSummary("手动触发增量更新")
            .WithDescription("为指定仓库和分支创建一个高优先级的增量更新任务");

        // 增量更新任务管理端点
        var taskGroup = app.MapGroup("/api/v1/incremental-updates")
            .WithTags("增量更新任务");

        taskGroup.MapGet("/{taskId}", GetTaskStatusAsync)
            .WithName("GetIncrementalUpdateTaskStatus")
            .WithSummary("获取任务状态")
            .WithDescription("获取指定增量更新任务的详细状态");

        taskGroup.MapPost("/{taskId}/retry", RetryFailedTaskAsync)
            .WithName("RetryFailedIncrementalUpdateTask")
            .WithSummary("重试失败任务")
            .WithDescription("重试一个失败的增量更新任务");

        // Phase 192 (KB-42-03): merge ping + page-level impact evidence + drift record
        repoGroup.MapPost("/{repositoryId}/branches/{branchId}/merge-ping", TriggerMergePingAsync)
            .WithName("TriggerMergePing")
            .WithSummary("合并 ping 触发增量更新")
            .WithDescription("仓库合并后由 CI/转发器调用；携带 mergeSha 与可选变更路径，幂等创建增量任务");

        taskGroup.MapGet("/{taskId}/impact", GetTaskImpactAsync)
            .WithName("GetIncrementalUpdateImpact")
            .WithSummary("获取任务页面级影响台账")
            .WithDescription("返回本次增量运行每个受影响页面的 before/after sha256 与影响原因");

        taskGroup.MapPost("/drift", RecordDriftAsync)
            .WithName("RecordWikiDrift")
            .WithSummary("记录 wiki 漂移")
            .WithDescription("外部漂移信号（hash/counts 不一致等）持久化后，下一次增量运行升级为全量再生");

        return app;
    }

    /// <summary>
    /// 合并 ping
    /// POST /api/v1/repositories/{repositoryId}/branches/{branchId}/merge-ping
    /// </summary>
    private static async Task<IResult> TriggerMergePingAsync(
        string repositoryId,
        string branchId,
        MergePingRequest request,
        [FromServices] IIncrementalUpdateService updateService,
        [FromServices] IContext context,
        [FromServices] IUserContext userContext,
        [FromServices] ILogger<IncrementalUpdateEndpointsLogger> logger,
        CancellationToken cancellationToken)
    {
        var denied = await AuthorizeOwnerOrAdminAsync(context, userContext, repositoryId, cancellationToken);
        if (denied is not null)
        {
            logger.LogWarning(
                "Merge ping denied. RepositoryId: {RepositoryId}, BranchId: {BranchId}, UserId: {UserId}",
                repositoryId, branchId, userContext.UserId ?? "anonymous");
            return denied;
        }

        if (string.IsNullOrWhiteSpace(request?.MergeSha))
        {
            return Results.BadRequest(new IncrementalUpdateErrorResponse
            {
                Success = false,
                Error = "mergeSha 不能为空",
                ErrorCode = "INVALID_REQUEST"
            });
        }

        // F-4: a merge SHA is hex (7–40 chars); length alone is not validation.
        if (!System.Text.RegularExpressions.Regex.IsMatch(request.MergeSha.Trim(), "^[0-9a-fA-F]{7,40}$"))
        {
            return Results.BadRequest(new IncrementalUpdateErrorResponse
            {
                Success = false,
                Error = "mergeSha 必须是 7–40 位十六进制字符",
                ErrorCode = "INVALID_REQUEST"
            });
        }

        // F-9: bound ChangedPaths count, path lengths, and Source length.
        if ((request.ChangedPaths?.Count ?? 0) > IncrementalUpdateService.MaxMergePingChangedPaths
            || (request.Source?.Length ?? 0) > IncrementalUpdateService.MaxMergePingSourceLength
            || (request.ChangedPaths?.Any(p =>
                p is null
                || p.Path is { Length: > IncrementalUpdateService.MaxMergePingPathLength }
                || p.OldPath is { Length: > IncrementalUpdateService.MaxMergePingPathLength }) ?? false))
        {
            return Results.BadRequest(new IncrementalUpdateErrorResponse
            {
                Success = false,
                Error = "changedPaths/source 超出允许上限",
                ErrorCode = "INVALID_REQUEST"
            });
        }

        var branch = await context.RepositoryBranches
            .FirstOrDefaultAsync(b => b.Id == branchId && b.RepositoryId == repositoryId && !b.IsDeleted,
                cancellationToken);

        if (branch == null)
        {
            return Results.NotFound(new IncrementalUpdateErrorResponse
            {
                Success = false,
                Error = "分支不存在",
                ErrorCode = "BRANCH_NOT_FOUND"
            });
        }

        try
        {
            var changedPaths = request.ChangedPaths?
                .Where(p => !string.IsNullOrWhiteSpace(p.Path))
                .Select(p => new ChangedPath(
                    p.Path,
                    Enum.TryParse<ChangedPathStatus>(p.Status, ignoreCase: true, out var status)
                        ? status
                        : ChangedPathStatus.Modified,
                    p.OldPath))
                .ToList();

            var taskId = await updateService.TriggerMergePingAsync(
                repositoryId, branchId, request.MergeSha, changedPaths, request.Source, cancellationToken);

            logger.LogInformation(
                "Merge ping accepted. RepositoryId: {RepositoryId}, BranchId: {BranchId}, TaskId: {TaskId}, Thin: {IsThin}",
                repositoryId, branchId, taskId, changedPaths is not { Count: > 0 });

            return Results.Ok(new TriggerIncrementalUpdateResponse
            {
                Success = true,
                TaskId = taskId,
                Status = IncrementalUpdateStatus.Pending.ToString(),
                Message = "合并 ping 已入队"
            });
        }
        catch (Exception ex)
        {
            logger.LogError(ex,
                "Failed to accept merge ping. RepositoryId: {RepositoryId}, BranchId: {BranchId}",
                repositoryId, branchId);

            return Results.Json(
                new IncrementalUpdateErrorResponse
                {
                    Success = false,
                    Error = "合并 ping 处理失败",
                    ErrorCode = "MERGE_PING_FAILED"
                },
                statusCode: StatusCodes.Status500InternalServerError);
        }
    }

    /// <summary>
    /// 任务页面级影响台账
    /// GET /api/v1/incremental-updates/{taskId}/impact
    /// </summary>
    private static async Task<IResult> GetTaskImpactAsync(
        string taskId,
        [FromServices] IContext context,
        [FromServices] IUserContext userContext,
        [FromServices] WikiPageGenerationRecordService recordService,
        [FromServices] ILogger<IncrementalUpdateEndpointsLogger> logger,
        CancellationToken cancellationToken)
    {
        var task = await context.IncrementalUpdateTasks
            .AsNoTracking()
            .FirstOrDefaultAsync(t => t.Id == taskId && !t.IsDeleted, cancellationToken);

        if (task == null)
        {
            return Results.NotFound(new IncrementalUpdateErrorResponse
            {
                Success = false,
                Error = "任务不存在",
                ErrorCode = "TASK_NOT_FOUND"
            });
        }

        var denied = DeniedForRepositoryAccess(await CheckRepositoryAccessAsync(context, userContext, task.RepositoryId, cancellationToken));
        if (denied is not null) return denied;

        try
        {
            var records = PresentableRunRecords(await recordService.GetRunRecordsAsync(taskId, cancellationToken));

            return Results.Ok(new IncrementalUpdateImpactResponse
            {
                Success = true,
                TaskId = taskId,
                MergeCommitSha = task.MergeCommitSha,
                Pages = records
                    .Select(r => new IncrementalUpdateImpactPage
                    {
                        CatalogPath = r.CatalogPath,
                        ImpactReason = r.ImpactReason ?? string.Empty,
                        BeforeSha256 = r.BeforeContentSha256 ?? string.Empty,
                        AfterSha256 = r.AfterContentSha256 ?? string.Empty,
                        Status = r.Status.ToString(),
                        Error = r.Error
                    })
                    .ToList()
            });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Failed to load impact ledger. TaskId: {TaskId}", taskId);

            return Results.Json(
                new IncrementalUpdateErrorResponse
                {
                    Success = false,
                    Error = "获取影响台账失败",
                    ErrorCode = "IMPACT_FAILED"
                },
                statusCode: StatusCodes.Status500InternalServerError);
        }
    }

    /// <summary>
    /// 记录外部漂移
    /// POST /api/v1/incremental-updates/drift
    /// </summary>
    private static async Task<IResult> RecordDriftAsync(
        DriftRecordRequest request,
        [FromServices] IIncrementalUpdateService updateService,
        [FromServices] IContext context,
        [FromServices] IUserContext userContext,
        [FromServices] ILogger<IncrementalUpdateEndpointsLogger> logger,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(request?.Owner) || string.IsNullOrWhiteSpace(request?.Repo)
            || string.IsNullOrWhiteSpace(request.Reason))
        {
            return Results.BadRequest(new IncrementalUpdateErrorResponse
            {
                Success = false,
                Error = "owner、repo、reason 不能为空",
                ErrorCode = "INVALID_REQUEST"
            });
        }

        if (request.Reason.Length > 500)
        {
            return Results.BadRequest(new IncrementalUpdateErrorResponse
            {
                Success = false,
                Error = "reason 长度不能超过 500",
                ErrorCode = "INVALID_REQUEST"
            });
        }

        var ownerLower = request.Owner.ToLowerInvariant();
        var repoLower = request.Repo.ToLowerInvariant();
        var repoCandidates = await context.Repositories
            .AsNoTracking()
            .Where(r => !r.IsDeleted
                        && r.OrgName.ToLower() == ownerLower
                        && r.RepoName.ToLower() == repoLower)
            .ToListAsync(cancellationToken);
        var repository = repoCandidates.FirstOrDefault(r =>
                string.Equals(r.OrgName, request.Owner, StringComparison.Ordinal)
                && string.Equals(r.RepoName, request.Repo, StringComparison.Ordinal))
            ?? (repoCandidates.Count == 1 ? repoCandidates[0] : null);

        // Uniform 404 (F-1/F-8): existence is never revealed before the
        // owner/admin decision; missing, anonymous and forbidden all return
        // the identical response, so owner/repo pairs cannot be enumerated.
        if (repository == null || !await IsOwnerOrAdminAsync(context, userContext, repository.Id, cancellationToken))
        {
            return RepositoryNotFound();
        }

        // F-4: branch is required — an omitted branch must not record drift
        // on every branch of the repository.
        if (string.IsNullOrWhiteSpace(request.Branch))
        {
            return Results.BadRequest(new IncrementalUpdateErrorResponse
            {
                Success = false,
                Error = "branch 不能为空",
                ErrorCode = "INVALID_REQUEST"
            });
        }

        var branchFilter = request.Branch;
        var branchCandidates = await context.RepositoryBranches
            .AsNoTracking()
            .Where(b => !b.IsDeleted && b.RepositoryId == repository.Id)
            .Select(b => new { b.Id, b.BranchName })
            .ToListAsync(cancellationToken);
        var exactBranches = branchCandidates.Where(b => string.Equals(b.BranchName, branchFilter, StringComparison.Ordinal)).ToList();
        var ignoreCaseBranches = branchCandidates.Where(b => string.Equals(b.BranchName, branchFilter, StringComparison.OrdinalIgnoreCase)).ToList();
        var branchIds = exactBranches.Count > 0
            ? exactBranches.Select(b => b.Id).ToList()
            : ignoreCaseBranches.Count == 1
                ? ignoreCaseBranches.Select(b => b.Id).ToList()
                : new List<string>();

        if (branchIds.Count == 0)
        {
            return Results.NotFound(new IncrementalUpdateErrorResponse
            {
                Success = false,
                Error = "分支不存在",
                ErrorCode = "BRANCH_NOT_FOUND"
            });
        }

        var recordedBy = userContext.UserId ?? "external";
        var any = false;
        foreach (var branchId in branchIds)
        {
            any |= await updateService.RecordDriftAsync(
                repository.Id, branchId, request.Reason, recordedBy, cancellationToken);
        }

        logger.LogInformation(
            "Drift record processed. Repository: {Owner}/{Repo}, Branch: {Branch}, Any: {Recorded}",
            request.Owner, request.Repo, branchFilter, any);

        return Results.Ok(new { success = true, recorded = any });
    }

    /// <summary>
    /// Owner-or-Admin authorization predicate shared by the Phase 192 endpoints
    /// (replicates BranchGenerationEndpoints.AuthorizeRepositoryMutationAsync).
    /// </summary>
    /// <summary>F-4: tri-state repository access. A missing/deleted repository
    /// (NotFound) must not be conflated with an existing repository the caller
    /// may not access (Forbidden); callers map them to distinct responses.</summary>
    internal enum RepositoryAccessDecision { Allowed, Forbidden, NotFound }

    internal static RepositoryAccessDecision DecideRepositoryAccess(bool isAuthenticated, bool repositoryExists, bool isOwnerOrAdmin)
    {
        if (!repositoryExists) return RepositoryAccessDecision.NotFound;
        return isAuthenticated && isOwnerOrAdmin ? RepositoryAccessDecision.Allowed : RepositoryAccessDecision.Forbidden;
    }

    private static async Task<RepositoryAccessDecision> CheckRepositoryAccessAsync(IContext context, IUserContext userContext, string repositoryId, CancellationToken cancellationToken)
    {
        var access = await context.Repositories.AsNoTracking().Where(r => r.Id == repositoryId && !r.IsDeleted).Select(r => new { r.OwnerUserId }).FirstOrDefaultAsync(cancellationToken);
        var isOwnerOrAdmin = access is not null
                             && userContext.IsAuthenticated
                             && !string.IsNullOrWhiteSpace(userContext.UserId)
                             && (access.OwnerUserId == userContext.UserId || userContext.User?.IsInRole("Admin") == true);
        return DecideRepositoryAccess(userContext.IsAuthenticated, access is not null, isOwnerOrAdmin);
    }

    private static async Task<bool> IsOwnerOrAdminAsync(IContext context, IUserContext userContext, string repositoryId, CancellationToken cancellationToken)
    {
        return await CheckRepositoryAccessAsync(context, userContext, repositoryId, cancellationToken) == RepositoryAccessDecision.Allowed;
    }

    // Synthetic scout-attempted rows are ledger markers, not pages; a scout
    // leaf beyond the cap also carries a scout-review-pending Pending row
    // beside its Skipped row — report each real page once.
    internal static List<WikiPageGenerationRecord> PresentableRunRecords(IReadOnlyList<WikiPageGenerationRecord> records)
    {
        var settledPaths = records
            .Where(r => !(r.Status == WikiPageGenerationRecordStatus.Pending && r.Error == "scout-review-pending"))
            .Select(r => r.CatalogPath)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        return records
            .Where(r => !string.Equals(r.CatalogPath, "__structural-scout__", StringComparison.Ordinal)
                        && !(r.Status == WikiPageGenerationRecordStatus.Pending && r.Error == "scout-review-pending" && settledPaths.Contains(r.CatalogPath)))
            .ToList();
    }

    // Distinct responses per decision: a missing/deleted parent repository
    // surfaces REPOSITORY_NOT_FOUND; forbidden access to an existing
    // repository keeps the uniform TASK_NOT_FOUND so task existence is not
    // revealed to non-owners.
    internal static IResult? DeniedForRepositoryAccess(RepositoryAccessDecision decision) => decision switch
    {
        RepositoryAccessDecision.Allowed => null,
        RepositoryAccessDecision.NotFound => RepositoryNotFound(),
        _ => TaskNotFound()
    };

    private static IResult TaskNotFound() => Results.NotFound(new IncrementalUpdateErrorResponse { Success = false, Error = "任务不存在", ErrorCode = "TASK_NOT_FOUND" });

    // F-1/F-8: the single uniform response for missing, anonymous and
    // non-owner repository access across every endpoint in this file.
    private static IResult RepositoryNotFound() => Results.NotFound(new IncrementalUpdateErrorResponse { Success = false, Error = "仓库不存在", ErrorCode = "REPOSITORY_NOT_FOUND" });

    internal static async Task<IResult?> AuthorizeOwnerOrAdminAsync(
        IContext context,
        IUserContext userContext,
        string repositoryId,
        CancellationToken cancellationToken)
    {
        // F-1/F-8: authorization/existence are decided together and revealed
        // uniformly. Anonymous, missing-repo and non-owner callers all get
        // the identical 404, so existence cannot be enumerated by comparing
        // 401/403/404 (here or against the task endpoints' TaskNotFound 404).
        if (!userContext.IsAuthenticated || string.IsNullOrWhiteSpace(userContext.UserId))
        {
            return RepositoryNotFound();
        }

        var repository = await context.Repositories
            .AsNoTracking()
            .FirstOrDefaultAsync(r => r.Id == repositoryId && !r.IsDeleted, cancellationToken);

        if (repository is null)
        {
            return RepositoryNotFound();
        }

        if (repository.OwnerUserId == userContext.UserId || userContext.User?.IsInRole("Admin") == true)
        {
            return null;
        }

        return RepositoryNotFound();
    }

    /// <summary>
    /// 手动触发增量更新
    /// POST /api/v1/repositories/{repositoryId}/branches/{branchId}/incremental-update
    /// </summary>
    private static async Task<IResult> TriggerIncrementalUpdateAsync(
        string repositoryId,
        string branchId,
        [FromServices] IIncrementalUpdateService updateService,
        [FromServices] IContext context,
        [FromServices] IUserContext userContext,
        [FromServices] ILogger<IncrementalUpdateEndpointsLogger> logger,
        CancellationToken cancellationToken)
    {
        logger.LogInformation(
            "Manual incremental update requested. RepositoryId: {RepositoryId}, BranchId: {BranchId}",
            repositoryId, branchId);

        // Phase 192 (DESIGN §5.1): this trigger group now enforces owner-or-admin
        // instead of relying on the public surface being unguessable.
        var denied = await AuthorizeOwnerOrAdminAsync(context, userContext, repositoryId, cancellationToken);
        if (denied is not null)
        {
            return denied;
        }

        try
        {
            // 验证仓库是否存在
            var repository = await context.Repositories
                .FirstOrDefaultAsync(r => r.Id == repositoryId, cancellationToken);

            if (repository == null)
            {
                logger.LogWarning("Repository not found. RepositoryId: {RepositoryId}", repositoryId);
                return Results.NotFound(new IncrementalUpdateErrorResponse
                {
                    Success = false,
                    Error = "仓库不存在",
                    ErrorCode = "REPOSITORY_NOT_FOUND"
                });
            }

            // 验证分支是否存在
            var branch = await context.RepositoryBranches
                .FirstOrDefaultAsync(b => b.Id == branchId && b.RepositoryId == repositoryId, cancellationToken);

            if (branch == null)
            {
                logger.LogWarning("Branch not found. BranchId: {BranchId}", branchId);
                return Results.NotFound(new IncrementalUpdateErrorResponse
                {
                    Success = false,
                    Error = "分支不存在",
                    ErrorCode = "BRANCH_NOT_FOUND"
                });
            }

            // 触发增量更新
            var taskId = await updateService.TriggerManualUpdateAsync(repositoryId, branchId, cancellationToken);

            // 获取任务状态
            var task = await context.IncrementalUpdateTasks
                .FirstOrDefaultAsync(t => t.Id == taskId, cancellationToken);

            logger.LogInformation(
                "Incremental update task created/found. TaskId: {TaskId}, Status: {Status}",
                taskId, task?.Status);

            return Results.Ok(new TriggerIncrementalUpdateResponse
            {
                Success = true,
                TaskId = taskId,
                Status = task?.Status.ToString() ?? "Unknown",
                Message = task?.Status == IncrementalUpdateStatus.Processing
                    ? "任务正在处理中"
                    : "增量更新任务已创建"
            });
        }
        catch (Exception ex)
        {
            logger.LogError(ex,
                "Failed to trigger incremental update. RepositoryId: {RepositoryId}, BranchId: {BranchId}",
                repositoryId, branchId);

            return Results.Json(
                new IncrementalUpdateErrorResponse
                {
                    Success = false,
                    Error = "触发增量更新失败",
                    ErrorCode = "TRIGGER_FAILED"
                },
                statusCode: StatusCodes.Status500InternalServerError);
        }
    }


    /// <summary>
    /// 获取任务状态
    /// GET /api/v1/incremental-updates/{taskId}
    /// </summary>
    private static async Task<IResult> GetTaskStatusAsync(
        string taskId,
        [FromServices] IContext context,
        [FromServices] IUserContext userContext,
        [FromServices] ILogger<IncrementalUpdateEndpointsLogger> logger,
        CancellationToken cancellationToken)
    {
        logger.LogDebug("Getting task status. TaskId: {TaskId}", taskId);

        try
        {
            var task = await context.IncrementalUpdateTasks
                .Include(t => t.Repository)
                .Include(t => t.Branch)
                .FirstOrDefaultAsync(t => t.Id == taskId && !t.IsDeleted, cancellationToken);

            if (task == null)
            {
                logger.LogWarning("Task not found. TaskId: {TaskId}", taskId);
                return Results.NotFound(new IncrementalUpdateErrorResponse
                {
                    Success = false,
                    Error = "任务不存在",
                    ErrorCode = "TASK_NOT_FOUND"
                });
            }

            // F-4/F-8: task status is visible to owner/admin only; everyone
            // else gets the uniform task 404 so a guessed GUID reveals
            // neither existence nor activity. A missing/deleted parent
            // repository is a distinct REPOSITORY_NOT_FOUND, never conflated
            // with forbidden access to an existing repository (F-4).
            var decision = await CheckRepositoryAccessAsync(context, userContext, task.RepositoryId, cancellationToken);
            if (decision == RepositoryAccessDecision.NotFound) return RepositoryNotFound();
            var fullAccess = decision == RepositoryAccessDecision.Allowed;
            // Non-owner pollers (dashboards/monitors) keep the minimal status
            // contract; only owner/admin get the ledger, and only once terminal
            // (avoid a full ledger query on every status poll).
            var loadImpact = fullAccess && task.Status is IncrementalUpdateStatus.Completed or IncrementalUpdateStatus.Failed;
            return Results.Ok(new IncrementalUpdateTaskResponse
            {
                Success = true,
                TaskId = task.Id,
                RepositoryId = task.RepositoryId,
                RepositoryName = fullAccess && task.Repository != null
                    ? $"{task.Repository.OrgName}/{task.Repository.RepoName}"
                    : null,
                BranchId = task.BranchId,
                BranchName = fullAccess ? task.Branch?.BranchName : null,
                Status = task.Status.ToString(),
                Priority = task.Priority,
                IsManualTrigger = task.IsManualTrigger,
                PreviousCommitId = task.PreviousCommitId,
                TargetCommitId = task.TargetCommitId,
                MergeCommitSha = task.MergeCommitSha,
                ChangedPathsCount = fullAccess ? WikiImpactMapper.DeserializeChangedPaths(task.ChangedPathsJson).Count : 0,
                AffectedPages = loadImpact ? PresentableRunRecords(await context.WikiPageGenerationRecords
                        .AsNoTracking()
                        .Where(r => !r.IsDeleted && r.RunId == task.Id)
                        .OrderBy(r => r.CreatedAt)
                        .ToListAsync(cancellationToken))
                    .Select(r => new IncrementalUpdateImpactPage
                    {
                        CatalogPath = r.CatalogPath,
                        ImpactReason = r.ImpactReason ?? string.Empty,
                        BeforeSha256 = r.BeforeContentSha256 ?? string.Empty,
                        AfterSha256 = r.AfterContentSha256 ?? string.Empty,
                        Status = r.Status.ToString(),
                        Error = r.Error
                    })
                    .ToList() : [],
                RetryCount = task.RetryCount,
                ErrorMessage = fullAccess ? task.ErrorMessage : null,
                CreatedAt = task.CreatedAt,
                StartedAt = task.StartedAt,
                CompletedAt = task.CompletedAt
            });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Failed to get task status. TaskId: {TaskId}", taskId);

            return Results.Json(
                new IncrementalUpdateErrorResponse
                {
                    Success = false,
                    Error = "获取任务状态失败",
                    ErrorCode = "GET_STATUS_FAILED"
                },
                statusCode: StatusCodes.Status500InternalServerError);
        }
    }

    /// <summary>
    /// 重试失败任务
    /// POST /api/v1/incremental-updates/{taskId}/retry
    /// </summary>
    private static async Task<IResult> RetryFailedTaskAsync(
        string taskId,
        [FromServices] IContext context,
        [FromServices] IUserContext userContext,
        [FromServices] ILogger<IncrementalUpdateEndpointsLogger> logger,
        CancellationToken cancellationToken)
    {
        logger.LogInformation("Retry requested for task. TaskId: {TaskId}", taskId);

        var taskRepositoryId = await context.IncrementalUpdateTasks
            .AsNoTracking()
            .Where(t => t.Id == taskId && !t.IsDeleted)
            .Select(t => t.RepositoryId)
            .FirstOrDefaultAsync(cancellationToken);

        if (taskRepositoryId is null)
        {
            return Results.NotFound(new IncrementalUpdateErrorResponse
            {
                Success = false,
                Error = "任务不存在",
                ErrorCode = "TASK_NOT_FOUND"
            });
        }

        var denied = DeniedForRepositoryAccess(await CheckRepositoryAccessAsync(context, userContext, taskRepositoryId, cancellationToken));
        if (denied is not null) return denied;

        try
        {
            var task = await context.IncrementalUpdateTasks
                .FirstOrDefaultAsync(t => t.Id == taskId, cancellationToken);

            if (task == null)
            {
                logger.LogWarning("Task not found. TaskId: {TaskId}", taskId);
                return Results.NotFound(new IncrementalUpdateErrorResponse
                {
                    Success = false,
                    Error = "任务不存在",
                    ErrorCode = "TASK_NOT_FOUND"
                });
            }

            // 只能重试失败的任务
            if (task.Status != IncrementalUpdateStatus.Failed)
            {
                logger.LogWarning(
                    "Cannot retry task with status {Status}. TaskId: {TaskId}",
                    task.Status, taskId);

                return Results.BadRequest(new IncrementalUpdateErrorResponse
                {
                    Success = false,
                    Error = $"只能重试失败的任务，当前状态: {task.Status}",
                    ErrorCode = "INVALID_TASK_STATUS"
                });
            }

            // 重置任务状态
            task.Status = IncrementalUpdateStatus.Pending;
            task.RetryCount++;
            task.ErrorMessage = null;
            task.StartedAt = null;
            task.CompletedAt = null;
            task.UpdatedAt = DateTime.UtcNow;

            await context.SaveChangesAsync(cancellationToken);

            logger.LogInformation(
                "Task reset for retry. TaskId: {TaskId}, RetryCount: {RetryCount}",
                taskId, task.RetryCount);

            return Results.Ok(new RetryTaskResponse
            {
                Success = true,
                TaskId = task.Id,
                Status = task.Status.ToString(),
                RetryCount = task.RetryCount,
                Message = "任务已重置，将在下次轮询时重新处理"
            });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Failed to retry task. TaskId: {TaskId}", taskId);

            return Results.Json(
                new IncrementalUpdateErrorResponse
                {
                    Success = false,
                    Error = "重试任务失败",
                    ErrorCode = "RETRY_FAILED"
                },
                statusCode: StatusCodes.Status500InternalServerError);
        }
    }
}


#region 响应模型

/// <summary>
/// 触发增量更新响应
/// </summary>
public class TriggerIncrementalUpdateResponse
{
    /// <summary>
    /// 是否成功
    /// </summary>
    public bool Success { get; set; }

    /// <summary>
    /// 任务ID
    /// </summary>
    public string TaskId { get; set; } = string.Empty;

    /// <summary>
    /// 任务状态
    /// </summary>
    public string Status { get; set; } = string.Empty;

    /// <summary>
    /// 消息
    /// </summary>
    public string Message { get; set; } = string.Empty;
}

/// <summary>
/// 增量更新任务详情响应
/// </summary>
public class IncrementalUpdateTaskResponse
{
    /// <summary>
    /// 是否成功
    /// </summary>
    public bool Success { get; set; }

    /// <summary>
    /// 任务ID
    /// </summary>
    public string TaskId { get; set; } = string.Empty;

    /// <summary>
    /// 仓库ID
    /// </summary>
    public string RepositoryId { get; set; } = string.Empty;

    /// <summary>
    /// 仓库名称 (org/repo)
    /// </summary>
    public string? RepositoryName { get; set; }

    /// <summary>
    /// 分支ID
    /// </summary>
    public string BranchId { get; set; } = string.Empty;

    /// <summary>
    /// 分支名称
    /// </summary>
    public string? BranchName { get; set; }

    /// <summary>
    /// 任务状态
    /// </summary>
    public string Status { get; set; } = string.Empty;

    /// <summary>
    /// 任务优先级
    /// </summary>
    public int Priority { get; set; }

    /// <summary>
    /// 是否为手动触发
    /// </summary>
    public bool IsManualTrigger { get; set; }

    /// <summary>
    /// 上次处理的 Commit ID
    /// </summary>
    public string? PreviousCommitId { get; set; }

    /// <summary>
    /// 目标 Commit ID
    /// </summary>
    public string? TargetCommitId { get; set; }

    /// <summary>
    /// 合并 ping 的目标 SHA（diff 派生任务为 null；Phase 192）
    /// </summary>
    public string? MergeCommitSha { get; set; }

    /// <summary>
    /// ping 携带的变更路径数（0 = 回退 git-range diff；Phase 192）
    /// </summary>
    public int ChangedPathsCount { get; set; }

    /// <summary>
    /// 页面级证据（运行台账：path + reason + before/after sha256；Phase 192，DESIGN §5.2）
    /// </summary>
    public List<IncrementalUpdateImpactPage> AffectedPages { get; set; } = [];

    /// <summary>
    /// 重试次数
    /// </summary>
    public int RetryCount { get; set; }

    /// <summary>
    /// 错误信息
    /// </summary>
    public string? ErrorMessage { get; set; }

    /// <summary>
    /// 创建时间
    /// </summary>
    public DateTime CreatedAt { get; set; }

    /// <summary>
    /// 开始处理时间
    /// </summary>
    public DateTime? StartedAt { get; set; }

    /// <summary>
    /// 完成时间
    /// </summary>
    public DateTime? CompletedAt { get; set; }
}

/// <summary>
/// 重试任务响应
/// </summary>
public class RetryTaskResponse
{
    /// <summary>
    /// 是否成功
    /// </summary>
    public bool Success { get; set; }

    /// <summary>
    /// 任务ID
    /// </summary>
    public string TaskId { get; set; } = string.Empty;

    /// <summary>
    /// 任务状态
    /// </summary>
    public string Status { get; set; } = string.Empty;

    /// <summary>
    /// 重试次数
    /// </summary>
    public int RetryCount { get; set; }

    /// <summary>
    /// 消息
    /// </summary>
    public string Message { get; set; } = string.Empty;
}

/// <summary>
/// 增量更新错误响应
/// </summary>
public class IncrementalUpdateErrorResponse
{
    /// <summary>
    /// 是否成功
    /// </summary>
    public bool Success { get; set; }

    /// <summary>
    /// 错误信息
    /// </summary>
    public string Error { get; set; } = string.Empty;

    /// <summary>
    /// 错误代码
    /// </summary>
    public string ErrorCode { get; set; } = string.Empty;

    /// <summary>
    /// 详细信息
    /// </summary>
    public string? Details { get; set; }
}

/// <summary>
/// 合并 ping 请求体（POST …/merge-ping）。changedPaths 可空 —— 空 ping 回退 git-range diff。
/// </summary>
public class MergePingRequest
{
    /// <summary>合并 Commit SHA（必填）</summary>
    public string MergeSha { get; set; } = string.Empty;

    /// <summary>变更路径明细（可选）</summary>
    public List<MergePingChangedPath>? ChangedPaths { get; set; }

    /// <summary>ping 来源标识（可选，日志/审计）</summary>
    public string? Source { get; set; }
}

/// <summary>
/// 合并 ping 单条变更路径。
/// </summary>
public class MergePingChangedPath
{
    public string Path { get; set; } = string.Empty;
    public string? Status { get; set; }
    public string? OldPath { get; set; }
}

/// <summary>
/// 外部漂移记录请求（POST /api/v1/incremental-updates/drift）。
/// </summary>
public class DriftRecordRequest
{
    public string Owner { get; set; } = string.Empty;
    public string Repo { get; set; } = string.Empty;
    public string? Branch { get; set; }
    public string Reason { get; set; } = string.Empty;
}

/// <summary>
/// 任务页面级影响台账响应（DESIGN §5.2 的独立端点形态）。
/// </summary>
public class IncrementalUpdateImpactResponse
{
    public bool Success { get; set; }
    public string TaskId { get; set; } = string.Empty;
    public string? MergeCommitSha { get; set; }
    public List<IncrementalUpdateImpactPage> Pages { get; set; } = [];
}

/// <summary>
/// 台账单页证据：catalog path + 影响原因 + before/after sha256。
/// </summary>
public class IncrementalUpdateImpactPage
{
    public string CatalogPath { get; set; } = string.Empty;
    public string ImpactReason { get; set; } = string.Empty;
    public string BeforeSha256 { get; set; } = string.Empty;
    public string AfterSha256 { get; set; } = string.Empty;
    public string Status { get; set; } = string.Empty;
    public string? Error { get; set; }
}

#endregion
