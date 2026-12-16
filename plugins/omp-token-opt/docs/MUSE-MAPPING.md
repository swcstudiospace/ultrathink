# Muse Code host mapping

Status: verified 2026-12-16 against Muse Code 1.5.0 (`1.5.0-R11039.1`, Linux x64) with `muse plugins hook test` in an isolated `HOME`. The probe plugin was removed afterwards. Earlier repo notes (`docs/install/muse.md`) were verified on 1.4.18.

Muse speaks the Claude hook protocol: a hook is a short-lived process (`sh hooks/<name>`) that reads one JSON payload on stdin and writes one JSON object on stdout. Hooks are declared in `.muse-plugin/plugin.json` and run only after `muse plugins approve <name>`.

## Probe results

| Event / output field | Result on 1.5.0 | Effect for token-opt |
| --- | --- | --- |
| `PostToolUse` `hookSpecificOutput.additionalContext` | accepted (`effects: context`) | can append text for the model; cannot shrink the result |
| `PostToolUse` `updatedToolOutput` | rejected: `unsupported updatedToolOutput in hookSpecificOutput of PostToolUse hook output` (hook status `failed`) | tool-result shrinking is not possible |
| `PostToolUse` `updatedOutput`, `updatedMCPToolOutput` | rejected, same error | same |
| `PostToolUse` `{"decision":"block","reason":"R"}` | accepted (`blocked`, `feedback`) | feeds a reason to the model; not a rewrite |
| `PreToolUse` `hookSpecificOutput.updatedInput` with `permissionDecision: allow` | accepted (`effects: rewrite_selected`, `decision.updated_input` set) | the tool command can be rewritten before it runs (for example `rtk` wrapping), which cuts output tokens at the source |
| `UserPromptSubmit` `additionalContext` | accepted (existing ultrathink hook relies on it) | can inject a graph pointer or budget hint once per prompt |

PostToolUse stdin carries `session_id`, `cwd`, `hook_event_name`, `tool_name`, `tool_input`, `tool_response`. `tool_response` is the full result, so a hook can measure it.

## Capability map (omp in-process vs Muse hook processes)

| Core feature | omp | Muse |
| --- | --- | --- |
| Shrink tool result (`compress`, `skim`, dedupe) | in-process `tool_result` return | not available (PostToolUse cannot replace output) |
| Rewrite tool input (`rtk` wrap) | `tool_call` return | `PreToolUse` `updatedInput` |
| Ledger of tool-result sizes | in-process | `PostToolUse` hook reads `tool_response`, appends to the file ledger |
| Provider request size and prefix hashes | `before_provider_request` | not available |
| System prompt pointer (`graphPointer`) | `before_agent_start` | `UserPromptSubmit` `additionalContext` |
| Provider usage / TTFT (`message_end`) | in-process | not available |
| Register tools (`graph_query`, `read_span`, ...) | `registerTool` | not available as a hook; would need an MCP server (`mcpServers` in the manifest) |
| Slash commands | `registerCommand` | manifest `commands` (markdown) |
| `ctx.compact` | in-process | not available |

## Consequences for the design

1. The core declares host capabilities (`rewriteToolResult`, `rewriteToolInput`, `rewriteSystemPrompt`, `providerRequestHook`, `inProcess`). A missing capability disables the feature; it never throws.
2. Muse hooks are one process per event. State lives in the file ledger and shared cache, not in memory. Process start cost is paid on every tool call, so the Muse entry must avoid heavy imports.
3. Muse gets: input rewriting, prompt-time pointer, ledger recording. Result shrinking stays omp-only until Muse adds an output-replacement field. Re-run this probe on each Muse release.

## Still unknown

- Behaviour on hook timeout, and whether exit code 2 matters.
- Size cap on `additionalContext`.
- Whether the session log records token usage.
- Muse's tokenizer. Token counts use the existing estimator and are labelled as an estimate.
