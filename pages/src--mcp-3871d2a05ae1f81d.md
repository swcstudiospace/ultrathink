<!-- openwiki:v1 {"module":"src/mcp","sourcesHash":"2b3df5ec03a56560597fc7dfa89962f94c94bebf451718cf031c550b6d168278","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["src/mcp/cli.ts","src/mcp/client.ts","src/mcp/notion-db.ts","src/mcp/oauth.ts","src/mcp/openrouter-key.ts","src/mcp/providers.ts","src/mcp/redirect.ts","src/mcp/relay.ts","src/mcp/sse.ts","src/mcp/store.ts"]} -->
# src/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the `ultrathink-mcp` CLI, its MCP client and stdio relay, OAuth and API-key credential handling, and Notion task-graph database setup.

## Interface

- `src/mcp/cli.ts`: `main`, `initMain`, `runInit`, `parseInitArgs`, `checkOne`, `shipReviewerStatus`, `cleanKey`, `keyFromEnvFile`, `feedLoginInput`, `prepareRedirect`, plus `CliSeams`, `InitSeams`, `InitArgs`, `InitResult`, `ShipReviewerStatus`, `INIT_USAGE`. `main` dispatches `serve`, `check`, `track complete`, `session mark`, `notion init`, `init`, and `auth status|set-key|login|logout`; `if (import.meta.main)` calls it.
- `src/mcp/client.ts`: `createMcpClient`, `createMcpClientIfCredentialed`, `hasUsableCredential`, `loginHint`, `MAX_TOOL_PAGES`, `McpClient`. `src/mcp/cli.ts` calls it for `check` and Notion creation; it satisfies `ToolCaller` from `src/track/create.ts`.
- `src/mcp/oauth.ts`: `beginLogin`, `completeLogin`, `setApiKey`, `logout`, `resolveAuthHeader`, `recoverUnauthorized`, `status`, plus `AuthDeps`, `PendingLogin`, `ProviderStatus`. Called by `src/mcp/cli.ts`, `src/mcp/client.ts`, and the relay auth closures built in `src/mcp/cli.ts`.
- `src/mcp/providers.ts`: `MCP_PROVIDERS`, `PROVIDERS`, `MCP_PROVIDER_IDS`, `isProviderId`, `isMcpProviderId`, `notMcpServer`, `validateMcpUrl`, `parseMcpEndpoint`, `waitForMcpEndpoint`, `validateInitReviewer`, `shipReviewerForInit`, `writeMcpEndpointFile`, `readMcpEndpointFile`, `writeInitReviewerFile`, `readInitReviewerFile`, `USER_AGENT`, and provider/endpoint types.
- `src/mcp/relay.ts`: `createRelay`, `runStdioRelay`, `RelayAuth`, `RelayOptions`, `RelayDeadlines`. `src/mcp/client.ts` uses `createRelay`; `src/mcp/cli.ts` uses `runStdioRelay` for `serve`.
- `src/mcp/notion-db.ts`: `taskGraphTemplate`, `parseTaskGraphTemplate`, `loadTaskGraphTemplate`, `taskGraphDdl`, `taskGraphRelationStatements`, `notionPageId`, `initTaskGraphDatabase`, `writeNotionConfig`, `BUNDLED_TASK_GRAPH_TEMPLATE_PATH`, `TaskGraphTemplate`, `TaskGraphDatabase`.
- `src/mcp/openrouter-key.ts`: `checkOpenRouterKeyFormat`, `verifyOpenRouterKey`, `OPENROUTER_KEY_URL`, `KeyCheck`, `VerifyDeps`; `src/mcp/redirect.ts`: `planRedirect`, `mountTailscale`, `unmountTailscale`, `readTailscaleDns`, `parseSshConnection`, `isRemoteSession`, `defaultRun`, `RedirectPlan`, `Run`; `src/mcp/sse.ts`: `createSseParser`; `src/mcp/store.ts`: `storePath`, `readStore`, `writeStore`, `storeStatus`, `withStoreLock`, `StoreReadError`, and credential types.

## Contracts

- Key-only providers (`openrouter`, `hindsight`, `ragflow`, `coderabbit`, `plane` in `src/mcp/providers.ts`) are refused by `mcpProvider` in `src/mcp/cli.ts` for `serve`/`check`/`login` and by `createMcpClient`; `provider` accepts any `ProviderId` for `set-key`/`logout`. Unknown commands and malformed flags raise `UsageError`, printed with usage, exit `2`; other errors exit `1`.
- `createMcpClient` rejects a closed client, honours caller abort, times out requests at `callTimeoutMs` (default 30,000 ms), resets a failed `initialize` so it can retry, and `listTools` throws after 100 pages or on a repeated cursor. `unwrapToolResult` throws on `isError`, prefers `structuredContent`, and JSON-parses text content when possible.
- OAuth in `src/mcp/oauth.ts` requires https for issuer, authorization, token, and registration endpoints and an exact issuer match; token, header, callback, decoded callback values, and provider ids are validated for length and control characters via `StringValidator`. `completeLogin` throws on provider error, state mismatch unless the input is a bare code, or a missing code. Expired tokens refresh only inside `mutateStore`; terminal token errors set `needsLogin`.
- `src/mcp/store.ts` `readStore` is lenient unless `strict: true`, where only `ENOENT` yields an empty store and other failures throw `StoreReadError`. `writeStore` writes a temp file at mode `0o600` and renames it. `withStoreLock` uses a directory lock with owner token, heartbeat, stale takeover only when the holder is provably gone or the lock is older than `staleMs`, and a wait deadline.
- `src/mcp/relay.ts` validates JSON-RPC envelopes, answers refused requests with `-32600` only when they await an answer, retries once after a recovered `401`, re-initializes once on a `404` with a previously used session, maps rate limits to `-32029`, `401` to `-32001`, and other upstream failures to `-32000`/`-32603`. Bodies and SSE events are capped at 16 MiB; `runStdioRelay` caps in-flight messages at 8 and refuses over-long lines whole.
- `src/mcp/cli.ts` `trackComplete` returns `0` when tracking is disabled or unconfigured, `1` for an unreadable record, missing plan, missing credentials, or a replaced plan; `updateRecord` holds `withFileLock` across the JSON write and its `.xml` sidecar. `notionInit` and `runInit` report per-surface `configured|unchanged|skipped|failed`; `runInit` returns `1` if any surface failed.

## Connections

`src/mcp/cli.ts` depends on `../config.ts`, `../config/tracking.ts`, `../track/create.ts`, `../track/gateway.ts`, `../track/render.ts`, `../claude/atomic.ts`, and `../claude/state.ts`. `src/mcp/client.ts`, `src/mcp/relay.ts`, and `src/mcp/oauth.ts` depend on each other and on `src/mcp/providers.ts` and `src/mcp/store.ts`; `src/mcp/relay.ts` and `src/mcp/sse.ts` use `../../services/ultrathink/security/events.ts` and `../../services/ultrathink/security/validation.ts`, and `src/mcp/relay.ts` and `src/mcp/oauth.ts` use `../net/body.ts`. `src/mcp/store.ts` uses `../resilience/sleep.ts` and `../swarm/lane.ts`; `src/mcp/openrouter-key.ts` uses `../resilience/sleep.ts`.

## Review notes

- Check any provider-table change against the `mcpProvider`/`provider` split, `loginHint`, `status`, and `shipReviewerStatus`, which reads only the user config layer.
- Check lock changes in `src/mcp/store.ts` and `src/mcp/cli.ts` together: strict reads, checkpoint writes, sidecar writes, and the 120-second `session mark` timeout all assume the same read-modify-write discipline.
- Check relay changes for exactly one answer per request id, including batches, notifications, responses, `202` replies, and stream failures.
- Check template changes in `src/mcp/notion-db.ts` against `parseTaskGraphTemplate`, `taskGraphDdl`, and `taskGraphRelationStatements` together, since all three re-validate the same template.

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
