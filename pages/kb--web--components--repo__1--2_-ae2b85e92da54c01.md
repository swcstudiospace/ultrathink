<!-- openwiki:v1 {"module":"kb/web/components/repo (1/2)","sourcesHash":"1a9eda560a6b5364cab7fb37bfdc70e5fa820af13be568dfb92530ccf9745648","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/components/repo/bookmark-button.tsx","kb/web/components/repo/branch-generation-status.tsx","kb/web/components/repo/branch-language-selector.tsx","kb/web/components/repo/doc-not-found.tsx","kb/web/components/repo/language-tags.tsx","kb/web/components/repo/markdown-renderer.tsx","kb/web/components/repo/mind-map-viewer.tsx","kb/web/components/repo/mindmap-page-content.tsx","kb/web/components/repo/public-repository-card.tsx","kb/web/components/repo/public-repository-list.tsx","kb/web/components/repo/repo-shell.tsx","kb/web/components/repo/repo-toc.tsx","kb/web/components/repo/repository-explorer-view.tsx","kb/web/components/repo/repository-list.tsx","kb/web/components/repo/repository-not-found.tsx"]} -->
# kb/web/components/repo (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the client-side repository wiki UI: browsing, searching and filtering repositories, navigating docs by branch and language, rendering markdown, and showing mind maps, bookmarks and subscriptions.

## Interface

- `BookmarkButton` (`kb/web/components/repo/bookmark-button.tsx`), `BranchGenerationStatus` (`kb/web/components/repo/branch-generation-status.tsx`), `BranchLanguageSelector` (`kb/web/components/repo/branch-language-selector.tsx`): `BranchLanguageSelector` renders `BranchGenerationStatus` for the selected branch; `RepoShell` renders `BranchLanguageSelector`.
- `DocNotFound` (`kb/web/components/repo/doc-not-found.tsx`), `LanguageTags` (`kb/web/components/repo/language-tags.tsx`), `MarkdownRenderer` (`kb/web/components/repo/markdown-renderer.tsx`), `RepoToc` (`kb/web/components/repo/repo-toc.tsx`): presentational components taking `slug`, language-selection props, markdown `content`/`language`, and `headings` respectively.
- `MindMapViewer` (`kb/web/components/repo/mind-map-viewer.tsx`), `MindMapPageContent` (`kb/web/components/repo/mindmap-page-content.tsx`): the latter selects an empty, pending, failed or content state and renders the former with parsed mind-map content.
- `PublicRepositoryCard` (`kb/web/components/repo/public-repository-card.tsx`), `PublicRepositoryList` (`kb/web/components/repo/public-repository-list.tsx`), `RepositoryExplorerView` (`kb/web/components/repo/repository-explorer-view.tsx`), `RepositoryList` (`kb/web/components/repo/repository-list.tsx`): list filtering/pagination and card rendering; both lists delegate tree rendering to `RepositoryExplorerView` and repository rendering to their card components.
- `RepoShell` (`kb/web/components/repo/repo-shell.tsx`), `RepositoryNotFound` (`kb/web/components/repo/repository-not-found.tsx`): page shell with sidebar tree, export and chat context; and the submit-to-generate flow for a missing repository.

## Contracts

- `BookmarkButton` and `PublicRepositoryCard` fetch bookmark/subscription status only when a user exists, ignore fetch failures (the card also guards with an `active` flag), and in the button keep local count at or above 0 while reporting `+1`/`-1` via `onCountChange`. Unauthenticated clicks in `BookmarkButton` navigate to `/auth`; card actions no-op without a user or while loading.
- `BranchGenerationStatus` returns `null` without `branchId`, truncates task ids longer than 12 characters to 8 plus ellipsis, and only shows an error block for `Failed` with an error string. `BranchLanguageSelector` returns `null` when branches and languages are both empty, rewrites `branch`/`lang` query params via `router.push` for branch changes, and uses a full `window.location` navigation for language changes. `RepoToc` and `LanguageTags` return `null` on empty inputs.
- `MarkdownRenderer` pre-computes heading ids from raw markdown (skipping fenced code, stripping inline formatting, suffixing duplicates `-1`, `-2` in `createHeadingIdMap`), falls back to `slugifyHeading` or `section`, renders `mermaid` fences through dynamically imported mermaid, and on render error shows the first error line plus the source as a code block. Scale in the fullscreen modal is clamped to 0.25–4.
- `MindMapViewer` parses only heading lines into a tree, splitting a trailing `:path` when the suffix contains no space, alternates top-level branches left/right, and clamps zoom to 0.3–3. `PublicRepositoryList` filters by keyword, exact `primaryLanguage`, and status (`Completed` vs `Pending`/`Processing`), sorts by stars/newest/name, and pages grid results at 12; `RepositoryList` pages at 20, fetches all items in tree mode, polls every 10s while any repository is `Pending`/`Processing`, and marks a retried repository `Pending`.
- `RepoShell` refetches tree and branches only when URL `branch`/`lang` differ from current state, replaces nodes only if the response is non-empty, and accepts either raw zip bytes or a JSON body with base64 `fileContents` for export.

## Connections

Depends on Next.js navigation, `next-intl`/custom translation hooks, `next-themes`, `lucide-react`, shared UI primitives under `@​/components/ui`, `useAuth` from `@​/contexts/auth-context`, API helpers in `@​/lib/bookmark-api`, `@​/lib/subscription-api`, `@​/lib/repository-api`, routing helpers in `@​/lib/repo-route`, search helpers in `@​/lib/home-search`, `slugifyHeading` from `@​/lib/markdown`, `react-markdown` with `remark-gfm` and `react-syntax-highlighter`, and `sonner` toasts.

## Review notes

- Bookmark/subscription handlers in `BookmarkButton` and `PublicRepositoryCard` duplicate toggle logic but differ in guards, feedback and count handling; keep behaviours aligned when changing one.
- Check heading-id changes against TOC consumers: `MarkdownRenderer` rebuilds its per-render `usedCounts` map each render and resets on rerender intent, so duplicate heading ordering must stay stable.
- `MarkdownRenderer` injects mermaid SVG via `dangerouslySetInnerHTML` and initializes mermaid with `securityLevel: "loose"`; changes there affect rendered HTML trust boundaries. Also verify `cleanupMermaidErrors`, whose final selector removes `body > div[id^="d"]` nodes whose text contains `Syntax error` or whose HTML is empty.
- `RepoShell` export decodes base64 with `atob` into a byte array and branches on a 50-byte text preview; preserve filename parsing from `content-disposition` and blob URL cleanup when editing.
- `BranchLanguageSelector` language change performs a full page reload while branch change does not; keep query-param and cookie behaviour consistent when touching either path.

<!-- openwiki:generated -->

## Files

- `kb/web/components/repo/bookmark-button.tsx`
- `kb/web/components/repo/branch-generation-status.tsx`
- `kb/web/components/repo/branch-language-selector.tsx`
- `kb/web/components/repo/doc-not-found.tsx`
- `kb/web/components/repo/language-tags.tsx`
- `kb/web/components/repo/markdown-renderer.tsx`
- `kb/web/components/repo/mind-map-viewer.tsx`
- `kb/web/components/repo/mindmap-page-content.tsx`
- `kb/web/components/repo/public-repository-card.tsx`
- `kb/web/components/repo/public-repository-list.tsx`
- `kb/web/components/repo/repo-shell.tsx`
- `kb/web/components/repo/repo-toc.tsx`
- `kb/web/components/repo/repository-explorer-view.tsx`
- `kb/web/components/repo/repository-list.tsx`
- `kb/web/components/repo/repository-not-found.tsx`
