using OpenDeepWiki.Entities;
using OpenDeepWiki.Services.Repositories;

namespace OpenDeepWiki.Services.Wiki;

/// <summary>
/// Outcome of one scoped incremental page-regeneration run per branch language
/// (Phase 192 / KB-42-03, DESIGN §2).
/// </summary>
public sealed record IncrementalPageUpdateResult
{
    /// <summary>
    /// Pages selected by the deterministic mapper (before the per-run cap).
    /// </summary>
    public int PagesConsidered { get; init; }

    /// <summary>
    /// Pages whose content was regenerated (or edited) by this run.
    /// </summary>
    public int PagesWritten { get; init; }

    /// <summary>
    /// Pages beyond <c>IncrementalUpdate:MaxPagesPerIncremental</c> recorded as Skipped.
    /// </summary>
    public int PagesSkipped { get; init; }

    /// <summary>
    /// True when this run skipped affected pages; two consecutive follow-up runs
    /// escalate to recorded drift (DESIGN §2 step 3 / §3.3).
    /// </summary>
    public bool NeedsFollowUp { get; init; }

    /// <summary>
    /// True when the bounded structural scout ran (DESIGN §1.4).
    /// </summary>
    public bool ScoutRan { get; init; }

    /// <summary>
    /// True when orphan additions remain represented by no catalog leaf after
    /// this run — the caller must withhold the baseline (and re-drive the run).
    /// </summary>
    public bool HasUnhandledOrphans { get; init; }

    /// <summary>
    /// Model id used for page regeneration (null when no model call was made).
    /// </summary>
    public string? ModelId { get; init; }
}

/// <summary>
/// Interface for Wiki generation operations.
/// Uses AI agents to generate catalog structures and document content.
/// </summary>
public interface IWikiGenerator
{
    /// <summary>
    /// Generates the project architecture mind map for a repository.
    /// Uses AI to analyze the repository and create a hierarchical mind map.
    /// This should be called before GenerateCatalogAsync and runs independently.
    /// </summary>
    /// <param name="workspace">The prepared repository workspace.</param>
    /// <param name="branchLanguage">The branch language to generate mind map for.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    Task GenerateMindMapAsync(
        RepositoryWorkspace workspace,
        BranchLanguage branchLanguage,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// Generates the wiki catalog structure for a repository.
    /// Uses AI to analyze the repository and create a hierarchical catalog.
    /// </summary>
    /// <param name="workspace">The prepared repository workspace.</param>
    /// <param name="branchLanguage">The branch language to generate catalog for.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    Task GenerateCatalogAsync(
        RepositoryWorkspace workspace,
        BranchLanguage branchLanguage,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// Generates document content for all catalog items.
    /// Uses AI to create Markdown content for each wiki page.
    /// </summary>
    /// <param name="workspace">The prepared repository workspace.</param>
    /// <param name="branchLanguage">The branch language to generate documents for.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    Task GenerateDocumentsAsync(
        RepositoryWorkspace workspace,
        BranchLanguage branchLanguage,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// Regenerates a specific document by catalog path using the original document generation flow.
    /// </summary>
    /// <param name="workspace">The prepared repository workspace.</param>
    /// <param name="branchLanguage">The branch language to regenerate document for.</param>
    /// <param name="documentPath">The catalog path of target document.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    Task RegenerateDocumentAsync(
        RepositoryWorkspace workspace,
        BranchLanguage branchLanguage,
        string documentPath,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// Scoped incremental regeneration of affected wiki pages only
    /// (Phase 192 / KB-42-03, DESIGN §2). The caller supplies the deterministic
    /// impact mapping; this method regenerates exactly those pages (plus the
    /// bounded structural scout when triggered), writes the run ledger, and
    /// repairs page provenance (SourceFiles union) after each page.
    /// </summary>
    /// <param name="workspace">The prepared repository workspace.</param>
    /// <param name="branchLanguage">The branch language to update.</param>
    /// <param name="changedPaths">Detailed changed paths for this run.</param>
    /// <param name="impacts">Deterministic affected-page list from WikiImpactMapper.</param>
    /// <param name="runId">Run identifier used for ledger rows (task id or generated guid).</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    Task<IncrementalPageUpdateResult> IncrementalUpdatePagesAsync(
        RepositoryWorkspace workspace,
        BranchLanguage branchLanguage,
        IReadOnlyList<ChangedPath> changedPaths,
        IReadOnlyList<PageImpact> impacts,
        string runId,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// Translates wiki content from source language to target language.
    /// Creates new BranchLanguage, translates catalog structure and all documents.
    /// </summary>
    /// <param name="workspace">The prepared repository workspace.</param>
    /// <param name="sourceBranchLanguage">The source branch language to translate from.</param>
    /// <param name="targetLanguageCode">The target language code to translate to.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>The newly created BranchLanguage for the target language.</returns>
    Task<BranchLanguage> TranslateWikiAsync(
        RepositoryWorkspace workspace,
        BranchLanguage sourceBranchLanguage,
        string targetLanguageCode,
        CancellationToken cancellationToken = default);
}
