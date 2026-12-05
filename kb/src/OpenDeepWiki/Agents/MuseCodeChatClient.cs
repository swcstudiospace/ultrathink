using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Microsoft.Extensions.AI;

namespace OpenDeepWiki.Agents;

/// <summary>
/// Options for the Muse (subscription) provider, which talks to the local
/// <c>muse</c> CLI instead of an HTTP endpoint. Authentication is the CLI's own
/// login session, so no API key is ever involved.
/// </summary>
public sealed class MuseCodeOptions
{
    public string BinaryPath { get; set; } = "muse";
    public int TimeoutSeconds { get; set; } = 300;
    public string ReasoningEffort { get; set; } = "high";
    // This is a completion client, so runs must use a preset without muse-internal
    // tools: with the default preset the CLI's own agent tools consume the single
    // --max-model-steps 1 step and large prompts fail with "model did not reach a
    // terminal state within 1 step(s)". Tool calling happens through our JSON
    // envelope instead. Set to empty/whitespace to omit --preset entirely.
    public string Preset { get; set; } = "empty";
    public string? WorkingDirectory { get; set; }
}

public enum MuseCodeErrorKind
{
    NotInstalled,
    NotAuthenticated,
    TimedOut,
    Truncated,
    Failed
}

public sealed class MuseCodeException : Exception
{
    public MuseCodeException(string message, MuseCodeErrorKind kind, Exception? innerException = null)
        : base(message, innerException)
    {
        Kind = kind;
    }

    public MuseCodeErrorKind Kind { get; }
}

public sealed record MuseCodeProcessResult(int ExitCode, string Stdout, string Stderr, bool TimedOut);

/// <summary>
/// Runs the <c>muse</c> CLI once and captures its output. Kept behind an interface
/// so tests can script the JSONL contract without a real CLI installed.
/// </summary>
public interface IMuseCodeProcessRunner
{
    Task<MuseCodeProcessResult> RunAsync(
        IReadOnlyList<string> arguments,
        string? workingDirectory,
        CancellationToken cancellationToken);
}

public sealed class MuseCodeProcessRunner(MuseCodeOptions options) : IMuseCodeProcessRunner
{
    // Each stream is drained fully (so the child never blocks on a full pipe) but only
    // the first ~4MB is kept; muse JSONL answers are far smaller than that.
    private const int MaxCapturedChars = 4 * 1024 * 1024;

    private readonly MuseCodeOptions _options = options ?? throw new ArgumentNullException(nameof(options));

    public async Task<MuseCodeProcessResult> RunAsync(
        IReadOnlyList<string> arguments,
        string? workingDirectory,
        CancellationToken cancellationToken)
    {
        var startInfo = new ProcessStartInfo
        {
            FileName = string.IsNullOrWhiteSpace(_options.BinaryPath) ? "muse" : _options.BinaryPath,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
            CreateNoWindow = true
        };

        foreach (var argument in arguments)
        {
            startInfo.ArgumentList.Add(argument);
        }

        if (!string.IsNullOrWhiteSpace(workingDirectory) && Directory.Exists(workingDirectory))
        {
            startInfo.WorkingDirectory = workingDirectory;
        }

        using var process = new Process { StartInfo = startInfo };
        try
        {
            process.Start();
        }
        catch (Exception ex) when (ex is Win32Exception or FileNotFoundException or InvalidOperationException)
        {
            throw new MuseCodeException(
                $"Muse CLI was not found at '{startInfo.FileName}'. Install Muse and run 'muse login', or set MUSE_BIN to the muse binary path.",
                MuseCodeErrorKind.NotInstalled,
                ex);
        }

        process.StandardInput.Close();

        var stdoutTask = ReadCappedAsync(process.StandardOutput);
        var stderrTask = ReadCappedAsync(process.StandardError);

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        if (_options.TimeoutSeconds > 0)
        {
            timeout.CancelAfter(TimeSpan.FromSeconds(_options.TimeoutSeconds));
        }

        var timedOut = false;
        try
        {
            await process.WaitForExitAsync(timeout.Token);
        }
        catch (OperationCanceledException)
        {
            try
            {
                process.Kill(entireProcessTree: true);
            }
            catch (InvalidOperationException)
            {
                // The process exited between the cancellation and the kill attempt.
            }

            if (cancellationToken.IsCancellationRequested)
            {
                throw;
            }

            timedOut = true;
        }

        var stdout = await stdoutTask;
        var stderr = await stderrTask;
        var exitCode = timedOut ? -1 : process.ExitCode;
        return new MuseCodeProcessResult(exitCode, stdout, stderr, timedOut);
    }

    private static async Task<string> ReadCappedAsync(StreamReader reader)
    {
        var builder = new StringBuilder();
        var buffer = new char[8192];
        int read;
        while ((read = await reader.ReadAsync(buffer, 0, buffer.Length)) > 0)
        {
            var remaining = MaxCapturedChars - builder.Length;
            if (remaining > 0)
            {
                builder.Append(buffer, 0, Math.Min(read, remaining));
            }
        }

        return builder.ToString();
    }
}

/// <summary>
/// <see cref="IChatClient"/> backed by a single-shot <c>muse exec</c> invocation.
/// The whole conversation is flattened into one prompt file; tool use is emulated
/// with a JSON <c>tool_calls</c> envelope the model is instructed to reply with,
/// which keeps ChatClientAgent tool loops working exactly like the HTTP clients.
/// </summary>
public sealed class MuseCodeChatClient : IChatClient
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    private static readonly Regex AuthFailurePattern = new(
        "auth|login|logged|unauthorized|credential",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private readonly string? _model;
    private readonly MuseCodeOptions _options;
    private readonly IMuseCodeProcessRunner _runner;

    public MuseCodeChatClient(
        string? model,
        MuseCodeOptions options,
        IMuseCodeProcessRunner? runner = null)
    {
        _model = model;
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _runner = runner ?? new MuseCodeProcessRunner(_options);
    }

    public async Task<ChatResponse> GetResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        // muse exec has no temperature / max-output-tokens flags, so
        // ChatOptions.Temperature and ChatOptions.MaxOutputTokens are ignored here.
        var messageList = messages.ToList();
        var model = ResolveModel(options);
        var prompt = BuildPrompt(messageList, options);

        var promptFile = Path.Combine(Path.GetTempPath(), $"opendeepwiki-muse-{Guid.NewGuid():N}.txt");
        try
        {
            await File.WriteAllTextAsync(promptFile, prompt, cancellationToken);

            var arguments = BuildArguments(model, promptFile);
            MuseCodeProcessResult result;
            try
            {
                result = await _runner.RunAsync(arguments, _options.WorkingDirectory, cancellationToken);
            }
            catch (Exception ex) when (ex is FileNotFoundException or Win32Exception or DirectoryNotFoundException)
            {
                throw new MuseCodeException(
                    $"Muse CLI was not found at '{BinaryPath}'. Install Muse and run 'muse login', or set MUSE_BIN to the muse binary path.",
                    MuseCodeErrorKind.NotInstalled,
                    ex);
            }

            var text = ExtractAnswerText(result);
            return CreateResponse(text, options, model);
        }
        finally
        {
            try
            {
                if (File.Exists(promptFile))
                {
                    File.Delete(promptFile);
                }
            }
            catch (IOException)
            {
                // Best-effort cleanup; the temp directory is reaped by the OS eventually.
            }
        }
    }

    public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        // muse exec is a single-shot CLI with no token streaming, so the completed
        // response is awaited and surfaced as one update per message.
        var response = await GetResponseAsync(messages, options, cancellationToken);
        foreach (var message in response.Messages)
        {
            yield return new ChatResponseUpdate(message.Role, message.Contents)
            {
                ResponseId = response.ResponseId,
                MessageId = message.MessageId,
                ModelId = response.ModelId,
                CreatedAt = response.CreatedAt,
                FinishReason = response.FinishReason
            };
        }
    }

    public object? GetService(Type serviceType, object? serviceKey = null)
    {
        return serviceKey == null && serviceType.IsInstanceOfType(this) ? this : null;
    }

    public void Dispose()
    {
        // Nothing to dispose: each call spawns and reaps its own muse process.
    }

    private string BinaryPath =>
        string.IsNullOrWhiteSpace(_options.BinaryPath) ? "muse" : _options.BinaryPath;

    private string? ResolveModel(ChatOptions? options) => options?.ModelId ?? _model;

    private List<string> BuildArguments(string? model, string promptFile)
    {
        var arguments = new List<string>
        {
            "exec",
            "--json",
            "--disable-shell",
            "--disable-write",
            "--disable-web-tools",
            "--max-model-steps",
            "1"
        };

        if (!string.IsNullOrWhiteSpace(model) &&
            !model.Trim().Equals("default", StringComparison.OrdinalIgnoreCase))
        {
            arguments.Add("--model");
            arguments.Add(model.Trim());
        }

        arguments.Add("--reasoning-effort");
        arguments.Add(string.IsNullOrWhiteSpace(_options.ReasoningEffort) ? "high" : _options.ReasoningEffort.Trim());
        if (!string.IsNullOrWhiteSpace(_options.Preset))
        {
            arguments.Add("--preset");
            arguments.Add(_options.Preset.Trim());
        }

        arguments.Add("--prompt-file");
        arguments.Add(promptFile);
        return arguments;
    }

    private static string BuildPrompt(IReadOnlyList<ChatMessage> messages, ChatOptions? options)
    {
        var builder = new StringBuilder();

        var systemParts = new List<string>();
        if (!string.IsNullOrWhiteSpace(options?.Instructions))
        {
            systemParts.Add(options.Instructions);
        }

        foreach (var message in messages.Where(m => m.Role == ChatRole.System))
        {
            var text = RenderContents(message.Contents);
            if (!string.IsNullOrWhiteSpace(text))
            {
                systemParts.Add(text);
            }
        }

        if (systemParts.Count > 0)
        {
            builder.AppendLine("System:");
            builder.AppendLine(string.Join("\n\n", systemParts));
        }

        foreach (var message in messages.Where(m => m.Role != ChatRole.System))
        {
            if (builder.Length > 0)
            {
                builder.AppendLine();
                builder.AppendLine("---");
            }

            builder.AppendLine($"{RoleLabel(message.Role)}:");
            builder.AppendLine(RenderContents(message.Contents));
        }

        AppendToolCatalog(builder, options);
        return builder.ToString();
    }

    private static string RoleLabel(ChatRole role)
    {
        if (role == ChatRole.User) return "User";
        if (role == ChatRole.Assistant) return "Assistant";
        if (role == ChatRole.Tool) return "Tool";
        if (role == ChatRole.System) return "System";
        return role.Value;
    }

    private static string RenderContents(IEnumerable<AIContent> contents)
    {
        var parts = new List<string>();
        var functionCalls = new List<FunctionCallContent>();

        foreach (var content in contents)
        {
            switch (content)
            {
                case TextContent text:
                    parts.Add(text.Text);
                    break;
                case TextReasoningContent reasoning:
                    parts.Add(reasoning.Text);
                    break;
                case FunctionResultContent result:
                    parts.Add($"Tool result (call {result.CallId}): {SerializeToolResult(result.Result)}");
                    break;
                case FunctionCallContent call:
                    functionCalls.Add(call);
                    break;
                default:
                    parts.Add("[non-text content omitted]");
                    break;
            }
        }

        if (functionCalls.Count > 0)
        {
            var envelope = new JsonObject
            {
                ["tool_calls"] = new JsonArray(functionCalls.Select(call => (JsonNode)new JsonObject
                {
                    ["id"] = call.CallId,
                    ["name"] = call.Name,
                    ["arguments"] = call.Arguments == null
                        ? new JsonObject()
                        : JsonNode.Parse(JsonSerializer.Serialize(call.Arguments, JsonOptions))
                }).ToArray())
            };
            parts.Add(envelope.ToJsonString(JsonOptions));
        }

        return string.Join("\n", parts);
    }

    private static void AppendToolCatalog(StringBuilder builder, ChatOptions? options)
    {
        var functions = options?.Tools?.OfType<AIFunctionDeclaration>().ToList();
        if (functions is not { Count: > 0 })
        {
            return;
        }

        builder.AppendLine();
        builder.AppendLine("---");
        builder.AppendLine("Available tools:");
        foreach (var function in functions)
        {
            builder.AppendLine($"- {function.Name}: {function.Description}");
            builder.AppendLine($"  Parameters (JSON Schema): {function.JsonSchema.GetRawText()}");
        }

        builder.AppendLine();
        builder.AppendLine("To call one or more tools, reply with ONLY the following JSON object and nothing else:");
        builder.AppendLine("{\"tool_calls\":[{\"id\":\"call_1\",\"name\":\"<name>\",\"arguments\":{...}}]}");
        builder.AppendLine("Argument values must match the JSON Schema types exactly; when a parameter's schema type is \"string\" and its content is JSON, pass a JSON-encoded string, not a nested object.");
        builder.AppendLine("If no tool call is needed, reply with the plain final answer.");
    }

    private string ExtractAnswerText(MuseCodeProcessResult result)
    {
        if (result.TimedOut)
        {
            throw new MuseCodeException(
                $"Muse timed out after {_options.TimeoutSeconds} seconds. Increase MUSE_TIMEOUT_SECONDS if the request needs more time.",
                MuseCodeErrorKind.TimedOut);
        }

        string? terminal = null;
        string? reason = null;
        string? text = null;
        var foundTerminal = false;

        foreach (var line in result.Stdout.Split('\n'))
        {
            var trimmed = line.Trim();
            if (trimmed.Length == 0)
            {
                continue;
            }

            try
            {
                using var document = JsonDocument.Parse(trimmed);
                var root = document.RootElement;
                // Accept every terminal line (run.terminal.completed, run.terminal.failed, ...):
                // a failed run carries its reason only in the failed line's payload.
                if (root.ValueKind != JsonValueKind.Object ||
                    !root.TryGetProperty("payload_type", out var payloadType) ||
                    payloadType.ValueKind != JsonValueKind.String ||
                    payloadType.GetString()?.StartsWith("run.terminal.", StringComparison.Ordinal) != true ||
                    !root.TryGetProperty("payload", out var payload) ||
                    payload.ValueKind != JsonValueKind.Object)
                {
                    continue;
                }

                foundTerminal = true;
                terminal = TryGetString(payload, "terminal");
                reason = TryGetString(payload, "reason");
                text = TryGetString(payload, "text");
            }
            catch (JsonException)
            {
                // Non-JSON lines on stdout are not part of the contract; skip them.
            }
        }

        if (string.Equals(terminal, "truncated", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(reason, "max_tokens", StringComparison.OrdinalIgnoreCase))
        {
            throw new MuseCodeException(
                "Muse response was truncated before completion. Retry with a smaller prompt or request a shorter answer.",
                MuseCodeErrorKind.Truncated);
        }

        if (foundTerminal && string.Equals(terminal, "completed", StringComparison.OrdinalIgnoreCase))
        {
            if (string.IsNullOrWhiteSpace(text))
            {
                throw new MuseCodeException(
                    "Muse completed without returning any text (treated as truncated). Retry the request.",
                    MuseCodeErrorKind.Truncated);
            }

            return text;
        }

        var stderrSnippet = TrimForError(result.Stderr);
        var reasonSnippet = TrimForError(reason).TrimEnd('.');
        if (AuthFailurePattern.IsMatch($"{reason} {result.Stderr}"))
        {
            throw new MuseCodeException(
                $"Muse is not authenticated on this server. Run: muse login{SnippetSuffix(stderrSnippet.Length > 0 ? stderrSnippet : reasonSnippet)}",
                MuseCodeErrorKind.NotAuthenticated);
        }

        var reasonSuffix = reasonSnippet.Length == 0 ? string.Empty : $" Reason: {reasonSnippet}.";
        throw new MuseCodeException(
            $"Muse failed (exit code {result.ExitCode}).{reasonSuffix} Check that the muse CLI is installed and logged in (run: muse login).{SnippetSuffix(stderrSnippet)}",
            MuseCodeErrorKind.Failed);
    }

    private static ChatResponse CreateResponse(string text, ChatOptions? options, string? model)
    {
        var functionCalls = TryParseToolCalls(text, options);
        ChatMessage message;
        ChatFinishReason finishReason;
        if (functionCalls is { Count: > 0 })
        {
            message = new ChatMessage(ChatRole.Assistant, functionCalls.Cast<AIContent>().ToList());
            finishReason = ChatFinishReason.ToolCalls;
        }
        else
        {
            message = new ChatMessage(ChatRole.Assistant, text);
            finishReason = ChatFinishReason.Stop;
        }

        return new ChatResponse(message)
        {
            ResponseId = Guid.NewGuid().ToString("N"),
            ModelId = model,
            CreatedAt = DateTimeOffset.UtcNow,
            FinishReason = finishReason
        };
    }

    private static List<FunctionCallContent>? TryParseToolCalls(string text, ChatOptions? options)
    {
        if (options?.Tools is not { Count: > 0 })
        {
            return null;
        }

        var candidate = text.Trim();
        if (candidate.StartsWith("```", StringComparison.Ordinal))
        {
            var firstNewline = candidate.IndexOf('\n');
            var lastFence = candidate.LastIndexOf("```", StringComparison.Ordinal);
            if (firstNewline >= 0 && lastFence > firstNewline)
            {
                candidate = candidate[(firstNewline + 1)..lastFence].Trim();
            }
        }

        try
        {
            using var document = JsonDocument.Parse(candidate);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                !root.TryGetProperty("tool_calls", out var toolCalls) ||
                toolCalls.ValueKind != JsonValueKind.Array)
            {
                return null;
            }

            var calls = new List<FunctionCallContent>();
            foreach (var call in toolCalls.EnumerateArray())
            {
                if (call.ValueKind != JsonValueKind.Object)
                {
                    continue;
                }

                var name = TryGetString(call, "name");
                if (string.IsNullOrWhiteSpace(name))
                {
                    continue;
                }

                var id = TryGetString(call, "id");
                if (string.IsNullOrWhiteSpace(id))
                {
                    id = $"call_{calls.Count + 1}";
                }

                var function = options.Tools
                    .OfType<AIFunctionDeclaration>()
                    .FirstOrDefault(candidate => candidate.Name.Equals(name, StringComparison.Ordinal));
                calls.Add(new FunctionCallContent(id, name, ParseArguments(call, function)));
            }

            return calls.Count > 0 ? calls : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static IDictionary<string, object?> ParseArguments(JsonElement call, AIFunctionDeclaration? function)
    {
        if (!call.TryGetProperty("arguments", out var arguments))
        {
            return new Dictionary<string, object?>();
        }

        if (arguments.ValueKind == JsonValueKind.String)
        {
            var raw = arguments.GetString();
            if (string.IsNullOrWhiteSpace(raw))
            {
                return new Dictionary<string, object?>();
            }

            try
            {
                using var document = JsonDocument.Parse(raw);
                return ToArguments(document.RootElement, function);
            }
            catch (JsonException)
            {
                return new Dictionary<string, object?> { ["value"] = raw };
            }
        }

        return ToArguments(arguments, function);
    }

    private static IDictionary<string, object?> ToArguments(JsonElement element, AIFunctionDeclaration? function)
    {
        if (element.ValueKind != JsonValueKind.Object)
        {
            return new Dictionary<string, object?> { ["value"] = ConvertJsonElement(element) };
        }

        return element.EnumerateObject()
            .ToDictionary(
                property => property.Name,
                property => CoerceToSchemaType(property.Value, function, property.Name));
    }

    // Native tool-calling providers hand AIFunction schema-typed values, but a text
    // envelope model routinely sends e.g. a nested object for a "string" parameter
    // whose content is JSON. Coerce each argument to its declared schema type so
    // AIFunctionFactory parameter binding succeeds. Coercion never throws: on any
    // mismatch that cannot be converted the original converted value is kept.
    private static object? CoerceToSchemaType(JsonElement value, AIFunctionDeclaration? function, string propertyName)
    {
        var converted = ConvertJsonElement(value);
        var schemaType = GetSchemaType(function, propertyName);
        if (schemaType == null)
        {
            return converted;
        }

        try
        {
            switch (schemaType)
            {
                case "string":
                    return value.ValueKind switch
                    {
                        JsonValueKind.String or JsonValueKind.Null => converted,
                        JsonValueKind.Object or JsonValueKind.Array => value.GetRawText(),
                        JsonValueKind.Number => Convert.ToString(converted, CultureInfo.InvariantCulture),
                        JsonValueKind.True or JsonValueKind.False => value.GetRawText(),
                        _ => converted
                    };

                case "object" or "array":
                    if (converted is string json)
                    {
                        using var document = JsonDocument.Parse(json);
                        var expectedKind = schemaType == "object" ? JsonValueKind.Object : JsonValueKind.Array;
                        return document.RootElement.ValueKind == expectedKind
                            ? ConvertJsonElement(document.RootElement)
                            : converted;
                    }

                    return converted;

                case "integer":
                    return converted is string integerText &&
                           long.TryParse(integerText, NumberStyles.Integer, CultureInfo.InvariantCulture, out var integer)
                        ? integer
                        : converted;

                case "number":
                    return converted is string numberText &&
                           double.TryParse(numberText, NumberStyles.Float | NumberStyles.AllowThousands, CultureInfo.InvariantCulture, out var number)
                        ? number
                        : converted;

                case "boolean":
                    return converted is string booleanText && bool.TryParse(booleanText, out var boolean)
                        ? boolean
                        : converted;

                default:
                    return converted;
            }
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or FormatException)
        {
            return converted;
        }
    }

    private static string? GetSchemaType(AIFunctionDeclaration? function, string propertyName)
    {
        if (function == null)
        {
            return null;
        }

        try
        {
            var schema = function.JsonSchema;
            if (schema.ValueKind != JsonValueKind.Object ||
                !schema.TryGetProperty("properties", out var properties) ||
                properties.ValueKind != JsonValueKind.Object ||
                !properties.TryGetProperty(propertyName, out var propertySchema) ||
                propertySchema.ValueKind != JsonValueKind.Object)
            {
                return null;
            }

            return ResolveSchemaType(schema, propertySchema);
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

    private static string? ResolveSchemaType(JsonElement rootSchema, JsonElement propertySchema)
    {
        // Follow a local $ref (e.g. "#/$defs/X") when present.
        for (var depth = 0; depth < 3; depth++)
        {
            if (!propertySchema.TryGetProperty("$ref", out var reference) ||
                reference.ValueKind != JsonValueKind.String)
            {
                break;
            }

            var path = reference.GetString()?.Split('/', StringSplitOptions.RemoveEmptyEntries);
            if (path is not ["#", var section, var name] ||
                !rootSchema.TryGetProperty(section, out var definitions) ||
                definitions.ValueKind != JsonValueKind.Object ||
                !definitions.TryGetProperty(name, out var target) ||
                target.ValueKind != JsonValueKind.Object)
            {
                break;
            }

            propertySchema = target;
        }

        if (propertySchema.TryGetProperty("type", out var type))
        {
            if (type.ValueKind == JsonValueKind.String)
            {
                return type.GetString();
            }

            if (type.ValueKind == JsonValueKind.Array)
            {
                foreach (var candidate in type.EnumerateArray())
                {
                    var candidateType = candidate.ValueKind == JsonValueKind.String ? candidate.GetString() : null;
                    if (!string.IsNullOrEmpty(candidateType) && candidateType != "null")
                    {
                        return candidateType;
                    }
                }
            }
        }

        // JSON Schema semantics: properties/additionalProperties only apply to objects
        // and items only applies to arrays, so their presence implies the type even
        // when the generator omits an explicit "type".
        if (propertySchema.TryGetProperty("properties", out _) ||
            propertySchema.TryGetProperty("additionalProperties", out _))
        {
            return "object";
        }

        return propertySchema.TryGetProperty("items", out _) ? "array" : null;
    }

    private static object? ConvertJsonElement(JsonElement element)
    {
        return element.ValueKind switch
        {
            JsonValueKind.Object => element.EnumerateObject()
                .ToDictionary(property => property.Name, property => ConvertJsonElement(property.Value)),
            JsonValueKind.Array => element.EnumerateArray().Select(ConvertJsonElement).ToList(),
            JsonValueKind.String => element.GetString(),
            JsonValueKind.Number when element.TryGetInt64(out var longValue) => longValue,
            JsonValueKind.Number when element.TryGetDouble(out var doubleValue) => doubleValue,
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            JsonValueKind.Null => null,
            _ => element.GetRawText()
        };
    }

    private static string SerializeToolResult(object? result)
    {
        return result switch
        {
            null => "null",
            string text => text,
            JsonElement element => element.GetRawText(),
            JsonNode node => node.ToJsonString(JsonOptions),
            _ => JsonSerializer.Serialize(result, JsonOptions)
        };
    }

    private static string? TryGetString(JsonElement element, string propertyName)
    {
        return element.TryGetProperty(propertyName, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;
    }

    private static string TrimForError(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return string.Empty;
        }

        var trimmed = value.Trim();
        return trimmed.Length <= 300 ? trimmed : trimmed[..300];
    }

    private static string SnippetSuffix(string snippet) =>
        snippet.Length == 0 ? string.Empty : $" CLI output: {snippet}";
}
