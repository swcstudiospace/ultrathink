<!-- openwiki:v1 {"module":"services/ultrathink/obs (2/2)","sourcesHash":"b518a2b305326796eb7a116fc01dc57181297964e9c6a4b1197e876e96c19ac0","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["services/ultrathink/obs/sinks/http.ts","services/ultrathink/obs/sinks/queue.ts","services/ultrathink/obs/sinks/syslog.ts","services/ultrathink/obs/sinks/types.ts","services/ultrathink/obs/slo.ts","services/ultrathink/obs/trace.ts"]} -->
# services/ultrathink/obs (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides observability sinks, delivery queueing, SLO tracking, and W3C trace-context propagation for `services/ultrathink/obs`.

## Interface

- `services/ultrathink/obs/sinks/types.ts` exports `SinkKind` (`audit`|`alert`|`security`), `SinkEnvelope` (`kind`, `at`, `body`), `SendResult` (`{ok:true}` or `{ok:false, retryable, reason}`), and `SinkTransport` (`name`, `send(batch, signal)`).
- `services/ultrathink/obs/sinks/http.ts` exports `HttpTransportOptions`, `KafkaRestTransportOptions`, `networkFailure(err, signal)`, `createHttpTransport(opts)`, and `createKafkaRestTransport(opts)`, both factories returning a `SinkTransport`.
- `services/ultrathink/obs/sinks/queue.ts` exports `SinkEvent`, `SetTimer`, `ClearTimer`, `SinkQueueOptions`, `SinkQueue` (`enqueue`, `flush`, `depth`, `close`), and `createSinkQueue(options)`.
- `services/ultrathink/obs/sinks/syslog.ts` exports `SyslogTransportOptions`, `encodeSyslogFrame(env, hostname, appName)`, and `createSyslogTransport(opts)`. It calls `networkFailure` from `services/ultrathink/obs/sinks/http.ts`.
- `services/ultrathink/obs/slo.ts` exports `SloDefinition`, `SloTracker` (`observe`, `budget`), and `createSloTracker(definition, {maxSamples})`.
- `services/ultrathink/obs/trace.ts` exports `TraceContext`, `parseTraceparent`, `newTraceContext`, `childSpan`, `formatTraceparent`, and `traceContextFor`.

## Contracts

- `createHttpTransport` and `createKafkaRestTransport` reject URLs with embedded credentials and any protocol other than `https:` or `http:` to `127.0.0.1`/`localhost`; a present token must meet a minimum length (value redacted in the source shown) and match `[\x21-\x7e]+`. Kafka also rejects an empty `topic`. Empty batches return `{ok:true}`; JSON encoding failure returns non-retryable `encode failed`.
- In `services/ultrathink/obs/sinks/http.ts`, status 200–299 is success; 408, 425, 429, and 500–599 are retryable; all other statuses, including 3xx (requests use `redirect:"manual"`), are non-retryable. `networkFailure` returns retryable with reason `aborted` if the signal aborted, otherwise `network error: <​code|error name>`. For Kafka, a 2xx body is parsed by `classifyKafkaProduce`: unparseable or missing `offsets` is retryable; the first entry with an error decides the whole batch, mapping `Math.floor(error_code/100)` through the same status classification, and a non-numeric `error_code` is retryable. A response body over 1 MiB via `readBodyPrefix` is retryable `kafka response too large`.
- `createSinkQueue` throws `RangeError` unless `capacity`, `maxBatch`, and `maxAttempts` are positive integers and `requestTimeoutMs` is finite and positive. `enqueue` never throws; at capacity it drops the oldest waiting envelope and emits `dropped`/`overflow`, and after `close` it emits `dropped`/`closed`. The pump sends sequentially in enqueue order, starting on a microtask. Retryable results, synchronous throws, rejections, malformed results, and timeouts (abort after `requestTimeoutMs`, reason `timeout`) are retried after `backoffMs(attempt)` up to `maxAttempts` total attempts; exhaustion or a non-retryable result emits `failed` then `dropped`. A throwing `onEvent` observer is caught and ignored. `flush` resolves `true` only when empty and idle, `false` on timeout or close; `close` drops queued and in-flight work with reason `closed` and resolves idle waiters with `false`.
- `createSyslogTransport` throws on empty `host`, non-integer or out-of-range `port`, and `hostname`/`appName` failing printable-ASCII length patterns (255 and 48). `encodeSyslogFrame` emits RFC 6587 octet-counted RFC 5424 frames with PRI 134/132/130 for `audit`/`security`/`alert`, `-` for proc/message/structured-data ids, and `-` instead of a timestamp not matching the RFC3339 pattern. `send` returns success only after all bytes are written, waiting on drain for partial writes; write failure, dead link, abort, or connect failure drops the cached socket and returns retryable.
- `createSloTracker` throws `RangeError` unless `objective` is finite and in (0,1), `windowMs > 0`, and `maxSamples` is an integer ≥2. `observe` silently ignores non-finite, negative, `good > total`, or out-of-order samples; a counter decrease is treated as a reset with delta equal to the new value. Only the last `maxSamples` entries are retained. `budget` throws on `windowMs <​= 0` and returns `errorBudgetRemaining`/`burnRate` as `undefined` when the relevant total is 0.
- `parseTraceparent` never throws and returns `null` for non-strings, length >1024, fewer than four fields, version `ff`, version `00` with extra fields, non-lowercase-hex or wrong-length fields, or all-zero trace/span ids; future versions with extra fields are accepted. `formatTraceparent` always renders version `00` with flags `01`/`00`. `traceContextFor` returns a fresh sampled context with `inherited:false` when parsing fails.

## Connections

- `services/ultrathink/obs/sinks/http.ts` depends on `readBodyPrefix` from `services/ultrathink/security/body.ts` and on the global or injected `fetch`.
- `services/ultrathink/obs/sinks/queue.ts` depends on `platformTimers` and `TimerPort` from `src/shared.ts`, with injectable timers overriding the defaults.
- `services/ultrathink/obs/sinks/syslog.ts` depends on Bun `Socket`/`TCPSocketConnectOptions` types and defaults to `Bun.connect` when no socket factory is injected.
- `services/ultrathink/obs/trace.ts` depends on `randomBytes` from `node:crypto`. `services/ultrathink/obs/slo.ts` and `services/ultrathink/obs/sinks/types.ts` have no imports in the source shown.

## Review notes

- Check any change to status or Kafka error-code classification against the queue's retry/drop behaviour in `services/ultrathink/obs/sinks/queue.ts`, since transports only report `retryable` and the queue acts on it; note Kafka retries resend the whole batch.
- Verify failure `reason` strings in `services/ultrathink/obs/sinks/http.ts` and `services/ultrathink/obs/sinks/syslog.ts` still contain only status, code, or class names as constructed in the code, and that endpoint/token validation still runs at factory time.
- For `services/ultrathink/obs/sinks/queue.ts`, check `interrupt`, timer clearing, `head`/`compact` accounting, and `close` paths together; `depth()` excludes the in-flight batch.
- For `services/ultrathink/obs/sinks/syslog.ts`, check byte-length (not character-length) framing, drain/abort handling, and socket reuse after `markDead`.
- For `services/ultrathink/obs/slo.ts`, check the binary-search reference entry and pre-entry fallback in `countsOver`, and reset handling in `observe`, against window boundaries.
- For `services/ultrathink/obs/trace.ts`, check that `childSpan` does not mutate its input and that `formatTraceparent` drops flag bits other than sampled.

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

- `services/ultrathink/obs/sinks/http.ts`
- `services/ultrathink/obs/sinks/queue.ts`
- `services/ultrathink/obs/sinks/syslog.ts`
- `services/ultrathink/obs/sinks/types.ts`
- `services/ultrathink/obs/slo.ts`
- `services/ultrathink/obs/trace.ts`
