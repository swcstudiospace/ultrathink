<!-- openwiki:v1 {"module":"services/ultrathink (1/2)","sourcesHash":"c6870b3e8cee80fb1e4cc10b72b1f5ac5b98a350cef236a4a413180bd3a2cd66","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["services/ultrathink/auth/auth.ts","services/ultrathink/auth/penalty.ts","services/ultrathink/config/config.ts","services/ultrathink/cost/ledger.ts","services/ultrathink/dr-fixtures.ts","services/ultrathink/lifecycle.ts","services/ultrathink/plane/main.ts","services/ultrathink/plane/tools.ts","services/ultrathink/server.ts","services/ultrathink/stdio/main.ts","services/ultrathink/stdio/server.ts","services/ultrathink/store/checkpoint.ts","services/ultrathink/store/retention.ts","services/ultrathink/store/snapshots-cli.ts","services/ultrathink/store/snapshots.ts","services/ultrathink/store/store.ts","services/ultrathink/test.helpers.ts","services/ultrathink/worker/atomic.ts","services/ultrathink/worker/durable.ts"]} -->
# services/ultrathink (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the hosted and local `ultrathink` service layer covering owner authentication, configuration, persistence, token accounting, lifecycle, and MCP transports.

## Interface

`services/ultrathink/server.ts` is a side-effecting entry point with a `--check-config` mode; `services/ultrathink/plane/main.ts` and `services/ultrathink/stdio/main.ts` export `main`. `services/ultrathink/auth/auth.ts` exports `createAuth`, `keyIdOf`, `sessionCookieName`, `clientIpFrom`, `Auth`, `AuthOptions`, `ApprovalProof`, and `MAX_PASSWORD_CHARS`; `services/ultrathink/server.ts` calls `createAuth`. `services/ultrathink/auth/penalty.ts` exports `createPenaltyLadder`, `PenaltyOptions`, and `PenaltyLadder`, with no caller among the sources shown. `services/ultrathink/config/config.ts` exports `loadConfig`, `resolveStateDir`, `ConfigError`, `UltrathinkConfig`, `TlsFiles`, and `DEFAULT_PLAN_CONCURRENCY`; callers shown include `services/ultrathink/server.ts` and `services/ultrathink/stdio/main.ts`. `services/ultrathink/store/store.ts` exports `openStore`, `Store`, `Run`, `RunStatus`, `PhaseRecord`, and `DuplicatePhaseError`; `services/ultrathink/cost/ledger.ts` exports `createLedger`, `Ledger`, `CeilingError`, `LedgerWriteError`, `LedgerStateError`, `CEILING_RUN`, and `CEILING_DAY`, taking a `Store`. Other exports: `createShutdown` and `installProcessHandlers` in `services/ultrathink/lifecycle.ts`, `serveStdio` in `services/ultrathink/stdio/server.ts`, `PLANE_TOOL_DEFINITIONS`, `createPlaneToolHost`, and `oneLine` in `services/ultrathink/plane/tools.ts`, `pruneRuns` in `services/ultrathink/store/retention.ts`, `createWalCheckpointer` in `services/ultrathink/store/checkpoint.ts`, snapshot functions in `services/ultrathink/store/snapshots.ts` and `runCli` in `services/ultrathink/store/snapshots-cli.ts`, `writeAtomic` in `services/ultrathink/worker/atomic.ts`, `fsyncDirectory` in `services/ultrathink/worker/durable.ts`, and test helpers in `services/ultrathink/dr-fixtures.ts` and `services/ultrathink/test.helpers.ts`.

## Contracts

`loadConfig` in `services/ultrathink/config/config.ts` collects reader failures and throws one `ConfigError` listing all problems; individual readers reject malformed integers, origins, hashes, URLs, TLS sets, chaos settings, and paired Kafka settings. `createAuth` in `services/ultrathink/auth/auth.ts` throws for short previous secrets or key-id collisions, throws `TypeError` for invalid `clientIp`, throws on invalid approval proofs in `signApproval`, and returns `{ok:false}`, `null`, or `false` for failed login, session, and approval checks; sessions require `<​kid>.<​expiresAt>.<​mac>` and an unexpired timestamp. Its fixed-window limiters return `null` when full, while `createPenaltyLadder` in `services/ultrathink/auth/penalty.ts` validates options with `RangeError` and returns `tracked:false` when full. `createLedger` in `services/ultrathink/cost/ledger.ts` throws `CeilingError` before inserting over a positive ceiling, wraps storage failures in `LedgerWriteError`, and throws `LedgerStateError` unless exactly one reserved row transitions. `openStore` in `services/ultrathink/store/store.ts` runs `quick_check` before migrations and fails on a non-`ok` result; `recordPhase` maps unique violations to `DuplicatePhaseError`. `pruneRuns` in `services/ultrathink/store/retention.ts` deletes child rows and runs in one immediate transaction. `serveStdio` in `services/ultrathink/stdio/server.ts` answers parse, oversized-line, and handler failures with JSON-RPC errors `-32700`, `-32600`, and `-32603`. `createShutdown` in `services/ultrathink/lifecycle.ts` memoizes its first invocation and forces `exit` after `timeoutMs`.

## Connections

Code shown depends on Node `node:crypto`, `node:fs`, `node:net`, `node:path`, `node:os`, and Bun APIs including `Bun.password`, `Bun.serve`, `Bun.spawnSync`, and `bun:sqlite`. Internal imports include `../security/events.ts` and `../security/validation.ts` from `services/ultrathink/auth/auth.ts`, `../obs/anomaly.ts` from `services/ultrathink/config/config.ts`, `../mcp/mcp.ts` and `../mcp/definitions.ts` from the plane and stdio code, `../store/store.ts` from `services/ultrathink/cost/ledger.ts`, and `../../../src/plane/service.ts`, `../../../src/config.ts`, and similar `src/` modules from `services/ultrathink/plane/tools.ts`, `services/ultrathink/plane/main.ts`, and `services/ultrathink/config/config.ts`.

## Review notes

Check key-ring changes against both session and approval verification in `services/ultrathink/auth/auth.ts`, including expiry, unknown `kid`, length checks before `timingSafeEqual`, and IPv6 `/64` keying in `clientIpFrom`. Check limiter-full behaviour separately in `services/ultrathink/auth/auth.ts` and `services/ultrathink/auth/penalty.ts`, since their return shapes differ. In `services/ultrathink/config/config.ts`, verify new variables are collected rather than thrown early and preserve paired or conditional rules. In `services/ultrathink/cost/ledger.ts` and `services/ultrathink/store/retention.ts`, verify ceiling sums use settled actuals versus reserved amounts consistently and that the ledger-day guard still protects pruning. In the stdio entry points, verify stdout remains protocol-only and oversized or trailing partial lines still terminate correctly.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/cli.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/oauth/oauth.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/routes/test-harness.ts`
- `src/ship/panel/shadow.ts`

## Files

- `services/ultrathink/auth/auth.ts`
- `services/ultrathink/auth/penalty.ts`
- `services/ultrathink/config/config.ts`
- `services/ultrathink/cost/ledger.ts`
- `services/ultrathink/dr-fixtures.ts`
- `services/ultrathink/lifecycle.ts`
- `services/ultrathink/plane/main.ts`
- `services/ultrathink/plane/tools.ts`
- `services/ultrathink/server.ts`
- `services/ultrathink/stdio/main.ts`
- `services/ultrathink/stdio/server.ts`
- `services/ultrathink/store/checkpoint.ts`
- `services/ultrathink/store/retention.ts`
- `services/ultrathink/store/snapshots-cli.ts`
- `services/ultrathink/store/snapshots.ts`
- `services/ultrathink/store/store.ts`
- `services/ultrathink/test.helpers.ts`
- `services/ultrathink/worker/atomic.ts`
- `services/ultrathink/worker/durable.ts`
