<!-- openwiki:v1 {"module":"plugins/omp-token-opt/src/host","sourcesHash":"a5a3aecfd5918dbfb0ba5b23d0a1512c3dc390559af88660188b63fd95d1bb7a","sourceSha":"986c0f023b0a94150a9c50262d8c35cd9bca27e2","sources":["plugins/omp-token-opt/src/host/contract.ts","plugins/omp-token-opt/src/host/fake-host.ts","plugins/omp-token-opt/src/host/muse-cli.ts","plugins/omp-token-opt/src/host/muse.ts","plugins/omp-token-opt/src/host/omp.ts","plugins/omp-token-opt/src/host/types.ts"]} -->
# plugins/omp-token-opt/src/host

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the host seam between the token-opt core and agent hosts, plus the omp and Muse bindings, a test double, and a shared conformance suite.

## Interface (exported names and what calls them)

- `plugins/omp-token-opt/src/host/types.ts` exports `Host`, `HostCapabilities`, `FULL_CAPABILITIES` (frozen, all true), `HostEventMap` (`sessionStart`, `sessionCompact`, `turnStart`, `toolCall`, `toolResult`, `messageEnd`, `providerRequest`, `agentStart`, `shutdown`), event/rewrite types, `ToolParameters`, `ToolCall`, `ToolOutput`, `HostTool`, `HostCommand`, `HostCommandContext`, `CompactCallbacks`, `NotifyLevel`, and `AssistantMessage`. The core registers tools, commands, and handlers on `Host` and receives normalised events.
- `plugins/omp-token-opt/src/host/omp.ts` exports `PiLike`, `createOmpHost(pi, capabilities?)`, `ompCoreDeps(launch?, argv?)`, and `readLaunchEnv(environPath?)`; it translates omp's extension API into `Host`, mapping replacements back to `{content:[...]}`, the handler reply, and `{systemPrompt}`.
- `plugins/omp-token-opt/src/host/muse.ts` exports `MUSE_CAPABILITIES`, `MuseHookPayload`, `MuseHookOutput`, and `runMuseHook(payload, deps?)`; `plugins/omp-token-opt/src/host/muse-cli.ts` is a top-level entry that reads `Bun.stdin`, calls `runMuseHook`, and writes JSON to stdout or exits 1. `CaptureHost` inside `muse.ts` records handlers and no-ops `registerTool`/`registerCommand`.
- `plugins/omp-token-opt/src/host/contract.ts` exports `CommandOptions`, `Notification`, `HostHarness`, `MakeHarness`, and `runHostContract(name, make)`. `plugins/omp-token-opt/src/host/fake-host.ts` exports `FakeHost`, which implements both `Host` and `HostHarness` and records label, tools, commands, handlers, and savings snapshots.

## Contracts (invariants and failure behaviour the code enforces)

- `runHostContract` in `contract.ts` mounts the core with `rtkBinary: () => null` and `rtkExtensionPresent: () => false` unless overridden, and asserts label `"Token opt"`, tools `graph_query, read_span, graph_path, graph_explain`, commands `token-status, token-opt`, and registration of all events except `agentStart` and `shutdown`, which appear only with their flags/capabilities enabled.
- Capability clearing gates features in the observed tests: `inProcess:false` leaves only `read_span`; with `spawnLocalPrograms:false` also no `toolCall`, with `true` still no graph tools; `rewriteToolResult:false` yields no reply, no savings, empty `points`; `rewriteToolInput:false`, `providerRequestHook:false`, and `rewriteSystemPrompt:false` each unregister their handler.
- Session ids: a valid id names the session; missing or `"../escape"` falls back to `"default"`. Empty tool results become `token-opt: [redacted] empty`; a long result is shortened, contains `omitted`, and publishes `savedTokens > 0`; a repeated long result is unchanged once, then replaced by a pointer until `sessionCompact`; error results and textless results return `undefined`.
- `toolCall` rtk handling: output at the 65536-byte cap is used, over it is not. Exit 0 rewrites with `requiresApproval` set per `askOnToolInputRewrite`; exit 3, exit 1/2, breakout rewrites such as `rtk x; id`, already-`rtk`-prefixed commands, multi-field inputs, delegation tools (including spelling variants like `sub_agent`, `spawn_subagent`, `delegate_task`), and command-carrying fields (including aliases such as `cmdline`, `shell_script`, `scriptBody`, `payload`, `runpayload`, `argv`) return the original with `requiresApproval:true` or no reply, per host ask-capability. `read_span` with `start > end` returns a redacted rejection; an unarchived path returns a redacted not-in-archive error; string numbers are coerced to the same outcome.
- `FakeHost.emit` strips a `dangerous` property from replies before returning them. In `omp.ts`, a `toolCall` reply with `requiresApproval && dangerous && !askOnToolInputRewrite` becomes `{block:true, reason:...}`; `requiresApproval && !askOnToolInputRewrite` without `dangerous` returns `undefined`; `toolResult` conversion preserves non-text blocks and returns `undefined` on exception.
- `runMuseHook` handles only `PreToolUse` and `UserPromptSubmit`; other events return `null`. Every `PreToolUse` rewrite returns `permissionDecision:"ask"`. Malformed `tool_input`, exceptions, and missing replies on likely-shell or unknown tools fall back to asking on the original input (omitting `updatedInput` when the input was not an object). `muse-cli.ts` exits 1 for null replies that are not a known non-shell `PreToolUse` or a `UserPromptSubmit`, and on parse or other errors after the same ask fallback.
- The graph pointer is appended once only when its flag is on, the prompt host can rewrite, and `graphify-out/graph.json` exists under `cwd`. `token-opt compact` reports `compacted`, `compact failed: model offline`, or `compact unavailable` through command notifications.

## Connections (what it depends on)

- All bindings depend on `../core.ts` (`createTokenOpt`, `CoreDeps`, and in Muse files `isKnownNonShellTool`/`isLikelyShellCall`); `types.ts` and `fake-host.ts` depend only on `TokenSavingsSnapshot` from `../ledger.ts`.
- `omp.ts` imports `isValidSessionId` from `../ledger.ts`, Node `child_process`, `fs`, `os`, and `path`; it reads launch environment from `/proc/self/environ` or `/bin/ps`, parses `--profile` from argv, and checks for `rtk.ts` under the launch-derived agent directory.
- `contract.ts` imports `bun:test`, Node `fs`/`path`, `ALL_FLAGS_OFF` from `../flags.ts`, `GRAPH_POINTER` from `../pointer.ts`, and `drainCleanups`, `tempDir`, `useHome` from `../index-test-helpers.ts`; tests spawn fake `rtk` shell scripts in temp directories.

## Review notes (what to check when it changes)

- Check every capability flag in `types.ts` against registration and reply behaviour in each binding; a cleared capability must unregister or no-op, not merely change a return shape.
- Check the `dangerous`/`requiresApproval` matrix across `omp.ts`, `muse.ts`, and `muse-cli.ts` together, including cannot-ask hosts, non-string and `argv` commands, and any new command-field or delegation-tool alias.
- Check boundary values: the 65536-byte rtk cap at exactly cap and cap+1, `read_span` range validation, and session-id validity in `omp.ts`'s depth-limited, cycle-guarded `sessionIdFrom` plus its branch queue/replay between `sessionStart` and `sessionCompact`.
- Check that `muse.ts` still skips `sessionStart` per event, lowercases tool names, and that `muse-cli.ts` still distinguishes legitimate empty pass-throughs from exit-1 protocol failures; check that `omp.ts` derives rtk-extension detection only from launch env/argv, never `process.env`.

<!-- openwiki:generated -->

## Used by

- `plugins/omp-token-opt/src/core.ts`
- `plugins/omp-token-opt/src/index.ts`

## Files

- `plugins/omp-token-opt/src/host/contract.ts`
- `plugins/omp-token-opt/src/host/fake-host.ts`
- `plugins/omp-token-opt/src/host/muse-cli.ts`
- `plugins/omp-token-opt/src/host/muse.ts`
- `plugins/omp-token-opt/src/host/omp.ts`
- `plugins/omp-token-opt/src/host/types.ts`
