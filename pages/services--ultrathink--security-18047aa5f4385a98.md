<!-- openwiki:v1 {"module":"services/ultrathink/security","sourcesHash":"3fe2bfea531b208c1d5f3920e2ea64f7f41f12e9032e0c22c7871bf5df02aa21","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["services/ultrathink/security/body.ts","services/ultrathink/security/encoding.ts","services/ultrathink/security/events.ts","services/ultrathink/security/headers.ts","services/ultrathink/security/http1-response.ts","services/ultrathink/security/identity.ts","services/ultrathink/security/index.ts","services/ultrathink/security/mtls.ts","services/ultrathink/security/outbound-fetch.ts","services/ultrathink/security/validation.ts"]} -->
# services/ultrathink/security

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides security primitives for the ultrathink service, including bounded body reading, output encoding, validation, security headers, event logging, certificate identity, mTLS, strict HTTP/1.1 parsing, and pinned outbound fetching.

## Interface

- `services/ultrathink/security/body.ts` exports `readBodyPrefix`, `readBodyText`, and `readJsonBody`; the latter two call `readBodyPrefix`.
- `services/ultrathink/security/encoding.ts` exports contextual encoders including `encodeHtml`, `encodeHtmlAttribute`, `encodeJavaScript`, `encodeJson`, `encodeUrl`, `encodeFormUrl`, `encodeCss`, `quoteSqlIdentifier`, `escapeShellArg`, `escapeLdapDn`, `escapeLdapFilter`, `escapeXPath`, `encodeCsvField`, `encodeCsvRow`, `sanitizeInput`, `stripHtmlTags`, `truncateString`, and `safeForLogging`, plus `OutputContext`, `encodeForContext`, and `encodeObjectForContext`. `encodeForContext` dispatches to the individual encoders.
- `services/ultrathink/security/events.ts` exports `SecurityEventType`, `SecurityEvent`, `SecurityEventLogger`, `ConsoleSecurityEventLogger`, `StreamingSecurityEventLogger`, `getSecurityLogger`, `setSecurityLogger`, `createSecurityEvent`, and `logSecurityEvent`; its default export omits `StreamingSecurityEventLogger`. The singleton logger is replaced through `setSecurityLogger`.
- `services/ultrathink/security/headers.ts` exports `SecurityHeadersConfig`, `buildSecurityHeaders`, `createSecurityHeadersMiddleware`, `createCspWithNonce`, `generateNonce`, and `ULTRATHINK_SECURITY_HEADERS`.
- `services/ultrathink/security/http1-response.ts` exports `Http1Sink`, `Http1Parser`, and `createHttp1Parser`.
- `services/ultrathink/security/identity.ts` exports `RouteGroup`, `IdentityResult`, `identityFromUriSans`, `authorize`, and `isEdgeIdentity`.
- `services/ultrathink/security/mtls.ts` exports `MAX_CONNECTIONS`, `MtlsServerOptions`, `MtlsPeer`, `MtlsHandler`, `MtlsServer`, `peerIdentity`, `writeResponse`, `MTLS_MIN_BUN`, `bunAtLeast`, `assertMtlsRuntime`, and `startMtlsServer`.
- `services/ultrathink/security/outbound-fetch.ts` exports `OutboundFetchPolicy`, `OutboundFetchCode`, `OutboundFetchResult`, `GuardedFetch`, `PinnedHttpsTarget`, `OutboundTransportEvents`, `OutboundFetchDeps`, `runningRuntimeVersion`, `outboundFetchRuntimeSupported`, `collectRawHeaders`, `createPinnedRequest`, and `createOutboundFetchGuard`.
- `services/ultrathink/security/validation.ts` exports `ValidationResult`, `ValidationError`, `Validator`, the string, number, boolean, email, URL, UUID, object, and array validators, `validateRequestBody`, `commonValidators`, `validateOrThrow`, and `ValidationException`.
- `services/ultrathink/security/index.ts` re-exports only `headers.ts`, `validation.ts`, `encoding.ts`, `events.ts`, and `body.ts`. No external callers are shown in the given source.

## Contracts

- In `body.ts`, `readBodyPrefix` truncates decoding at `limit` bytes and returns `complete: false` when stopped by the limit; `readBodyText` and `readJsonBody` throw on incomplete reads, and `readJsonBody` wraps JSON parse failures. A null body returns empty complete text. Abort is checked before reading and rejects a pending read with the abort reason; the reader is cancelled and its lock released in `finally`.
- In `validation.ts`, validators return discriminated `ValidationResult` values rather than throwing, except `validateOrThrow`, which throws `ValidationException`. `BooleanValidator` coerces `"true"`, `"1"`, `1`, `"false"`, `"0"`, and `0`. `ObjectValidator` omits schema-failing fields, passes extra keys only when `allowExtraKeys` is set, and reports extra keys only when `strict` is also set. `validateRequestBody` defaults to a 1 MiB limit, checks declared `Content-Length` before reading, then enforces the streamed byte count.
- In `http1-response.ts`, the parser accepts `HTTP/1.0` or `HTTP/1.1` status lines with status 200–599, rejects control octets other than HTAB in reason phrases and field values, rejects obsolete line folding, requires CRLF, and fails on bare LF. Framing requires exactly one `Transfer-Encoding: chunked` with no `Content-Length`, or exactly one numeric `Content-Length` up to 2147483647. Status/header bytes, cumulative chunk-size lines, and trailers each share the configured `maxHeaderBytes` budget separately. Protocol violations and close before the header block end call `fail()`; truncated bodies call `end(false)`; `head` returning false stops without either callback.
- In `identity.ts`, zero SPIFFE candidates return `absent`, more than one returns `ambiguous`, non-canonical forms return `malformed`, and a grammatically valid but unequal trust domain returns `foreign_trust_domain`. Canonical IDs require lowercase `spiffe:​//`, no query, fragment, userinfo, or port, path length at most 256, and no `.` or `..` segments. `authorize` permits only paths present in its policy table: `/edge/nginx` for `proxied` and `health`, and `/ops/probe` for `health` and `metrics`.
- In `mtls.ts`, `startMtlsServer` requires Bun at or above `MTLS_MIN_BUN`, binds only `127.0.0.1`, validates port, timeout, and body limit, requests and rejects unauthorized client certificates, and destroys sockets whose `authorized` flag is false. Oversized request bodies receive `413` without reaching the handler; request construction failures receive `400`; handler exceptions are logged and receive `500`. Hop-by-hop and framing headers are dropped when constructing the `Request`.
- In `outbound-fetch.ts`, the guarded fetch returns result objects with explicit failure codes rather than throwing after admission, except that `createOutboundFetchGuard` throws `RangeError` for non-positive or unsafe policy limits. It accepts only HTTPS targets without credentials, refuses classified non-public addresses, pins the selected literal address, checks TLS authorization and hostname identity, accepts only status 200, accepts only identity content encoding, enforces declared and streamed byte limits, and bounds runtime by timeout, abort, `maxInflight`, and zombie admission limits.

## Connections

- `events.ts` depends on `Logger` and `createLogger` from `../obs/log.ts` and uses `crypto.getRandomValues`.
- `mtls.ts` depends on Node `fs`, `http`, `net`, and `tls`, plus `redactSecrets` from `../../../src/redact.ts`, logging from `../obs/log.ts`, and identity parsing from `identity.ts`.
- `outbound-fetch.ts` depends on Node DNS, `net`, and `tls`, plus `events.ts`, `http1-response.ts`, and `bunAtLeast` from `mtls.ts`.
- `headers.ts`, `encoding.ts`, `validation.ts`, `identity.ts`, and `http1-response.ts` have no project imports in the given source; `http1-response.ts` imports `Buffer` from `node:buffer`.

## Review notes

- Check byte-versus-character limits in `body.ts`, `validation.ts`, `mtls.ts`, and `outbound-fetch.ts`, especially multi-byte decoding at truncation boundaries.
- Check that changes to address classification, SPIFFE canonicalisation, trailer refusals, or route policy preserve the fail-closed branches and do not broaden accepted inputs.
- Check abort, close, timeout, and sink-failure paths for exactly-once terminal callbacks, reader-lock release, socket destruction, and correct in-flight or zombie accounting.
- Check header merging and custom-header overrides in `headers.ts`, and verify that new `OutputContext` values are handled in `encodeForContext`.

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
