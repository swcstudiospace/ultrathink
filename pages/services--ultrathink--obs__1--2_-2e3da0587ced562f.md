<!-- openwiki:v1 {"module":"services/ultrathink/obs (1/2)","sourcesHash":"ec9f4ef0413c7cff44e0bd032fa3f4832f34625ca780f265058117e64d0b89f3","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["services/ultrathink/obs/anomaly.ts","services/ultrathink/obs/audit-cli.ts","services/ultrathink/obs/audit-merkle.ts","services/ultrathink/obs/audit-segments.ts","services/ultrathink/obs/audit-verify.ts","services/ultrathink/obs/audit-verify.worker.ts","services/ultrathink/obs/audit-watch.ts","services/ultrathink/obs/audit.ts","services/ultrathink/obs/context.ts","services/ultrathink/obs/fair-share.ts","services/ultrathink/obs/forecast.ts","services/ultrathink/obs/log.ts","services/ultrathink/obs/metric-families.ts","services/ultrathink/obs/metrics.ts","services/ultrathink/obs/otel.ts","services/ultrathink/obs/quota.ts","services/ultrathink/obs/runtime.ts","services/ultrathink/obs/signal-anomaly.ts","services/ultrathink/obs/sinks/fanout.ts"]} -->
# services/ultrathink/obs (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements observability for the ultrathink service, covering tamper-evident audit logging, anomaly detection, structured logging, metrics, tracing, load control, and sink fan-out.

## Interface

- `services/ultrathink/obs/audit.ts` exports `createAuditLog`, `verifyAuditFile`, `recordHashes`, `retryRead`, `auditPath`, `GENESIS_HASH`, `AUDIT_EVENTS`, and types `AuditEvent`, `AuditRecord`, `AuditVerification`, `AuditLog`, `AuditLogOptions`, `AuditFs`. `AuditLog` provides `record()`, `verify()`, `head()`, `fingerprint()`, `prune()`, and `close()`.
- `services/ultrathink/obs/audit-merkle.ts` exports `EMPTY_ROOT`, `leafHash`, `nodeHash`, `createFrontier`, `seedFrontier`, and types `FrontierPeak`, `FrontierState`, `MerkleFrontier` with `push()`, `root()`, `size`, and `snapshot()`.
- `services/ultrathink/obs/audit-segments.ts` exports `sealedName` and `listSegments`. `services/ultrathink/obs/audit-verify.ts` exports `chainIdentity`, `verifyObserved`, `createAuditVerifier`, and `DEFAULT_VERIFY_DEADLINE_MS`; `services/ultrathink/obs/audit-verify.worker.ts` wires `verifyObserved` to worker messages. `services/ultrathink/obs/audit-watch.ts` exports `createAuditWatch` and types `Fingerprint`, `ScanReply`, `WatchAlert`, `Acknowledged`, `AuditWatch`.
- `services/ultrathink/obs/audit-cli.ts` exports `main(argv, env, io)` and `CliIo`; when run as main it exits with the returned code.
- `services/ultrathink/obs/anomaly.ts` exports `parseAnomalyRules`, `createAnomalyDetector`, `DEFAULT_ANOMALY_RULES`, and rule/alert types with `observe(event, fields)`. `services/ultrathink/obs/signal-anomaly.ts` also exports a `createAnomalyDetector` with `observe(value)` and `state()`.
- `services/ultrathink/obs/context.ts` exports `runWithRequestContext`, `currentRequestContext`, and `RequestContext`. `services/ultrathink/obs/log.ts` exports `createLogger`, `sanitizeRequestId`, `newRequestId`, and `failureLabel`.
- `services/ultrathink/obs/metrics.ts` exports `createMetrics`, `DEFAULT_BUCKETS`, and `Metrics` with `inc`, `observe`, `gauge`, `sum`, and `render`. `services/ultrathink/obs/metric-families.ts` exports the closed list `METRIC_FAMILIES`.
- `services/ultrathink/obs/otel.ts` exports `encodeOtlpTraces` and `createSpanExporter` with `record`, `flush`, and `shutdown`.
- `services/ultrathink/obs/fair-share.ts` exports `createFairShare` with `acquire`, `admit`, `held`, and `queued`. `services/ultrathink/obs/quota.ts` exports `createAdaptiveQuota` with `factor()` and `observe()`. `services/ultrathink/obs/forecast.ts` exports `createLoadHistory`, `loadLoadHistory`, and `recommendedReplicas`. `services/ultrathink/obs/runtime.ts` exports `createInflight`, `createDrainState`, and `createRuntimeProbe`.
- `services/ultrathink/obs/sinks/fanout.ts` exports `createAuditStreams` with `audit`, `alert`, `security`, `flush`, and `close`.

## Contracts

- Constructors validate options and throw `RangeError` or `TypeError` for out-of-range values in `services/ultrathink/obs/audit.ts`, `services/ultrathink/obs/anomaly.ts`, `services/ultrathink/obs/fair-share.ts`, `services/ultrathink/obs/quota.ts`, `services/ultrathink/obs/runtime.ts`, `services/ultrathink/obs/signal-anomaly.ts`, and `services/ultrathink/obs/otel.ts`. `parseAnomalyRules` throws `RangeError` and rejects unknown fields, duplicate names, empty strings, out-of-range integers, and audit-own events.
- In `services/ultrathink/obs/audit.ts`, `record()` drops reserved `audit_anchor` and `audit_retention_pruned` events, drops records after `close()`, sanitizes fields, and reports drops through `onError` rather than throwing from `record()`. `createAuditLog` throws on invalid options and on startup failures where the chain cannot be verified or quarantined. Verification reports `brokenAt: 0` for I/O failures and the first bad global sequence otherwise.
- Audit verification in `services/ultrathink/obs/audit.ts` requires exact record keys, canonical serialization, sequence continuity, previous-hash linkage, recomputed hashes, and anchor roots matching the Merkle frontier. Pruned chains require a valid `audit_retention_pruned` frontier whose size matches the boundary sequence.
- `services/ultrathink/obs/audit-verify.ts` returns `"raced"` when chain identity changes before, during, or after a scan; identity or listing failures return a failed verdict instead of throwing from `verifyObserved`. The verifier serializes requests, terminates timed-out or failed workers, and resolves in-flight requests as `"raced"` on `close()`.
- `services/ultrathink/obs/audit-watch.ts` runs one scan at a time, alerts once per distinct reason, clears alerts only through its recovery path, and treats a missing file as `head_mismatch` only when acknowledged records exist.
- `services/ultrathink/obs/anomaly.ts` never counts audit-own events, skips grouped events missing the grouping field, caps tracked keys per rule by evicting the oldest inserted key, and suppresses repeat alerts for a key until its window expires.
- `services/ultrathink/obs/metrics.ts` silently rejects non-finite or negative counter increments, non-finite observations and gauges, kind conflicts, and series beyond the cap; rejected items increment `ultrathink_metrics_dropped_total`. `services/ultrathink/obs/otel.ts` drops spans when the queue is full or closed, drops failed batches without retry, and bounds each drain by one timeout.

## Connections

- `services/ultrathink/obs/audit.ts` depends on `node:crypto`, `node:fs`, `node:path`, `./audit-merkle.ts`, `./audit-segments.ts`, `./audit-watch.ts` types, `../../../src/redact.ts`, `../../../src/shared.ts`, and `../../../src/claude/atomic.ts`.
- `services/ultrathink/obs/audit-verify.ts` depends on `node:fs`, `../../../src/shared.ts`, `./audit.ts`, `./audit-segments.ts`, `./audit-watch.ts` types, and `./log.ts`. `services/ultrathink/obs/audit-cli.ts` depends on `./audit.ts`.
- `services/ultrathink/obs/anomaly.ts` depends on `../../../src/shared.ts`. `services/ultrathink/obs/log.ts` depends on `node:crypto`, `../../../src/redact.ts`, and `./context.ts`. `services/ultrathink/obs/context.ts` depends on `node:async_hooks` and `./fair-share.ts` types.
- `services/ultrathink/obs/fair-share.ts` depends on `../../../src/shared.ts` and `../security/events.ts` types. `services/ultrathink/obs/runtime.ts` depends on `../../../src/shared.ts` and `./log.ts`. `services/ultrathink/obs/sinks/fanout.ts` depends on `../../security/events.ts` types, `../audit.ts` types, `./queue.ts`, and `./types.ts`.

## Review notes

- Check hash inputs, canonical key ordering, segment naming, frontier peak heights, and boundary-frontier handling when changing `services/ultrathink/obs/audit.ts`, `services/ultrathink/obs/audit-merkle.ts`, or `services/ultrathink/obs/audit-segments.ts`.
- Check identity capture, `activeBytes` pinning, worker lifecycle, deadlines, and queue serialization when changing `services/ultrathink/obs/audit-verify.ts` or `services/ultrathink/obs/audit-watch.ts`.
- Check field sanitization, reserved-key ordering, depth/array/key limits, and swallowed exceptions when changing `services/ultrathink/obs/log.ts` or field handling in `services/ultrathink/obs/audit.ts`.
- Check the security field allowlist in `services/ultrathink/obs/sinks/fanout.ts`, the closed family list in `services/ultrathink/obs/metric-families.ts`, and label sanitization and series caps in `services/ultrathink/obs/metrics.ts`.
- Check timer injection, abort handling, queue ordering, and release idempotence when changing `services/ultrathink/obs/fair-share.ts`, `services/ultrathink/obs/runtime.ts`, or `services/ultrathink/obs/otel.ts`.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/config/config.ts`
- `services/ultrathink/dr-fixtures.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/retention.ts`
- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/lifecycle.ts`
- `services/ultrathink/mcp/mcp.ts`
- `services/ultrathink/mcp/tools-connector.ts`
- `services/ultrathink/oauth/oauth.ts`
- `services/ultrathink/plane/main.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/routes/test-harness.ts`
- `services/ultrathink/security/events.ts`
- `services/ultrathink/security/mtls.ts`
- `services/ultrathink/server.ts`
- `services/ultrathink/stdio/main.ts`
- `services/ultrathink/stdio/server.ts`
- `services/ultrathink/store/store.ts`

## Files

- `services/ultrathink/obs/anomaly.ts`
- `services/ultrathink/obs/audit-cli.ts`
- `services/ultrathink/obs/audit-merkle.ts`
- `services/ultrathink/obs/audit-segments.ts`
- `services/ultrathink/obs/audit-verify.ts`
- `services/ultrathink/obs/audit-verify.worker.ts`
- `services/ultrathink/obs/audit-watch.ts`
- `services/ultrathink/obs/audit.ts`
- `services/ultrathink/obs/context.ts`
- `services/ultrathink/obs/fair-share.ts`
- `services/ultrathink/obs/forecast.ts`
- `services/ultrathink/obs/log.ts`
- `services/ultrathink/obs/metric-families.ts`
- `services/ultrathink/obs/metrics.ts`
- `services/ultrathink/obs/otel.ts`
- `services/ultrathink/obs/quota.ts`
- `services/ultrathink/obs/runtime.ts`
- `services/ultrathink/obs/signal-anomaly.ts`
- `services/ultrathink/obs/sinks/fanout.ts`
