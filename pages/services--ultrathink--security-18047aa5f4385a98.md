<!-- openwiki:v1 {"module":"services/ultrathink/security","sourcesHash":"79d6a4f9b2ab6c5da33d104b0820bdcac7d4d3af3d88e85b0afeed1de5198a2b","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["services/ultrathink/security/body.ts","services/ultrathink/security/encoding.ts","services/ultrathink/security/events.ts","services/ultrathink/security/headers.ts","services/ultrathink/security/http1-response.ts","services/ultrathink/security/identity.ts","services/ultrathink/security/index.ts","services/ultrathink/security/mtls.ts","services/ultrathink/security/outbound-fetch.ts","services/ultrathink/security/validation.ts"]} -->
# services/ultrathink/security

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements bounded body handling, output encoding, validation, security headers, event logging, peer identity, mTLS serving, and pinned outbound HTTPS for `services/ultrathink`.

## Interface

`services/ultrathink/security/index.ts` re-exports only `services/ultrathink/security/headers.ts`, `services/ultrathink/security/validation.ts`, `services/ultrathink/security/encoding.ts`, `services/ultrathink/security/events.ts`, and `services/ultrathink/security/body.ts`; the remaining files are imported by path.

- `services/ultrathink/security/body.ts`: `readBodyPrefix`, `readBodyText`, `readJsonBody` over a `Response`, byte `limit`, and optional `AbortSignal`.
- `services/ultrathink/security/encoding.ts`: `encodeHtml`, `encodeHtmlAttribute`, `encodeJavaScript`, `encodeJson`, `encodeUrl`, `encodeFormUrl`, `encodeCss`, `quoteSqlIdentifier`, `escapeShellArg`, `escapeLdapDn`, `escapeLdapFilter`, `escapeXPath`, `encodeCsvField`, `encodeCsvRow`, `sanitizeInput`, `stripHtmlTags`, `truncateString`, `safeForLogging`, `OutputContext`, `encodeForContext`, `encodeObjectForContext`.
- `services/ultrathink/security/events.ts`: `SecurityEventType`, `SecurityEvent`, `SecurityEventLogger`, `ConsoleSecurityEventLogger`, `StreamingSecurityEventLogger`, `getSecurityLogger`, `setSecurityLogger`, `createSecurityEvent`, `logSecurityEvent`, plus a default export omitting `StreamingSecurityEventLogger`.
- `services/ultrathink/security/headers.ts`: `SecurityHeadersConfig`, `buildSecurityHeaders`, `createSecurityHeadersMiddleware`, `createCspWithNonce`, `generateNonce`, `ULTRATHINK_SECURITY_HEADERS`.
- `services/ultrathink/security/http1-response.ts`: `Http1Sink`, `Http1Parser`, `createHttp1Parser(sink, {maxHeaderBytes})`.
- `services/ultrathink/security/identity.ts`: `RouteGroup`, `IdentityResult`, `identityFromUriSans`, `authorize`, `isEdgeIdentity`.
- `services/ultrathink/security/mtls.ts`: `MAX_CONNECTIONS`, `MTLS_MIN_BUN`, `MtlsServerOptions`, `MtlsPeer`, `MtlsHandler`, `MtlsServer`, `peerIdentity`, `writeResponse`, `bunAtLeast`, `assertMtlsRuntime`, `startMtlsServer`.
- `services/ultrathink/security/outbound-fetch.ts`: `OutboundFetchPolicy`, `OutboundFetchCode`, `OutboundFetchResult`, `GuardedFetch`, `PinnedHttpsTarget`, `OutboundTransportEvents`, `OutboundFetchDeps`, `runningRuntimeVersion`, `outboundFetchRuntimeSupported`, `collectRawHeaders`, `createPinnedRequest`, `createOutboundFetchGuard`.
- `services/ultrathink/security/validation.ts`: `ValidationResult`, `ValidationError`, `Validator`, `StringValidator`, `NumberValidator`, `BooleanValidator`, `EmailValidator`, `UrlValidator`, `UuidValidator`, `ObjectValidator`, `ArrayValidator`, `validateRequestBody`, `commonValidators`, `validateOrThrow`, `ValidationException`.

## Contracts

`readBodyPrefix` in `services/ultrathink/security/body.ts` returns at most `limit` bytes decoded incrementally, sets `complete` only on stream end, always cancels the reader and releases its lock, and propagates abort reasons and stream errors; `readBodyText`/`readJsonBody` throw on incompleteness, the latter wrapping `JSON.parse` failures as `readJsonBody: invalid JSON (SyntaxError)`.

`createHttp1Parser` in `services/ultrathink/security/http1-response.ts` throws `RangeError` unless `maxHeaderBytes` is a positive safe integer; it accepts status 200–599, requires exactly one framing form (single `Content-Length` ≤2147483647 or single `Transfer-Encoding: chunked`), shares `maxHeaderBytes` across status-plus-headers, across chunk-size lines, and separately across trailers, calls `fail()` on violations or close before headers complete, `end(false)` on truncated bodies, and stops without a callback when `head` returns `false`.

`identityFromUriSans` in `services/ultrathink/security/identity.ts` returns `absent`/`ambiguous`/`malformed`/`foreign_trust_domain`; only an exact lowercase `spiffe:​//` ID matching the trust domain and path grammar passes. `authorize` consults a fixed table for `/edge/nginx` and `/ops/probe` only.

`createOutboundFetchGuard` in `services/ultrathink/security/outbound-fetch.ts` throws `RangeError` unless policy values are positive safe integers and otherwise resolves `{ok:false, code}` for unsupported runtime, invalid target, DNS failure, refused address, pin mismatch, non-200 status, invalid or oversized body, timeout, abort, or busy admission; only status 200 with fatal UTF-8 decoding resolves `ok:true`.

## Connections

`services/ultrathink/security/events.ts` and `services/ultrathink/security/mtls.ts` depend on `../obs/log.ts`; `services/ultrathink/security/mtls.ts` also uses `../../../src/redact.ts`, `node:fs`, `node:http`, `node:tls`, and `./identity.ts`. `services/ultrathink/security/outbound-fetch.ts` uses `node:dns/promises`, `node:net`, `node:tls`, `./events.ts`, `./http1-response.ts`, and `bunAtLeast` from `./mtls.ts`. Both server and fetch paths read the global `Bun.version`.

## Review notes

Check byte accounting before decoding, lock release on every exit, and abort-listener removal in `services/ultrathink/security/body.ts`; replacement order and unhandled characters in `services/ultrathink/security/encoding.ts`; header precedence and the report-only default in `services/ultrathink/security/headers.ts`; partition-independent parsing and trailer rejection in `services/ultrathink/security/http1-response.ts`; address classification, pin comparison, and zombie/inflight release in `services/ultrathink/security/outbound-fetch.ts`; deadline arming/disarming and connection accounting in `services/ultrathink/security/mtls.ts`; extra-key handling in `services/ultrathink/security/validation.ts`; and severity filtering plus sink-failure throttling in `services/ultrathink/security/events.ts`.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/auth/auth.ts`
- `services/ultrathink/auth/penalty.ts`
- `services/ultrathink/mcp/mcp.ts`
- `services/ultrathink/oauth/oauth.ts`
- `services/ultrathink/obs/fair-share.ts`
- `services/ultrathink/obs/sinks/fanout.ts`
- `services/ultrathink/obs/sinks/http.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/server.ts`
- `src/host/grokbot.ts`
- `src/mcp/oauth.ts`
- `src/mcp/relay.ts`
- `src/mcp/sse.ts`

## Files

- `services/ultrathink/security/body.ts`
- `services/ultrathink/security/encoding.ts`
- `services/ultrathink/security/events.ts`
- `services/ultrathink/security/headers.ts`
- `services/ultrathink/security/http1-response.ts`
- `services/ultrathink/security/identity.ts`
- `services/ultrathink/security/index.ts`
- `services/ultrathink/security/mtls.ts`
- `services/ultrathink/security/outbound-fetch.ts`
- `services/ultrathink/security/validation.ts`
