using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using OpenDeepWiki.EFCore;
using OpenDeepWiki.Entities;
using OpenDeepWiki.Infrastructure;
using OpenDeepWiki.Models;

namespace OpenDeepWiki.Services.Wiki;

[MiniApi(Route = "/api/v1/wiki")]
[Tags("Wiki")]
public class WikiService(IContext context)
{
    private const string DefaultLanguageCode = WikiLanguageNames.DefaultLanguageCode;

    /// <summary>
    /// 获取 Wiki 目录结构
    /// </summary>
    [HttpGet("/{org}/{repo}/catalog")]
    public async Task<WikiCatalogResponse> GetCatalogAsync(string org, string repo)
    {
        (org, repo) = RepositoryRouteDecoder.DecodeOwnerAndRepo(org, repo);
        var repository = await GetRepositoryAsync(org, repo);
        var branch = await GetDefaultBranchAsync(repository.Id);
        var language = await GetDefaultLanguageAsync(branch.Id);

        var catalogs = await context.DocCatalogs
            .AsNoTracking()
            .Where(c => c.BranchLanguageId == language.Id && !c.IsDeleted)
            .OrderBy(c => c.Order)
            .ToListAsync();

        if (catalogs.Count == 0)
        {
            throw new InvalidOperationException("未找到 Wiki 目录");
        }

        var docFileIds = catalogs
            .Where(c => !string.IsNullOrEmpty(c.DocFileId))
            .Select(c => c.DocFileId!)
            .Distinct()
            .ToList();
        var hashes = new Dictionary<string, string>();
        if (docFileIds.Count > 0)
        {
            var docFiles = await context.DocFiles
                .AsNoTracking()
                .Where(f => docFileIds.Contains(f.Id))
                .Select(f => new { f.Id, f.Content })
                .ToListAsync();
            foreach (var docFile in docFiles)
            {
                hashes[docFile.Id] = WikiContentHash.Sha256Hex(docFile.Content ?? string.Empty);
            }
        }

        var rootItems = BuildCatalogTree(catalogs, hashes);
        var defaultPath = FindFirstPath(rootItems);

        return new WikiCatalogResponse
        {
            Owner = repository.OrgName,
            Repo = repository.RepoName,
            DefaultPath = defaultPath,
            Items = rootItems
        };
    }

    /// <summary>
    /// 获取 Wiki 文档内容
    /// </summary>
    [HttpGet("/{org}/{repo}/doc/{*path}")]
    public async Task<WikiDocResponse> GetDocAsync(string org, string repo, string path)
    {
        (org, repo) = RepositoryRouteDecoder.DecodeOwnerAndRepo(org, repo);
        var repository = await GetRepositoryAsync(org, repo);
        var branch = await GetDefaultBranchAsync(repository.Id);
        var language = await GetDefaultLanguageAsync(branch.Id);
        var normalizedPath = NormalizePath(path);

        var catalog = await context.DocCatalogs
            .AsNoTracking()
            .FirstOrDefaultAsync(c => c.BranchLanguageId == language.Id && c.Path == normalizedPath);

        if (catalog is null)
        {
            throw new KeyNotFoundException($"文档路径 '{normalizedPath}' 不存在");
        }

        var hasChildren = await context.DocCatalogs
            .AsNoTracking()
            .AnyAsync(c => c.BranchLanguageId == language.Id && c.ParentId == catalog.Id && !c.IsDeleted);

        if (hasChildren)
        {
            throw new KeyNotFoundException($"Document path '{normalizedPath}' is a navigation node and has no readable document content.");
        }

        if (string.IsNullOrEmpty(catalog.DocFileId))
        {
            throw new KeyNotFoundException($"文档路径 '{normalizedPath}' 没有关联的文档内容");
        }

        var docFile = await context.DocFiles
            .AsNoTracking()
            .FirstOrDefaultAsync(f => f.Id == catalog.DocFileId);

        if (docFile is null)
        {
            throw new KeyNotFoundException($"文档内容不存在");
        }

        return new WikiDocResponse
        {
            Path = normalizedPath,
            Title = catalog.Title,
            Content = docFile.Content
        };
    }

    private async Task<Repository> GetRepositoryAsync(string org, string repo)
    {
        var repository = await context.Repositories
            .AsNoTracking()
            .FirstOrDefaultAsync(r => r.OrgName == org && r.RepoName == repo);

        if (repository is null)
        {
            throw new KeyNotFoundException($"仓库 '{org}/{repo}' 不存在");
        }

        return repository;
    }

    private async Task<RepositoryBranch> GetDefaultBranchAsync(string repositoryId)
    {
        var branches = await context.RepositoryBranches
            .AsNoTracking()
            .Where(b => b.RepositoryId == repositoryId)
            .ToListAsync();

        if (branches.Count == 0)
        {
            throw new KeyNotFoundException("仓库分支不存在");
        }

        return branches.FirstOrDefault(b => string.Equals(b.BranchName, "main", StringComparison.OrdinalIgnoreCase))
               ?? branches.FirstOrDefault(b => string.Equals(b.BranchName, "master", StringComparison.OrdinalIgnoreCase))
               ?? branches.OrderBy(b => b.CreatedAt).First();
    }

    private async Task<BranchLanguage> GetDefaultLanguageAsync(string branchId)
    {
        var languages = await context.BranchLanguages
            .AsNoTracking()
            .Where(l => l.RepositoryBranchId == branchId)
            .ToListAsync();

        if (languages.Count == 0)
        {
            throw new KeyNotFoundException("仓库语言不存在");
        }

        // Pinned en-AU wins over a legacy zh IsDefault row on pre-existing repos.
        return languages.FirstOrDefault(l => string.Equals(l.LanguageCode, DefaultLanguageCode, StringComparison.OrdinalIgnoreCase))
               ?? languages.FirstOrDefault(l => l.IsDefault)
               ?? languages.OrderBy(l => l.CreatedAt).First();
    }

    private static List<WikiCatalogItemResponse> BuildCatalogTree(List<DocCatalog> catalogs, IReadOnlyDictionary<string, string> hashes)
    {
        var lookup = catalogs.ToLookup(c => c.ParentId);
        return BuildChildren(lookup, null, hashes);
    }

    private static List<WikiCatalogItemResponse> BuildChildren(ILookup<string?, DocCatalog> lookup, string? parentId, IReadOnlyDictionary<string, string> hashes)
    {
        return lookup[parentId]
            .OrderBy(c => c.Order)
            .Select(c =>
            {
                var children = BuildChildren(lookup, c.Id, hashes);
                var hash = !string.IsNullOrEmpty(c.DocFileId) && hashes.TryGetValue(c.DocFileId, out var docHash) ? docHash : string.Empty;
                return new WikiCatalogItemResponse
                {
                    Title = c.Title,
                    Path = c.Path,
                    Order = c.Order,
                    HasContent = children.Count == 0 && !string.IsNullOrEmpty(c.DocFileId),
                    Hash = hash,
                    Children = children
                };
            })
            .ToList();
    }

    private static string FindFirstPath(List<WikiCatalogItemResponse> items)
    {
        if (items.Count == 0)
        {
            return string.Empty;
        }

        var first = items.OrderBy(i => i.Order).First();
        return first.HasContent ? first.Path : FindFirstPath(first.Children);
    }

    private static string NormalizePath(string path)
    {
        return path.Trim().Trim('/');
    }

}
