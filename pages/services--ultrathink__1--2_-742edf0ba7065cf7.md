<!-- openwiki:v1 {"module":"services/ultrathink (1/2)","sourcesHash":"40e9eed33e4ed88acd426a1698fbb4e8191256572c00985283c25121858bdcdc","sourceSha":"576221551a42296649ed18c35072f6e06c8b0818","sources":["services/ultrathink/auth/auth.ts","services/ultrathink/auth/penalty.ts","services/ultrathink/config/config.ts","services/ultrathink/cost/ledger.ts","services/ultrathink/dr-fixtures.ts","services/ultrathink/lifecycle.ts","services/ultrathink/plane/main.ts","services/ultrathink/plane/tools.ts","services/ultrathink/server.ts","services/ultrathink/stdio/main.ts","services/ultrathink/stdio/server.ts","services/ultrathink/store/checkpoint.ts","services/ultrathink/store/retention.ts","services/ultrathink/store/snapshots-cli.ts","services/ultrathink/store/snapshots.ts","services/ultrathink/store/store.ts","services/ultrathink/test.helpers.ts","services/ultrathink/worker/atomic.ts","services/ultrathink/worker/durable.ts"]} -->
# services/ultrathink (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the hosted and local `services/ultrathink` runtime primitives for owner authentication, configuration, token-cost accounting, persistence, lifecycle handling, durable file writes, and the Plane and stdio MCP entry points.

## Interface

`services/ultrathink/auth/auth.ts` exports `keyIdOf`, `sessionCookieName`, `createAuth`, `clientIpFrom`, and the `Auth` interface with `login`, `sessionFor`, `logoutCookie`, `newApprovalNonce`, `signApproval`, `verifyApproval`, and `allowApprovalAttempt`; `services/ultrathink/server.ts` calls `createAuth` and `loadConfig`. `services/ultrathink/auth/penalty.ts` exports `createPenaltyLadder`. `services/ultrathink/config/config.ts` exports `ConfigError`, `UltrathinkConfig`, `TlsFiles`, `resolveStateDir`, `loadConfig`, and `DEFAULT_PLAN_CONCURRENCY`. `services/ultrathink/cost/ledger.ts` exports `CEILING_RUN`, `CEILING_DAY`, `CeilingError`, `LedgerWriteError`, `LedgerStateError`, and `createLedger`. `services/ultrathink/store/store.ts` exports `openStore`, `Store`, `Run`, `PhaseRecord`, and `DuplicatePhaseError`; `services/ultrathink/store/retention.ts` exports `pruneRuns`, `services/ultrathink/store/snapshots.ts` exports snapshot naming and retention functions, `services/ultrathink/store/snapshots-cli.ts` exports `runCli`, and `services/ultrathink/store/checkpoint.ts` exports `createWalCheckpointer`. `services/ultrathink/lifecycle.ts` exports `createShutdown` and `installProcessHandlers`. `services/ultrathink/plane/tools.ts` exports `PLANE_TOOL_DEFINITIONS`, `createPlaneToolHost`, and `oneLine`; `services/ultrathink/plane/main.ts` and `services/ultrathink/stdio/main.ts` export `main`, and `services/ultrathink/stdio/server.ts` exports `serveStdio`. `services/ultrathink/worker/atomic.ts` exports `writeAtomic`, `services/ultrathink/worker/durable.ts` exports `fsyncDirectory`, `services/ultrathink/dr-fixtures.ts` exports test fixture helpers, and `services/ultrathink/test.helpers.ts` exports `makeTempDir`.

## Contracts

In `services/ultrathink/auth/auth.ts`, malformed caller-supplied `clientIp` or approval-proof data throws, while client-supplied passwords, cookies, and signatures produce `{ ok: false }`, `null`, or `false`; login and approval attempts use capped fixed-window limiters, and a full limiter table refuses new keys. Session values must match the `<​kid>.<​expiresAt>.<​mac>` shape, name a key in the ring built from the current and previous secrets, be unexpired, and pass `timingSafeEqual`; `buildKeyRing` throws for short previous secrets or key-id collisions between distinct secrets. `services/ultrathink/auth/penalty.ts` validates its options with `RangeError`, ignores failures while a key is blocked, doubles blocks up to `maxSec`, and returns `tracked: false` when its table remains full after pruning. `services/ultrathink/config/config.ts` collects reader failures and throws one `ConfigError` listing all problems. `services/ultrathink/cost/ledger.ts` reserves tokens inside an immediate transaction, throws `CeilingError` when a run or day ceiling would be exceeded, treats repeated `grantKey` values as no-ops, and throws `LedgerStateError` when settling or abandoning a non-reserved row. `services/ultrathink/store/store.ts` runs `quickCheck` before migrations and throws `DuplicatePhaseError` for duplicate phase attempts. `services/ultrathink/store/retention.ts` deletes doomed runs and foreign-key child rows in one immediate transaction, preserving runs with current-or-future ledger days. `services/ultrathink/stdio/server.ts` answers malformed JSON, oversized lines, and handler failures with JSON-RPC error lines rather than thrown handler messages. `services/ultrathink/lifecycle.ts` runs shutdown once and reuses the first promise for later calls.

## Connections

The code depends on Node `node:crypto`, `node:fs`, `node:path`, `node:net`, and `node:os`, on Bun APIs including `Bun.password`, `Bun.serve`, `Bun.spawnSync`, and `bun:sqlite`, and on sibling modules including `services/ultrathink/security/events.ts`, `services/ultrathink/security/validation.ts`, `services/ultrathink/obs/audit.ts`, `services/ultrathink/obs/log.ts`, `services/ultrathink/mcp/mcp.ts`, `services/ultrathink/routes/router.ts`, `services/ultrathink/engine/plan.ts`, and files under `src/` for host paths, route defaults, Plane services, configuration, and shared helpers. `services/ultrathink/server.ts` wires configuration, store, auth, application, listeners, and shutdown together.

## Review notes

Check changes to secret rotation, key-id derivation, forwarded-IP trust, limiter caps, and IPv6 `/64` keying in `services/ultrathink/auth/auth.ts`; penalty decay and full-table behaviour in `services/ultrathink/auth/penalty.ts`; aggregated error reporting and cross-field rules in `services/ultrathink/config/config.ts`; ceiling arithmetic and reserved-state transitions in `services/ultrathink/cost/ledger.ts`; foreign-key discovery and ledger-day preservation in `services/ultrathink/store/retention.ts`; shutdown ordering and timeout handling in `services/ultrathink/lifecycle.ts`; repository bounding in `services/ultrathink/plane/tools.ts`; framing, abort, and partial-line handling in `services/ultrathink/stdio/server.ts`; and temp-file, rename, and directory-fsync behaviour in `services/ultrathink/worker/atomic.ts` and `services/ultrathink/worker/durable.ts`.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/cli.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/engine/budget-report.ts`
- `services/ultrathink/engine/ceiling-request.ts`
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
