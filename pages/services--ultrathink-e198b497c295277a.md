<!-- openwiki:v1 {"module":"services/ultrathink","sourcesHash":"d65d6651da71c5aa01d71672b33cf28034d26513a9b771e5fe88bf4d62004acb","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["services/ultrathink/auth/auth.ts","services/ultrathink/auth/penalty.ts","services/ultrathink/config/config.ts","services/ultrathink/cost/ledger.ts","services/ultrathink/dr-fixtures.ts","services/ultrathink/lifecycle.ts","services/ultrathink/server.ts","services/ultrathink/stdio/main.ts","services/ultrathink/stdio/server.ts","services/ultrathink/store/checkpoint.ts","services/ultrathink/store/retention.ts","services/ultrathink/store/snapshots-cli.ts","services/ultrathink/store/snapshots.ts","services/ultrathink/store/store.ts","services/ultrathink/test.helpers.ts","services/ultrathink/worker/atomic.ts","services/ultrathink/worker/durable.ts","services/ultrathink/worker/mirror.ts","services/ultrathink/worker/worker.ts"]} -->
# services/ultrathink

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the hosted `ultrathink` service and its local stdio connector, covering authentication, configuration, persistence, token accounting, planning work, and process lifecycle.

## Interface

- `services/ultrathink/config/config.ts` exports `loadConfig`, `resolveStateDir`, `ConfigError`, `DEFAULT_PLAN_CONCURRENCY`, `UltrathinkConfig`, and `TlsFiles`; `services/ultrathink/server.ts` calls `loadConfig`, and `services/ultrathink/stdio/main.ts` calls `resolveStateDir`.
- `services/ultrathink/auth/auth.ts` exports `createAuth`, `keyIdOf`, `sessionCookieName`, `clientIpFrom`, `MAX_PASSWORD_CHARS`, `AuthOptions`, `ApprovalProof`, and `Auth`; `services/ultrathink/server.ts` calls `createAuth`. `services/ultrathink/auth/penalty.ts` exports `createPenaltyLadder`, `PenaltyOptions`, and `PenaltyLadder`, with no caller shown in the provided sources.
- `services/ultrathink/store/store.ts` exports `openStore`, `Store`, `Run`, `RunStatus`, `PhaseRecord`, and `DuplicatePhaseError`; it is called by `services/ultrathink/server.ts`, `services/ultrathink/dr-fixtures.ts`, and the worker and mirror code. Related exports are `pruneRuns` in `services/ultrathink/store/retention.ts`, `createWalCheckpointer` in `services/ultrathink/store/checkpoint.ts`, and `formatStamp`, `parseStamp`, `nextStamp`, `pickAtOrBefore`, `retentionPlan` in `services/ultrathink/store/snapshots.ts`, wrapped by `runCli` in `services/ultrathink/store/snapshots-cli.ts`.
- `services/ultrathink/cost/ledger.ts` exports `createLedger`, `Ledger`, `LedgerLimits`, `CeilingError`, `LedgerWriteError`, `LedgerStateError`, `CEILING_RUN`, and `CEILING_DAY`.
- `services/ultrathink/worker/worker.ts` exports `createWorker`, `answerDecision`, `PHASES`, `PlanningModel`, `WorkerOptions`, `Worker`, and `AnswerResult`. `services/ultrathink/worker/atomic.ts` exports `writeAtomic`, `services/ultrathink/worker/durable.ts` exports `fsyncDirectory`, and `services/ultrathink/worker/mirror.ts` exports `writeRunState` and `mirrorAllRuns`.
- `services/ultrathink/lifecycle.ts` exports `createShutdown` and `installProcessHandlers`, both called by `services/ultrathink/server.ts`. `services/ultrathink/stdio/server.ts` exports `serveStdio`, called by `main` in `services/ultrathink/stdio/main.ts`, which also exports `resolveConnectorStateDir`, `logLevelFrom`, and `createStdioHost`. `services/ultrathink/dr-fixtures.ts` and `services/ultrathink/test.helpers.ts` export test helpers including `makeStateDir`, `runDr`, `ringNames`, and `makeTempDir`.

## Contracts

- `loadConfig` in `services/ultrathink/config/config.ts` collects reader failures and then throws one `ConfigError` listing all problems; required values, integer ranges, URL forms, TLS file grouping, penalty ordering, chaos gating, and paired Kafka settings are validated there.
- `createAuth` in `services/ultrathink/auth/auth.ts` throws `TypeError` for malformed `clientIp` in `login` and `allowApprovalAttempt`, throws `Error` from `signApproval` for an invalid proof, and otherwise returns `{ ok: false, reason: "invalid" }`, `null`, or `false` for refused client-supplied values. Login and approval attempts use fixed-window limiters; session and approval verification look up the embedded key id and compare MACs with `timingSafeEqual`.
- `createPenaltyLadder` in `services/ultrathink/auth/penalty.ts` throws `RangeError` for non-positive or inconsistent options; when its table is full, `fail` returns `tracked: false` and stores nothing.
- `createLedger` in `services/ultrathink/cost/ledger.ts` throws `CeilingError` when a reservation would exceed an enabled run or daily ceiling, `LedgerStateError` when settling or abandoning a non-reserved row, and `LedgerWriteError` for database failures. A ceiling of `0` disables that check in the code paths shown.
- `openStore` in `services/ultrathink/store/store.ts` runs `PRAGMA quick_check` before migrations and throws if it does not report `ok`; `recordPhase` converts unique violations to `DuplicatePhaseError`. `createWalCheckpointer` throws for a non-function checkpoint or non-positive interval.
- `createWorker` in `services/ultrathink/worker/worker.ts` throws `RangeError` for invalid timing or attempt options, fences terminal status writes and settlements with lease renewal inside immediate transactions, and `answerDecision` returns `not_found`, `not_waiting`, or `invalid_answer` instead of throwing for those cases.
- Snapshot functions in `services/ultrathink/store/snapshots.ts` throw `RangeError` for non-finite times or invalid retention windows and return `undefined` for unparseable or invalid calendar stamps.

## Connections

- Runtime and platform APIs used include `node:crypto`, `node:fs`, `node:path`, `node:net`, `node:os`, `bun:sqlite`, `Bun.password`, `Bun.serve`, `Bun.spawnSync`, and `process` signal handlers.
- Cross-module imports include `../../../src/host/paths.ts`, `../../../src/host/detect.ts`, `../../../src/route-defaults.ts`, `../../../src/resilience/child.ts`, and `../../../src/shared.ts`.
- Internal dependencies include `../security/events.ts`, `../security/validation.ts`, `../security/identity.ts`, `../security/mtls.ts`, `../obs/anomaly.ts`, `../obs/audit.ts`, `../obs/log.ts`, `../mcp/mcp.ts`, `../mcp/definitions.ts`, `../mcp/tool-host.ts`, `../mcp/connector-host.ts`, `../engine/plan.ts`, `../engine/text.ts`, `../chaos/faults.ts`, and `../routes/router.ts`.

## Review notes

- Check key-ring changes in `services/ultrathink/auth/auth.ts` against session parsing, approval signing and verification, and the `clientIpFrom` limiter-key handling for IPv6 and forwarded addresses.
- Check limiter and penalty changes for full-table behaviour, window reset, pruning cadence, and the release-on-success path in `login`.
- Check config changes in `services/ultrathink/config/config.ts` for aggregated error reporting, fallback values used only during collection, and cross-field rules for TLS, penalty, Kafka, and chaos settings.
- Check ledger and worker changes together: reservation, settle, abandon, headroom, lease loss, duplicate phases, and decision insertion share database state across `services/ultrathink/cost/ledger.ts`, `services/ultrathink/store/store.ts`, and `services/ultrathink/worker/worker.ts`.
- Check retention and snapshot changes for the token-ledger guard in `pruneRuns`, newest-name handling, future-dated names, bucket thinning, and CLI exit codes `0`, `1`, and `2`.
- Check file-writing changes in `services/ultrathink/worker/atomic.ts`, `services/ultrathink/worker/durable.ts`, and `services/ultrathink/worker/mirror.ts` for temp-file cleanup, rename ordering, directory fsync error handling, and content excluded from `STATE.md`.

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
- `services/ultrathink/worker/mirror.ts`
- `services/ultrathink/worker/worker.ts`
