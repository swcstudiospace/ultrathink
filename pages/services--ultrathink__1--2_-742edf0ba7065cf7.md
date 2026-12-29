<!-- openwiki:v1 {"module":"services/ultrathink (1/2)","sourcesHash":"c58ec7fa45ee8562b9f4af05e8a5bf707a61a3390c289c52613b5f59e85095c9","sourceSha":"ffc033a0b263dde8463c3c3e4c04c56f5cd8e699","sources":["services/ultrathink/auth/auth.ts","services/ultrathink/auth/penalty.ts","services/ultrathink/config/config.ts","services/ultrathink/cost/ledger.ts","services/ultrathink/dr-fixtures.ts","services/ultrathink/lifecycle.ts","services/ultrathink/plane/main.ts","services/ultrathink/plane/tools.ts","services/ultrathink/server.ts","services/ultrathink/stdio/main.ts","services/ultrathink/stdio/server.ts","services/ultrathink/store/checkpoint.ts","services/ultrathink/store/retention.ts","services/ultrathink/store/snapshots-cli.ts","services/ultrathink/store/snapshots.ts","services/ultrathink/store/store.ts","services/ultrathink/test.helpers.ts","services/ultrathink/worker/atomic.ts","services/ultrathink/worker/durable.ts"]} -->
# services/ultrathink (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the hosted `ultrathink` service's infrastructure: owner authentication, configuration loading, SQLite persistence, token-cost accounting, process lifecycle, stdio/Plane MCP entry points, and durable file writes.

## Interface

- `services/ultrathink/auth/auth.ts` exports `createAuth` returning `Auth` (`login`, `sessionFor`, `logoutCookie`, `newApprovalNonce`, `signApproval`, `verifyApproval`, `allowApprovalAttempt`), plus `keyIdOf`, `sessionCookieName`, `clientIpFrom`, and `MAX_PASSWORD_CHARS`. `services/ultrathink/server.ts` constructs it from `UltrathinkConfig`.
- `services/ultrathink/auth/penalty.ts` exports `createPenaltyLadder` returning `fail` and `blockedSec` per key.
- `services/ultrathink/config/config.ts` exports `loadConfig`, `resolveStateDir`, `ConfigError`, `DEFAULT_PLAN_CONCURRENCY`, and the `UltrathinkConfig`/`TlsFiles` types. `services/ultrathink/server.ts` and `services/ultrathink/stdio/main.ts` call them.
- `services/ultrathink/cost/ledger.ts` exports `createLedger`, `CEILING_RUN`, `CEILING_DAY`, and `CeilingError`/`LedgerWriteError`/`LedgerStateError`.
- `services/ultrathink/store/store.ts` exports `openStore` and the `Store` interface; `services/ultrathink/store/retention.ts` exports `pruneRuns`; `services/ultrathink/store/snapshots.ts` exports `formatStamp`, `parseStamp`, `nextStamp`, `pickAtOrBefore`, `retentionPlan`; `services/ultrathink/store/snapshots-cli.ts` exports `runCli`; `services/ultrathink/store/checkpoint.ts` exports `createWalCheckpointer`.
- `services/ultrathink/lifecycle.ts` exports `createShutdown` and `installProcessHandlers`, wired in `services/ultrathink/server.ts`.
- `services/ultrathink/stdio/server.ts` exports `serveStdio`, called by `services/ultrathink/stdio/main.ts` (`main`, `createStdioHost`, `resolveConnectorStateDir`, `logLevelFrom`) and `services/ultrathink/plane/main.ts` (`main`).
- `services/ultrathink/plane/tools.ts` exports `PLANE_TOOL_DEFINITIONS`, `createPlaneToolHost`, and `oneLine`, consumed by `services/ultrathink/plane/main.ts`.
- `services/ultrathink/worker/atomic.ts` exports `writeAtomic`; `services/ultrathink/worker/durable.ts` exports `fsyncDirectory`.
- `services/ultrathink/dr-fixtures.ts` exports `makeStateDir`, `runDr`, `hasTool`, `ringNames`, `removeFixtureHome`; `services/ultrathink/test.helpers.ts` exports `makeTempDir`. Both are test-only.

## Contracts

- In `services/ultrathink/auth/auth.ts`, caller-supplied invariants throw (`TypeError` for a malformed `clientIp` in `login`/`allowApprovalAttempt`, `Error` from `signApproval` for a malformed proof, `Error` from `buildKeyRing` for a short previous secret or key-id collision), while client-supplied values are refused: `login` returns `{ok:false,reason:"invalid"|"rate_limited"}`, `sessionFor` returns `null`, `verifyApproval` returns `false`. Sessions are `<​kid>.<​expiresAt>.<​mac>`, verified against the ring key named by `kid` with `timingSafeEqual` after a length check, and expire after 12h. Login is limited to 5 attempts per IP and 10 owner failures per 15 minutes; approval attempts to 2 per minute. Both login reservations are released only on success. When a limiter table is full, `hit` returns `null` and the caller reports `rate_limited`.
- In `services/ultrathink/auth/penalty.ts`, invalid options throw `RangeError`. `fail` during an active block changes nothing and returns the remaining seconds; exceeding `failuresPerWindow` in a fixed window escalates the block as `min(maxSec, baseSec * 2^(level-1))`, resetting the level after `decayMs` of quiet past the block end. A new key at `maxKeys` capacity returns `tracked:false` with no block.
- In `services/ultrathink/config/config.ts`, `loadConfig` collects every `ConfigError` via `collect` and throws one aggregated `ConfigError` (`ultrathink: N configuration problems` plus one line per problem) if any occurred; non-`ConfigError` exceptions propagate. Fallback values from failed readers never escape because of that throw.
- In `services/ultrathink/cost/ledger.ts`, `reserve` runs in an immediate transaction, refuses with `CeilingError` when run or UTC-day spend plus the estimate would exceed an enabled (>0) ceiling, and wraps other failures in `LedgerWriteError`. `settle`/`abandon` only transition rows still `reserved`, otherwise `LedgerStateError`. Settled rows count actual tokens; reserved and abandoned rows count the reservation. `extend` is idempotent per `(runId, grantKey)`.
- In `services/ultrathink/store/store.ts`, `openStore` runs `PRAGMA quick_check` before migrations and rethrows `QuickCheckError` unwrapped; `quickCheck` and `checkpoint` return `{ok:false}` instead of throwing. `recordPhase` maps unique violations to `DuplicatePhaseError`. `pruneRuns` in `services/ultrathink/store/retention.ts` deletes in one immediate transaction and keeps runs with a `token_ledger` row dated today or later.
- In `services/ultrathink/store/snapshots.ts`, `parseStamp` rejects non-calendar stamps by round-tripping date fields; `retentionPlan` always keeps the newest non-future name and all future names, and puts unparseable names in neither list.
- In `services/ultrathink/stdio/server.ts`, lines are handled sequentially; oversized lines get `-32600` and are discarded to the next newline, unparseable lines `-32700`, handler exceptions `-32603` with only the error class logged. A trailing unterminated line at end of input is still handled.
- In `services/ultrathink/lifecycle.ts`, only the first `createShutdown` call runs; it calls `beginDrain`, waits `drainMs`, starts `server.stop()`, awaits `app.shutdown()`, then the server stop, then `store.close()`, forces `exit` after `timeoutMs`, and converts any step failure to exit code 1 when the requested code was 0.
- In `services/ultrathink/worker/atomic.ts`, `writeAtomic` writes a `wx` temp file at mode `0600`, fsyncs, renames, then fsyncs the directory; on error it removes the temp file and rethrows. `fsyncDirectory` in `services/ultrathink/worker/durable.ts` tolerates only `EINVAL`, `ENOTSUP`, `EOPNOTSUPP`, `EPERM`, `EISDIR` and rethrows other codes.

## Connections

- `services/ultrathink/auth/auth.ts` depends on `node:crypto`, `node:net`, `Bun.password`, and `../security/events.ts`/`../security/validation.ts`. `limiterKey` collapses IPv6 clients to their `/64` and IPv4-mapped addresses to the IPv4 form; `clientIpFrom` reads `X-Real-IP` only when the peer is trusted (loopback by default).
- `services/ultrathink/config/config.ts` depends on `src/host/paths.ts`, `src/route-defaults.ts`, and `../obs/anomaly.ts`.
- `services/ultrathink/cost/ledger.ts` and `services/ultrathink/store/retention.ts` operate on the `bun:sqlite` handle exposed as `Store.db` by `services/ultrathink/store/store.ts`.
- `services/ultrathink/plane/tools.ts` depends on `src/plane/service.ts`, `src/plane/client.ts`, `src/plane/gsd.ts`, `src/plane/content.ts`, `src/track/git.ts`, and `../mcp/mcp.ts`; `services/ultrathink/stdio/server.ts` delegates every payload to `handleMcpPayload` from the same MCP module.
- `services/ultrathink/server.ts` composes `loadConfig`, `openStore`, `createAuth`, `createApp`, `createShutdown`, and optionally the chaos/plan backend, choosing the mTLS listener from `security/mtls.ts` when `config.tls` is set and a plaintext loopback listener otherwise.

## Review notes

- Check any change to key-ring handling that `kid` is validated against the key-id pattern before indexing `secretsByKid`, and that MAC comparisons stay length-checked before `timingSafeEqual`.
- Check limiter changes against the divergent full-table behaviour: `FixedWindowLimiter` in `services/ultrathink/auth/auth.ts` refuses new keys (reported as `rate_limited`), while `createPenaltyLadder` in `services/ultrathink/auth/penalty.ts` reports them untracked and unblocked.
- Check `services/ultrathink/config/config.ts` pairings that are validated across readers: TLS files all-or-none versus `plaintextLoopback`, Kafka URL/topic together, `penaltyMaxSec >= penaltyBaseSec`, and the chaos gate requiring `staging` plus an absolute plan path.
- Check `services/ultrathink/plane/tools.ts` root confinement (`ownRoot`/`checkoutOf`) and the duplicate-key and `MAX_ISSUES` guards in `planItems` before any new sync path is added.
- Check `services/ultrathink/store/snapshots.ts` tie-breaking (time, then name) and `services/ultrathink/store/retention.ts` child-table discovery via foreign keys when new tables referencing `runs` appear.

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
