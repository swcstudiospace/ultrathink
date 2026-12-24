<!-- openwiki:v1 {"module":"kb/web/components/repo (2/2)","sourcesHash":"7abce7134a1c36c8a8cbf4eb3d663978a7e829d9edd7cf702357c3ec8c720a2e","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/components/repo/repository-processing-status.tsx","kb/web/components/repo/repository-submit-form.tsx","kb/web/components/repo/source-files.tsx","kb/web/components/repo/subscribe-button.tsx","kb/web/components/repo/visibility-toggle.tsx"]} -->
# kb/web/components/repo (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides client-side repository components for submitting repositories, monitoring processing, linking source files, subscribing, and changing visibility.

## Interface

- `RepositoryProcessingStatus` in `kb/web/components/repo/repository-processing-status.tsx` takes `owner`, `repo`, and initial `status: RepositoryStatus`.
- `RepositorySubmitForm` in `kb/web/components/repo/repository-submit-form.tsx` takes optional `onSuccess?: () => void`; `parseGitUrl` and `GIT_URL_REGEX` are internal.
- `SourceFiles` in `kb/web/components/repo/source-files.tsx` takes `files: string[]`, optional `gitUrl`, and optional `branch`; `buildFileUrl` is internal.
- `SubscribeButton` in `kb/web/components/repo/subscribe-button.tsx` takes `repositoryId`, optional `subscriptionCount` defaulting to `0`, and optional `onCountChange(delta)`.
- `VisibilityToggle` in `kb/web/components/repo/visibility-toggle.tsx` exports both the component and `VisibilityToggleProps` (`repositoryId`, `isPublic`, `hasPassword`, `onVisibilityChange`, optional `disabled`).

## Contracts

- `RepositoryProcessingStatus` polls every 5 seconds while `isPolling` is true. `Failed` stops polling; `Completed` with `defaultSlug` stops polling, sets step `Complete`, and assigns `window.location.href` after 2,000 ms. Polling and initial-log failures are only logged with `console.error`. Document counts are clamped to non-negative values, displayed completion is capped at total, document percent is capped at 100, and non-`Completed` overall percent is capped at 99. Unknown `currentStep` values resolve to index 0 via `Math.max(0, findIndex(...))`.
- `RepositorySubmitForm` requires a regex-matching Git URL for `Git`, effective org/repo names from inputs or `parseGitUrl`, a `.zip` file name for `Archive`, a non-empty path for `LocalDirectory`, a branch, and a language. Branch lookup is debounced 500 ms, skipped for an unchanged URL, sets `isManualInput` when unsupported or on fetch error, and may set `isPublic` false when `checkGitHubRepo` reports an existing private repository. Switching away from `Git` clears auth fields and sets `isPublic` false. Successful submission calls `resetForm` and `onSuccess`; failures show `error.message` for `ApiError`/`Error`, otherwise a translated fallback.
- `SourceFiles` returns `null` for empty `files`, groups files by directory sorted with `localeCompare`, and resolves branch as the `branch` search parameter, then the prop, then `"main"`. `buildFileUrl` returns `""` without `gitUrl`, strips trailing `.git` and `/`, converts `git@​host:path` to HTTPS, and selects URL shapes for GitHub, GitLab, Gitee, Bitbucket, Azure DevOps, or a GitHub-like default. Empty URLs render a plain label rather than a link.
- `SubscribeButton` redirects unauthenticated clicks to `/auth`, fetches status only when authenticated with `user.id`, and treats fetch failure as unsubscribed. Local state and `onCountChange` update only when the subscription response has `success`; decrement is clamped at 0.
- `VisibilityToggle` syncs internal state from the `isPublic` prop. It disables switching when externally disabled, loading, or when currently public without `hasPassword`; a programmatic attempt to go private without a password shows an error toast and returns.

## Connections

All five are `"use client"` components using React state/effects. They depend on `next/link` or `next/navigation` where shown, `lucide-react`, `@​/hooks/use-translations`, `sonner`, and UI primitives under `@​/components/ui/*`. API dependencies are `fetchRepoStatus`, `fetchProcessingLogs`, `regenerateRepository`, `submitRepository`, `submitArchiveRepository`, `submitLocalDirectoryRepository`, `fetchGitBranches`, `checkGitHubRepo`, and `updateRepositoryVisibility` from `@​/lib/repository-api`, subscription functions from `@​/lib/subscription-api`, `useAuth` from `@​/contexts/auth-context`, `buildRepoDocPath` from `@​/lib/repo-route`, `ApiError` from `@​/lib/api-client`, `wikiLanguageCodes`/`defaultWikiLanguage` from `@​/i18n/config`, `cn` from `@​/lib/utils`, and types from `@​/types/repository`.

## Review notes

- Check polling, dots, and elapsed timers for cleanup on unmount or status change; the redirect `setTimeout` in `kb/web/components/repo/repository-processing-status.tsx` has no cleanup in the shown code, and elapsed calculation mixes `getUTCDate` for now with `getDate` for `startedAt`.
- When changing submit validation or branch fetching, verify the 500 ms debounce, `lastFetchedUrl` deduplication after errors, manual-branch fallback, and that `resetForm` hardcodes language `"en"` while initial state uses `defaultWikiLanguage`.
- When changing `kb/web/components/repo/source-files.tsx`, verify raw interpolation of `branch` and `filePath` into URLs, substring host matching such as `includes("gitlab")`, and SSH conversion.
- When changing subscription or visibility flows, verify no state changes on non-`success` responses and that visibility remains blocked from going private without `hasPassword`.

<!-- openwiki:generated -->

## Files

- `kb/web/components/repo/repository-processing-status.tsx`
- `kb/web/components/repo/repository-submit-form.tsx`
- `kb/web/components/repo/source-files.tsx`
- `kb/web/components/repo/subscribe-button.tsx`
- `kb/web/components/repo/visibility-toggle.tsx`
