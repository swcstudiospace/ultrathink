<!-- openwiki:v1 {"module":"kb/web/app","sourcesHash":"0b00853b097f9420a0b9be42b64e8f095011ff6c04518bd7cee1b6701e7dd666","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/app/.well-known/[...path]/route.ts","kb/web/app/[owner]/[repo]/[...slug]/page.tsx","kb/web/app/[owner]/[repo]/graphify/page.tsx","kb/web/app/[owner]/[repo]/layout.tsx","kb/web/app/[owner]/[repo]/mindmap/page.tsx","kb/web/app/[owner]/[repo]/page.tsx","kb/web/app/[owner]/layout.tsx","kb/web/app/[owner]/page.tsx","kb/web/app/api/[...path]/route.ts","kb/web/app/auth/layout.tsx","kb/web/app/auth/page.tsx","kb/web/app/client-providers.tsx","kb/web/app/global-error.tsx","kb/web/app/layout.tsx","kb/web/app/not-found.tsx","kb/web/app/oauth/[...path]/route.ts","kb/web/app/robots.ts","kb/web/app/route-providers.tsx","kb/web/app/share/[shareId]/layout.tsx","kb/web/app/share/[shareId]/page.tsx","kb/web/app/share/[shareId]/share-conversation.tsx","kb/web/app/sidebar.tsx","kb/web/app/sitemap.ts"]} -->
# kb/web/app

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`kb/web/app` is the Next.js App Router layer for repository documentation, authentication, sharing, and backend proxying.

## Interface

- `kb/web/app/layout.tsx` exports `RootLayout`, `generateMetadata`, and `dynamic = "force-dynamic"`; `kb/web/app/route-providers.tsx` exports `RouteProviders` and `kb/web/app/client-providers.tsx` exports `ClientProviders`.
- `kb/web/app/[owner]/[repo]/layout.tsx` exports `RepoLayout` and `generateMetadata`; `kb/web/app/[owner]/[repo]/page.tsx` exports `RepoIndex`; `kb/web/app/[owner]/[repo]/[...slug]/page.tsx` exports `RepoDocPage` and `generateMetadata`; `kb/web/app/[owner]/[repo]/graphify/page.tsx` and `kb/web/app/[owner]/[repo]/mindmap/page.tsx` each export a default page and `generateMetadata`.
- `kb/web/app/[owner]/page.tsx` exports `OwnerPage`; `kb/web/app/[owner]/layout.tsx` and `kb/web/app/auth/layout.tsx` export pass-through layouts.
- `kb/web/app/api/[...path]/route.ts` exports `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, and `OPTIONS`; `kb/web/app/oauth/[...path]/route.ts` exports `GET` and `POST`; `kb/web/app/.well-known/[...path]/route.ts` exports only `GET`. All delegate to a local `proxyRequest`.
- `kb/web/app/auth/page.tsx` exports `AuthPage`; `kb/web/app/share/[shareId]/page.tsx` exports `SharePage` and `kb/web/app/share/[shareId]/share-conversation.tsx` exports `ShareConversation`; `kb/web/app/sidebar.tsx` exports `AppSidebar`; `kb/web/app/robots.ts` exports `robots` and `revalidate = 3600`; `kb/web/app/sitemap.ts` exports `sitemap` and `revalidate = 3600`; `kb/web/app/global-error.tsx` and `kb/web/app/not-found.tsx` export default error pages.

## Contracts

- Each proxy resolves the backend URL from `API_PROXY_URL`, then `.env.local`, then `.env`, caching file-derived values for `CACHE_TTL = 5000` ms; an unresolved URL returns `503` with `API_PROXY_URL_NOT_CONFIGURED`. Request forwarding strips `host` and `connection`; response forwarding strips `content-encoding` and `transfer-encoding`.
- `kb/web/app/api/[...path]/route.ts` forwards `request.body` with `duplex: 'half'`, adds `X-Proxy-Request-Id` and `X-Proxy-Duration`, maps connection-like failures to `502 BACKEND_CONNECTION_FAILED` and other failures to `500 PROXY_ERROR`. `kb/web/app/.well-known/[...path]/route.ts` forwards no body and maps any fetch failure to `502 PROXY_ERROR`; `kb/web/app/oauth/[...path]/route.ts` forwards a body and also maps failures to `502`. The latter two return `301`/`302` responses via `NextResponse.redirect` when a `location` header is present.
- Repository pages decode route segments with `decodeRouteSegment`. Data loaders wrapped in `cache` or `try/catch` return `null` on fetch failure or non-existent documents. `RepoDocPage` redirects a missing slug that matches a directory node to its first leaf slug, otherwise calls `notFound()`. `RepoLayout` renders processing, not-found, or empty states based on `tree.exists`, `tree.statusName`, and `tree.nodes.length`, and only renders `RepoShell` otherwise. `RepoIndex` returns `null` for states handled by the layout and redirects to `tree.defaultSlug` when present.
- `generateMetadata` implementations return `noIndexMetadata` for missing, non-report, incomplete, or error cases and `indexableMetadata` only for found documents, graphify reports, and completed non-empty repositories in `kb/web/app/[owner]/[repo]/layout.tsx`.
- `OwnerPage` calls `notFound()` unless `owner` matches its UUID regex, otherwise redirects to `/admin/repositories/${owner}`. `SharePage` calls `notFound()` for an empty `shareId` or a rejected `getChatShare`.
- `kb/web/app/sitemap.ts` caps output at `MAX_REPOSITORIES = 1000` and `MAX_URLS = 50000`, fetches trees with concurrency `4`, includes only repositories where `tree.exists`, `statusName === "Completed"`, and nodes are non-empty, and only caches a refresh when the build completes without error.

## Connections

- Pages depend on `@​/lib/repository-api` (`fetchRepoDoc`, `fetchRepoTree`, `fetchRepoBranches`, `fetchGraphifyReport`, `fetchMindMap`, `fetchRepositoryList`, `checkGitHubRepo`, `fetchProcessingLogs`), `@​/lib/repo-route`, `@​/lib/repo-seo`, and `@​/lib/markdown` in the document page.
- Rendering depends on `@​/components/repo/*` (`RepoShell`, `MarkdownRenderer`, `SourceFiles`, `RepositoryProcessingStatus`, `RepositoryNotFound`, `DocNotFound`, `MindMapPageContent`), `@​/lib/chat-api` and `@​/components/chat` for sharing, `@​/contexts/auth-context` and `@​/lib/api-client` for auth and sidebar, and `next-intl`/`next-intl/server` plus `@​/hooks/use-translations` for locale text.
- Proxy routes depend on `next/server`, global `fetch`, and runtime `require` of `fs`, `path`, and `dotenv`.

## Review notes

- `getApiProxyUrl` is duplicated in all three proxy route files; check that precedence, caching, and failure behaviour stay consistent across them.
- Check diverging proxy behaviour when changing methods or bodies: only `kb/web/app/api/[...path]/route.ts` and `kb/web/app/oauth/[...path]/route.ts` forward a body, and only those plus the `.well-known` route differ in redirect, logging, header, and error-status handling.
- When changing repository gating, verify the combination of `getDocData`, `getDirectoryRedirectSlug`, `RepoIndex`, and `RepoLayout` still handles missing, pending, failed, empty, and completed trees without duplicate redirects or missed `notFound()` paths.
- When changing metadata, verify each `generateMetadata` still pairs indexable output with a successful data fetch and `noIndexMetadata` with absence or failure, including the graphify `view === "report"` branch.
- In `kb/web/app/auth/page.tsx`, `handleOAuthLogin` only calls `console.log`; verify registration checks for password mismatch and length remain before `register` is called.
- In `kb/web/app/sitemap.ts`, verify stale-cache serving in `getCachedSitemap`, single-flight refresh via `sitemapRefresh`, leaf-only URL collection in `collectLeafSlugs`, and XML escaping in `addSitemapUrl` when altering limits or caching.

<!-- openwiki:generated -->

## Files

- `kb/web/app/.well-known/[...path]/route.ts`
- `kb/web/app/[owner]/[repo]/[...slug]/page.tsx`
- `kb/web/app/[owner]/[repo]/graphify/page.tsx`
- `kb/web/app/[owner]/[repo]/layout.tsx`
- `kb/web/app/[owner]/[repo]/mindmap/page.tsx`
- `kb/web/app/[owner]/[repo]/page.tsx`
- `kb/web/app/[owner]/layout.tsx`
- `kb/web/app/[owner]/page.tsx`
- `kb/web/app/api/[...path]/route.ts`
- `kb/web/app/auth/layout.tsx`
- `kb/web/app/auth/page.tsx`
- `kb/web/app/client-providers.tsx`
- `kb/web/app/global-error.tsx`
- `kb/web/app/layout.tsx`
- `kb/web/app/not-found.tsx`
- `kb/web/app/oauth/[...path]/route.ts`
- `kb/web/app/robots.ts`
- `kb/web/app/route-providers.tsx`
- `kb/web/app/share/[shareId]/layout.tsx`
- `kb/web/app/share/[shareId]/page.tsx`
- `kb/web/app/share/[shareId]/share-conversation.tsx`
- `kb/web/app/sidebar.tsx`
- `kb/web/app/sitemap.ts`
