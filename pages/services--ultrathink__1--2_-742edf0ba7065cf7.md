<!-- openwiki:v1 {"module":"services/ultrathink (1/2)","sourcesHash":"e2b5932e817ba8facd9e85a954ca0b1448bf9f9fb2265de7e224306b87a10433","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["services/ultrathink/auth/auth.ts","services/ultrathink/auth/penalty.ts","services/ultrathink/config/config.ts","services/ultrathink/cost/ledger.ts","services/ultrathink/dr-fixtures.ts","services/ultrathink/lifecycle.ts","services/ultrathink/plane/main.ts","services/ultrathink/plane/tools.ts","services/ultrathink/server.ts","services/ultrathink/stdio/main.ts","services/ultrathink/stdio/server.ts","services/ultrathink/store/checkpoint.ts","services/ultrathink/store/retention.ts","services/ultrathink/store/snapshots-cli.ts","services/ultrathink/store/snapshots.ts","services/ultrathink/store/store.ts","services/ultrathink/test.helpers.ts","services/ultrathink/worker/atomic.ts","services/ultrathink/worker/durable.ts"]} -->
# services/ultrathink (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the `services/ultrathink` service foundations: owner authentication, configuration, token-cost and SQLite storage, lifecycle handling, and stdio and Plane MCP entry points.

## Interface

`services/ultrathink/auth/auth.ts` exports `AuthOptions`, `ApprovalProof`, `Auth`, `MAX_PASSWORD_CHARS`, `keyIdOf`, `sessionCookieName`, `createAuth`, and `clientIpFrom`. `services/ultrathink/auth/penalty.ts` exports `PenaltyOptions`, `PenaltyLadder`, and `createPenaltyLadder`. `services/ultrathink/config/config.ts` exports `ConfigError`, `TlsFiles`, `UltrathinkConfig`, `DEFAULT_PLAN_CONCURRENCY`, `resolveStateDir`, and `loadConfig`. `services/ultrathink/cost/ledger.ts` exports `CEILING_RUN`, `CEILING_DAY`, `CeilingError`, `LedgerWriteError`, `LedgerStateError`, `LedgerLimits`, `Ledger`, and `createLedger`.

`services/ultrathink/store/store.ts` exports `RunStatus`, `Run`, `PhaseRecord`, `DuplicatePhaseError`, `Store`, and `openStore`. Related store modules export `createWalCheckpointer`, `pruneRuns`, `formatStamp`, `parseStamp`, `nextStamp`, `pickAtOrBefore`, `retentionPlan`, and `runCli`. `services/ultrathink/lifecycle.ts` exports `createShutdown` and `installProcessHandlers`. `services/ultrathink/stdio/server.ts` exports `serveStdio`; `services/ultrathink/stdio/main.ts` exports `resolveConnectorStateDir`, `logLevelFrom`, `createStdioHost`, and `main`. `services/ultrathink/plane/tools.ts` exports `PLANE_TOOL_DEFINITIONS`, `oneLine`, and `createPlaneToolHost`; `services/ultrathink/plane/main.ts` exports `main`. `services/ultrathink/server.ts` is a top-level service entry point with a `--check-config` mode. Test and file helpers export `makeStateDir`, `removeFixtureHome`, `runDr`, `hasTool`, `ringNames`, `makeTempDir`, `writeAtomic`, and `fsyncDirectory`.

Within the shown sources, `services/ultrathink/server.ts` calls `loadConfig`, `createAuth`, `openStore`, `createApp`, `loadChaosBackend`, `createShutdown`, and the listener starters; `services/ultrathink/plane/main.ts` and `services/ultrathink/stdio/main.ts` wire tool hosts into `serveStdio`.

## Contracts

`createAuth` signs new sessions and approvals with the current secret and verifies with the key named by the embedded key id. Short previous secrets and key-id collisions throw from `buildKeyRing`. Malformed caller-supplied `clientIp` or approval proofs throw; malformed passwords, cookies, and signatures return refusal values. Login uses per-IP and owner-level fixed windows, reserves the owner slot before password verification, and releases both reservations only on success. Sessions expire after `SESSION_LIFETIME_MS`, are bound through a MAC covering the owner password hash, and use `timingSafeEqual`. `clientIpFrom` trusts `x-real-ip` only when `trustForwarded` is true, which defaults to loopback peers.

`createPenaltyLadder` validates positive options and `baseSec <​= maxSec`, doubles blocks per escalation up to `maxSec`, resets level after `decayMs` of quiet, ignores failures during an active block, and returns `tracked: false` when the table remains full after pruning.

`loadConfig` collects reader failures and throws one `ConfigError` listing all problems. It requires an origin-only `ULTRATHINK_PUBLIC_ORIGIN`, a formatted owner hash, minimum-length secrets, paired Kafka variables, paired TLS files unless plaintext loopback is enabled, and chaos only in `staging` with an absolute plan path.

The ledger refuses reservations that would exceed an enabled run or daily ceiling, counts settled rows by `actual_tokens` and reserved or abandoned rows by `reserved_tokens`, and only transitions reservations from `reserved`. `openStore` runs `PRAGMA quick_check` before migrations and throws on failure. `pruneRuns` deletes doomed runs and foreign-key children in one immediate transaction and keeps runs with ledger rows for `today` or later. Snapshot retention always keeps the newest non-future name, keeps future names, thins the middle band by bucket, and ignores unparseable names. Shutdown is idempotent, starts `server.stop()` before `app.shutdown()`, closes the store last, and forces exit on timeout.

## Connections

The code depends on `node:crypto`, `node:fs`, `node:net`, `node:path`, `node:os`, `bun:sqlite`, `Bun.password`, `Bun.serve`, and `Bun.spawnSync`. Internal dependencies shown include `../security/events.ts`, `../security/validation.ts`, `../obs/log.ts`, `../obs/audit.ts`, `../obs/anomaly.ts`, `../mcp/mcp.ts`, `../mcp/definitions.ts`, `../routes/router.ts`, `../engine/plan.ts`, `../chaos/faults.ts`, `../security/identity.ts`, `../security/mtls.ts`, `../../../src/host/paths.ts`, `../../../src/route-defaults.ts`, `../../../src/plane/service.ts`, `../../../src/plane/settings.ts`, and `../../../src/shared.ts`.

## Review notes

Check key-ring rotation, cookie shape, MAC inputs, limiter full-table behaviour, IPv6 `/64` keying, and forwarded-IP trust when touching auth. Check problem aggregation order, fallback values that must never escape, secret non-echoing, TLS/plaintext gating, and chaos gating when touching config. Check ceiling arithmetic, UTC day derivation, and the reserved-only state transition when touching the ledger. Check foreign-key discovery, transaction rollback, `quick_check` ordering, checkpoint non-throwing behaviour, and snapshot tie-breaking when touching storage. Check stdout purity, oversized-line discarding, abort handling, and shutdown ordering when touching stdio, Plane, or lifecycle code.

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
