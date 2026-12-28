<!-- openwiki:v1 {"module":"plugins/omp-token-opt/src/host","sourcesHash":"ee7b7dbc06fa3d4eb980a872438dc0b2a338b8fb08aeecf5c9719fd1fdc76f77","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["plugins/omp-token-opt/src/host/contract.ts","plugins/omp-token-opt/src/host/fake-host.ts","plugins/omp-token-opt/src/host/muse-cli.ts","plugins/omp-token-opt/src/host/muse.ts","plugins/omp-token-opt/src/host/omp.ts","plugins/omp-token-opt/src/host/types.ts"]} -->
# plugins/omp-token-opt/src/host

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the normalised interface between the token-opt core and each agent host, plus the Omp and Muse bindings, a test double, and the contract suite every binding must pass.

## Interface

- `plugins/omp-token-opt/src/host/types.ts` exports `Host`, `HostCapabilities`, `FULL_CAPABILITIES` (frozen, all true), `HostEventMap` with nine events (`sessionStart`, `sessionCompact`, `turnStart`, `toolCall`, `toolResult`, `messageEnd`, `providerRequest`, `agentStart`, `shutdown`), and the `HostTool`, `HostCommand`, `ToolInputRewrite`, `ToolResultRewrite`, and `SystemPromptRewrite` shapes the core exchanges with a host.
- `plugins/omp-token-opt/src/host/omp.ts` exports `createOmpHost(pi, capabilities?)`, `ompCoreDeps(launch?, argv?)`, `readLaunchEnv(environPath?)`, and the `PiLike` surface it adapts.
- `plugins/omp-token-opt/src/host/muse.ts` exports `runMuseHook(payload, deps?)`, `MUSE_CAPABILITIES`, `MuseHookPayload`, and `MuseHookOutput`; `plugins/omp-token-opt/src/host/muse-cli.ts` exports nothing and runs `runMuseHook` once over JSON read from `Bun.stdin`.
- `plugins/omp-token-opt/src/host/fake-host.ts` exports `FakeHost`, which implements both `Host` and the `HostHarness` from `plugins/omp-token-opt/src/host/contract.ts`; `contract.ts` exports `runHostContract(name, make)`, `MakeHarness`, `CommandOptions`, and `Notification`.

## Contracts

- `contract.ts` mounts the core via `createTokenOpt(harness.host, …)` and asserts registration is capability-gated: with full capabilities the label is `Token opt`, tools are `graph_query`, `read_span`, `graph_path`, `graph_explain`, commands are `token-status` and `token-opt`, and `agentStart`/`shutdown` are registered only when their flags require them; with `inProcess: false` only `read_span` remains, and `toolCall` requires `spawnLocalPrograms`.
- The same suite pins core behaviour bindings must preserve: invalid session ids fall back to `default`, empty and repeated tool results become pointers, result rewriting stops when `rewriteToolResult` is false, `rtk` rewrites are capped at 65536 bytes, exit 0 rewrites while exits 1–3 and failures ask on the original or pass through depending on `askOnToolInputRewrite`, and dangerous originals return `requiresApproval` even on cannot-ask hosts.
- `muse.ts` sets `rewriteToolResult: false`, `providerRequestHook: false`, and `inProcess: false` in `MUSE_CAPABILITIES`, forces `permissionDecision: "ask"` on every `PreToolUse` rewrite, and catches all errors: likely-shell or unknown `PreToolUse` failures return an ask on the original input, everything else returns `null`.
- `muse-cli.ts` exits 1 when `runMuseHook` returns `null` for anything other than a `UserPromptSubmit` or a known non-shell `PreToolUse`, and also on unparseable input unless an ask can be built.
- `omp.ts` defaults `askOnToolInputRewrite` to false (caller overrides win), converts a `dangerous` approval reply into `{ block: true }` on cannot-ask hosts, drops other approval replies there, preserves non-text blocks when replacing a tool result, and returns `undefined` if result translation throws.

## Connections

- All bindings depend on `createTokenOpt` from `../core.ts`; `muse.ts` and `muse-cli.ts` also use `isLikelyShellCall` and `isKnownNonShellTool` from there. `types.ts` and `omp.ts` import `TokenSavingsSnapshot` and `isValidSessionId` from `../ledger.ts`.
- `contract.ts` additionally imports `ALL_FLAGS_OFF`, `GRAPH_POINTER`, and test helpers (`tempDir`, `useHome`, `drainCleanups`), and writes real shell-script `rtk` stand-ins under temp directories.
- `omp.ts` reads the launch environment from `/proc/self/environ` (falling back to `ps eww`) and checks for `rtk.ts` under launch-derived profile and agent directories; `rtkExtensionPresent` instead checks `$HOME/.omp/agent/extensions/rtk.ts` and `<​cwd>/.omp/extensions/rtk.ts` and returns true if the check throws.

## Review notes

- Check any capability change against the registration and tool-list assertions in `contract.ts`, since the core skips features silently when a capability is false.
- In `omp.ts`, verify the cannot-ask path still blocks only `dangerous` replies and forwards ask-capable replies verbatim; in `fake-host.ts`, note `emit` strips the `dangerous` field before returning a reply, so contract assertions never see it.
- In `muse.ts`, check tool-name lower-casing, the no-`updatedInput` ask for non-object `tool_input`, and that `UserPromptSubmit` returns only the context appended after the original prompt.
- In `omp.ts`, confirm `sessionIdFrom` still tries event fields before `ctx.sessionManager.getSessionId()` and accepts only the first candidate passing `isValidSessionId`, and that `schemaFor` still falls back to `z.string()` when `z.number` is absent.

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
