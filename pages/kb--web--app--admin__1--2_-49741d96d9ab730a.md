<!-- openwiki:v1 {"module":"kb/web/app/admin (1/2)","sourcesHash":"e5df1dc535a691df13e4439b8073d5e15c3091bdda1d092459d0d4c8818e425a","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/app/admin/admin-layout-client.tsx","kb/web/app/admin/api-keys/page.tsx","kb/web/app/admin/chat-assistant/page.tsx","kb/web/app/admin/chat-providers/page.tsx","kb/web/app/admin/departments/page.tsx","kb/web/app/admin/github-import/callback/page.tsx","kb/web/app/admin/github-import/page.tsx","kb/web/app/admin/layout.tsx","kb/web/app/admin/mcp-providers/page.tsx"]} -->
# kb/web/app/admin (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the client-side admin console shell and management pages for API keys, chat features, departments, GitHub import, and MCP providers under `kb/web/app/admin`.

## Interface

- `kb/web/app/admin/layout.tsx` default-exports `AdminLayout({ children })`, which renders `AdminLayoutClient` around `children`, and exports `dynamic = "force-dynamic"`.
- `kb/web/app/admin/admin-layout-client.tsx` default-exports `AdminLayoutClient({ children })`; it renders the sidebar shell, breadcrumb, header controls, user menu, and `children` when access passes.
- Each `page.tsx` default-exports one route component with no props: `AdminApiKeysPage` in `kb/web/app/admin/api-keys/page.tsx`, `AdminChatAssistantPage` in `kb/web/app/admin/chat-assistant/page.tsx`, `AdminChatProvidersPage` in `kb/web/app/admin/chat-providers/page.tsx`, `AdminDepartmentsPage` in `kb/web/app/admin/departments/page.tsx`, `GitHubImportPage` in `kb/web/app/admin/github-import/page.tsx`, `GitHubImportCallbackPage` in `kb/web/app/admin/github-import/callback/page.tsx`, and `AdminMcpProvidersPage` in `kb/web/app/admin/mcp-providers/page.tsx`.
- Helpers such as `getModelDisplayName`, `DepartmentTreeNode`, `flattenDepartments`, and `parseConfigData` are file-local and not exported.

## Contracts

- `kb/web/app/admin/admin-layout-client.tsx` derives `isAdmin` from `user?.roles?.includes("Admin") ?? false`; while `isLoading` it renders a spinner, when not loading and not admin it calls `router.push("/")` in an effect and returns `null`.
- Create/save handlers abort with a toast when required input is missing: name and user in `kb/web/app/admin/api-keys/page.tsx`, platform/display name and required platform fields in `kb/web/app/admin/chat-providers/page.tsx`, department name in `kb/web/app/admin/departments/page.tsx`, and `appId` plus private-key presence/format in `kb/web/app/admin/github-import/page.tsx`.
- Deletes and revokes are two-step: pages set a pending id/platform, render a confirmation dialog, and only call the delete/revoke function from the confirm action; a null pending value makes the handler return.
- `kb/web/app/admin/chat-assistant/page.tsx` saves `defaultModelId` only if it is still in `selectedModelIds`, otherwise `undefined`; removing the current default selects the first remaining model, and adding a model when no valid default exists makes it the default.
- `kb/web/app/admin/github-import/callback/page.tsx` sets an error state instead of calling the API when `installation_id` is absent; otherwise it parses it with `parseInt(installationId, 10)`, stores it, and redirects to `/admin/github-import`.
- Most fetches set loading state, catch errors to `console.error` and/or `toast.error`, and clear loading in `finally`; `kb/web/app/admin/mcp-providers/page.tsx` catches load/save/delete errors to `console.error` without a toast in the shown code.

## Connections

- Data and mutations come from `@​/lib/admin-api`, including `getApiKeys`, `createApiKey`, `revokeApiKey`, `getUsers`, chat-assistant/provider functions, department functions, GitHub functions, and MCP functions imported by each page.
- `kb/web/app/admin/admin-layout-client.tsx` depends on `@​/contexts/auth-context` for `user`, `isLoading`, and `logout`, plus `@​/components/admin/admin-sidebar`, `@​/components/admin/admin-breadcrumb`, theme/language toggles, and Next navigation.
- Pages share `@​/components/admin/page-header`, UI primitives under `@​/components/ui/*`, `sonner` toasts, `lucide-react` icons, `@​/hooks/use-translations`, and, where shown, `next-intl`, `next/navigation`, `navigator.clipboard`, `window.confirm`, and `window.location`.

## Review notes

- Check any change to the admin gate in `kb/web/app/admin/admin-layout-client.tsx`: it is the only access check shown in this module, and it runs after `useAuth` reports loading state.
- In `kb/web/app/admin/chat-assistant/page.tsx`, review the merge of direct models with `configOptions.availableModels`, exclusion of models whose provider is inactive, and `handleDiscoverModels`, which creates all missing discovered models with `Promise.all` before refetching.
- In `kb/web/app/admin/chat-providers/page.tsx`, review `buildConfigData`: empty values are omitted, numeric fields are parsed with `Number` and skipped if `NaN`, and platforms without field definitions fall back to raw JSON text.
- In `kb/web/app/admin/departments/page.tsx`, check `handleAddRepo`: the assignee passed is `deptUsers[0]?.userId || ""`; also check search pagination with `pageSize = 10` and filtering of already-added users/repos.
- In `kb/web/app/admin/api-keys/page.tsx`, check the one-time display of `createdKey.plainTextKey`, clipboard copy, and that the user list is fetched as `getUsers(1, 100)`.
- In `kb/web/app/admin/mcp-providers/page.tsx`, check that `serverUrl` is rendered read-only from `GLOBAL_MCP_PATH` and that the system API key input appears only when `requiresApiKey` is false.

<!-- openwiki:generated -->

## Files

- `kb/web/app/admin/admin-layout-client.tsx`
- `kb/web/app/admin/api-keys/page.tsx`
- `kb/web/app/admin/chat-assistant/page.tsx`
- `kb/web/app/admin/chat-providers/page.tsx`
- `kb/web/app/admin/departments/page.tsx`
- `kb/web/app/admin/github-import/callback/page.tsx`
- `kb/web/app/admin/github-import/page.tsx`
- `kb/web/app/admin/layout.tsx`
- `kb/web/app/admin/mcp-providers/page.tsx`
