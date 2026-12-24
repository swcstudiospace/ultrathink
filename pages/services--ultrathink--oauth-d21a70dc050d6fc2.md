<!-- openwiki:v1 {"module":"services/ultrathink/oauth","sourcesHash":"11fff42de436c9dd412e73d82883df00cd9906b1e30236486e326bf3a805bde1","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["services/ultrathink/oauth/oauth.ts"]} -->
# services/ultrathink/oauth

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the OAuth 2.1 authorization-code flow with PKCE for the MCP endpoint in `services/ultrathink/oauth/oauth.ts`.

## Interface

- `createOAuth(options: OAuthOptions)` returns an `OAuth` object configured with `origin`, `stateDir`, `auth`, optional `now`, `redirectOrigins`, `maxClients`, `schedule`, `audit`, and `logger`.
- `OAuth` exposes `resource`, `resourceMetadataUrl`, `protectedResourceMetadata()`, `authorizationServerMetadata()`, `register()`, `authorize()`, `token()`, `revoke()`, `verifyAccessToken()`, `classifyBearer()`, and `clientIdForAccessToken()`.
- Also exported are `DEFAULT_REDIRECT_ORIGINS`, `normalizeOrigins()`, `writeFileDurably()`, `DurableFs`, `OAuthOptions`, and `OAuth`.
- No external callers are shown in the given source; within it, `createOAuth` wires the returned handlers to an internal store, limiters, and a periodic sweep.

## Contracts

- Registration accepts only public clients: `token_endpoint_auth_method` must be `none`, `response_types` only `code`, and `grant_types` a subset of `authorization_code` and `refresh_token`, defaulting to `authorization_code` when omitted.
- Redirect URIs are limited to 1–5 values of at most 2048 characters, with no fragment or credentials; non-loopback URIs must be `https` on an allowed origin, while `http` is accepted only for `localhost`, `127.0.0.1`, or `[::1]`, where the port is ignored when matching.
- Authorization requires `response_type=code`, a 43-character `code_challenge` with method `S256`, and `resource` equal to `${origin}/mcp` optionally with a trailing slash; redirects that follow include `state` when present and always `iss`.
- Pending approvals expire after 10 minutes, authorization codes after 60 seconds, access tokens after 1 hour, refresh tokens after 30 days, and a rotated refresh token is retained spent for 5 minutes.
- Secrets, codes, and tokens are stored keyed by SHA-256 digest; presenting a used code or a used refresh token revokes the whole grant, and a state-save failure after issuing tokens rolls the issuance back.
- Form parameters appearing twice, control characters, oversized bodies (8192 bytes), and unsupported values are refused with `400 invalid_request` or endpoint-specific errors; unknown clients at the token endpoint get `401 invalid_client`, while `revoke` always answers `200` and only revokes when an empty or matching `client_id` is supplied.
- Pending requests are capped at 200 total and 5 per client; clients are capped at `maxClients` (default 200), and per-IP and per-client fixed-window rate limits return `429` with `Retry-After`.
- An invalid `scope` is dropped rather than refusing the authorization request; metadata and JSON responses carry `no-store` headers, and metadata overrides that with `public, max-age=3600`.

## Connections

- `../auth/auth.ts` provides `Auth` (`signApproval`, `verifyApproval`, `newApprovalNonce`, `login`, `allowApprovalAttempt`), `ApprovalProof`, and `MAX_PASSWORD_CHARS`.
- `../obs/audit.ts` and `../obs/log.ts` provide `AuditEvent`, `createLogger`, `failureLabel`, and `Logger`; audit sink exceptions are swallowed, and security refusals are recorded via `getSecurityLogger` from `../security/events.ts` without the refused value.
- `../security/body.ts` (`readBodyPrefix`), `../security/encoding.ts` (`encodeHtml`, `encodeHtmlAttribute`), and `../security/validation.ts` (`ArrayValidator`, `ObjectValidator`, `StringValidator`) bound and check input and escape HTML output.
- Node built-ins `node:crypto`, `node:fs`, and `node:path` provide hashing, constant-time comparison, random secrets, and the durable store file `oauth.json` under `stateDir`, written via a randomly named temp file, `fsync`, rename, and directory `fsync`.

## Review notes

- Check any change to TTL, cap, or limiter constants against the pending, code, token, grant, and client pruning rules that depend on them, including idle eviction that protects granted clients and clients with pending or in-progress approvals.
- Verify redirect changes preserve the loopback port exception, the per-response `form-action` origin in consent pages, and HTML escaping of the client-supplied name and redirect origin.
- Verify persisted pending requests are still rejected unless their timing fields and approval signature verify, and that nonce comparison and PKCE comparison stay length-checked and constant-time.
- Check that failure paths after `persist()` still undo token issuance, restore prior timestamps, and revoke grants on code or refresh-token reuse, and that the sweeper still stops when no pending requests remain.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/routes/router.ts`

## Files

- `services/ultrathink/oauth/oauth.ts`
