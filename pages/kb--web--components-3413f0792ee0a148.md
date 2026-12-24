<!-- openwiki:v1 {"module":"kb/web/components","sourcesHash":"a00575bb24ca836ac4429971640605066a5dd196bdb69fe3514c3b54f9a1b23e","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/components/admin/admin-breadcrumb.tsx","kb/web/components/admin/admin-sidebar.tsx","kb/web/components/admin/data-table.tsx","kb/web/components/admin/page-header.tsx","kb/web/components/admin/provider-icons.tsx","kb/web/components/admin/stat-card.tsx","kb/web/components/admin/status-badge.tsx","kb/web/components/admin/table-pagination.tsx","kb/web/components/announcement-banner.tsx","kb/web/components/app-layout.tsx","kb/web/components/apps/app-form-dialog.tsx","kb/web/components/apps/app-logs-table.tsx","kb/web/components/apps/app-statistics-chart.tsx","kb/web/components/apps/index.ts","kb/web/components/github/github-installation-list.tsx","kb/web/components/github/github-repo-browser.tsx","kb/web/components/header-search-box.tsx","kb/web/components/header.tsx","kb/web/components/icons/github-icon.tsx","kb/web/components/integrations-dialog.tsx","kb/web/components/language-toggle.tsx","kb/web/components/theme-toggle.tsx","kb/web/components/with-announcement.tsx"]} -->
# kb/web/components

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the shared React UI for the web app's shell, admin area, chat-app management, and GitHub import flows in `kb/web/components`.

## Interface

- Admin shell: `AdminBreadcrumb` (`kb/web/components/admin/admin-breadcrumb.tsx`), `AdminSidebar` (`kb/web/components/admin/admin-sidebar.tsx`), `PageHeader` (`kb/web/components/admin/page-header.tsx`), and `WithAnnouncement` (`kb/web/components/with-announcement.tsx`) / `AnnouncementBanner` (`kb/web/components/announcement-banner.tsx`); `AppLayout` (`kb/web/components/app-layout.tsx`) composes `WithAnnouncement`, `AppSidebar` from `@​/app/sidebar`, and `Header` (`kb/web/components/header.tsx`).
- Admin primitives: `DataTableShell` (`kb/web/components/admin/data-table.tsx`), `TablePagination` (`kb/web/components/admin/table-pagination.tsx`), `StatCard` and `StatTone` (`kb/web/components/admin/stat-card.tsx`), `StatusBadge`, `StatusTone`, `REPO_STATUS_TONE`, and `RepoStatusBadge` (`kb/web/components/admin/status-badge.tsx`).
- Provider display: `ModelIcon`, `AutoModelIcon`, `ProviderIcon`, and `getOpenCoworkProviderIconUrl` (`kb/web/components/admin/provider-icons.tsx`); `GitHubIcon` (`kb/web/components/icons/github-icon.tsx`).
- Chat apps: `AppFormDialog`, `AppLogsTable`, and `AppStatisticsChart` re-exported from `kb/web/components/apps/index.ts` (`kb/web/components/apps/app-form-dialog.tsx`, `kb/web/components/apps/app-logs-table.tsx`, `kb/web/components/apps/app-statistics-chart.tsx`).
- GitHub import: `GitHubInstallationList` and re-exported `GitHubInstallation` (`kb/web/components/github/github-installation-list.tsx`); `GitHubRepoBrowser`, `GitHubRepoList`, `ImportRepoData`, and re-exported `GitHubRepo`, `BatchImportResult` (`kb/web/components/github/github-repo-browser.tsx`).
- Global controls: `HeaderSearchBox` (`kb/web/components/header-search-box.tsx`), `IntegrationsDialog` (`kb/web/components/integrations-dialog.tsx`), `LanguageToggle` (`kb/web/components/language-toggle.tsx`), and `ThemeToggle` (`kb/web/components/theme-toggle.tsx`). No external callers are shown in the given sources; internal calls include `Header` rendering `HeaderSearchBox`, `LanguageToggle`, and `ThemeToggle`, and `ModelIcon` delegating to `ProviderIcon`.

## Contracts

- `kb/web/components/admin/admin-breadcrumb.tsx` derives segments from `usePathname()`, returns `null` for an empty path, makes the last segment and `tools` non-links, prefers a mapped translation key, then `currentLabel` on the last segment, otherwise truncates raw segments longer than 12 characters to 8 characters plus `…`.
- `kb/web/components/admin/data-table.tsx` renders skeleton rows when `loading`, else an empty state when `empty`, else `children`; `footer` is omitted while loading or empty. `skeletonRows` defaults to 8.
- `kb/web/components/admin/table-pagination.tsx` clamps `totalPages` to at least 1 and `safePage` into `[1, totalPages]`; page lists above 7 pages use `...` placeholders. The page-size selector renders only when `onPageSizeChange` is supplied.
- `kb/web/components/admin/stat-card.tsx` clamps `progress` to 0–100 with non-finite input becoming 0, and renders a sparkline only for more than one point, using gradient id `spark-${tone}`.
- `kb/web/components/admin/status-badge.tsx` maps unknown repository statuses to tone `neutral` and label `String(status)`; status 1 sets `pulse`.
- `kb/web/components/admin/provider-icons.tsx` resolves `ModelIcon` by explicit icon map, then model-id pattern detection, then `providerBuiltinId`, else a `Bot` fallback; `ProviderIcon` resolves by custom URL map, then slug map, then caller `iconUrl`, else `Bot`. Theme variant is `dark` only when `resolvedTheme === "dark"`.
- `kb/web/components/announcement-banner.tsx` shows the banner unless local storage contains the dismissed value; storage read failure sets visible, storage write failure on dismiss is swallowed after hiding.
- `kb/web/components/apps/app-form-dialog.tsx` blocks submit on empty name, missing provider, or missing default model, splits domains by newline, sends all loaded model ids as `availableModels`, and defaults create `providerType` to `"OpenAI"`. `kb/web/components/apps/app-logs-table.tsx` fixes `pageSize` at 10 and only commits search on button or Enter. `kb/web/components/github/github-repo-browser.tsx` fetches in batches of 100, paginates filtered results at 30, excludes `alreadyImported` repos from selection, and blocks import with zero selected or an invalid department.
- `kb/web/components/admin/admin-sidebar.tsx` treats `/admin` as exact-match only and other hrefs as prefix matches; version-fetch failure is swallowed, leaving no version footer.

## Connections

Depends on Next.js `next/link` and `next/navigation`, `lucide-react`, `recharts`, `next-themes`, `next-intl`, `sonner`, `@​/hooks/use-translations`, `@​/contexts/auth-context`, `@​/lib/api-client`, `@​/lib/apps-api`, `@​/lib/admin-api`, `@​/lib/utils`, `@​/i18n/config` and `@​/i18n/request`, plus `@​/components/ui/*` and `@​/components/animate-ui/components/radix/sidebar` primitives. `kb/web/components/admin/provider-icons.tsx` builds image URLs from `[link removed]` and several hardcoded provider favicon URLs.

## Review notes

- Check translation-key changes against `SEGMENT_LABEL_KEYS` in `kb/web/components/admin/admin-breadcrumb.tsx` and the hardcoded nav hrefs in `kb/web/components/admin/admin-sidebar.tsx`; several user-visible strings in `kb/web/components/apps/app-form-dialog.tsx` and aria labels in `kb/web/components/admin/table-pagination.tsx` are hardcoded English rather than translated.
- When changing pagination, icon resolution, or repo filtering, test boundary inputs: total 0, unknown status/model/provider ids, empty model lists, and filtered sets spanning multiple client pages in `kb/web/components/github/github-repo-browser.tsx`.
- Multiple `StatCard` instances with the same `tone` in `kb/web/components/admin/stat-card.tsx` emit duplicate gradient ids; verify rendering when tones repeat.
- Review effects for missing cleanup: `kb/web/components/apps/app-form-dialog.tsx` guards provider/model loads with `isMounted`, while `kb/web/components/admin/admin-sidebar.tsx` and `kb/web/components/apps/app-statistics-chart.tsx` set state after awaited calls without such a guard.

<!-- openwiki:generated -->

## Files

- `kb/web/components/admin/admin-breadcrumb.tsx`
- `kb/web/components/admin/admin-sidebar.tsx`
- `kb/web/components/admin/data-table.tsx`
- `kb/web/components/admin/page-header.tsx`
- `kb/web/components/admin/provider-icons.tsx`
- `kb/web/components/admin/stat-card.tsx`
- `kb/web/components/admin/status-badge.tsx`
- `kb/web/components/admin/table-pagination.tsx`
- `kb/web/components/announcement-banner.tsx`
- `kb/web/components/app-layout.tsx`
- `kb/web/components/apps/app-form-dialog.tsx`
- `kb/web/components/apps/app-logs-table.tsx`
- `kb/web/components/apps/app-statistics-chart.tsx`
- `kb/web/components/apps/index.ts`
- `kb/web/components/github/github-installation-list.tsx`
- `kb/web/components/github/github-repo-browser.tsx`
- `kb/web/components/header-search-box.tsx`
- `kb/web/components/header.tsx`
- `kb/web/components/icons/github-icon.tsx`
- `kb/web/components/integrations-dialog.tsx`
- `kb/web/components/language-toggle.tsx`
- `kb/web/components/theme-toggle.tsx`
- `kb/web/components/with-announcement.tsx`
