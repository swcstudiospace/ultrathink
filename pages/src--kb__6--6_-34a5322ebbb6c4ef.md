<!-- openwiki:v1 {"module":"src/kb (6/6)","sourcesHash":"4fc8b9d94b039a737ba14fe26daac9d4b7bd3f90d476b1377fbb24c7a9e12431","sourceSha":"715bb63bfca0724d8d6e6527dae9711fb8b9fb9d","sources":["src/kb/ping-receiver.ts","src/kb/status-view.ts"]} -->
# src/kb (6/6)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase receives KB merge pings over loopback HTTP and renders a read-only status view of a repository's generation chain.

## Interface

`src/kb/ping-receiver.ts` exports `PingReceiverOptions`, `PingReceiverHandle`, `startPingReceiver(opts)`, and `pingReceiverConfigFromEnv(env)`. `startPingReceiver` creates the queue directory's parent, starts `Bun.serve` with `createPingFetchHandler(opts)`, and returns `{port, stop}`. `createPingFetchHandler` routes `GET /kb/ping/health` and `POST /kb/ping`, delegating POST bodies to the unexported `handlePingBody`. No external callers of these exports are shown in the given source.

`src/kb/status-view.ts` exports `StatusViewOptions`, `StatusView`, `buildStatusView(dir, opts)`, `currentBundlePathForVerify(dir)`, and `currentBundlePath(dir)`. `buildStatusView` returns `{view, markdown}` or `null`. No external callers are shown in the given source.

## Contracts

In `src/kb/ping-receiver.ts`, `handlePingBody` checks, in order: byte length over `KB_PING_MAX_BODY_BYTES` returns `413 {"error":"body-too-large"}`; unparseable JSON or a non-null `kbPingEnvelopeError(envelope)` returns `400` `malformed`; a false result from `kbPingSignatureMatches` for the current secret and, when truthy, the previous secret returns `401` `bad-signature`; body or timestamp-header skew that is non-finite or over `KB_PING_MAX_SKEW_SECONDS` returns `408` `ts-skew`, with a missing header producing `Number.POSITIVE_INFINITY` skew; `nonceLedger.rejects(repo, nonce)` returns `409` `nonce-replay`. Each rejection calls `log({event:"ping-reject", repo, code})`. An `enqueuePing` result of `duplicate` returns `200 {"status":"duplicate"}` without calling `nonceLedger.accept` or the kick; otherwise the code accepts the nonce, calls `kick` or `defaultKick`, and returns `200 {"status":"queued"}`. Non-POST or non-`/kb/ping` requests return `404 {"error":"not-found"}`, except the health route, which returns `200` with `{ok:true, ...pingHealth(dir)}`.

In `src/kb/status-view.ts`, `buildStatusView` returns `null` only when `readGenerationPointer(dir)` returns `null`; it does not catch errors from that call. It accepts `repoHead` only when it matches `/^[0-9a-f]{40}$/`, and computes `lagCommits` only when both a valid `repoHead` and `repoRoot` are present. `countLag` returns `null` for non-SHA inputs, git errors, or non-integer/negative output. `currentBundlePath` returns `null` when pointer reading throws, no current entry exists, `isLiveGenerationEntry(entry)` is false, or `verifyBundle(dir, entry.generation).ok` is false. `currentBundlePathForVerify` omits the live-entry and `verifyBundle` checks.

## Connections

`src/kb/ping-receiver.ts` depends on `node:fs`, `node:path`, `notifyDaemon` from `./daemon.ts`, constants and helpers from `./ping-envelope.ts`, and `enqueuePing`, `NonceLedger`, `pingHealth`, and `pingQueuePaths` from `./ping-queue.ts`.

`src/kb/status-view.ts` depends on `execFileSync` from `node:child_process`, `resolve` from `node:path`, functions and types from `./drift.ts`, and manifest, pointer, and bundle-path helpers from `./generations.ts`.

## Review notes

Check that any change to `src/kb/ping-receiver.ts` preserves the check order, the one-to-one status/code mapping, logging on every rejection, and the duplicate path's omission of nonce acceptance and kick. Note that the handler extracts the nonce header but `handlePingBody` uses `envelope.nonce` for the ledger, and that `now()` is called separately for body skew, header skew, and the enqueue timestamp.

Check that changes to `src/kb/status-view.ts` preserve SHA validation before any git range argument is built, the `"<​unsafe>"` fallback when `generationBundlePath` returns `null`, `mdInline` newline/control-character removal and escaping before Markdown interpolation, and the differing error behaviour between `buildStatusView` and the two `currentBundlePath*` functions.

<!-- openwiki:generated -->

## Used by

- `scripts/kb-ping.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/host/omp-lanes.ts`
- `src/recall/adapters.ts`
- `src/recall/engine.ts`
- `src/recall/explicit.ts`
- `src/recall/panel-model.ts`
- `src/recall/panel-render.ts`
- `src/recall/turn-panels.ts`
- `src/review/kb-context.ts`
- `src/uplift/commands.ts`

## Files

- `src/kb/ping-receiver.ts`
- `src/kb/status-view.ts`
