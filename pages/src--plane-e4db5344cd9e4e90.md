<!-- openwiki:v1 {"module":"src/plane","sourcesHash":"107a67213114e1cd5aaa01701478b4c0c923a99b05b92f723c2e90ffb5070fb0","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["src/plane/client.ts","src/plane/content.ts","src/plane/gsd.ts","src/plane/limiter.ts","src/plane/service.ts","src/plane/settings.ts","src/plane/test.helpers.ts","src/plane/types.ts"]} -->
# src/plane

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module writes ultrathink plans and issues to Plane projects and work items through Plane's v1 REST API.

## Interface

`src/plane/types.ts` exports `PLANE_SOURCE`, `PLANE_KEY_ENV`, `PLANE_KILL_ENV`, `PLANE_CLOUD_API`, `PLANE_CLOUD_APP`, `PLANE_GROUPS`, `PLANE_PRIORITIES`, `DEFAULT_PLANE_CONFIG`, and the `PlaneConfig`, `PlaneProject`, `PlaneState`, `PlaneWorkItem`, `PlaneWorkItemInput`, and `PlaneProjectInput` types.

`src/plane/client.ts` exports `isUuid`, `PlaneApiError`, `PlaneClientOptions`, `PlaneClient`, and `createPlaneClient`; `PlaneClient` provides `listProjects`, `createProject`, `listStates`, `listWorkItems`, `findWorkItem`, `getWorkItem`, `getWorkItemByName`, `createWorkItem`, and `updateWorkItem`. `src/plane/service.ts` exports `PlaneUsageError`, `PlaneProjectRef`, `PlaneItemRef`, `PlaneSyncItem`, `PlaneSyncResult`, `PlaneService`, `PlaneServiceOptions`, `normalizeRepo`, and `createPlaneService`; `PlaneService` provides project lookup/creation/resolution, `upsert`, `findItem`, `setColumn`, `listItems`, `board`, and `sync`. `src/plane/settings.ts` exports `PlaneResolution`, `PlaneDeps`, `planeConfigured`, `resolvePlaneKey`, and `resolvePlane`, which constructs the limiter, client, and service. `src/plane/content.ts` exports `externalId`, `textToHtml`, `itemContent`, `revisionOf`, `projectName`, `projectIdentifier`, and `numberedIdentifier`, used by `src/plane/service.ts` and `src/plane/gsd.ts`. `src/plane/limiter.ts` exports `RateLimiter`, `RateLimiterOptions`, `planeStateDir`, `rateWindowFile`, and `createRateLimiter`, used by `src/plane/settings.ts` and `src/plane/client.ts`. `src/plane/gsd.ts` exports `GsdFormatError`, `GsdBreakdown`, `readGsdMilestone`, and `gsdToSyncItems`. `src/plane/test.helpers.ts` exports `TEST_KEY`, `VirtualClock`, `PlaneBench`, `planeBench`, and `record` for tests.

## Contracts

`src/plane/client.ts` rejects non-UUID ids in project/item paths via `segment`, parses rows strictly (`id` must be a UUID; work items also need numeric `sequence_id`), filters states whose `group` is outside `PLANE_GROUPS`, and sorts states by `sequence`. Lists request 100 rows per page, require `next_cursor` to advance when `next_page_results` is true, and throw after 200 pages. Responses above 16 MiB and non-JSON success bodies produce a `PlaneApiError` with `permanent: true`. `getWorkItem`, `findWorkItem`, and `getWorkItemByName` return `undefined` only on 404; `getWorkItemByName` also returns `undefined` unless the name matches `^[A-Za-z0-9_]{1,12}-\d{1,9}$`. Requests use `redirect: "error"`, a per-request timeout combined with the caller's signal, `withRetry` with `{maxAttempts: 4, baseMs: 750, capMs: 10000}`, and `limiter.acquire` before each attempt; 429 and `x-ratelimit-remaining: 0` call `limiter.block`, and 409 errors carry `conflictId` from a record body's `id`. Error messages and retry logs pass through `redactSecrets(message, apiKey)` truncated to 240 characters in `src/plane/client.ts`.

`src/plane/content.ts` escapes `%` then `/` inside each `externalId` part, truncates over-255 ids to a 200-character head plus a 40-hex digest, clips names to 255 and descriptions to 60,000 characters, redacts title/description/footer via `redactSecrets`, and computes a 12-hex revision over name, body, and footer; `revisionOf` returns the last `ultrathink rev …` match. `projectIdentifier` caps at 10 characters, falls back to initials or `UT<​digest>`, and prefixes a leading digit with `P`; `numberedIdentifier` truncates the base so base plus suffix fits 10.

`src/plane/service.ts` throws `PlaneUsageError` for archived projects, unresolvable mapped projects, missing state groups (with `unstarted` falling back to `backlog`), and missing items in `setColumn`. `upsertItem` updates only when the revision or priority mark differs, reattaches a parent only when the stored item has none, and moves state only when `RANK[input.column] > RANK[from]`. Creates run under `locked` when `lockDir` is set; a 409 is resolved by adopting `conflictId` or a `findWorkItem` result and revising it. `sync` writes top-level items sequentially, sub-issues with concurrency 4, continues after per-item failures unless the error is an abort or a 401/403 `PlaneApiError`, and reports `complete`, `partial`, or `failed` from `missing` and `errors`.

`src/plane/limiter.ts` keeps a 60-second sliding window capped by `perMinute`, drops future-dated hits, clamps `blockedUntil` to `now + 120000`, waits `wait + 25` ms in `acquire`, and merges stored and in-memory windows when a write previously failed. `src/plane/gsd.ts` reads only `STATE.md`, `ROADMAP.md`, `REQUIREMENTS.md`, and per-milestone files under `<​root>/.planning` after `realpathSync` containment checks, rejects files over 2 MiB, and throws `GsdFormatError` when no roadmap or no matching milestone phases exist.

## Connections

`src/plane/client.ts` depends on `../net/body.ts` (`readBodyPrefix`), `../redact.ts` (`redactSecrets`), `../resilience/retry.ts`, `../resilience/sleep.ts`, and `../shared.ts` (`isRecord`). `src/plane/limiter.ts` depends on `../claude/atomic.ts` (`withFileLock`, `writeFileAtomic`) and Node `crypto`, `fs`, `os`, `path`. `src/plane/service.ts` depends on `../mcp/store.ts` (`withStoreLock`), `../resilience/sleep.ts`, and `../shared.ts` (`isAbortError`). `src/plane/settings.ts` depends on `../mcp/store.ts`, `../net/safe-url.ts` (`checkServiceUrl`), and the client, limiter, and service factories in this module. `src/plane/content.ts` depends on Node `crypto`, `../redact.ts`, and `../resilience/limits.ts` (`clip`). `src/plane/gsd.ts` depends on Node `fs` and `path`. `src/plane/test.helpers.ts` runs a loopback `Bun.serve` fake and wires the real client, limiter, and service against it.

## Review notes

Check that any new path segment still passes through `segment` or equivalent UUID validation in `src/plane/client.ts`, that new error or log strings still go through `safe`/`redactSecrets` before truncation, and that 404-to-`undefined` handling stays limited to `optional`. When changing pagination, verify the plain-array branch, cursor advancement, and the 200-page failure. When changing `src/plane/content.ts`, verify `revisionOf` still reads the last mark and that `itemContent`'s digest inputs (`name\0body\0footer`) are unchanged unless a migration is intended, since `src/plane/service.ts` compares revisions to skip writes. When changing `src/plane/service.ts`, verify forward-only movement against `RANK`, the `unstarted`→`backlog` fallback in `columnFor`, 409 adoption in `upsertItem`, and that `sync` still stops the whole run only for aborts and 401/403. When changing `src/plane/limiter.ts`, verify the stored/in-memory merge in `joined` and the `unwritten` flag so a failed write neither loses nor double-counts hits across processes. When changing `src/plane/gsd.ts`, verify `readPlanning` still rejects symlinked folders/files escaping `.planning` and files over the size cap.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/plane/main.ts`
- `services/ultrathink/plane/tools.ts`
- `src/config.ts`
- `src/config/tracking.ts`
- `src/doctor/env-check.ts`

## Files

- `src/plane/client.ts`
- `src/plane/content.ts`
- `src/plane/gsd.ts`
- `src/plane/limiter.ts`
- `src/plane/service.ts`
- `src/plane/settings.ts`
- `src/plane/test.helpers.ts`
- `src/plane/types.ts`
