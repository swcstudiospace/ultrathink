<!-- openwiki:v1 {"module":"services/ultrathink/oauth","sourcesHash":"df196223bd71e288c9081970b7447eabd8ae705044a822dd589d7015690713a9","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["services/ultrathink/oauth/oauth.ts"]} -->
# services/ultrathink/oauth

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`services/ultrathink/oauth/oauth.ts` implements the OAuth 2.1 authorization-code flow with PKCE for the MCP endpoint, including discovery, dynamic client registration, token issuance and rotation, revocation, and bearer-token verification.

## Interface

- Exports `createOAuth(options: OAuthOptions): OAuth`, `normalizeOrigins`, `writeFileDurably`, types `OAuthOptions`, `OAuth`, `DurableFs`, and constant `DEFAULT_REDIRECT_ORIGINS` (`[link removed]`, `[link removed]`, `[link removed]`, `[link removed]`).
- `OAuthOptions` requires `origin`, `stateDir`, and `auth: Auth`; optional `now`, `redirectOrigins`, `maxClients` (default 200), `schedule`, `audit`, and `logger`. No external callers are shown in the given source.
- Returned `OAuth` exposes `resource` (`${origin}/mcp`), `resourceMetadataUrl`, `protectedResourceMetadata()`, `authorizationServerMetadata()`, `register(req, ip?)`, `authorize(req, ip)`, `token(req, ip?)`, `revoke(req, ip?)`, `verifyAccessToken(token)`, `classifyBearer(token)`, and `clientIdForAccessToken(token)`.
- `authorize` dispatches `GET` to consent creation and other methods to the POST handler (approve or `action=poll`). `token` dispatches on `grant_type` to code exchange or refresh rotation.

## Contracts

- Only SHA-256 digests (`digest()`) of codes and tokens are used as store keys; raw values are returned once at issuance. Secrets are `prefix + randomBytes(32)` base64url.
- Redirect URIs: 1–5 at registration, no fragment or userinfo, `https` only on `allowedRedirectOrigins` or `http` on `localhost`/`127.0.0.1`/`[::1]`; matching is exact except loopback port is ignored. PKCE requires `S256` and a 43-char challenge; verifiers must match `VERIFIER_PATTERN` and are compared with `timingSafeEqual`.
- TTLs: code 60s, access 1h, refresh 30 days, pending 10 min. Limits: 200 pending total, 5 per client, sweep every 30s when a scheduler exists. Rate limits per IP: register 10/hour, authorize 30/min, token 60/min plus 30/min per `client_id`, revoke 60/min; limiter table evicts expired then oldest entries.
- Code exchange and refresh require the issuing client, a live grant whose `clientId`/`resource` match the record, and `resource` equal to `resource` or `resource/` when presented. A used code or used refresh token revokes the whole grant (`revokeGrant` deletes grant, all its tokens, and its codes). Refresh is refused with 429 once a grant holds `MAX_SPENT_REFRESH_RECORDS` (1440) unexpired spent records.
- If `persist()` throws after tokens are issued, the code/refresh record's `used` flag is restored, issued tokens are removed via `undo`, grant `lastUsedAt` is restored, and a 500 `server_error` is returned. `verifyAccessToken` additionally requires `record.resource === resource` and consistent client/grant records; `classifyBearer` returns `absent` for `null`/empty.
- Forms reject duplicate parameters and control characters via `formRefusal`/`checkedFields`; bodies over 8192 bytes or with oversized `Content-Length` are refused through `readBodyText`.
- `revoke` always returns 200 for a well-formed request, revoking the whole grant when the token exists and a named `client_id` matches; unsaved revocations are re-persisted on a retry before the 200.

## Connections

- Depends on `../auth/auth.ts` (`Auth`, `ApprovalProof`, `MAX_PASSWORD_CHARS`) for password login, approval-attempt limiting, approval nonce/sign/verify; `../obs/audit.ts` and `../obs/log.ts` for audit events and logging; `../security/body.ts`, `../security/encoding.ts`, `../security/events.ts`, `../security/validation.ts` for bounded body reads, HTML encoding, validation-failure logging, and validators.
- Uses Node `crypto`, `fs`, and `path`; persists to `oauth.json` under `stateDir` via `writeFileDurably` (exclusive temp file, fsync, rename, directory fsync). `loadStore` opens with `O_NOFOLLOW`, sets mode `0o600`, moves unparseable or misshapen content to `<​path>.corrupt-<​stamp>` and starts empty, and rethrows other read errors.

## Review notes

- Check any TTL, cap, or `prune()` change against spent-refresh retention: pruning tokens early removes reuse detection, and pruning grants/clients is gated on live codes/tokens, pending requests, and `approving` state.
- Check pending-request restore and `findPending`: signature verification via `auth.verifyApproval`, `expiresAt === createdAt + PENDING_TTL_MS`, and nonce comparison must stay consistent between `tickApproval`, `proofOf`, and persisted records.
- Check redirect and CSP changes together: `consentPage` derives `form-action` from the redirect origin (scheme-only for `[::1]`), and all dynamic values pass through `encodeHtml`/`encodeHtmlAttribute`.
- Note the asymmetry that `clientIdForAccessToken` checks only kind and expiry, unlike `verifyAccessToken`; confirm callers' expectations before changing either.
- Verify scheduler behaviour when `now` is injected (no default sweep) and that audit-sink exceptions remain swallowed while disk failures in `sweep` only log.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/routes/router.ts`

## Files

- `services/ultrathink/oauth/oauth.ts`
