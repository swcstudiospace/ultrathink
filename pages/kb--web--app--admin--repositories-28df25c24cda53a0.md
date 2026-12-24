<!-- openwiki:v1 {"module":"kb/web/app/admin/repositories","sourcesHash":"f1e6a51e32d61e2c4017c5d3054bcf371feab5a21fb48019bb813e6944c2407d","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/app/admin/repositories/[id]/_components/utils.ts","kb/web/app/admin/repositories/[id]/page.tsx","kb/web/app/admin/repositories/page.tsx"]} -->
# kb/web/app/admin/repositories

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the admin UI for listing repositories and managing a single repository's branches, generated docs, scan plan, processing logs, and generation tasks.

## Interface

- `kb/web/app/admin/repositories/page.tsx` default-exports `AdminRepositoriesPage`; no caller is shown in the given source. It renders the paginated, searchable repository table with single and batch actions.
- `kb/web/app/admin/repositories/[id]/page.tsx` default-exports `AdminRepositoryManagementPage`; no caller is shown in the given source. It reads `params.id` via `useParams`, resolving a string, the first element of an array, or `""`.
- `kb/web/app/admin/repositories/[id]/_components/utils.ts` exports `DocOption`, `flattenDocNodes`, `findNodeTrail`, `statusBadgeClass`, `mapTaskStatusToAdminTask`, and `normalizeTaskStatus`. The detail page imports all except `statusBadgeClass`, which has no caller in the given source.
- `flattenDocNodes(nodes)` returns leaf `{title, slug}` entries; `findNodeTrail(nodes, targetSlug)` returns the slug path to a node or `null`; `mapTaskStatusToAdminTask(source)` copies 13 named fields from a `getIncrementalUpdateTask` result into `AdminIncrementalTask`.

## Contracts

- List page: search is debounced by `SEARCH_DEBOUNCE_MS = 400`, trimmed, and resets `page` to 1; a successful `getRepositories` fetch clears `selectedIds`. Status filter values are `"all"` or `"0"`–`"3"`, parsed with `parseInt` when not `"all"`. `handleStatusChange` returns early when the new status equals the current status.
- Detail page selection: branch selection keeps a still-valid previous id, otherwise takes `management.branches[0]`; language selection prefers `isDefault`, then the first language; doc selection prefers a still-valid previous slug, then `treeData.defaultSlug` if present in the flattened docs, then the first doc.
- `isDocDirty` is true only while editing an existing doc whose draft differs from `doc.content`; branch, language, doc, refresh, and regenerate-document paths call `confirmDiscardUnsavedChanges` and abort when it returns false.
- Git gating: `supportsGitOperations` derives from `isGitRepositorySource(repository.sourceType, repository.sourceTypeName)`; sync-stats and incremental-update handlers warn and return for non-Git sources, and sync/incremental buttons are also disabled in that case.
- Scan-plan save: in `Manual` mode, all five numeric inputs must parse and be `>= 0` or the save returns with an error toast; in `Auto` mode only `mode` is sent. `handleRegenerateRepository` and `handleTriggerIncremental` return early when `isScanPlanDirty`.
- Task state updates cap lists at 20: `updateTaskInState` prepends a new incremental task and slices to 20, and `updateBranchTaskInState` does the same while also copying task status and timestamps onto the matching branch.
- Status handling differs by function: `statusBadgeClass` does exact lowercased matching against English and Chinese labels, while `normalizeTaskStatus` does ordered substring matching (`completed`, `processing`, `pending`, `failed`, `cancel`, else `"other"`).
- Failure behaviour: `loadBaseData` uses `Promise.all`, so one rejected call leaves `repository`/`management` unset and shows the not-found card after `pageLoading` clears. `loadTree` clears doc state on error; `loadDoc` sets `doc` to `null` on error; `loadLogs` suppresses its error toast only when `silent` is set.

## Connections

- `kb/web/app/admin/repositories/page.tsx` depends on `getRepositories`, `deleteRepository`, `updateRepositoryStatus`, `syncRepositoryStats`, and the three batch functions from `@​/lib/admin-api`, plus `RepositorySubmitForm`, `PageHeader`, `DataTableShell`, `TablePagination`, and `RepoStatusBadge`.
- `kb/web/app/admin/repositories/[id]/page.tsx` depends on many `@​/lib/admin-api` functions for repository, branch-generation, incremental, Graphify, document, and scan-plan operations, on `fetchProcessingLogs`/`fetchRepoDoc`/`fetchRepoTree` from `@​/lib/repository-api`, and on types from `@​/types/repository`.
- Both pages use `@​/lib/repository-source` for source-type labels and Git checks, `useTranslations`, `useLocale`, `toast` from `sonner`, and shared UI components under `@​/components/ui`.

## Review notes

- Check both status paths when adding a status: `normalizeTaskStatus` substring order means strings containing multiple keywords resolve to the earliest branch, while `statusBadgeClass` requires an exact label.
- Verify the two 10-second polling effects still clear their intervals and only run while Graphify or branch-generation work is active.
- When changing selection defaults, re-check that an empty `repositoryId`, empty branch list, or empty doc list cannot leave a stale branch, language, or slug selected.
- Confirm batch sync still filters `selectedGitRepoIds` and warns for skipped non-Git selections, and that refresh-task still accepts the result only when `taskStatus.success` is true.

<!-- openwiki:generated -->

## Files

- `kb/web/app/admin/repositories/[id]/_components/utils.ts`
- `kb/web/app/admin/repositories/[id]/page.tsx`
- `kb/web/app/admin/repositories/page.tsx`
