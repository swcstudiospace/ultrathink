<!-- openwiki:v1 {"module":"kb/web/app/(main)","sourcesHash":"b06c43b9039aa884423c7b38afa6e4e2295950aae5d3a2bd299049f6ce93fdb2","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/app/(main)/apps/[id]/page.tsx","kb/web/app/(main)/apps/page.tsx","kb/web/app/(main)/bookmarks/page.tsx","kb/web/app/(main)/home-actions.ts","kb/web/app/(main)/home-page-client.tsx","kb/web/app/(main)/layout.tsx","kb/web/app/(main)/mcp/page.tsx","kb/web/app/(main)/organizations/page.tsx","kb/web/app/(main)/page.tsx","kb/web/app/(main)/private/github-import/page.tsx","kb/web/app/(main)/private/page.tsx","kb/web/app/(main)/profile/page.tsx","kb/web/app/(main)/recommend/page.tsx","kb/web/app/(main)/settings/page.tsx","kb/web/app/(main)/subscribe/page.tsx"]} -->
# kb/web/app/(main)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This is the authenticated-area frontend route group under `kb/web/app/(main)`, providing the home explorer and user-facing pages for apps, bookmarks, subscriptions, recommendations, organizations, private repositories, MCP providers, profile, and settings.

## Interface

- `kb/web/app/(main)/page.tsx` default-exports `Home`, an async component that awaits `getHomePageData()` and renders `HomePageClient` with the result.
- `kb/web/app/(main)/home-page-client.tsx` named-exports `HomePageClient({ data })`, where `data` is `{ repositories, languages, error }`; it renders the search hero, featured repositories, and `PublicRepositoryList`.
- `kb/web/app/(main)/home-actions.ts` exports the server action `refreshHomePageCache()`, called by `HomePageClient` before `router.refresh()`.
- `kb/web/app/(main)/layout.tsx` default-exports `MainLayout({ children })`, which returns `children` unchanged.
- Default-exported page components: `AppDetailPage` in `kb/web/app/(main)/apps/[id]/page.tsx`, `AppsPage` in `kb/web/app/(main)/apps/page.tsx`, `BookmarksPage` in `kb/web/app/(main)/bookmarks/page.tsx`, `McpPage` in `kb/web/app/(main)/mcp/page.tsx`, `OrganizationsPage` in `kb/web/app/(main)/organizations/page.tsx`, `UserGitHubImportPage` in `kb/web/app/(main)/private/github-import/page.tsx`, `PrivatePage` in `kb/web/app/(main)/private/page.tsx`, `ProfilePage` in `kb/web/app/(main)/profile/page.tsx`, `RecommendPage` in `kb/web/app/(main)/recommend/page.tsx`, `SettingsPage` in `kb/web/app/(main)/settings/page.tsx`, and `SubscribePage` in `kb/web/app/(main)/subscribe/page.tsx`.
- `kb/web/app/(main)/mcp/page.tsx` also defines unexported `CopyButton`, `CodeBlock`, and the local type `McpProviderPublic`.

## Contracts

- Most list and detail pages fetch only when auth has finished loading and `isAuthenticated` is true; when unauthenticated they stop loading and render a login-required view instead of fetching. `fetchApp`, `fetchApps`, `fetchBookmarks`, and `fetchSubscriptions` clear `error` before fetching, store `err.message` or a fallback string on failure, and always clear their loading flag.
- `kb/web/app/(main)/profile/page.tsx` and `kb/web/app/(main)/settings/page.tsx` instead redirect unauthenticated users with `router.push("/auth?returnUrl=/profile")` or `"/auth?returnUrl=/settings"`, and return `null` when unauthenticated or without a user.
- `kb/web/app/(main)/private/page.tsx` does not gate on authentication; it passes `user?.id ?? "anonymous"` as `ownerId` to `RepositoryList`.
- `kb/web/app/(main)/recommend/page.tsx` accepts anonymous use: `personalized` is hidden and reset to `default` without a user, dislike and activity recording return early without a user, and strategy and time window values are validated against `STRATEGIES` and `TIME_WINDOWS` with fallbacks to `default` and `all`. Filters are synced back to the URL with `router.replace`, and recommendations are fetched with `limit: 20`.
- `kb/web/app/(main)/bookmarks/page.tsx` and `kb/web/app/(main)/subscribe/page.tsx` use `pageSize = 12`, decrement `total` locally and filter local state only when the remove response has `success`, and otherwise set `error` from `response.errorMessage` or a fallback.
- Deletes and secret regeneration in the apps pages run only from confirmation dialogs; `kb/web/app/(main)/apps/[id]/page.tsx` navigates to `/apps` after delete and replaces `appSecret` in local state after regenerate. `kb/web/app/(main)/profile/page.tsx` rejects an empty trimmed name, mismatched passwords, and new passwords under 6 characters before calling the API. `kb/web/app/(main)/settings/page.tsx` rejects an empty API key name and always creates keys with scope `"mcp:read"`.
- `kb/web/app/(main)/mcp/page.tsx` fetches `/api/mcp-providers` with `skipAuth: true`, ignores failures with an empty catch, and sets loading false in all cases.

## Connections

- All pages depend on `AppLayout` from `@​/components/app-layout`, `useAuth` from `@​/contexts/auth-context`, and `useTranslations` from `@​/hooks/use-translations`, except `kb/web/app/(main)/page.tsx` and `kb/web/app/(main)/layout.tsx`.
- Data access goes through `@​/lib/apps-api`, `@​/lib/bookmark-api`, `@​/lib/subscription-api`, `@​/lib/recommendation-api`, `@​/lib/organization-api`, `@​/lib/github-import-api`, `@​/lib/profile-api`, `@​/lib/api-client`, `@​/lib/home-data`, `@​/lib/home-search`, and `buildRepoBasePath` from `@​/lib/repo-route`.
- Feature components include `AppFormDialog`, `AppStatisticsChart`, and `AppLogsTable` from `@​/components/apps`, `PublicRepositoryList`, `PublicRepositoryCard`, and `RepositorySubmitForm` from `@​/components/repo`, plus `IntegrationsDialog`, `GitHubInstallationList`, and `GitHubRepoBrowser`.

## Review notes

- Check that any new page follows the intended auth pattern for its route, since login prompts, redirects, anonymous fallback in `kb/web/app/(main)/private/page.tsx`, and public access in `kb/web/app/(main)/mcp/page.tsx` all differ within this group.
- In `kb/web/app/(main)/apps/[id]/page.tsx`, review changes to `showSecret` rendering, clipboard copying of `appSecret`, and `getEmbedScript()`, which interpolates `window.location.origin`, `app.appId`, and `app.iconUrl` directly into a script string.
- Verify pagination and local list mutations stay consistent with server totals in bookmarks, subscriptions, and apps, where removals filter local state without refetching.
- In `kb/web/app/(main)/recommend/page.tsx`, check the URL-sync effect and strategy reset together, since both write `strategy` state in response to `user` and `searchParams`.
- In `kb/web/app/(main)/private/github-import/page.tsx`, review the empty-dependency `useEffect` that calls `fetchStatus` and `fetchDepartments`, and the department filtering that restricts choices when `selectedInstallation.departmentId` is set.
- In `kb/web/app/(main)/settings/page.tsx`, check the one-time key reveal flow: the created key dialog clears `createdKey` on close, theme changes call both local state and `setTheme`, and language changes only update local settings state.

<!-- openwiki:generated -->

## Files

- `kb/web/app/(main)/apps/[id]/page.tsx`
- `kb/web/app/(main)/apps/page.tsx`
- `kb/web/app/(main)/bookmarks/page.tsx`
- `kb/web/app/(main)/home-actions.ts`
- `kb/web/app/(main)/home-page-client.tsx`
- `kb/web/app/(main)/layout.tsx`
- `kb/web/app/(main)/mcp/page.tsx`
- `kb/web/app/(main)/organizations/page.tsx`
- `kb/web/app/(main)/page.tsx`
- `kb/web/app/(main)/private/github-import/page.tsx`
- `kb/web/app/(main)/private/page.tsx`
- `kb/web/app/(main)/profile/page.tsx`
- `kb/web/app/(main)/recommend/page.tsx`
- `kb/web/app/(main)/settings/page.tsx`
- `kb/web/app/(main)/subscribe/page.tsx`
