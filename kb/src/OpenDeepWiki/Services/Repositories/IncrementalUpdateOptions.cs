namespace OpenDeepWiki.Services.Repositories;

/// <summary>
/// Configuration options for incremental repository updates.
/// </summary>
public class IncrementalUpdateOptions
{
    /// <summary>
    /// Configuration section name.
    /// </summary>
    public const string SectionName = "IncrementalUpdate";

    /// <summary>
    /// Whether automatic scheduled scans are enabled.
    /// Manual tasks are still processed when this is disabled.
    /// </summary>
    public bool Enabled { get; set; } = true;

    /// <summary>
    /// Polling interval for the background worker in seconds.
    /// </summary>
    public int PollingIntervalSeconds { get; set; } = 60;

    /// <summary>
    /// Default interval between scheduled update checks in minutes.
    /// </summary>
    public int DefaultUpdateIntervalMinutes { get; set; } = 60;

    /// <summary>
    /// Minimum allowed scheduled update interval in minutes.
    /// </summary>
    public int MinUpdateIntervalMinutes { get; set; } = 5;

    /// <summary>
    /// Maximum repositories scanned in one polling cycle.
    /// </summary>
    public int MaxRepositoriesPerPoll { get; set; } = 10;

    /// <summary>
    /// Maximum workspace preparation retry attempts.
    /// </summary>
    public int MaxRetryAttempts { get; set; } = 3;

    /// <summary>
    /// Base retry delay in milliseconds.
    /// </summary>
    public int RetryBaseDelayMs { get; set; } = 1000;

    /// <summary>
    /// Priority assigned to manually triggered tasks.
    /// </summary>
    public int ManualTriggerPriority { get; set; } = 100;

    /// <summary>
    /// Maximum pages regenerated in a single incremental run (DESIGN §2 step 3).
    /// Pages beyond the cap are recorded as Skipped and set NeedsFollowUp.
    /// </summary>
    public int MaxPagesPerIncremental { get; set; } = 12;

    /// <summary>
    /// Consecutive incremental failures after which recorded drift escalates the
    /// branch to a full regeneration (DESIGN §3.1.1).
    /// </summary>
    public int DriftEscalationFailureThreshold { get; set; } = 2;

    /// <summary>
    /// Retained for config compatibility only: ANY orphan addition runs the
    /// bounded structural scout in that run (DESIGN §1.4); this value does
    /// not gate the scout and is not a tolerated-orphan count.
    /// </summary>
    public int MaxOrphanAddsBeforeScout { get; set; } = 3;

    /// <summary>
    /// Number of most-recent runs whose ledger rows are kept per branch
    /// (DESIGN §6 retention).
    /// </summary>
    public int LedgerRetentionRuns { get; set; } = 40;
}
