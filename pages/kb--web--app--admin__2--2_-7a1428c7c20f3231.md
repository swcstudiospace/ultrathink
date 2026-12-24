<!-- openwiki:v1 {"module":"kb/web/app/admin (2/2)","sourcesHash":"82b2d17d86d1d0df70ffe69ecb4b4c63ec92601409f8dd82e1552262c67cdfcf","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/app/admin/page.tsx","kb/web/app/admin/roles/page.tsx","kb/web/app/admin/settings/page.tsx","kb/web/app/admin/users/page.tsx"]} -->
# kb/web/app/admin (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the admin dashboard, role management, system settings, and user management screens.

## Interface

- `kb/web/app/admin/page.tsx` default-exports `AdminDashboardPage`; no caller is shown in the given source. Internal helpers include `formatNumberWithUnits`, `formatPercent`, `formatCurrency`, `toDateLabel`, `CustomTooltip`, `LegendDot`, `ChartPanel`, `BreakdownRow`, `EmptyChartState`, and `DashboardSkeleton`.
- `kb/web/app/admin/roles/page.tsx` default-exports `AdminRolesPage`; no caller is shown.
- `kb/web/app/admin/settings/page.tsx` default-exports `AdminSettingsPage`; no caller is shown. Internal helpers include `createEditedValues`, `formatSettingLabel`, `isTemplateSetting`, `isSensitiveSetting`, `isBooleanSetting`, `isNumericSetting`, and `groupSettingsByCategory`.
- `kb/web/app/admin/users/page.tsx` default-exports `AdminUsersPage`; no caller is shown.

## Contracts

- In `kb/web/app/admin/page.tsx`, changing `days` (7, 14, or 30 via tabs) refetches dashboard and token statistics together. MCP statistics are fetched in a nested `try/catch`: failure sets `mcpStats` to `null` and renders the MCP empty state, while an outer failure only logs to console and leaves all statistics `null`, after which derived totals fall back to `0` or empty arrays. Fresh input tokens are clamped with `Math.max(..., 0)` at chart and total level. Completion, cache-hit, and MCP success rates return `0` when their denominator is `0`.
- In `kb/web/app/admin/roles/page.tsx`, saving requires a non-empty trimmed `formData.name`. Edit and delete buttons are not rendered for `role.isSystem`; the name input is disabled when editing a system role. Deletion requires the confirmation dialog.
- In `kb/web/app/admin/settings/page.tsx`, fetched settings in `HIDDEN_AI_SETTING_KEYS` are filtered out before storage, so they are neither displayed nor included in saves. `handleSave` sends only entries where `editedValues[key]` differs from the original value, and returns early with an info toast when there are none. Boolean rendering is decided from the original stored value being `true`/`false`; sensitive rendering is decided by `SENSITIVE_KEY_PATTERN` against the key.
- In `kb/web/app/admin/users/page.tsx`, search input is debounced by `SEARCH_DEBOUNCE_MS = 400` before setting `search` and resetting `page` to 1. Role filter and page-size changes also reset `page` to 1. `handleStatusChange` returns early when current and new status match, and tracks a single `statusUpdatingId`. User creation requires name, email, and password; password reset requires a non-empty `newPassword`.

## Connections

- All four pages import from `@​/lib/admin-api`: the dashboard uses `getDashboardStatistics`, `getTokenUsageStatistics`, `getMcpUsageStatistics`; roles uses `getRoles`, `createRole`, `updateRole`, `deleteRole`; settings uses `getSettings`, `updateSettings`; users uses `getUsers`, `getRoles`, `createUser`, `deleteUser`, `updateUserStatus`, `updateUserRoles`, `resetUserPassword`.
- Shared UI: `@​/components/admin/page-header` on all pages, plus `stat-card` (dashboard), `data-table`, `table-pagination`, `status-badge` (users), and `@​/components/ui/*` primitives throughout.
- Other dependencies: `recharts` and `lucide-react` (dashboard), `sonner` toasts (roles, settings, users), `next-intl` `useLocale`, `@​/hooks/use-translations`, and `next/link` (settings, to `/admin/tools/model-configs`).

## Review notes

- Check the MCP failure path in the dashboard stays isolated from dashboard/token failures, and that null statistics still render zeroed cards rather than crashing.
- In `kb/web/app/admin/users/page.tsx`, verify role assignment intentionally stores `role.name` in `selectedRoles` while the list filter passes `role.id`; this asymmetry is visible in the code and affects `updateUserRoles`.
- In `kb/web/app/admin/roles/page.tsx`, confirm system-role protection is only enforced by hiding buttons and disabling the name field; `handleSave` and `handleDelete` contain no `isSystem` check.
- In `kb/web/app/admin/settings/page.tsx`, check any new AI provider/model key against `HIDDEN_AI_SETTING_KEYS` and `resolveAiGroupId`, and confirm sensitive-key edits are not exposed by the template-textarea branch, which explicitly excludes sensitive settings.
- Verify status labels in users cover only statuses `1` and `0`; any other `user.status` value produces an undefined label.

<!-- openwiki:generated -->

## Files

- `kb/web/app/admin/page.tsx`
- `kb/web/app/admin/roles/page.tsx`
- `kb/web/app/admin/settings/page.tsx`
- `kb/web/app/admin/users/page.tsx`
