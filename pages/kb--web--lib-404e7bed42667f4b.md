<!-- openwiki:v1 {"module":"kb/web/lib","sourcesHash":"c9bae4f2a2aeb027bad5c45a315a486933df6b964312d2c4dd5cf1072fbda499","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/lib/admin-api.ts","kb/web/lib/api-client.ts","kb/web/lib/apps-api.ts","kb/web/lib/auth-api.ts","kb/web/lib/bookmark-api.ts","kb/web/lib/chat-api.ts","kb/web/lib/env.ts","kb/web/lib/get-strict-context.tsx","kb/web/lib/github-import-api.ts","kb/web/lib/home-data.ts","kb/web/lib/home-search.ts","kb/web/lib/image-validation.ts","kb/web/lib/markdown.ts","kb/web/lib/organization-api.ts","kb/web/lib/profile-api.ts","kb/web/lib/recommendation-api.ts","kb/web/lib/repo-route.ts","kb/web/lib/repo-seo.ts","kb/web/lib/repository-api.ts","kb/web/lib/repository-source.ts","kb/web/lib/ssr-cache.ts","kb/web/lib/subscription-api.ts","kb/web/lib/utils.ts"]} -->
# kb/web/lib

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the web frontend's data-access and shared-utility layer, wrapping backend HTTP APIs and providing routing, caching, SEO, and formatting helpers.

## Interface

- `kb/web/lib/api-client.ts` exports `apiClient`, `api` (`get`/`post`/`put`/`patch`/`delete`), `ApiError`, `ApiClientOptions`, and `buildApiUrl`; `kb/web/lib/apps-api.ts` and `kb/web/lib/recommendation-api.ts` call it for `/api/v1/apps` and `/api/v1/recommendations` operations. `kb/web/lib/repository-api.ts` uses it for mutations and branch-generation tasks.
- `kb/web/lib/admin-api.ts` exports typed admin functions for statistics, MCP providers, repositories, users, roles, tools, models, chat providers, settings, departments, GitHub import, and API keys. `kb/web/lib/github-import-api.ts` re-exports `GitHubInstallation`, `GitHubRepo`, `BatchImportResult` from it and adds user-level GitHub functions.
- `kb/web/lib/auth-api.ts` exports `login`, `register`, `getCurrentUser`, `logout`, `getToken`, `getServerToken`, `setToken`, `removeToken`, and auth types. `kb/web/lib/profile-api.ts`, `kb/web/lib/bookmark-api.ts`, `kb/web/lib/subscription-api.ts`, and `kb/web/lib/organization-api.ts` export profile, bookmark, subscription, and department calls.
- `kb/web/lib/chat-api.ts` exports `streamChat`, chat/share/model functions, `ChatErrorCodes`, `getErrorMessage`, and `isRetryableError`. `kb/web/lib/env.ts` exports `getApiProxyUrl`. `kb/web/lib/home-data.ts` exports `getHomePageData`, `clearHomePageCache`, `HOME_PAGE_CACHE_SECONDS`, and `HomePageData`.
- Pure helpers: `kb/web/lib/home-search.ts` (`parseRepoSearchTarget`, `matchesRepositoryKeyword`, `selectFeaturedRepositories`), `kb/web/lib/repo-route.ts` (path builders/encoders), `kb/web/lib/repo-seo.ts` (metadata/JSON-LD helpers), `kb/web/lib/markdown.ts` (`slugifyHeading`, `createSlugger`, `extractHeadings`), `kb/web/lib/image-validation.ts`, `kb/web/lib/repository-source.ts`, `kb/web/lib/ssr-cache.ts` (`cachedFetchJson`, `clearSsrCacheForTests`), `kb/web/lib/get-strict-context.tsx` (`getStrictContext`), and `kb/web/lib/utils.ts` (`cn`).

## Contracts

- `apiClient` adds `Authorization` unless `skipAuth`, sets JSON content type except for `FormData`, stringifies non-`FormData` bodies, throws `ApiError` on failure, removes the token and throws `ApiError("Please sign in first", 401)` on 401, and returns `{}` for non-JSON success responses. Error messages are reduced by `normalizeApiErrorMessage` to the first meaningful line, stripping exception prefixes.
- Most wrappers in `kb/web/lib/admin-api.ts`, `kb/web/lib/github-import-api.ts`, and `kb/web/lib/organization-api.ts` throw `Error` from `message`/`error`/`errorMessage` fields and return `result.data`. Exceptions return the full parsed body, including branch-generation, incremental-update, API-key, and `reevaluateRepositoryScanPlan` calls. `getChatProviderConfigs` accepts either an array or `result.data`; `getSettings` and `listProviderModels` fall back to empty arrays.
- `kb/web/lib/bookmark-api.ts` and `kb/web/lib/subscription-api.ts` return parsed JSON without checking `response.ok` for add/remove calls; list/status calls throw fixed errors on failure and use `cache: "no-store"`.
- `kb/web/lib/auth-api.ts` returns `null` from `getToken` off-browser and from `getCurrentUser` without a token or on non-OK responses; `login` maps 401 to `Invalid email or password`. `kb/web/lib/profile-api.ts` throws `Not signed in`/`Not logged in` without a token, returns default settings on failed settings fetch, and returns fallback version data on failed version fetch.
- `streamChat` in `kb/web/lib/chat-api.ts` yields `SSEEvent`s, returns after `done`/`error`, retries HTTP 5xx/429, timeout, and fetch failures up to `maxRetries` (default 2) with `retryDelayMs * retryCount` delay, and yields `ABORTED` when the external signal is aborted. `DEFAULT_TIMEOUT_MS` is `0`, so no timeout is applied unless `timeoutMs > 0`.
- `kb/web/lib/ssr-cache.ts` never caches requests with an `Authorization` header, deduplicates concurrent anonymous requests by URL, caches failures for `SSR_ERROR_CACHE_TTL_MS`, caps the store at 500 entries, and throws `Request failed with status …` for non-OK payloads. `kb/web/lib/home-data.ts` caches successful homepage data for 10 seconds, shares one in-flight load, does not cache `error: true` results, and returns empty repositories with `error: true` when repository loading rejects.
- `kb/web/lib/image-validation.ts` accepts only PNG/JPEG/GIF/WebP and files up to `10 * 1024 * 1024` bytes. `kb/web/lib/repository-source.ts` normalizes unknown source types to `Git`. `kb/web/lib/markdown.ts` ignores headings inside fenced code blocks and above `maxLevel`.

## Connections

- `kb/web/lib/env.ts` supplies the proxy base URL to `kb/web/lib/admin-api.ts`, `kb/web/lib/api-client.ts`, `kb/web/lib/auth-api.ts`, `kb/web/lib/bookmark-api.ts`, `kb/web/lib/chat-api.ts`, `kb/web/lib/github-import-api.ts`, `kb/web/lib/organization-api.ts`, `kb/web/lib/profile-api.ts`, and `kb/web/lib/subscription-api.ts`. On the server it prefers `API_PROXY_URL`, then `NEXT_PUBLIC_API_PROXY_URL`, then `.env.local`/`.env` values cached for 5000 ms; in the browser it uses only `NEXT_PUBLIC_API_PROXY_URL`.
- `getToken` from `kb/web/lib/auth-api.ts` is consumed by `kb/web/lib/admin-api.ts`, `kb/web/lib/api-client.ts`, `kb/web/lib/chat-api.ts`, `kb/web/lib/github-import-api.ts`, `kb/web/lib/organization-api.ts`, and `kb/web/lib/profile-api.ts`; `getServerToken` and `buildApiUrl` feed `kb/web/lib/repository-api.ts`, which also depends on `kb/web/lib/ssr-cache.ts`. `kb/web/lib/home-data.ts` uses `buildApiUrl` and types from `kb/web/lib/recommendation-api.ts`.
- `kb/web/lib/repo-route.ts` is used by `kb/web/lib/home-search.ts` and `kb/web/lib/repo-seo.ts`. `kb/web/lib/chat-api.ts` imports chat types from `@​/hooks/use-chat-history`; `kb/web/lib/repository-api.ts` imports types from `@​/types/repository`; `kb/web/lib/get-strict-context.tsx` depends on React, and `kb/web/lib/utils.ts` on `clsx` and `tailwind-merge`.

## Review notes

- Check duplicated `buildApiUrl` and `fetchWithAuth` implementations across files for divergent base-URL timing: several modules capture `API_BASE_URL` at import time, while `kb/web/lib/admin-api.ts`, `kb/web/lib/auth-api.ts`, and `kb/web/lib/profile-api.ts` resolve it per call.
- Verify any endpoint change against response unwrapping (`result.data` versus full body), error-field precedence, and 401 handling, which differ between `kb/web/lib/api-client.ts` and the per-file `fetchWithAuth`/direct `fetch` code.
- Audit URL construction for unencoded interpolated IDs and query values, especially in `kb/web/lib/admin-api.ts` compared with the `encodeURIComponent` use in `kb/web/lib/repository-api.ts`, `kb/web/lib/bookmark-api.ts`, and `kb/web/lib/subscription-api.ts`.
- When changing cache TTLs or auth-header detection in `kb/web/lib/ssr-cache.ts` or `kb/web/lib/repository-api.ts`, check that authenticated requests still bypass the shared cache and that failure caching does not mask recovery beyond the error TTL.

<!-- openwiki:generated -->

## Files

- `kb/web/lib/admin-api.ts`
- `kb/web/lib/api-client.ts`
- `kb/web/lib/apps-api.ts`
- `kb/web/lib/auth-api.ts`
- `kb/web/lib/bookmark-api.ts`
- `kb/web/lib/chat-api.ts`
- `kb/web/lib/env.ts`
- `kb/web/lib/get-strict-context.tsx`
- `kb/web/lib/github-import-api.ts`
- `kb/web/lib/home-data.ts`
- `kb/web/lib/home-search.ts`
- `kb/web/lib/image-validation.ts`
- `kb/web/lib/markdown.ts`
- `kb/web/lib/organization-api.ts`
- `kb/web/lib/profile-api.ts`
- `kb/web/lib/recommendation-api.ts`
- `kb/web/lib/repo-route.ts`
- `kb/web/lib/repo-seo.ts`
- `kb/web/lib/repository-api.ts`
- `kb/web/lib/repository-source.ts`
- `kb/web/lib/ssr-cache.ts`
- `kb/web/lib/subscription-api.ts`
- `kb/web/lib/utils.ts`
