<!-- openwiki:v1 {"module":"services/ultrathink/obs (1/2)","sourcesHash":"74fd89c483a93b62359e9d0642c6c5d53deff671a69e3be9325e2ba144385b18","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["services/ultrathink/obs/anomaly.ts","services/ultrathink/obs/audit-cli.ts","services/ultrathink/obs/audit-merkle.ts","services/ultrathink/obs/audit-segments.ts","services/ultrathink/obs/audit-verify.ts","services/ultrathink/obs/audit-verify.worker.ts","services/ultrathink/obs/audit-watch.ts","services/ultrathink/obs/audit.ts","services/ultrathink/obs/context.ts","services/ultrathink/obs/fair-share.ts","services/ultrathink/obs/forecast.ts","services/ultrathink/obs/log.ts","services/ultrathink/obs/metric-families.ts","services/ultrathink/obs/metrics.ts","services/ultrathink/obs/otel.ts","services/ultrathink/obs/quota.ts","services/ultrathink/obs/runtime.ts","services/ultrathink/obs/signal-anomaly.ts","services/ultrathink/obs/sinks/fanout.ts"]} -->
# services/ultrathink/obs (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides observability for the ultrathink service, covering structured logging, metrics, tracing, request context, load control, and a tamper-evident audit chain with anomaly detection.

## Interface

- `services/ultrathink/obs/audit.ts` exports `GENESIS_HASH`, `AUDIT_EVENTS`, `AuditEvent`, `AuditRecord`, `AuditLogOptions`, `AuditVerification`, `AuditLog`, `auditPath`, `verifyAuditFile`, `recordHashes`, and `createAuditLog`. `services/ultrathink/obs/audit-cli.ts` `main` calls `auditPath`, `verifyAuditFile`, and `recordHashes`; `services/ultrathink/obs/audit-verify.ts` calls `verifyAuditFile`.
- `services/ultrathink/obs/audit-merkle.ts` exports `EMPTY_ROOT`, `FrontierPeak`, `FrontierState`, `MerkleFrontier`, `leafHash`, `nodeHash`, `createFrontier`, and `seedFrontier`, used by `services/ultrathink/obs/audit.ts`. `services/ultrathink/obs/audit-segments.ts` exports `sealedName` and `listSegments`, used by `services/ultrathink/obs/audit.ts` and `services/ultrathink/obs/audit-verify.ts`.
- `services/ultrathink/obs/anomaly.ts` exports `AnomalyRule`, `AnomalyAlert`, `AnomalyDetectorOptions`, `AnomalyDetector`, `DEFAULT_ANOMALY_RULES`, `parseAnomalyRules`, and `createAnomalyDetector`. `services/ultrathink/obs/signal-anomaly.ts` separately exports `AnomalyOptions`, `AnomalyState`, `AnomalyDetector`, and `createAnomalyDetector`.
- `services/ultrathink/obs/audit-verify.ts` exports `VerifyRequest`, `chainIdentity`, `verifyObserved`, `DEFAULT_VERIFY_DEADLINE_MS`, `AuditVerifierOptions`, `AuditVerifier`, and `createAuditVerifier`; `services/ultrathink/obs/audit-verify.worker.ts` calls `verifyObserved` per message. `services/ultrathink/obs/audit-watch.ts` exports `Fingerprint`, `ScanReply`, `WatchAlert`, `Acknowledged`, `AuditWatchOptions`, `AuditWatch`, and `createAuditWatch`.
- `services/ultrathink/obs/context.ts` exports `RequestContext`, `runWithRequestContext`, and `currentRequestContext`, read by `services/ultrathink/obs/log.ts`. `services/ultrathink/obs/log.ts` exports `LogLevel`, `Logger`, `LoggerOptions`, `createLogger`, `sanitizeRequestId`, `newRequestId`, and `failureLabel`.
- `services/ultrathink/obs/metrics.ts` exports `Metrics`, `MetricsOptions`, `DEFAULT_BUCKETS`, and `createMetrics`; `services/ultrathink/obs/metric-families.ts` exports only `METRIC_FAMILIES`. `services/ultrathink/obs/otel.ts` exports `FinishedSpan`, `SpanSink`, `SpanExporterOptions`, `SpanExporter`, `encodeOtlpTraces`, and `createSpanExporter`.
- `services/ultrathink/obs/fair-share.ts` exports `Admission`, `FairShareOptions`, `AdmitResult`, `FairShare`, and `createFairShare`. `services/ultrathink/obs/forecast.ts` exports `LoadHistory`, `createLoadHistory`, `loadLoadHistory`, and `recommendedReplicas`. `services/ultrathink/obs/quota.ts` exports `AdaptiveQuota` and `createAdaptiveQuota`. `services/ultrathink/obs/runtime.ts` exports `Inflight`, `createInflight`, `DrainState`, `createDrainState`, `RuntimeSample`, `RuntimeProbeOptions`, `RuntimeProbe`, and `createRuntimeProbe`. `services/ultrathink/obs/sinks/fanout.ts` exports `AuditStreamsOptions`, `AuditStreams`, and `createAuditStreams`, fanning out to one queue per transport.

## Contracts

- `services/ultrathink/obs/audit.ts`: records require exactly the keys `seq, ts, event, prev, hash, fields`, dense `seq` from the expected previous hash, and `hash` recomputed over sorted-key canonical JSON; non-canonical lines, non-primitive fields, oversized lines, and truncated final lines fail verification. Anchors must match the Merkle root through the preceding record. A retained chain starting above seq 1 requires a retention record whose frontier size equals the preceding seq, otherwise verification fails. `createAuditLog` throws on invalid options and on unreadable chains (`brokenAt: 0`); a broken active file is quarantined only after sealed segments verify alone. `record` drops reserved `audit_anchor`/`audit_retention_pruned` events, sanitizes fields, and reports drops via `onError` instead of throwing.
- `services/ultrathink/obs/anomaly.ts`: `parseAnomalyRules` throws `RangeError` for non-arrays, unknown fields, duplicate or empty names, empty events, audit-own events, and non-integer `count`/`windowSec` outside 1..10000 and 1..86400. `observe` never counts audit-own events or events missing the `groupBy` field, alerts once per key when `count` events fall inside the window, then suppresses that key for `windowSec`.
- `services/ultrathink/obs/audit-merkle.ts`: hashes must be 64 lowercase hex or `TypeError` is thrown; `seedFrontier` also requires peak heights strictly decreasing and exactly the set bits of `leafCount`. Empty frontiers return `EMPTY_ROOT`.
- `services/ultrathink/obs/audit-verify.ts`: `verifyObserved` returns `raced` when chain identity (active inode plus sealed segment names) differs before or after the scan, and a failure verdict rather than throwing when stat or listing fails. `createAuditVerifier` serializes requests, terminates and rejects on worker error or deadline, and resolves `raced` after `close`.
- `services/ultrathink/obs/audit-watch.ts`: constructor throws `RangeError` unless `intervalMs` is an integer 100..1000 and `fullScanEveryTicks` is a positive integer. Alerts repeat only when the reason changes; recovery fires once when a healthy scan clears an active alert.
- `services/ultrathink/obs/fair-share.ts`, `services/ultrathink/obs/quota.ts`, `services/ultrathink/obs/runtime.ts`, and `services/ultrathink/obs/signal-anomaly.ts`: constructors throw `RangeError` (and `TypeError` for non-function callbacks in `services/ultrathink/obs/runtime.ts`) on invalid configuration. Fair-share checks refusal in capacity, reserved, principal order, and release handles are idempotent. Quota and signal-anomaly ignore non-finite samples.
- `services/ultrathink/obs/metrics.ts`: non-finite increments, observations, and gauge values are ignored; kind conflicts and series beyond the per-family cap are counted in `ultrathink_metrics_dropped_total`. `services/ultrathink/obs/otel.ts`: `record` drops spans when closed or when the queue is full; failed batches are dropped, and one deadline bounds each drain.

## Connections

- `services/ultrathink/obs/audit.ts` depends on `node:crypto`, `node:fs`, `node:path`, `./audit-merkle.ts`, `./audit-segments.ts`, `../../../src/redact.ts`, `../../../src/shared.ts`, and `../../../src/claude/atomic.ts` for file locking.
- `services/ultrathink/obs/anomaly.ts`, `services/ultrathink/obs/audit-verify.ts`, `services/ultrathink/obs/audit-watch.ts`, `services/ultrathink/obs/fair-share.ts`, and `services/ultrathink/obs/runtime.ts` import helpers from `../../../src/shared.ts`; `services/ultrathink/obs/log.ts` imports `../../../src/redact.ts` and `./context.ts`.
- `services/ultrathink/obs/sinks/fanout.ts` imports types from `../../security/events.ts` and `../audit.ts`, and `createSinkQueue` from `./queue.ts`, whose source was not given.

## Review notes

- Check any change to record serialization, key ordering, segment naming, or retention frontiers against verification of pruned and quarantined chains, not only genesis chains.
- Check race handling where file identity, fingerprint, and acknowledged head are compared, including missing-file and replaced-file cases.
- Check sanitization and field filtering in `services/ultrathink/obs/audit.ts`, `services/ultrathink/obs/log.ts`, and the security-field allowlist in `services/ultrathink/obs/sinks/fanout.ts` whenever fields are added.
- Check bounded-state limits: anomaly keys per rule, metric series per family, span queue size, fair-share queue depth, and the one-day forecast ring.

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
