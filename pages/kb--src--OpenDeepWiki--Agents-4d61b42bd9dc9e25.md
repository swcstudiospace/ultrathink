<!-- openwiki:v1 {"module":"kb/src/OpenDeepWiki/Agents","sourcesHash":"c39cf00099169e9f03e97561dc6d7959e1323440dfc2dfcb11b22b6d67723e2e","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["kb/src/OpenDeepWiki/Agents/AgentFactory.cs","kb/src/OpenDeepWiki/Agents/AiExecutionScope.cs","kb/src/OpenDeepWiki/Agents/DeepSeekOpenAIChatClient.cs","kb/src/OpenDeepWiki/Agents/FinishReasonNormalizingHandler.cs","kb/src/OpenDeepWiki/Agents/LoggingHttpHandler.cs","kb/src/OpenDeepWiki/Agents/MuseCodeChatClient.cs","kb/src/OpenDeepWiki/Agents/ThoughtSignatureHandler.cs"]} -->
# kb/src/OpenDeepWiki/Agents

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module builds provider-specific chat agents and carries the HTTP, logging, and process plumbing used for outbound model calls.

## Interface

- `kb/src/OpenDeepWiki/Agents/AgentFactory.cs`: `AiRequestType` (`OpenAI`, `AzureOpenAI`, `OpenAIResponses`, `Anthropic`, `DeepSeekOpenAI`, `MuseCode`), `AiRequestOptions`, `AgentCreationOptions` (`Instructions`, `Tools`, `Name`; no use shown in the provided files), and `AgentFactory`. `CreateChatClientWithTools` sets `ChatOptions.Tools`/`ToolMode` and returns `(ChatClientAgent, IList<​AITool>)`; `CreateSimpleChatClient` sets only `MaxOutputTokens`; both delegate to the static `CreateAgentInternal`, which switches on the resolved request type and returns `chatClient.AsAIAgent(...)` or an equivalent agent. `ResolveOptions` copies fields, defaults a blank endpoint to `[link removed]` and a missing type to `OpenAI`.
- `kb/src/OpenDeepWiki/Agents/AiExecutionScope.cs`: `AiExecutionContext` with `ToScopeValues()`/`ToSummary()`, and `AiExecutionScope.Begin(context, logger?)`/`Begin(logger, context)`, `Current`, `Dispose()`.
- `kb/src/OpenDeepWiki/Agents/DeepSeekOpenAIChatClient.cs`: `DeepSeekOpenAIChatClient : IChatClient` with `GetResponseAsync`, `GetStreamingResponseAsync`, `GetService`, `Dispose`.
- `kb/src/OpenDeepWiki/Agents/MuseCodeChatClient.cs`: `MuseCodeOptions`, `MuseCodeErrorKind`, `MuseCodeException`, `MuseCodeProcessResult`, `IMuseCodeProcessRunner`, `MuseCodeProcessRunner`, and `MuseCodeChatClient : IChatClient`.
- `kb/src/OpenDeepWiki/Agents/FinishReasonNormalizingHandler.cs`, `kb/src/OpenDeepWiki/Agents/LoggingHttpHandler.cs`, `kb/src/OpenDeepWiki/Agents/ThoughtSignatureHandler.cs`: `DelegatingHandler`s, plus internal test surface `NormalizeFinishReason`/`TransformLine`, `NeedsEmptyArguments`, and `RestoreSignatures`/`RecordSignatures`/`CachedCount`/`TryGetSignature` respectively. `LoggingHttpHandler.SendAsync` reads `AiExecutionScope.Current?.ToSummary()`.

## Contracts

- `AgentFactory.CreateAgentInternal` calls `ResolveRequiredApiKey` for `OpenAI`, `OpenAIResponses`, `AzureOpenAI`, `Anthropic`, and `DeepSeekOpenAI`, throwing `InvalidOperationException` when the key is blank; the `MuseCode` branch does not call it. `AzureOpenAI` additionally throws `InvalidOperationException` when the endpoint is blank, and the default branch throws `NotSupportedException`. `CreateHttpClient` builds `ThoughtSignatureHandler(FinishReasonNormalizingHandler(LoggingHttpHandler(HttpClientHandler)))` with a 300-second `HttpClient.Timeout`.
- `AiExecutionScope.Begin` throws on a null context, pushes `ILogger.BeginScope` (when supplied) and one Serilog `LogContext.PushProperty` per scope value; `Dispose` is idempotent, pops disposables in reverse order, and restores the previous `AsyncLocal` value.
- `DeepSeekOpenAIChatClient` throws `ArgumentException` for a blank model or key and `ArgumentNullException` for a null client/options, normalises the endpoint to `[link removed]` when blank, throws `HttpRequestException` on non-success status, and throws `JsonException` on empty or invalid payloads. Unparseable `ThinkingConfigJson`/override JSON and non-object parsed JSON are silently ignored; unknown finish reasons map to `null`.
- `FinishReasonNormalizingHandler.NormalizeFinishReason` passes the five OpenAI values through unchanged and maps every other value, including unknown ones, to `stop`, `length`, `tool_calls`, `function_call`, or `content_filter`. It only wraps successful `text/event-stream` responses, and any wrapping exception is logged and the original response returned. `ThoughtSignatureHandler` only touches requests whose host ends with `generativelanguage.googleapis.com`, caps its signature cache at 512 entries, skips tool calls that already have `extra_content`, and logs and leaves request/response untouched on failure.
- `LoggingHttpHandler` retries at most 3 attempts on status `>=500`, `502`, `429`, `503`, or `504`, honouring `Retry-After` capped at 60 seconds with exponential backoff otherwise, and on `HttpRequestException` or timeout-wrapped `TaskCanceledException`; other exceptions are logged and rethrown. `NormalizeToolCallArgumentsAsync` rewrites null/empty/`"null"` tool-call `arguments` to `"{}"` and swallows its own failures.
- `MuseCodeProcessRunner` maps start failures (`Win32Exception`, `FileNotFoundException`, `InvalidOperationException`) to `MuseCodeException(NotInstalled)`, kills the whole process tree on timeout/cancellation, rethrows caller cancellation, caps each captured stream at 4,194,304 characters, and reports timed-out runs with exit code `-1`. `MuseCodeChatClient.ExtractAnswerText` throws `MuseCodeException` with kind `TimedOut`, `Truncated`, `NotAuthenticated`, or `Failed` depending on the terminal JSONL payload, and `GetStreamingResponseAsync` emits one update per message from the completed response.

## Connections

Depends on `Microsoft.Agents.AI`/`Microsoft.Extensions.AI` (`ChatClientAgent`, `IChatClient`, `ChatOptions`), the OpenAI, Azure OpenAI, and Anthropic SDK clients, `IOptions<​AiRequestOptions>`/`IOptions<​MuseCodeOptions>`, Serilog (`Log`, `LogContext`) and `Microsoft.Extensions.Logging.ILogger`, and `System.Net.Http` handlers. `MuseCodeChatClient` depends on a local `muse` executable via `System.Diagnostics.Process`, a temp prompt file under `Path.GetTempPath()`, and `IMuseCodeProcessRunner` for substitution. `DeepSeekOpenAIChatClient` posts directly to `{endpoint}/chat/completions` with a bearer header.

## Review notes

- Check handler ordering and the fresh `HttpClient` per `CreateAgentInternal` call: signature state in `ThoughtSignatureHandler` lives per handler instance, so verify any change still shares one client across a multi-turn conversation.
- Check every new `AiRequestType` is handled in the switch, in `ResolveOptions` defaults, and in whether an API key is required; confirm `ChatOptions.ModelId` is set for providers that need it (`Anthropic`, `DeepSeekOpenAI`, `MuseCode`).
- Check content replacement in `LoggingHttpHandler.NormalizeToolCallArgumentsAsync`, `ThoughtSignatureHandler.TryRestoreSignaturesAsync`, and `CloneRequestAsync`: new content must preserve headers and remain re-readable across retries.
- Check SSE transforms preserve line framing and pass non-`data:` lines through unchanged, and that `FinishReasonNormalizingHandler.TryComputeLength`/`ObservingStreamContent.TryComputeLength` still report unknown length.
- Check `MuseCodeChatClient` argument construction, temp-file cleanup, JSONL terminal parsing, and schema coercion in `CoerceToSchemaType` when the CLI contract changes; also verify `TimeoutSeconds <​= 0` disables the timeout as coded.

<!-- openwiki:generated -->

## Files

- `kb/src/OpenDeepWiki/Agents/AgentFactory.cs`
- `kb/src/OpenDeepWiki/Agents/AiExecutionScope.cs`
- `kb/src/OpenDeepWiki/Agents/DeepSeekOpenAIChatClient.cs`
- `kb/src/OpenDeepWiki/Agents/FinishReasonNormalizingHandler.cs`
- `kb/src/OpenDeepWiki/Agents/LoggingHttpHandler.cs`
- `kb/src/OpenDeepWiki/Agents/MuseCodeChatClient.cs`
- `kb/src/OpenDeepWiki/Agents/ThoughtSignatureHandler.cs`
