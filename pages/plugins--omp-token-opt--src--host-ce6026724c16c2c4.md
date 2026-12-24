<!-- openwiki:v1 {"module":"plugins/omp-token-opt/src/host","sourcesHash":"9e22b71ce2e3654675a492dc219b8f60a3ee8d670c934748ece5f5519dabf496","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["plugins/omp-token-opt/src/host/contract.ts","plugins/omp-token-opt/src/host/fake-host.ts","plugins/omp-token-opt/src/host/muse-cli.ts","plugins/omp-token-opt/src/host/muse.ts","plugins/omp-token-opt/src/host/omp.ts","plugins/omp-token-opt/src/host/types.ts"]} -->
# plugins/omp-token-opt/src/host

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the normalised seam between the token-opt core and each agent host, plus the omp and Muse bindings that translate native host events to and from that seam.

## Interface (exported names and what calls them)

- `plugins/omp-token-opt/src/host/types.ts` exports `Host`, `HostCapabilities`, `FULL_CAPABILITIES`, `HostEventMap`, `HostTool`, `HostCommand`, `HostCommandContext`, `ToolOutput`, `ToolInputRewrite`, `ToolResultRewrite`, `SystemPromptRewrite`, and the event payload types. The core in `../core.ts` is called with a `Host` and uses `setLabel`, `registerTool`, `registerCommand`, `emitSavings`, and `on` through that interface.
- `plugins/omp-token-opt/src/host/omp.ts` exports `PiLike`, `createOmpHost(pi, capabilities?)`, and `ompCoreDeps()`. `createOmpHost` returns a `Host` backed by omp's `setLabel`, `zod`, `registerTool`, `registerCommand`, `on`, and optional `events.emit`.
- `plugins/omp-token-opt/src/host/muse.ts` exports `MUSE_CAPABILITIES`, `MuseHookPayload`, `MuseHookOutput`, and `runMuseHook(payload, deps?)`, which mounts the core on an internal `CaptureHost` for a single hook event.
- `plugins/omp-token-opt/src/host/muse-cli.ts` exports nothing; it reads JSON from `Bun.stdin`, calls `runMuseHook`, and writes JSON to stdout or exits with code 1.
- `plugins/omp-token-opt/src/host/contract.ts` exports `CommandOptions`, `Notification`, `HostHarness`, `MakeHarness`, and `runHostContract(name, make)`, which mounts the core via `createTokenOpt(harness.host, ...)` and asserts behaviour through `emit`, `callTool`, `runCommand`, `toolNames`, `commandNames`, `isRegistered`, `label`, and `savings`.
- `plugins/omp-token-opt/src/host/fake-host.ts` exports `FakeHost`, which implements both `Host` and `HostHarness`, recording handlers, tools, commands, label, and savings snapshots; its `emit` strips a `dangerous` field from replies before returning them.

## Contracts (invariants and failure behaviour the code enforces)

- `runHostContract` in `plugins/omp-token-opt/src/host/contract.ts` expects label `Token opt`, tools `graph_query`, `read_span`, `graph_path`, `graph_explain`, commands `token-status` and `token-opt`, and handlers for `sessionStart`, `sessionCompact`, `turnStart`, `toolCall`, `toolResult`, `messageEnd`, and `providerRequest`. `agentStart` and `shutdown` are absent with all flags off; `agentStart` appears with the graph-pointer flag and `rewriteSystemPrompt`, and `shutdown` appears with the async-ledger flag.
- With `inProcess: false` and `spawnLocalPrograms: false`, only `read_span` is registered and `toolCall` is unregistered; with `spawnLocalPrograms: true` alone, `toolCall` is registered but graph tools are still absent. `rewriteToolInput: false` also leaves `toolCall` unregistered, and `providerRequestHook: false` leaves `providerRequest` unregistered.
- A valid `sessionId` from `sessionStart` is used in the savings snapshot; a missing id or `../escape` yields `default`. In `plugins/omp-token-opt/src/host/omp.ts`, `sessionIdFrom` tries `event.sessionId`, `event.session_id`, `event.session.id`, then `ctx.sessionManager.getSessionId()`, returning the first string accepted by `isValidSessionId`, and returns `undefined` on any thrown error.
- Empty tool results are replaced, long results are shortened with `omitted` in the text and a positive `savedTokens`, and a repeated long result returns a pointer until `sessionCompact`. Error results and results with no texts return `undefined`. With `rewriteToolResult: false`, all of those return `undefined` and the snapshot `points` stay empty.
- `toolCall` handling: rtk output at the 65536-byte cap is used as the rewrite and one byte over is not; exit 0 rewrites with `requiresApproval` matching `askOnToolInputRewrite`; exit 3, exit 1, exit 2, missing rtk, suppressed rewrites, and breakout rewrites return the original with `requiresApproval: true` on a host that can ask and `undefined` on one that cannot, except dangerous cases (delegation tools with a command or payload field, multiple command fields, non-string `argv`, already-`rtk`-prefixed commands) which return `requiresApproval: true` even on a cannot-ask host. The contract exercises many tool-name and field-name spellings for those cases.
- `providerRequest` records `lastPayloadChars` as the JSON length and sets `prefixChanged` when the system text changes; without the hook neither is recorded. The graph pointer is appended once, only when `graphify-out/graph.json` exists under the cwd. `read_span` returns an error result for `start > end` and for a path outside the skim archive, including when numbers arrive as strings.
- `token-status` notifies one message reporting no session or the active session; `token-opt compact` notifies `compacted`, `compact failed: model offline`, or `compact unavailable` depending on the harness `compact` option. A failed `rtk gain` read at session start is retried on the next `token-status` call.
- In `plugins/omp-token-opt/src/host/muse.ts`, `runMuseHook` wraps everything in try/catch: a `PreToolUse` reply becomes `permissionDecision: "ask"` with `updatedInput`; no reply, malformed `tool_input`, or a thrown error becomes an ask on the original when `isLikelyShellCall(...) || !isKnownNonShellTool(...)`, otherwise `null`; malformed input asks without `updatedInput`. `UserPromptSubmit` returns only the appended system-prompt parts as `additionalContext`. Other events and non-object payloads return `null`.
- In `plugins/omp-token-opt/src/host/muse-cli.ts`, a `null` result from `runMuseHook` falls back to `askOnOriginal`; if that is also `null` and the payload is not a known non-shell `PreToolUse` or a `UserPromptSubmit`, the process exits 1. Parse and runtime errors take the same a[redacted] path.
- In `plugins/omp-token-opt/src/host/omp.ts`, a `toolCall` reply with `requiresApproval` and `dangerous` on a cannot-ask host returns `{ block: true, reason: ... }`; a non-dangerous `requiresApproval` reply on such a host returns `undefined`; otherwise the reply is forwarded. `tool_result` translation returns `undefined` on any thrown error and carries non-text content blocks over into the replacement.

## Connections (what it depends on)

- `../core.ts` for `createTokenOpt`, `CoreDeps`, `isKnownNonShellTool`, and `isLikelyShellCall`; `../flags.ts` for `ALL_FLAGS_OFF`; `../ledger.ts` for `TokenSavingsSnapshot` and `isValidSessionId`; `../pointer.ts` for `GRAPH_POINTER`; `../index-test-helpers.ts` for `drainCleanups`, `tempDir`, and `useHome` in the contract.
- `bun:test` and `node:fs`/`node:path` in `plugins/omp-token-opt/src/host/contract.ts`; `node:fs`, `node:os`, and `node:path` in `plugins/omp-token-opt/src/host/omp.ts`, where `rtkExtensionPresent` checks `.omp/agent/extensions/rtk.ts` under HOME and `.omp/extensions/rtk.ts` under the cwd and returns `true` if the check throws.
- Muse hook JSON on stdin/stdout in `plugins/omp-token-opt/src/host/muse-cli.ts`; the core's file ledger and shared cache are the state the one-shot Muse process relies on across invocations, per the code mounting a fresh core per event without driving `sessionStart`.

## Review notes (what to check when it changes)

- Check every capability gate together: registration in the contract tests is driven by `HostCapabilities` combined with flags, so a change to `FULL_CAPABILITIES`, `MUSE_CAPABILITIES`, or the defaults in `createOmpHost` (which forces `askOnToolInputRewrite: false` unless overridden) changes which handlers exist.
- Check the cannot-ask paths in both bindings: `plugins/omp-token-opt/src/host/omp.ts` blocks only `dangerous` approval replies and drops the rest, while `plugins/omp-token-opt/src/host/muse.ts` and `muse-cli.ts` convert them to an ask or exit 1; `FakeHost.emit` hides `dangerous`, so contract assertions cannot see that field.
- Check boundary values in the rtk tests (exactly 65536 bytes of output, exit codes 0, 1, 2, 3) and the long alias lists for shell-like tools, command fields, and delegation spellings before narrowing any detection list.
- Check that `CaptureHost.registerTool` and `registerCommand` staying no-ops in `plugins/omp-token-opt/src/host/muse.ts` still matches what the core registers, and that `runMuseHook` still skips `sessionStart`.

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
