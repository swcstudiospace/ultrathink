<!-- openwiki:v1 {"module":"src/mcp","sourcesHash":"244c713410356f3564c01598e7449f09dd3525581f4c241027379531d002add6","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["src/mcp/cli.ts","src/mcp/client.ts","src/mcp/notion-db.ts","src/mcp/oauth.ts","src/mcp/openrouter-key.ts","src/mcp/providers.ts","src/mcp/redirect.ts","src/mcp/relay.ts","src/mcp/sse.ts","src/mcp/store.ts"]} -->
# src/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the `ultrathink-mcp` command and supporting clients for serving, checking, authenticating, and onboarding remote MCP providers.

## Interface

`src/mcp/cli.ts` exports `main`, `initMain`, `runInit`, `parseInitArgs`, `checkOne`, `shipReviewerStatus`, `cleanKey`, `keyFromEnvFile`, `feedLoginInput`, and `prepareRedirect`; `main` dispatches `serve`, `check`, `auth status|set-key|login|logout`, `track complete`, `session mark`, `notion init`, and `init`. `src/mcp/client.ts` exports `createMcpClient`, `createMcpClientIfCredentialed`, `hasUsableCredential`, `loginHint`, and `MAX_TOOL_PAGES`. `src/mcp/oauth.ts` exports `beginLogin`, `completeLogin`, `resolveAuthHeader`, `recoverUnauthorized`, `setApiKey`, `logout`, and `status`. `src/mcp/notion-db.ts` exports template parsing/loading, DDL generation, `notionPageId`, `initTaskGraphDatabase`, and `writeNotionConfig`. `src/mcp/providers.ts` exports provider tables and endpoint, reviewer, and config-file helpers. `src/mcp/relay.ts` exports `createRelay` and `runStdioRelay`; `src/mcp/redirect.ts` exports redirect planning and Tailscale mount helpers; `src/mcp/sse.ts` exports `createSseParser`; `src/mcp/store.ts` exports `storePath`, `readStore`, `writeStore`, `storeStatus`, `withStoreLock`, and `StoreReadError`; `src/mcp/openrouter-key.ts` exports format and remote key checks.

## Contracts

Key-only providers are rejected for `serve`, `check`, and `login` in `src/mcp/cli.ts`, and again in `createMcpClient`. Unknown commands and malformed flags produce usage output and exit code `2`; other failures exit `1`. Clients reject calls after `close`, time out requests, reset failed initialization, and stop `tools/list` after repeated cursors or `MAX_TOOL_PAGES`. OAuth discovery requires HTTPS endpoints and matching issuer metadata in `src/mcp/oauth.ts`; callbacks require matching state unless a bare code is supplied. Store mutations re-read under lock in strict mode and write only on change. `src/mcp/relay.ts` answers each unanswered request id once, maps rate limits to `-32029`, authentication failures to `-32001`, and other upstream failures to `-32000` or `-32603`. SSE and relay inputs enforce size limits and reject control characters in identifiers and methods.

## Connections

`src/mcp/cli.ts` depends on configuration, tracking, Notion database creation, atomic file writes, and session-state helpers outside the module. `src/mcp/client.ts` and `src/mcp/cli.ts` connect through `src/mcp/relay.ts` to provider URLs in `src/mcp/providers.ts`. `src/mcp/oauth.ts`, `src/mcp/client.ts`, and `src/mcp/relay.ts` share the credential store in `src/mcp/store.ts`. `src/mcp/notion-db.ts` calls Notion tools through a `ToolCaller`. Relay, OAuth, and SSE code use bounded body readers and security validation/logging helpers.

## Review notes

Check that new providers are classified correctly as MCP or key-only in every dispatch path. Preserve credential-store locking, strict reads, owner-only file modes, token/header validation, and redacted display of URLs or keys. Verify changes to relay session recovery, pagination, timeouts, Tailscale fallback, and callback handling against both success and failure paths. Any change to Notion template validation, DDL, or relation statements must keep `src/mcp/notion-db.ts` template output and database creation consistent.

<!-- openwiki:generated -->

## Used by

- `hooks/flow-eval.ts`
- `scripts/onboard.ts`
- `src/decisions/cli.ts`
- `src/decisions/client.ts`
- `src/decisions/flow.ts`
- `src/decisions/gate.ts`
- `src/doctor/env-check.ts`
- `src/gateway/client.ts`
- `src/gateway/settings.ts`
- `src/hindsight/cli.ts`
- `src/hindsight/settings.ts`
- `src/host/omp.ts`
- `src/host/plan.ts`
- `src/net/http.ts`
- `src/plane/service.ts`
- `src/plane/settings.ts`
- `src/ragflow/settings.ts`
- `src/review/cli.ts`
- `src/review/openrouter.ts`
- `src/ship/cli.ts`

## Files

- `src/mcp/cli.ts`
- `src/mcp/client.ts`
- `src/mcp/notion-db.ts`
- `src/mcp/oauth.ts`
- `src/mcp/openrouter-key.ts`
- `src/mcp/providers.ts`
- `src/mcp/redirect.ts`
- `src/mcp/relay.ts`
- `src/mcp/sse.ts`
- `src/mcp/store.ts`
