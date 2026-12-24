<!-- openwiki:v1 {"module":"src/mcp","sourcesHash":"229b682f4dadd8746963a065aa2b3ac44becf439b657bb34405b6adf1e180655","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/mcp/cli.ts","src/mcp/client.ts","src/mcp/notion-db.ts","src/mcp/oauth.ts","src/mcp/openrouter-key.ts","src/mcp/providers.ts","src/mcp/redirect.ts","src/mcp/relay.ts","src/mcp/sse.ts","src/mcp/store.ts"]} -->
# src/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the `ultrathink-mcp` CLI, OAuth and API-key credential handling, MCP relay and client transport, and Notion task-graph provisioning for remote providers.

## Interface

`src/mcp/cli.ts` exports `main`, `initMain`, `runInit`, `parseInitArgs`, `prepareRedirect`, `feedLoginInput`, `cleanKey`, `keyFromEnvFile`, `checkOne`, `shipReviewerStatus`, and types `CliSeams`, `InitArgs`, `InitResult`, `InitSeams`, `InitSurface`, `ShipReviewerStatus`, plus `INIT_USAGE`; `main` dispatches `serve`, `check`, `auth status/set-key/login/logout`, `track complete`, `session mark`, `notion init`, and `init`, and runs when `import.meta.main`. `src/mcp/client.ts` exports `createMcpClient`, `createMcpClientIfCredentialed`, `hasUsableCredential`, `loginHint`, `MAX_TOOL_PAGES`, `McpClient`, and `McpClientDeps`; `src/mcp/cli.ts` and `src/mcp/notion-db.ts` consumers call it for tool calls. `src/mcp/oauth.ts` exports `beginLogin`, `completeLogin`, `setApiKey`, `logout`, `resolveAuthHeader`, `recoverUnauthorized`, `status`, `AuthDeps`, `PendingLogin`, and `ProviderStatus`, called by `src/mcp/cli.ts`, `src/mcp/client.ts`, and `src/mcp/relay.ts` via injected auth callbacks. `src/mcp/store.ts` exports `storePath`, `readStore`, `writeStore`, `storeStatus`, `withStoreLock`, `StoreReadError`, and credential types. `src/mcp/providers.ts` exports provider tables `MCP_PROVIDERS`, `PROVIDERS`, `MCP_PROVIDER_IDS`, guards `isProviderId`/`isMcpProviderId`, `validateMcpUrl`, `parseMcpEndpoint`, `waitForMcpEndpoint`, reviewer and endpoint file writers/readers, and `USER_AGENT`. `src/mcp/relay.ts` exports `createRelay`, `runStdioRelay`, `RelayAuth`, `RelayOptions`, and `RelayDeadlines`. `src/mcp/redirect.ts` exports `planRedirect`, `mountTailscale`, `unmountTailscale`, `readTailscaleDns`, `parseSshConnection`, `isRemoteSession`, `defaultRun`, `RedirectPlan`, and `Run`. `src/mcp/notion-db.ts` exports `taskGraphTemplate`, `parseTaskGraphTemplate`, `loadTaskGraphTemplate`, `taskGraphDdl`, `taskGraphRelationStatements`, `notionPageId`, `initTaskGraphDatabase`, `writeNotionConfig`, and `BUNDLED_TASK_GRAPH_TEMPLATE_PATH`. `src/mcp/openrouter-key.ts` exports `checkOpenRouterKeyFormat`, `verifyOpenRouterKey`, and `OPENROUTER_KEY_URL`. `src/mcp/sse.ts` exports `createSseParser`.

## Contracts

Key-only providers in `src/mcp/providers.ts` are rejected by `mcpProvider` in `src/mcp/cli.ts` and by `createMcpClient` in `src/mcp/client.ts` before relaying; `setApiKey` in `src/mcp/oauth.ts` rejects providers without `apiKey`. `main` returns 2 for `UsageError` with usage text, 1 for other errors, and per-command codes otherwise; `check` continues across providers and returns 1 if any fail. OAuth discovery in `src/mcp/oauth.ts` requires HTTPS endpoints and issuer match, validates callback text and decoded values for control characters, bounds bodies to 1 MiB, bounds fetches under lock to 15 s, refreshes within 60 s of expiry, and marks terminal token errors as `needsLogin`. `src/mcp/store.ts` strict reads throw `StoreReadError` instead of returning empty, writes via a `0o600` temp file and rename, and `withStoreLock` uses owner identity, heartbeat, and stale takeover. `src/mcp/client.ts` rejects closed/aborted calls, times out requests, caps `tools/list` at 100 pages, and rejects repeated cursors. `src/mcp/relay.ts` validates JSON-RPC envelopes, answers requests with `-32600`, `-32700`, `-32000`, `-32001`, `-32029`, or `-32603`, caps bodies and stdin lines at 16 MiB, limits stdio concurrency to 8, retries one 401 after `unauthorized`, and re-initializes after a session 404. `src/mcp/sse.ts` throws on oversized lines/events and non-string chunks. `src/mcp/notion-db.ts` rejects templates without exactly one `Item` TITLE property, required properties, `Level` options, text `Graph ID`, or the single `Parent Item` self-relation. `src/mcp/redirect.ts` allows override redirects only for HTTPS or loopback HTTP. `src/mcp/openrouter-key.ts` treats 401/403 as final, retries other failures three times, and uses `redirect: "error"`.

## Connections

`src/mcp/cli.ts` depends on `../config.ts`, `../config/tracking.ts`, `../track/create.ts`, `../track/gateway.ts`, `../track/render.ts`, `../claude/atomic.ts`, and `../claude/state.ts`. `src/mcp/oauth.ts`, `src/mcp/relay.ts`, and `src/mcp/sse.ts` depend on security logging/validation under `services/ultrathink/security/`; `src/mcp/oauth.ts` and `src/mcp/relay.ts` also use `../net/body.ts`. `src/mcp/store.ts` uses `../resilience/sleep.ts` and `../swarm/lane.ts`. `src/mcp/cli.ts`, `src/mcp/redirect.ts`, and `src/mcp/relay.ts` use Bun APIs (`Bun.serve`, `Bun.spawnSync`, `Bun.stdin`).

## Review notes

Check provider additions update both tables in `src/mcp/providers.ts`, CLI gating, `status` in `src/mcp/oauth.ts`, and `loginHint` in `src/mcp/client.ts`. Check credential changes preserve strict-read, lock, redaction, and file-mode behaviour in `src/mcp/store.ts` and `src/mcp/oauth.ts`. Check relay changes preserve exactly-one-answer accounting, batch handling, session re-initialization, rate-limit detection, and size/time bounds. Check config writers in `src/mcp/providers.ts` and `src/mcp/notion-db.ts` keep unrelated keys and report `unchanged` without rewriting. Check template changes keep `taskGraphTemplate`, DDL, relation statements, and template validation in `src/mcp/notion-db.ts` consistent.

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
- `src/ragflow/settings.ts`
- `src/review/cli.ts`
- `src/review/openrouter.ts`
- `src/ship/cli.ts`
- `src/ship/review-hierarchy.ts`
- `src/stack/decisions.ts`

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
