using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.AI;
using OpenDeepWiki.Agents;
using Xunit;

namespace OpenDeepWiki.Tests.Agents;

public class MuseCodeChatClientTests
{
    [Fact]
    public async Task GetResponseAsync_CompletedJsonlReturnsTextAndOmitsDefaultModelFlag()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(0, CompletedLine("pong"), string.Empty, false));
        var client = CreateClient(runner);

        var response = await client.GetResponseAsync([new ChatMessage(ChatRole.User, "ping")]);

        Assert.Equal("pong", response.Text);
        Assert.Equal("default", response.ModelId);
        Assert.Equal(ChatFinishReason.Stop, response.FinishReason);

        var arguments = runner.Arguments.Single();
        Assert.Contains("exec", arguments);
        Assert.Contains("--json", arguments);
        Assert.Contains("--disable-shell", arguments);
        Assert.Contains("--disable-write", arguments);
        Assert.Contains("--disable-web-tools", arguments);
        Assert.Contains("--max-model-steps", arguments);
        Assert.Contains("--reasoning-effort", arguments);
        Assert.Contains("high", arguments);
        Assert.Contains("--preset", arguments);
        Assert.Contains("empty", arguments);
        Assert.Contains("--prompt-file", arguments);
        Assert.DoesNotContain("--model", arguments);
        Assert.Contains("ping", runner.Prompts.Single());
        Assert.False(File.Exists(runner.PromptFiles.Single()));
    }

    [Fact]
    public async Task GetResponseAsync_IncludesModelFlagForExplicitModel()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(0, CompletedLine("pong"), string.Empty, false));
        var client = CreateClient(runner, model: "muse-code/muse-wonder");

        var response = await client.GetResponseAsync([new ChatMessage(ChatRole.User, "ping")]);

        Assert.Equal("muse-code/muse-wonder", response.ModelId);
        var arguments = runner.Arguments.Single();
        var modelIndex = arguments.IndexOf("--model");
        Assert.True(modelIndex >= 0);
        Assert.Equal("muse-code/muse-wonder", arguments[modelIndex + 1]);
    }

    [Fact]
    public async Task GetResponseAsync_MissingTerminalLineFails()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(1, "{\"payload_type\":\"run.started\",\"payload\":{}}", "boom", false));
        var client = CreateClient(runner);

        var exception = await Assert.ThrowsAsync<MuseCodeException>(
            () => client.GetResponseAsync([new ChatMessage(ChatRole.User, "ping")]));

        Assert.Equal(MuseCodeErrorKind.Failed, exception.Kind);
    }

    [Theory]
    [InlineData("truncated", null, "partial")]
    [InlineData("completed", "max_tokens", "partial")]
    [InlineData("completed", null, "")]
    public async Task GetResponseAsync_TruncatedOrEmptyCompletionIsTruncated(
        string terminal,
        string? reason,
        string text)
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(0, TerminalLine(terminal, reason, text), string.Empty, false));
        var client = CreateClient(runner);

        var exception = await Assert.ThrowsAsync<MuseCodeException>(
            () => client.GetResponseAsync([new ChatMessage(ChatRole.User, "ping")]));

        Assert.Equal(MuseCodeErrorKind.Truncated, exception.Kind);
    }

    [Fact]
    public async Task GetResponseAsync_NotLoggedInStderrIsNotAuthenticated()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(1, string.Empty, "Error: not logged in", false));
        var client = CreateClient(runner);

        var exception = await Assert.ThrowsAsync<MuseCodeException>(
            () => client.GetResponseAsync([new ChatMessage(ChatRole.User, "ping")]));

        Assert.Equal(MuseCodeErrorKind.NotAuthenticated, exception.Kind);
        Assert.Contains("muse login", exception.Message);
    }

    [Fact]
    public async Task GetResponseAsync_FailedTerminalLineSurfacesReasonAsFailed()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(
                1,
                FailedLine("model `muse-ember-1.0` does not exist or you lack access"),
                string.Empty,
                false));
        var client = CreateClient(runner);

        var exception = await Assert.ThrowsAsync<MuseCodeException>(
            () => client.GetResponseAsync([new ChatMessage(ChatRole.User, "ping")]));

        Assert.Equal(MuseCodeErrorKind.Failed, exception.Kind);
        Assert.Contains("model `muse-ember-1.0` does not exist or you lack access", exception.Message);
    }

    [Fact]
    public async Task GetResponseAsync_FailedTerminalLineWithAuthReasonIsNotAuthenticated()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(
                1,
                FailedLine("authentication required: no muse login session found"),
                string.Empty,
                false));
        var client = CreateClient(runner);

        var exception = await Assert.ThrowsAsync<MuseCodeException>(
            () => client.GetResponseAsync([new ChatMessage(ChatRole.User, "ping")]));

        Assert.Equal(MuseCodeErrorKind.NotAuthenticated, exception.Kind);
        Assert.Contains("muse login", exception.Message);
    }

    [Fact]
    public async Task GetResponseAsync_RunnerStartFailureIsNotInstalled()
    {
        var runner = new FakeMuseCodeProcessRunner(
            _ => throw new FileNotFoundException("No such file or directory"));
        var client = CreateClient(runner);

        var exception = await Assert.ThrowsAsync<MuseCodeException>(
            () => client.GetResponseAsync([new ChatMessage(ChatRole.User, "ping")]));

        Assert.Equal(MuseCodeErrorKind.NotInstalled, exception.Kind);
        Assert.Contains("MUSE_BIN", exception.Message);
    }

    [Fact]
    public async Task GetResponseAsync_RunnerTimeoutIsTimedOut()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(-1, string.Empty, string.Empty, TimedOut: true));
        var client = CreateClient(runner);

        var exception = await Assert.ThrowsAsync<MuseCodeException>(
            () => client.GetResponseAsync([new ChatMessage(ChatRole.User, "ping")]));

        Assert.Equal(MuseCodeErrorKind.TimedOut, exception.Kind);
    }

    [Fact]
    public async Task GetResponseAsync_ToolsAreCataloguedAndToolCallsReplyBecomesFunctionCalls()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(
                0,
                CompletedLine("""{"tool_calls":[{"id":"call_7","name":"read_file","arguments":{"path":"README.md"}}]}"""),
                string.Empty,
                false));
        var client = CreateClient(runner);
        var readFile = AIFunctionFactory.Create(
            (string path) => $"contents:{path}",
            new AIFunctionFactoryOptions
            {
                Name = "read_file",
                Description = "Read a file from the repository"
            });

        var response = await client.GetResponseAsync(
            [new ChatMessage(ChatRole.User, "read the readme")],
            new ChatOptions { Tools = [readFile] });

        var prompt = runner.Prompts.Single();
        Assert.Contains("read_file", prompt);
        Assert.Contains("Read a file from the repository", prompt);
        Assert.Contains("path", prompt);
        Assert.Contains("tool_calls", prompt);

        Assert.Equal(ChatFinishReason.ToolCalls, response.FinishReason);
        var functionCall = response.Messages
            .SelectMany(message => message.Contents)
            .OfType<FunctionCallContent>()
            .Single();
        Assert.Equal("call_7", functionCall.CallId);
        Assert.Equal("read_file", functionCall.Name);
        Assert.NotNull(functionCall.Arguments);
        Assert.True(functionCall.Arguments!.TryGetValue("path", out var path));
        Assert.Equal("README.md", path);
    }

    [Fact]
    public async Task GetResponseAsync_ObjectArgumentForStringParameterIsCoercedToJsonStringAndInvokable()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(
                0,
                CompletedLine("""{"tool_calls":[{"id":"call_1","name":"WriteCatalog","arguments":{"catalogJson":{"items":[{"title":"Intro"}]}}}]}"""),
                string.Empty,
                false));
        var client = CreateClient(runner);
        var writeCatalog = AIFunctionFactory.Create(
            (string catalogJson) => catalogJson,
            new AIFunctionFactoryOptions
            {
                Name = "WriteCatalog",
                Description = "Persist the wiki catalog JSON"
            });

        var response = await client.GetResponseAsync(
            [new ChatMessage(ChatRole.User, "write the catalog")],
            new ChatOptions { Tools = [writeCatalog] });

        var functionCall = response.Messages
            .SelectMany(message => message.Contents)
            .OfType<FunctionCallContent>()
            .Single();
        Assert.NotNull(functionCall.Arguments);
        var catalogJson = Assert.IsType<string>(functionCall.Arguments!["catalogJson"]);
        using var document = JsonDocument.Parse(catalogJson);
        Assert.Equal(
            "Intro",
            document.RootElement.GetProperty("items")[0].GetProperty("title").GetString());

        var invokeArguments = new AIFunctionArguments();
        foreach (var pair in functionCall.Arguments!)
        {
            invokeArguments[pair.Key] = pair.Value;
        }

        var result = await writeCatalog.InvokeAsync(invokeArguments);
        // InvokeAsync boxes the string return value as a JsonElement in this MEAI
        // version, so compare the returned content exactly after unwrapping it:
        // a plain string is compared directly, a JsonElement by its string value
        // (or raw JSON text), and anything else fails the equality below.
        var resultText = result switch
        {
            string text => text,
            JsonElement { ValueKind: JsonValueKind.String } element => element.GetString(),
            JsonElement element => element.GetRawText(),
            _ => null
        };
        Assert.Equal(catalogJson, resultText);
    }

    [Fact]
    public async Task GetResponseAsync_JsonStringArgumentForObjectParameterIsCoercedToDictionary()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(
                0,
                CompletedLine("""{"tool_calls":[{"id":"call_1","name":"SearchCatalog","arguments":{"filter":"{\"status\":\"open\"}"}}]}"""),
                string.Empty,
                false));
        var client = CreateClient(runner);
        var searchCatalog = AIFunctionFactory.Create(
            (Dictionary<string, string> filter) => filter.Count.ToString(),
            new AIFunctionFactoryOptions
            {
                Name = "SearchCatalog",
                Description = "Search the catalog with a filter object"
            });

        var response = await client.GetResponseAsync(
            [new ChatMessage(ChatRole.User, "search the catalog")],
            new ChatOptions { Tools = [searchCatalog] });

        var functionCall = response.Messages
            .SelectMany(message => message.Contents)
            .OfType<FunctionCallContent>()
            .Single();
        Assert.NotNull(functionCall.Arguments);
        var filter = Assert.IsType<Dictionary<string, object?>>(functionCall.Arguments!["filter"]);
        Assert.Equal("open", filter["status"]);
    }

    [Fact]
    public async Task GetResponseAsync_FunctionResultInHistoryAppearsInNextPrompt()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(0, CompletedLine("done"), string.Empty, false));
        var client = CreateClient(runner);
        var conversation = new List<ChatMessage>
        {
            new(ChatRole.User, "read the readme"),
            new(ChatRole.Assistant,
            [
                new FunctionCallContent(
                    "call_1",
                    "read_file",
                    new Dictionary<string, object?> { ["path"] = "README.md" })
            ]),
            new(ChatRole.Tool, [new FunctionResultContent("call_1", "readme-body-123")])
        };

        var response = await client.GetResponseAsync(conversation);

        Assert.Equal("done", response.Text);
        var prompt = runner.Prompts.Single();
        Assert.Contains("Tool result (call call_1): readme-body-123", prompt);
        Assert.Contains("\"tool_calls\"", prompt);
        Assert.Contains("read_file", prompt);
    }

    [Fact]
    public async Task GetStreamingResponseAsync_YieldsSameTextAsNonStreaming()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(0, CompletedLine("streamed pong"), string.Empty, false));
        var client = CreateClient(runner);
        var updates = new List<ChatResponseUpdate>();

        await foreach (var update in client.GetStreamingResponseAsync([new ChatMessage(ChatRole.User, "ping")]))
        {
            updates.Add(update);
        }

        Assert.Equal("streamed pong", string.Concat(updates.Select(update => update.Text)));
        Assert.Contains(updates, update => update.FinishReason == ChatFinishReason.Stop);
    }

    [Fact]
    public async Task GetResponseAsync_EmptyPresetOptionOmitsPresetFlag()
    {
        var runner = new FakeMuseCodeProcessRunner(_ =>
            new MuseCodeProcessResult(0, CompletedLine("pong"), string.Empty, false));
        var client = CreateClient(runner, options: new MuseCodeOptions { Preset = " " });

        await client.GetResponseAsync([new ChatMessage(ChatRole.User, "ping")]);

        Assert.DoesNotContain("--preset", runner.Arguments.Single());
    }

    private static MuseCodeChatClient CreateClient(
        FakeMuseCodeProcessRunner runner,
        string model = "default",
        MuseCodeOptions? options = null)
    {
        return new MuseCodeChatClient(model, options ?? new MuseCodeOptions(), runner);
    }

    private static string CompletedLine(string text) => TerminalLine("completed", null, text);

    private static string FailedLine(string reason)
    {
        return new JsonObject
        {
            ["payload_type"] = "run.terminal.failed",
            ["payload"] = new JsonObject
            {
                ["terminal"] = "failed",
                ["reason"] = reason
            }
        }.ToJsonString();
    }

    private static string TerminalLine(string terminal, string? reason, string text)
    {
        var payload = new JsonObject
        {
            ["terminal"] = terminal,
            ["text"] = text
        };
        if (reason != null)
        {
            payload["reason"] = reason;
        }

        return new JsonObject
        {
            ["payload_type"] = "run.terminal.completed",
            ["payload"] = payload
        }.ToJsonString();
    }

    private sealed class FakeMuseCodeProcessRunner(
        Func<IReadOnlyList<string>, MuseCodeProcessResult> handle)
        : IMuseCodeProcessRunner
    {
        public List<List<string>> Arguments { get; } = [];
        public List<string> Prompts { get; } = [];
        public List<string> PromptFiles { get; } = [];

        public async Task<MuseCodeProcessResult> RunAsync(
            IReadOnlyList<string> arguments,
            string? workingDirectory,
            CancellationToken cancellationToken)
        {
            Arguments.Add(arguments.ToList());
            var promptFileIndex = arguments
                .Select((value, index) => (value, index))
                .FirstOrDefault(pair => pair.value == "--prompt-file")
                .index;
            var promptFile = arguments[promptFileIndex + 1];
            PromptFiles.Add(promptFile);
            Prompts.Add(await File.ReadAllTextAsync(promptFile, cancellationToken));
            return handle(arguments);
        }
    }
}
