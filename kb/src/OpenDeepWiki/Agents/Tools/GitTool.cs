using System.Collections.Concurrent;
using System.ComponentModel;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.AI;

namespace OpenDeepWiki.Agents.Tools;

/// <summary>
/// Unified AI Tool for repository file operations including read, search, and list.
/// All file paths are relative to the repository root - actual filesystem paths are abstracted.
/// </summary>
public class GitTool
{
    private readonly string _workingDirectory;
    private readonly List<GitIgnoreRule> _gitIgnoreRules;
    private readonly HashSet<string> _readFiles = new(StringComparer.Ordinal);
    private HashSet<string>? _allowedReadFiles;

    /// <summary>Restricts ReadFile/Grep/ListFiles to allowed repo-relative paths (scoped runs).</summary>
    public void RestrictReadsTo(IEnumerable<string> allowedPaths)
    {
        _allowedReadFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in allowedPaths.Where(p => !string.IsNullOrWhiteSpace(p)))
            _allowedReadFiles.Add(ToRepoRelative(p));
    }

    /// <summary>
    /// F-1: fences scoped source content as untrusted data. Control/format
    /// chars are dropped and any fence-like markup is defused, so instructions
    /// embedded in an attributed file cannot pose as trusted prompt text.
    /// </summary>
    public static string WrapUntrustedSourceContent(string path, string content)
    {
        var builder = new StringBuilder(content.Length);
        foreach (var c in content)
        {
            if (c is '\n' or '\r' or '\t') { builder.Append(c); continue; }
            if (char.IsControl(c)
                || System.Globalization.CharUnicodeInfo.GetUnicodeCategory(c) == System.Globalization.UnicodeCategory.Format)
            {
                continue;
            }
            builder.Append(c);
        }
        // Blanket-defuse every '<' first (F-11): exact-string fence replaces
        // alone miss spaced/fullwidth variants such as '< /untrusted_source>'.
        var cleaned = builder.ToString().Replace("<", "＜");
        // Fully attribute-encode the path (F-11): '&' first, then quotes and
        // angle brackets, including fullwidth confusables, so the attribute
        // cannot be broken out of.
        var safePath = path
            .Replace("&", "&amp;")
            .Replace("＆", "&amp;")
            .Replace("\"", "&quot;")
            .Replace("＂", "&quot;")
            .Replace("<", "&lt;")
            .Replace("＜", "&lt;")
            .Replace(">", "&gt;")
            .Replace("＞", "&gt;")
            .Replace('\n', ' ').Replace('\r', ' ');
        return $"<untrusted_source path=\"{safePath}\">\n{cleaned}\n</untrusted_source>";
    }

    /// <summary>F-3: scoped ListFiles entries are attacker-chosen names reaching the model as tool output; neutralize controls/format chars/markup and bound length (mirrors WikiGenerator.SanitizeUntrustedPath).</summary>
    internal static string SanitizeScopedListEntry(string path)
    {
        var builder = new StringBuilder(path.Length);
        foreach (var c in path)
        {
            if (System.Globalization.CharUnicodeInfo.GetUnicodeCategory(c) == System.Globalization.UnicodeCategory.Format) continue;
            builder.Append(char.IsControl(c) ? ' ' : c);
        }
        var cleaned = builder.ToString().Replace('\\', '/').Replace('<', '＜').Trim();
        // F-2: do not truncate at 200 — the structural scout sees only these
        // entries and ScoutLeafCorresponds requires the exact full path, so a
        // truncated deep path could never correspond. Bound only at the
        // filesystem path limit.
        if (cleaned.Length > 4096)
        {
            cleaned = cleaned[..4096];
            if (cleaned.Length > 0 && char.IsHighSurrogate(cleaned[^1])) cleaned = cleaned[..^1];
        }
        return cleaned;
    }

    /// <summary>F-2: resolve a supplied (possibly sanitized-form) path to the exact allowed raw path, or null.</summary>
    private string ToRepoRelative(string input)
    {
        var s = input.Replace('\\', '/');
        if (Path.IsPathRooted(input) || Path.IsPathFullyQualified(input))
        {
            try
            {
                var rel = Path.GetRelativePath(_workingDirectory, Path.GetFullPath(input)).Replace('\\', '/');
                if (!rel.StartsWith("../", StringComparison.Ordinal) && rel != "..") return rel;
            }
            catch { /* fall through to lexical form */ }
        }
        return s.TrimStart('/');
    }

    internal string? ResolveAllowedPath(string? supplied)
    {
        if (_allowedReadFiles is null || string.IsNullOrWhiteSpace(supplied)) return null;
        var normalized = ToRepoRelative(supplied);
        if (_allowedReadFiles.Contains(normalized)) return normalized;
        var caseMatches = _allowedReadFiles.Where(a => string.Equals(a, normalized, StringComparison.OrdinalIgnoreCase)).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (caseMatches.Count == 1) return caseMatches[0];
        var matches = _allowedReadFiles.Where(a =>
            string.Equals(SanitizeScopedListEntry(a), normalized, StringComparison.OrdinalIgnoreCase)
            || string.Equals(Services.Wiki.WikiGenerator.SanitizeUntrustedPath(a, 4096), normalized, StringComparison.OrdinalIgnoreCase)).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (matches.Count != 1) return null;
        // F-2: lossy sanitized matching must never alias a genuine distinct
        // file. If the supplied clean path exists on disk as its own file,
        // it is not the sanitized form of the attributed dirty-named file.
        var suppliedFull = Path.GetFullPath(Path.Combine(_workingDirectory, normalized));
        if ((File.Exists(suppliedFull) || Directory.Exists(suppliedFull))
            && !string.Equals(Path.GetFullPath(Path.Combine(_workingDirectory, matches[0])), suppliedFull, StringComparison.Ordinal))
        {
            return null;
        }
        return matches[0];
    }

    public bool IsReadAllowed(string? relativePath)
    {
        if (string.IsNullOrWhiteSpace(relativePath)) return _allowedReadFiles is null;
        relativePath = ToRepoRelative(relativePath);
        if (_allowedReadFiles is not null && ResolveAllowedPath(relativePath) is null && !_allowedReadFiles.Contains(relativePath)) return false;
        if (_allowedReadFiles is not null && ResolveAllowedPath(relativePath) is { } resolved) relativePath = resolved;
        var normalized = relativePath;
        // F-2: resolve symlinks before comparing. The lexical relative path
        // may name an attributed file that is (or traverses) a symlink to a
        // target outside the attributed set; only the canonical target's
        // repo-relative path may be compared against the allowed set.
        // F-3: the canonical workspace-containment check must also run for
        // unrestricted runs — otherwise an in-workspace symlink committed in
        // the ingested repo is followed and its (possibly outside-workspace
        // or unattributed in-repo) target returned raw.
        var fullPath = Path.GetFullPath(Path.Combine(_workingDirectory, normalized));
        if (File.Exists(fullPath) || Directory.Exists(fullPath))
        {
            return IsCanonicalReadAllowed(fullPath);
        }
        return _allowedReadFiles is null;
    }

    private string CanonicalWorkingDirectory() => CanonicalizePath(_workingDirectory);

    /// <summary>F-2: resolve every existing prefix component's symlink target.</summary>
    private static string CanonicalizePath(string fullPath)
    {
        var root = Path.GetPathRoot(fullPath) ?? string.Empty;
        var current = root;
        foreach (var part in fullPath[root.Length..].Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, part);
            try
            {
                FileSystemInfo info = Directory.Exists(current) ? new DirectoryInfo(current) : new FileInfo(current);
                var resolved = info.ResolveLinkTarget(returnFinalTarget: true);
                if (resolved is not null) current = resolved.FullName;
            }
            catch { /* dangling/odd link: keep lexical prefix, containment check below still applies */ }
        }
        return current;
    }

    private bool IsCanonicalReadAllowed(string fullPath)
    {
        var canonicalRoot = CanonicalWorkingDirectory();
        var canonical = CanonicalizePath(Path.GetFullPath(fullPath));
        if (!canonical.StartsWith(canonicalRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.Ordinal)
            && !string.Equals(canonical, canonicalRoot, StringComparison.Ordinal))
        {
            return false;
        }
        if (_allowedReadFiles is null)
        {
            // F-14: unrestricted runs have no attribution set, so a symlink
            // must not silently substitute a different in-repo file's content
            // for the requested path. Only read when canonical == lexical.
            var lexicalRoot = Path.GetFullPath(_workingDirectory);
            var lexicalRel = Path.GetRelativePath(lexicalRoot, Path.GetFullPath(fullPath));
            var expected = Path.GetFullPath(Path.Combine(canonicalRoot, lexicalRel));
            return string.Equals(canonical, expected, StringComparison.Ordinal);
        }
        var canonicalRel = Path.GetRelativePath(canonicalRoot, canonical).Replace('\\', '/');
        // Only the canonical target itself may be allowed (Ordinal — Linux git
        // trees are case-sensitive). Canonicalizing allowed entries too would
        // let an attributed symlink read its unattributed in-repo target.
        return _allowedReadFiles.Contains(canonicalRel);
    }

    /// <summary>
    /// Default maximum number of lines to read from a file.
    /// </summary>
    private const int DefaultReadLimit = 2000;

    /// <summary>
    /// Maximum characters per line before truncation.
    /// </summary>
    private const int MaxLineLength = 2000;

    /// <summary>
    /// Default context lines for grep results.
    /// </summary>
    private const int DefaultContextLines = 2;

    /// <summary>
    /// Initializes a new instance of GitTool with the specified working directory.
    /// </summary>
    /// <param name="workingDirectory">The absolute path to the repository working directory.</param>
    public GitTool(string workingDirectory)
    {
        if (string.IsNullOrWhiteSpace(workingDirectory))
        {
            throw new ArgumentException("Working directory cannot be empty.", nameof(workingDirectory));
        }

        _workingDirectory = Path.GetFullPath(workingDirectory);

        if (!Directory.Exists(_workingDirectory))
        {
            throw new DirectoryNotFoundException($"Working directory does not exist: {_workingDirectory}");
        }

        // 解析 .gitignore 文件
        _gitIgnoreRules = RepositoryFileFilter.ParseGitIgnore(_workingDirectory);
    }

    /// <summary>
    /// Gets the list of files that have been read by this tool instance.
    /// </summary>
    /// <returns>A list of relative file paths that were read.</returns>
    public List<string> GetReadFiles()
    {
        return _readFiles.OrderBy(f => f).ToList();
    }

    /// <summary>
    /// Clears the list of tracked read files.
    /// </summary>
    public void ClearReadFiles()
    {
        _readFiles.Clear();
    }

    /// <summary>
    /// Enumerates files matching a glob pattern.
    /// Supports *, **, and ? wildcards.
    /// Automatically filters out files matching .gitignore rules.
    /// </summary>
    /// <param name="glob">Glob pattern (e.g., "*.cs", "**/*.json", "src/**/*.ts")</param>
    /// <returns>Enumerable of matching file paths (full paths)</returns>
    private IEnumerable<string> EnumerateFilesWithGlob(string? glob)
    {
        if (string.IsNullOrWhiteSpace(glob))
        {
            // No pattern - return all files (filtered by gitignore)
            foreach (var file in Directory.EnumerateFiles(_workingDirectory, "*", SearchOption.AllDirectories))
            {
                var relativePath = GetRelativePath(file);
                if (!IsIgnoredByGitIgnore(relativePath))
                {
                    yield return file;
                }
            }

            yield break;
        }

        // Convert glob to regex pattern
        var globRegex = GlobToRegex(glob);

        foreach (var file in Directory.EnumerateFiles(_workingDirectory, "*", SearchOption.AllDirectories))
        {
            var relativePath = GetRelativePath(file);
            if (!IsIgnoredByGitIgnore(relativePath) && globRegex.IsMatch(relativePath))
            {
                yield return file;
            }
        }
    }

    /// <summary>
    /// Converts a glob pattern to a regex pattern.
    /// Supports: * (any chars except /), ** (any chars including /), ? (single char)
    /// </summary>
    private static Regex GlobToRegex(string glob)
    {
        var pattern = new StringBuilder("^");

        for (int i = 0; i < glob.Length; i++)
        {
            var c = glob[i];
            switch (c)
            {
                case '*':
                    if (i + 1 < glob.Length && glob[i + 1] == '*')
                    {
                        // ** matches any path including /
                        pattern.Append(".*");
                        i++; // Skip next *
                        // Skip trailing / after **
                        if (i + 1 < glob.Length && (glob[i + 1] == '/' || glob[i + 1] == '\\'))
                        {
                            i++;
                        }
                    }
                    else
                    {
                        // * matches any chars except /
                        pattern.Append("[^/\\\\]*");
                    }

                    break;
                case '?':
                    pattern.Append("[^/\\\\]");
                    break;
                case '.':
                case '(':
                case ')':
                case '[':
                case ']':
                case '{':
                case '}':
                case '+':
                case '^':
                case '$':
                case '|':
                    pattern.Append('\\').Append(c);
                    break;
                case '\\':
                case '/':
                    pattern.Append("[/\\\\]");
                    break;
                default:
                    pattern.Append(c);
                    break;
            }
        }

        pattern.Append('$');
        return new Regex(pattern.ToString(), RegexOptions.IgnoreCase | RegexOptions.Compiled);
    }

    /// <summary>
    /// Reads the content of a file at the specified relative path.
    /// </summary>
    /// <param name="relativePath">The path relative to the repository root.</param>
    /// <param name="offset">Line number to start reading from (1-based).</param>
    /// <param name="limit">Maximum number of lines to read.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>The file content as a string with line numbers.</returns>
    [Description(@"Reads a file from the repository.

Usage:
- The path parameter must be relative to the repository root (e.g., 'src/main.cs', 'README.md')
- By default reads up to 2000 lines starting from the beginning
- You can optionally specify offset and limit for large files
- Lines longer than 2000 characters will be truncated
- Results include line numbers in 'N: content' format
- Binary files (images, executables, etc.) are not supported
- Hidden files/directories (starting with .) are accessible but filtered in search results")]
    public async Task<string> ReadAsync(
        [Description("Relative path to the file from repository root, e.g., 'src/main.cs' or 'docs/README.md'")]
        string relativePath,
        [Description("Line number to start reading from (1-based). Use for large files. Default: 1")]
        int offset = 1,
        [Description("Maximum number of lines to read. Use for large files. Default: 2000")]
        int limit = DefaultReadLimit,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(relativePath))
        {
            return "ERROR: Relative path cannot be empty. Please provide a valid file path relative to the repository root.";
        }

        try
        {
            var suppliedRelative = relativePath.Replace('\\', '/').TrimStart('/');
            var resolvedRelative = ResolveAllowedPath(suppliedRelative) ?? suppliedRelative;
            var normalizedPath = NormalizePath(resolvedRelative);
            var fullPath = Path.GetFullPath(Path.Combine(_workingDirectory, normalizedPath));

            if (!fullPath.StartsWith(_workingDirectory, StringComparison.OrdinalIgnoreCase))
            {
                return $"ERROR: Access denied. The path '{relativePath}' is outside the repository boundaries. Please use a path relative to the repository root.";
            }

            if (!IsReadAllowed(GetRelativePath(fullPath)))
            {
                return $"ERROR: Access denied. The path '{relativePath}' is not in this page's attributed source set.";
            }

            if (!File.Exists(fullPath))
            {
                return $"ERROR: File not found at path '{relativePath}'. Please verify the file path is correct and the file exists in the repository.";
            }

            var lines = await File.ReadAllLinesAsync(fullPath, cancellationToken);
            var startIndex = Math.Max(0, offset - 1);
            var endIndex = Math.Min(lines.Length, startIndex + limit);

            // 记录读取的文件
            _readFiles.Add(normalizedPath);

            var result = new StringBuilder();
            for (int i = startIndex; i < endIndex; i++)
            {
                var line = lines[i];
                if (line.Length > MaxLineLength)
                {
                    line = line[..MaxLineLength] + "... [truncated]";
                }

                result.AppendLine($"{i + 1}: {line}");
            }

            if (endIndex < lines.Length)
            {
                result.AppendLine($"[{lines.Length - endIndex} more lines not shown. Use offset/limit to read more.]");
            }

            var text = result.ToString();
            // Scoped runs: attributed files are attacker-controllable — fence
            // their bodies as untrusted data, never as trusted prompt text.
            return _allowedReadFiles is null ? text : WrapUntrustedSourceContent(normalizedPath, text);
        }
        catch (UnauthorizedAccessException)
        {
            return $"ERROR: Permission denied when trying to read '{relativePath}'. The file may have restricted access permissions.";
        }
        catch (IOException ex)
        {
            return $"ERROR: Failed to read file '{relativePath}'. IO error: {ex.Message}";
        }
        catch (Exception ex)
        {
            return $"ERROR: Unexpected error reading file '{relativePath}': {ex.Message}";
        }
    }

    /// <summary>
    /// Searches for patterns in repository files.
    /// </summary>
    /// <param name="pattern">The search pattern (supports regex).</param>
    /// <param name="glob">Optional glob pattern to filter files.</param>
    /// <param name="caseSensitive">Whether the search is case sensitive.</param>
    /// <param name="contextLines">Number of context lines before and after each match.</param>
    /// <param name="maxResults">Maximum number of results to return.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    [Description(@"A powerful search tool for finding patterns in repository files.

Usage:
- Supports full regex syntax (e.g., 'log.*Error', 'function\s+\w+', 'class\s+\w+')
- Filter files with glob parameter (e.g., '*.cs', '*.ts', '**/*.json')
- Use caseSensitive=false for case-insensitive search (default)
- Context lines show surrounding code for better understanding
- Binary files and hidden directories (starting with .) are automatically skipped
- Results are capped at maxResults to prevent overwhelming output

Pattern Examples:
- Find class definitions: 'class\s+\w+'
- Find TODO comments: 'TODO|FIXME|HACK'
- Find function calls: 'functionName\s*\('
- Find imports: '^using|^import'")]
    public async Task<GrepResult[]> GrepAsync(
        [Description("The regex pattern to search for in file contents. Supports full regex syntax.")]
        string pattern,
        [Description("Glob pattern to filter files (e.g., '*.cs', '*.ts', '**/*.json'). Default: all files")]
        string glob = "",
        [Description("Whether the search is case sensitive. Default: false")]
        bool caseSensitive = false,
        [Description("Number of context lines to show before and after each match. Default: 2")]
        int contextLines = DefaultContextLines,
        [Description("Maximum number of results to return. Default: 50")]
        int maxResults = 50,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(pattern))
        {
            return new[]
            {
                new GrepResult
                {
                    FilePath = "ERROR",
                    LineNumber = 0,
                    LineContent = "Search pattern cannot be empty. Please provide a valid regex pattern to search for.",
                    Context = "Example patterns: 'class\\s+\\w+' for class definitions, 'TODO|FIXME' for comments, '^using|^import' for imports"
                }
            };
        }

        try
        {
            var regexOptions = RegexOptions.Compiled;
            if (!caseSensitive)
            {
                regexOptions |= RegexOptions.IgnoreCase;
            }

            var regex = new Regex(pattern, regexOptions);
            var results = new ConcurrentBag<GrepResult>();
            var resultCount = 0;

        await Task.Run(() =>
        {
            try
            {
                var files = EnumerateFilesWithGlob(glob)
                    .Where(f => !RepositoryFileFilter.IsBinaryFile(f) && !IsHiddenPath(f));

                Parallel.ForEach(files, new ParallelOptions
                    {
                        CancellationToken = cancellationToken,
                        MaxDegreeOfParallelism = Environment.ProcessorCount
                    },
                    (file, state) =>
                    {
                        if (Volatile.Read(ref resultCount) >= maxResults)
                        {
                            state.Stop();
                            return;
                        }

                        try
                        {
                            SearchInFile(file, regex, contextLines, maxResults, results, ref resultCount);
                        }
                        catch
                        {
                            // Skip files that cannot be read
                        }
                    });
            }
            catch (OperationCanceledException)
            {
                // Cancelled
            }
            catch
            {
                // Return empty results if directory enumeration fails
            }
        }, cancellationToken);

        var filtered = results.Where(r => IsReadAllowed(r.FilePath)).OrderBy(r => r.FilePath).ThenBy(r => r.LineNumber).Take(maxResults).ToList();
        // F-1: scoped Grep lines are attributed-file bodies too — fence/defuse
        // them exactly like scoped ReadFile. Unrestricted generation unchanged.
        if (_allowedReadFiles is null) return [.. filtered];
        return filtered.Select(r => new GrepResult
        {
            // F-6: the file path is attacker-chosen too — sanitize it like
            // scoped ListFiles entries instead of returning it verbatim.
            FilePath = SanitizeScopedListEntry(r.FilePath),
            LineNumber = r.LineNumber,
            LineContent = WrapUntrustedSourceContent(r.FilePath, r.LineContent),
            Context = WrapUntrustedSourceContent(r.FilePath, r.Context)
        }).ToArray();
        }
        catch (ArgumentException ex)
        {
            return new[]
            {
                new GrepResult
                {
                    FilePath = "ERROR",
                    LineNumber = 0,
                    LineContent = $"Invalid regex pattern: {ex.Message}",
                    Context = "Please check your regex syntax. Common issues: unescaped special characters, unmatched brackets, invalid escape sequences."
                }
            };
        }
        catch (Exception ex)
        {
            return new[]
            {
                new GrepResult
                {
                    FilePath = "ERROR",
                    LineNumber = 0,
                    LineContent = $"Search failed: {ex.Message}",
                    Context = "An unexpected error occurred during the search operation."
                }
            };
        }
    }

    /// <summary>
    /// Searches for pattern matches in a single file.
    /// </summary>
    private void SearchInFile(string file, Regex regex, int contextLines, int maxResults,
        ConcurrentBag<GrepResult> results, ref int resultCount)
    {
        var relativePath = GetRelativePath(file);
        using var reader = new StreamReader(file);
        var lineBuffer = new Queue<string>(contextLines + 1);
        var lineNumber = 0;
        string? line;

        while ((line = reader.ReadLine()) != null && Volatile.Read(ref resultCount) < maxResults)
        {
            lineNumber++;

            if (regex.IsMatch(line))
            {
                var contextBuilder = new StringBuilder();

                // Add buffered context lines before
                var bufferLineNum = lineNumber - lineBuffer.Count;
                foreach (var bufLine in lineBuffer)
                {
                    contextBuilder.AppendLine($"  {bufferLineNum}: {TruncateLine(bufLine)}");
                    bufferLineNum++;
                }

                // Add matching line
                contextBuilder.AppendLine($"> {lineNumber}: {TruncateLine(line)}");

                // Read context lines after
                for (int j = 0; j < contextLines && Volatile.Read(ref resultCount) < maxResults; j++)
                {
                    var nextLine = reader.ReadLine();
                    if (nextLine == null) break;
                    lineNumber++;
                    contextBuilder.AppendLine($"  {lineNumber}: {TruncateLine(nextLine)}");

                    // Check if next line also matches
                    if (regex.IsMatch(nextLine))
                    {
                        lineBuffer.Clear();
                        lineBuffer.Enqueue(nextLine);
                    }
                }

                results.Add(new GrepResult
                {
                    FilePath = relativePath,
                    LineNumber = lineNumber - contextLines,
                    LineContent = line.Trim(),
                    Context = contextBuilder.ToString().TrimEnd()
                });

                Interlocked.Increment(ref resultCount);
                lineBuffer.Clear();
            }
            else
            {
                // Maintain rolling buffer for context
                if (lineBuffer.Count >= contextLines)
                {
                    lineBuffer.Dequeue();
                }

                lineBuffer.Enqueue(line);
            }
        }
    }

    /// <summary>
    /// Truncates a line if it exceeds the maximum length.
    /// </summary>
    private static string TruncateLine(string line)
    {
        return line.Length > MaxLineLength ? line[..MaxLineLength] + "..." : line;
    }

    /// <summary>
    /// Lists files in the repository matching the specified pattern.
    /// </summary>
    /// <param name="glob">Optional glob pattern filter.</param>
    /// <param name="maxResults">Maximum number of files to return.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>Array of relative file paths.</returns>
    [Description(@"Lists files in the repository matching the specified pattern.

Usage:
- Returns relative file paths from repository root
- Supports full glob syntax: *, **, ?
- Hidden files/directories (starting with .) are excluded by default
- Results are sorted alphabetically
- Use maxResults to limit output for large repositories

Glob Examples:
- List all C# files: glob='*.cs'
- List all files recursively: glob='**/*'
- List TypeScript in src: glob='src/**/*.ts'
- List JSON configs: glob='**/*.json'
- Single char wildcard: glob='file?.txt'")]
    public async Task<string[]> ListFilesAsync(
        [Description("Glob pattern (e.g., '*.cs', 'src/**/*.ts', '**/*.json'). Default: all files")]
        string glob = "",
        [Description("Maximum number of files to return. Default: 50. Use higher values (100-200) for comprehensive discovery.")]
        int maxResults = 50,
        CancellationToken cancellationToken = default)
    {
        return await Task.Run(() =>
        {
            return EnumerateFilesWithGlob(glob)
                .Where(f => !IsHiddenPath(f))
                .Select(GetRelativePath)
                .Where(IsReadAllowed)
                .OrderBy(f => f)
                .Take(maxResults)
                // F-3: scoped (restricted) listings reach the model as raw
                // tool output; sanitize attacker-chosen names (controls,
                // format chars, markup) like prompt-embedded paths and fence
                // each entry as untrusted data, so plain instruction prose in
                // a filename cannot pose as trusted tool output.
                .Select(f => _allowedReadFiles is null ? f : $"<untrusted_paths>{SanitizeScopedListEntry(f)}</untrusted_paths>")
                .ToArray();
        }, cancellationToken);
    }

    /// <summary>
    /// Normalizes a path by replacing backslashes with forward slashes and removing leading slashes.
    /// </summary>
    private static string NormalizePath(string path)
    {
        // Replace backslashes with forward slashes
        var normalized = path.Replace('\\', '/');

        // Remove leading slashes
        normalized = normalized.TrimStart('/');

        // Remove any ".." components to prevent directory traversal
        var parts = normalized.Split('/').Where(p => p != ".." && p != ".").ToArray();

        return string.Join(Path.DirectorySeparatorChar.ToString(), parts);
    }

    /// <summary>
    /// Gets the relative path from the working directory.
    /// </summary>
    private string GetRelativePath(string fullPath)
    {
        var relativePath = Path.GetRelativePath(_workingDirectory, fullPath);
        // Always use forward slashes for consistency
        return relativePath.Replace('\\', '/');
    }

    /// <summary>
    /// Checks if a file is likely binary based on extension.
    /// </summary>
    private static bool IsBinaryFile(string filePath)
    {
        var binaryExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".exe", ".dll", ".so", ".dylib", ".bin", ".obj", ".o",
            ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".svg",
            ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
            ".zip", ".tar", ".gz", ".rar", ".7z",
            ".mp3", ".mp4", ".avi", ".mov", ".wav",
            ".ttf", ".otf", ".woff", ".woff2", ".eot",
            ".db", ".sqlite", ".mdb"
        };

        var extension = Path.GetExtension(filePath);
        return binaryExtensions.Contains(extension);
    }

    /// <summary>
    /// Checks if a path contains hidden directories (starting with .).
    /// </summary>
    private bool IsHiddenPath(string fullPath)
    {
        var relativePath = GetRelativePath(fullPath);
        var parts = relativePath.Split('/', '\\');

        // Check if any directory component starts with . (except current directory)
        return parts.Any(p => p.StartsWith('.') && p != ".");
    }

    /// <summary>
    /// Checks if a relative path should be ignored based on .gitignore rules.
    /// </summary>
    /// <param name="relativePath">The relative path to check.</param>
    /// <returns>True if the path should be ignored, false otherwise.</returns>
    private bool IsIgnoredByGitIgnore(string relativePath)
    {
        if (_gitIgnoreRules.Count == 0)
        {
            return false;
        }

        // Normalize path separators
        var normalizedPath = relativePath.Replace('\\', '/');

        // Check each rule in order (later rules can override earlier ones)
        var isIgnored = false;
        foreach (var rule in _gitIgnoreRules)
        {
            if (rule.Pattern.IsMatch(normalizedPath))
            {
                isIgnored = !rule.IsNegation;
            }
        }

        return isIgnored;
    }

    /// <summary>
    /// Parses .gitignore file and returns a list of ignore rules.
    /// </summary>
    /// <param name="workingDirectory">The repository root directory.</param>
    /// <returns>List of parsed gitignore rules.</returns>
    private static List<GitIgnoreRule> ParseGitIgnore(string workingDirectory)
    {
        var rules = new List<GitIgnoreRule>();
        var gitignorePath = Path.Combine(workingDirectory, ".gitignore");

        if (!File.Exists(gitignorePath))
        {
            return rules;
        }

        try
        {
            var lines = File.ReadAllLines(gitignorePath);
            foreach (var line in lines)
            {
                var trimmedLine = line.Trim();

                // Skip empty lines and comments
                if (string.IsNullOrEmpty(trimmedLine) || trimmedLine.StartsWith('#'))
                {
                    continue;
                }

                var rule = ParseGitIgnorePattern(trimmedLine);
                if (rule != null)
                {
                    rules.Add(rule);
                }
            }
        }
        catch
        {
            // If we can't read the file, return empty rules
        }

        return rules;
    }

    /// <summary>
    /// Parses a single gitignore pattern into a rule.
    /// </summary>
    /// <param name="pattern">The gitignore pattern string.</param>
    /// <returns>A GitIgnoreRule or null if the pattern is invalid.</returns>
    private static GitIgnoreRule? ParseGitIgnorePattern(string pattern)
    {
        var rule = new GitIgnoreRule
        {
            OriginalPattern = pattern,
            IsNegation = false,
            DirectoryOnly = false
        };

        var workingPattern = pattern;

        // Check for negation
        if (workingPattern.StartsWith('!'))
        {
            rule.IsNegation = true;
            workingPattern = workingPattern[1..];
        }

        // Check for directory-only pattern
        if (workingPattern.EndsWith('/'))
        {
            rule.DirectoryOnly = true;
            workingPattern = workingPattern.TrimEnd('/');
        }

        // Remove leading slash (anchors to root)
        var anchoredToRoot = workingPattern.StartsWith('/');
        if (anchoredToRoot)
        {
            workingPattern = workingPattern[1..];
        }

        // Convert gitignore pattern to regex
        var regexPattern = GitIgnorePatternToRegex(workingPattern, anchoredToRoot);

        try
        {
            rule.Pattern = new Regex(regexPattern, RegexOptions.IgnoreCase | RegexOptions.Compiled);
            return rule;
        }
        catch
        {
            // Invalid regex pattern
            return null;
        }
    }

    /// <summary>
    /// Converts a gitignore pattern to a regex pattern.
    /// </summary>
    private static string GitIgnorePatternToRegex(string pattern, bool anchoredToRoot)
    {
        var sb = new StringBuilder();

        // If pattern contains /, it's relative to root; otherwise match anywhere
        var containsSlash = pattern.Contains('/');

        if (anchoredToRoot || containsSlash)
        {
            sb.Append('^');
        }
        else
        {
            sb.Append("(^|/)");
        }

        for (int i = 0; i < pattern.Length; i++)
        {
            var c = pattern[i];
            switch (c)
            {
                case '*':
                    if (i + 1 < pattern.Length && pattern[i + 1] == '*')
                    {
                        // ** matches everything including /
                        if (i + 2 < pattern.Length && pattern[i + 2] == '/')
                        {
                            // **/ matches zero or more directories
                            sb.Append("(.*/)?");
                            i += 2;
                        }
                        else
                        {
                            sb.Append(".*");
                            i++;
                        }
                    }
                    else
                    {
                        // * matches everything except /
                        sb.Append("[^/]*");
                    }
                    break;
                case '?':
                    sb.Append("[^/]");
                    break;
                case '.':
                case '(':
                case ')':
                case '[':
                case ']':
                case '{':
                case '}':
                case '+':
                case '^':
                case '$':
                case '|':
                case '\\':
                    sb.Append('\\').Append(c);
                    break;
                default:
                    sb.Append(c);
                    break;
            }
        }

        sb.Append("(/.*)?$");
        return sb.ToString();
    }

    public List<AITool> GetTools()
    {
        return new List<AITool>
        {
            AIFunctionFactory.Create(ReadAsync, new AIFunctionFactoryOptions
            {
                Name = "ReadFile"
            }),
            AIFunctionFactory.Create(ListFilesAsync, new AIFunctionFactoryOptions
            {
                Name = "ListFiles"
            }),
            AIFunctionFactory.Create(GrepAsync, new AIFunctionFactoryOptions
            {
                Name = "Grep"
            })
        };
    }
}
