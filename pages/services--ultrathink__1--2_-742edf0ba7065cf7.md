<!-- openwiki:v1 {"module":"services/ultrathink (1/2)","sourcesHash":"5e21ed73a2f1f8173f057042471f851922b0d3474e542dd8daee9260fc56b7db","sourceSha":"dbcd2c93e10296b87bfa57845b8f5535084b3e5d","sources":["services/ultrathink/auth/auth.ts","services/ultrathink/auth/penalty.ts","services/ultrathink/config/config.ts","services/ultrathink/cost/ledger.ts","services/ultrathink/dr-fixtures.ts","services/ultrathink/lifecycle.ts","services/ultrathink/migrations/0001_prompt_hypertables.sql","services/ultrathink/plane/main.ts","services/ultrathink/plane/tools.ts","services/ultrathink/server.ts","services/ultrathink/stdio/main.ts","services/ultrathink/stdio/server.ts","services/ultrathink/store/checkpoint.ts","services/ultrathink/store/retention.ts","services/ultrathink/store/snapshots-cli.ts","services/ultrathink/store/snapshots.ts","services/ultrathink/store/store.ts","services/ultrathink/test.helpers.ts","services/ultrathink/worker/atomic.ts","services/ultrathink/worker/durable.ts"]} -->
# services/ultrathink (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `services/ultrathink` implements the hosted service's authentication, configuration, persistence, token accounting, shutdown handling, and stdio and Plane entry points.

## Interface

- `services/ultrathink/auth/auth.ts` exports `createAuth`, `keyIdOf`, `sessionCookieName`, `clientIpFrom`, `MAX_PASSWORD_CHARS`, and the `AuthOptions`, `ApprovalProof`, and `Auth` types. `Auth` provides `login`, `sessionFor`, `logoutCookie`, `newApprovalNonce`, `signApproval`, `verifyApproval`, and `allowApprovalAttempt`.
- `services/ultrathink/auth/penalty.ts` exports `createPenaltyLadder`, `PenaltyOptions`, and `PenaltyLadder` with `fail` and `blockedSec`.
- `services/ultrathink/config/config.ts` exports `loadConfig`, `resolveStateDir`, `ConfigError`, `DEFAULT_PLAN_CONCURRENCY`, `UltrathinkConfig`, and `TlsFiles`.
- `services/ultrathink/cost/ledger.ts` exports `createLedger`, `CEILING_RUN`, `CEILING_DAY`, `CeilingError`, `LedgerWriteError`, and `LedgerStateError`. `Ledger` provides `reserve`, `settle`, `abandon`, `spentForRun`, `spentForDay`, `extend`, and `headroom`.
- `services/ultrathink/store/store.ts` exports `openStore`, `Store`, `Run`, `RunStatus`, `PhaseRecord`, and `DuplicatePhaseError`; `services/ultrathink/store/retention.ts` exports `pruneRuns`; `services/ultrathink/store/snapshots.ts` exports `formatStamp`, `parseStamp`, `nextStamp`, `pickAtOrBefore`, and `retentionPlan`; `services/ultrathink/store/snapshots-cli.ts` exports `runCli`; `services/ultrathink/store/checkpoint.ts` exports `createWalCheckpointer`.
- `services/ultrathink/lifecycle.ts` exports `createShutdown` and `installProcessHandlers`. `services/ultrathink/server.ts` is a top-level entry point that calls `loadConfig`, `createAuth`, `openStore`, `createApp`, and `createShutdown`, and handles `--check-config` before other startup work.
- `services/ultrathink/plane/tools.ts` exports `PLANE_TOOL_DEFINITIONS`, `createPlaneToolHost`, and `oneLine`; `services/ultrathink/plane/main.ts` exports `main`, which dispatches `serve`, `check`, and help.
- `services/ultrathink/stdio/server.ts` exports `serveStdio`; `services/ultrathink/stdio/main.ts` exports `main`, `createStdioHost`, `resolveConnectorStateDir`, and `logLevelFrom`.
- `services/ultrathink/worker/atomic.ts` exports `writeAtomic`; `services/ultrathink/worker/durable.ts` exports `fsyncDirectory`. `services/ultrathink/dr-fixtures.ts` and `services/ultrathink/test.helpers.ts` export test helpers including `makeStateDir`, `runDr`, and `makeTempDir`.

## Contracts

- In `services/ultrathink/auth/auth.ts`, `buildKeyRing` throws for a previous secret below the configured minimum length or for a key-id collision between distinct secrets. Session values must match `<​kid>.<​expiresAt>.<​mac>`, use a ring key, be unexpired, and pass a length-checked `timingSafeEqual` comparison; `sessionFor` returns the first verifying cookie value and returns `null` otherwise. `login` returns `invalid` for a failed password validation or password mismatch, returns `rate_limited` with `retryAfterSec` when the per-IP or owner limiter is exceeded or full, and throws `TypeError` for an invalid `clientIp`. `signApproval` throws on an invalid proof; `verifyApproval` returns `false` for malformed, unknown-key, or mismatching signatures. `allowApprovalAttempt` throws `TypeError` for an invalid `clientIp`.
- `services/ultrathink/auth/penalty.ts` throws `RangeError` for non-positive or non-integer options, `baseSec > maxSec`, or a non-function `now`. Failures during an active block return the existing block without escalation; a new key on a full table returns `tracked: false`.
- `services/ultrathink/config/config.ts` collects reader failures and throws one `ConfigError` whose first line reports the problem count, followed by one line per problem. `resolveStateDir` throws `ConfigError` for a non-absolute path or a path inside a `.planning` tree.
- `services/ultrathink/cost/ledger.ts` validates token counts, checks run and daily ceilings inside an immediate transaction, and throws `CeilingError` when a reservation would exceed an enabled ceiling. `settle` and `abandon` throw `LedgerStateError` unless exactly one reserved row changes; other database failures are wrapped in `LedgerWriteError`. `extend` uses `INSERT OR IGNORE` on `(run_id, grant_key)`.
- `services/ultrathink/store/store.ts` runs `PRAGMA quick_check` before migrations and throws if it does not report `ok`; `recordPhase` maps unique violations to `DuplicatePhaseError`; `checkpoint` and `quickCheck` return failure objects rather than throwing. `services/ultrathink/store/retention.ts` deletes doomed runs and referencing child rows in one immediate transaction and propagates errors.
- `services/ultrathink/store/snapshots.ts` throws `RangeError` for non-finite times, out-of-range stamps, negative retention windows, or non-positive `thinMs`; `parseStamp` returns `undefined` for names whose fields do not survive calendar validation unchanged.
- `services/ultrathink/lifecycle.ts` returns the first shutdown promise to later callers. A step failure logs `shutdown_error` and changes an exit code of `0` to `1`; the scheduled timeout calls `exit` directly.
- `services/ultrathink/stdio/server.ts` processes lines sequentially, returns `-32700` for non-JSON lines, `-32600` for oversized lines, and `-32603` when `handleMcpPayload` throws, and writes nothing for a `null` reply.
- `services/ultrathink/migrations/0001_prompt_hypertables.sql` creates the `ultrathink` schema, `prompt_records` table, hypertable, and session index with `IF NOT EXISTS` forms inside one transaction.

## Connections

- `services/ultrathink/auth/auth.ts` depends on `node:crypto`, `node:net`, `Bun.password`, `getSecurityLogger` from `services/ultrathink/security/events.ts`, and `StringValidator` from `services/ultrathink/security/validation.ts`. `services/ultrathink/auth/penalty.ts` depends only on the `SecurityEventLogger` type from the same events module.
- `services/ultrathink/config/config.ts` depends on `node:path`, `isPlanningPath` from `src/host/paths.ts`, `ROUTE_DEFAULT_MODELS` from `src/route-defaults.ts`, and `parseAnomalyRules` from `services/ultrathink/obs/anomaly.ts`.
- `services/ultrathink/cost/ledger.ts` and `services/ultrathink/store/retention.ts` use `bun:sqlite` types and the `Store` type from `services/ultrathink/store/store.ts`. `services/ultrathink/server.ts` wires config, auth, store, chaos, plan backend, router, mTLS, identity, logging, and lifecycle modules. `services/ultrathink/plane/tools.ts` depends on `src/plane/*`, `src/shared.ts`, and `src/track/git.ts`; `services/ultrathink/stdio/main.ts` depends on `src/host/*`, `src/substrate/tool-receipts.ts`, and the MCP tool host.

## Review notes

- Check key-ring changes against both session and approval verification, expiry handling, unknown-`kid` handling, and the ordering of multiple cookie values in `sessionFor`.
- Check limiter changes for the difference between a full `FixedWindowLimiter` in `services/ultrathink/auth/auth.ts`, which produces `rate_limited`, and a full penalty table in `services/ultrathink/auth/penalty.ts`, which returns `tracked: false`.
- Check config readers for continued aggregation in `problems`, fallback values that are discarded when any problem exists, paired-variable rules, and error messages that name variables without echoing submitted values in the code paths shown.
- Check ledger changes for the `reserved`-only transition, UTC day derivation, grant handling, and ceiling checks before insertion. Check `pruneRuns` for the token-ledger guard and foreign-key child discovery.
- Check snapshot changes for name parsing, tie ordering by time then name, future entries, and bucket winners. Check stdio changes for chunk boundaries, oversized-line discarding, carriage-return stripping, and final unterminated lines.
- Check shutdown changes for call order: `beginDrain`, drain wait, starting `server.stop()`, `app.shutdown()`, awaiting the server promise, then `store.close()`.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/cli.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/engine/budget-report.ts`
- `services/ultrathink/engine/ceiling-request.ts`
- `services/ultrathink/engine/headless-resume.worker.ts`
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
- `services/ultrathink/migrations/0001_prompt_hypertables.sql`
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
