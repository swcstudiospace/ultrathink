<!-- openwiki:v1 {"module":"services/ultrathink/obs (1/2)","sourcesHash":"d6be5a78bafc9c4f04de9a63a84660bb718d2dc273152c87e8f6ee782ba42204","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["services/ultrathink/obs/anomaly.ts","services/ultrathink/obs/audit-cli.ts","services/ultrathink/obs/audit-merkle.ts","services/ultrathink/obs/audit-segments.ts","services/ultrathink/obs/audit-verify.ts","services/ultrathink/obs/audit-verify.worker.ts","services/ultrathink/obs/audit-watch.ts","services/ultrathink/obs/audit.ts","services/ultrathink/obs/context.ts","services/ultrathink/obs/fair-share.ts","services/ultrathink/obs/forecast.ts","services/ultrathink/obs/log.ts","services/ultrathink/obs/metric-families.ts","services/ultrathink/obs/metrics.ts","services/ultrathink/obs/otel.ts","services/ultrathink/obs/quota.ts","services/ultrathink/obs/runtime.ts","services/ultrathink/obs/signal-anomaly.ts","services/ultrathink/obs/sinks/fanout.ts"]} -->
# services/ultrathink/obs (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the service's observability and audit infrastructure: a hash-chained audit trail with tamper detection, retention and anomaly alerting, plus structured logging, metrics, tracing, and load-admission controls.

## Interface

- `services/ultrathink/obs/audit.ts` exports `createAuditLog`, `verifyAuditFile`, `recordHashes`, `retryRead`, `auditPath`, `GENESIS_HASH`, `AUDIT_EVENTS`, and types `AuditEvent`, `AuditRecord`, `AuditLog`, `AuditLogOptions`, `AuditVerification`, `AuditFs`. `services/ultrathink/obs/audit-cli.ts` calls `auditPath`, `recordHashes`, and `verifyAuditFile` from its exported `main`; `services/ultrathink/obs/audit-verify.ts` and `services/ultrathink/obs/sinks/fanout.ts` consume `verifyAuditFile`/`retryRead` and `AuditRecord`.
- `services/ultrathink/obs/audit-merkle.ts` exports `EMPTY_ROOT`, `leafHash`, `nodeHash`, `createFrontier`, `seedFrontier`, and types `FrontierPeak`, `FrontierState`, `MerkleFrontier`, used by `services/ultrathink/obs/audit.ts`. `services/ultrathink/obs/audit-segments.ts` exports `sealedName` and `listSegments`, used by `services/ultrathink/obs/audit.ts` and `services/ultrathink/obs/audit-verify.ts`.
- `services/ultrathink/obs/audit-verify.ts` exports `chainIdentity`, `verifyObserved`, `createAuditVerifier`, `DEFAULT_VERIFY_DEADLINE_MS`, and types `VerifyRequest`, `AuditVerifier`, `AuditVerifierOptions`; `services/ultrathink/obs/audit-verify.worker.ts` calls `verifyObserved` per message. `services/ultrathink/obs/audit-watch.ts` exports `createAuditWatch` and types `Fingerprint`, `ScanReply`, `WatchAlert`, `Acknowledged`, `AuditWatch`, `AuditWatchOptions`, consumed by `services/ultrathink/obs/audit.ts` and `services/ultrathink/obs/audit-verify.ts`.
- `services/ultrathink/obs/anomaly.ts` exports `DEFAULT_ANOMALY_RULES`, `parseAnomalyRules`, `createAnomalyDetector`, and types `AnomalyRule`, `AnomalyAlert`, `AnomalyDetector`, `AnomalyDetectorOptions`.
- `services/ultrathink/obs/log.ts` exports `createLogger`, `sanitizeRequestId`, `newRequestId`, `failureLabel`, and types `Logger`, `LoggerOptions`, `LogLevel`; `services/ultrathink/obs/context.ts` exports `runWithRequestContext`, `currentRequestContext`, and type `RequestContext`, read by `services/ultrathink/obs/log.ts`.
- `services/ultrathink/obs/metrics.ts` exports `createMetrics`, `DEFAULT_BUCKETS`, and types `Metrics`, `MetricsOptions`; `services/ultrathink/obs/metric-families.ts` exports only `METRIC_FAMILIES`. `services/ultrathink/obs/otel.ts` exports `encodeOtlpTraces`, `createSpanExporter`, and types `FinishedSpan`, `SpanSink`, `SpanExporter`, `SpanExporterOptions`.
- `services/ultrathink/obs/fair-share.ts` exports `createFairShare` and types `Admission`, `FairShare`, `FairShareOptions`, `AdmitResult`, where `Admission` is referenced by `services/ultrathink/obs/context.ts`. `services/ultrathink/obs/forecast.ts` exports `createLoadHistory`, `loadLoadHistory`, `recommendedReplicas`, and type `LoadHistory`. `services/ultrathink/obs/quota.ts` exports `createAdaptiveQuota` and type `AdaptiveQuota`; `services/ultrathink/obs/signal-anomaly.ts` exports `createAnomalyDetector` and types `AnomalyOptions`, `AnomalyState`, `AnomalyDetector` — a distinct name collision with `services/ultrathink/obs/anomaly.ts`.
- `services/ultrathink/obs/runtime.ts` exports `createInflight`, `createDrainState`, `createRuntimeProbe`, and types `Inflight`, `DrainState`, `RuntimeSample`, `RuntimeProbe`, `RuntimeProbeOptions`. `services/ultrathink/obs/sinks/fanout.ts` exports `createAuditStreams` and types `AuditStreams`, `AuditStreamsOptions`.

## Contracts

- `services/ultrathink/obs/audit.ts` chains records as `sha256(prev + "\n" + canonical({seq, ts, event, prev, fields}))` with sorted keys; `checkLine` rejects non-canonical serialization, wrong key set, non-integer or out-of-sequence `seq`, non-hex `prev`/`hash`, hash mismatch, and non-primitive fields. Anchors must match the Merkle frontier root through the preceding record. Pruned chains require a retention record whose frontier size equals `head.seq - 1`, otherwise verification fails with `brokenAt: 0` or `1`. `createAuditLog` throws on invalid options and on unreadable-at-startup chains; `record` drops reserved `audit_anchor`/`audit_retention_pruned` events and reports drops via `onError`.
- `services/ultrathink/obs/audit-merkle.ts` throws `TypeError` for any hash that is not 64 lowercase hex; `seedFrontier` also rejects non-safe-integer `leafCount`, wrong peak count, non-decreasing heights, or heights that are not exactly the set bits of `leafCount`.
- `services/ultrathink/obs/audit-segments.ts` lists only names where `sealedName(first, last)` reproduces the filename and `last >= first`; a missing directory yields `[]`, other `readdirSync` failures throw.
- `services/ultrathink/obs/audit-verify.ts` returns `"raced"` when the chain identity differs before/after scanning or does not start with the observed inode; stat/list failures return a failed `ScanReply`, not a throw from `verifyObserved`. `createAuditVerifier` serialises requests through a queue, rejects on worker error/timeout/dispatch failure, terminates the failed worker, and resolves `"raced"` after `close()`.
- `services/ultrathink/obs/audit-watch.ts` throws `RangeError` unless `intervalMs` is an integer 100..1000 and `fullScanEveryTicks` is a positive integer; alerts fire once per distinct `reason`, and `onRecover` fires once when a standing alert clears.
- `services/ultrathink/obs/anomaly.ts` throws `RangeError` for non-array input, unknown fields, empty/duplicate names, audit-own events, non-integer `count` 1..10000, non-integer `windowSec` 1..86400, or non-scalar `where` values. Audit-own events are never counted; grouped events missing the `groupBy` field are skipped; a key alerts at most once per window.
- `services/ultrathink/obs/audit-cli.ts` exits 0 on success, 1 on a broken chain or failed `--expect`, and 2 on usage errors including malformed `--expect` (pattern `^([1-9][0-9]*):([0-9a-f]{64})$` plus safe-integer check).
- `services/ultrathink/obs/fair-share.ts` throws `RangeError` on invalid `capacity`, `reserve`, `perPrincipalMax`, `queue.depth`, or `queue.waitMs`; `blockedBy` checks `capacity`, then `reserved`, then `principal`, owner exempt from the latter two. Release handles are idempotent. `services/ultrathink/obs/quota.ts` and `services/ultrathink/obs/signal-anomaly.ts` and `services/ultrathink/obs/runtime.ts` (`createInflight`, `createRuntimeProbe`) and `services/ultrathink/obs/forecast.ts` (`recommendedReplicas`) similarly throw `RangeError`/`TypeError` on invalid construction arguments, and ignore non-finite samples where coded to do so.
- `services/ultrathink/obs/metrics.ts` silently ignores non-finite or negative inputs, drops series beyond `maxSeriesPerMetric` and kind-conflicting families while incrementing `ultrathink_metrics_dropped_total`. `services/ultrathink/obs/otel.ts` throws `RangeError` for non-positive `maxQueue`/`maxBatch`/`timeoutMs`, drops spans on a full queue or closed exporter, and drops failed batches without retry.

## Connections

- `services/ultrathink/obs/audit.ts` depends on `node:crypto`, `node:fs`, `node:path`, `./audit-merkle.ts`, `./audit-segments.ts`, `./audit-watch.ts` (type only), `../../../src/redact.ts` (`redactSecrets`), `../../../src/shared.ts` (`isRecord`), and `../../../src/claude/atomic.ts` (`withFileLock`, `LockTimeoutError`).
- `services/ultrathink/obs/audit-verify.ts` depends on `node:fs`, `../../../src/shared.ts` (`platformTimers`), `./audit.ts`, `./audit-segments.ts`, `./audit-watch.ts` (type only), and `./log.ts`; `services/ultrathink/obs/audit-watch.ts` depends only on `../../../src/shared.ts` (`platformTimers`).
- `services/ultrathink/obs/anomaly.ts` depends on `../../../src/shared.ts` (`isRecord`, `isScalar`); `services/ultrathink/obs/fair-share.ts` on `../../../src/shared.ts` (`platformTimers`, `TimerPort`) and `../security/events.ts` (type only); `services/ultrathink/obs/runtime.ts` on `../../../src/shared.ts` and `./log.ts`; `services/ultrathink/obs/log.ts` on `node:crypto`, `../../../src/redact.ts`, and `./context.ts`; `services/ultrathink/obs/context.ts` on `node:async_hooks` and `./fair-share.ts` (type only).
- `services/ultrathink/obs/sinks/fanout.ts` depends on `../../security/events.ts` (type only), `../audit.ts` (type only), `./queue.ts`, and `./types.ts` — the latter two are referenced but not shown here. `services/ultrathink/obs/otel.ts`, `services/ultrathink/obs/metrics.ts`, `services/ultrathink/obs/metric-families.ts`, `services/ultrathink/obs/forecast.ts`, `services/ultrathink/obs/quota.ts`, `services/ultrathink/obs/signal-anomaly.ts`, and `services/ultrathink/obs/audit-segments.ts` use only Node builtins or no imports.

## Review notes

- In `services/ultrathink/obs/audit.ts`, check any change to `canonical`, `hashRecord`, `RECORD_KEYS`, or `checkLine` against existing files on disk: verification rejects lines that are not the exact writer serialization. Check `scanChain` pruned-prefix handling, `resolvePrunedPrefix` frontier-size checks, and anchor-root checks together — weakening one can make a truncated chain verify.
- In `services/ultrathink/obs/audit.ts`, check `underLock` reentrancy, `appendData` truncate-on-failure rollback using the under-lock size, `seal` naming via `activeFirst`/`seq`, and `prune` writing every retention record before the first `unlinkSync`.
- In `services/ultrathink/obs/audit-verify.ts` and `services/ultrathink/obs/audit-watch.ts`, check identity/`raced` handling, the single-scan-in-flight guard, the `epoch` invalidation on missing files, and that fingerprint matches never clear a standing alert — only a healthy full scan does.
- In `services/ultrathink/obs/log.ts` and `services/ultrathink/obs/audit.ts`, the secret-key patterns are duplicated source text; check both copies when adding a secret shape, plus the `TOKEN_COUNT_KEY` exception in `services/ultrathink/obs/log.ts` and clipping/depth/array/key caps in both sanitizers.
- In `services/ultrathink/obs/metrics.ts`, check label sanitisation collisions, the `le` reservation for histograms, and the series cap; in `services/ultrathink/obs/metric-families.ts`, any new emitted family must be added to the closed list.
- In `services/ultrathink/obs/fair-share.ts`, check queue expiry/abort removal, `admitWaiters` priority order, and that `report` fires once per refusal/expiry; in `services/ultrathink/obs/sinks/fanout.ts`, check that `SECURITY_FIELDS` still excludes `details` and `userAgent`.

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
