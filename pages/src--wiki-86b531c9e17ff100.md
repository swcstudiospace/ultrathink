<!-- openwiki:v1 {"module":"src/wiki","sourcesHash":"619527352bae254df88f29a9e05199322e3f4f367c42de49bf0ace97ba0832dd","sourceSha":"dbcd2c93e10296b87bfa57845b8f5535084b3e5d","sources":["src/wiki/build.ts","src/wiki/cli.ts","src/wiki/context.ts","src/wiki/coverage.ts","src/wiki/events.ts","src/wiki/page.ts","src/wiki/plan.ts","src/wiki/query.ts","src/wiki/sanitize.ts"]} -->
# src/wiki

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module builds Markdown wiki pages from tracked source files and serves them for build, query, coverage, and review-context use.

## Interface

- `src/wiki/build.ts` exports `buildPagePrompt` and `buildWiki`; `buildWiki` is called by `runWikiCli` in `src/wiki/cli.ts`, and `buildPagePrompt` builds one fenced prompt from a `WikiModule`.
- `src/wiki/cli.ts` exports `parseWikiArgs` and `runWikiCli`; `runWikiCli` calls `buildWiki` and `createMuseCompleter` unless `dryRun` is set.
- `src/wiki/plan.ts` exports `SourceFile`, `WikiModule`, `isWikiSource`, `listSourceFiles`, `planModules`, `sourcesHash`, and `importersByModule`; `buildWiki` calls these to plan pages and compute importers.
- `src/wiki/page.ts` exports `pageFileName`, `renderPage`, `parsePageHeader`, `parsePage`, and `renderIndex`; they are called by `src/wiki/build.ts`, `src/wiki/context.ts`, and `src/wiki/query.ts`.
- `src/wiki/sanitize.ts` exports `inert`, `sanitizeBody`, `codeName`, and `textName`; they are called by `src/wiki/build.ts`, `src/wiki/page.ts`, `src/wiki/context.ts`, and `src/wiki/query.ts`.
- `src/wiki/context.ts` exports `WikiContext`, `wikiContextEnabled`, and `loadWikiContext`; no caller is shown in the given sources.
- `src/wiki/coverage.ts` exports `isSafeComponent`, `verdictFor`, `preferredEstateCheckout`, `defaultCacheDir`, `defaultReposRoot`, `deriveCoverage`, `CoverageVerdict`, and `CoverageTable`; `deriveCoverage` and `verdictFor` are called by `src/wiki/query.ts`.
- `src/wiki/events.ts` exports `WikiEvent`, `Endpoint`, `endpointFromUrl`, `resolveEndpoint`, `sanitizeDetail`, `emitWikiEvent`, and `publish`; `emitWikiEvent` is wrapped and queued in `src/wiki/query.ts`.
- `src/wiki/query.ts` exports `QueryArgs`, `parseQueryArgs`, `WikiPageData`, `WikiSnapshot`, `repoNameOf`, `loadWiki`, `topicTerms`, `scorePage`, `specificTerms`, `sanitizeUntrusted`, `sanitizeField`, `relatedMatches`, `sliceSafe`, and `runQueryCli`.

## Contracts

- `buildWiki` in `src/wiki/build.ts` rewrites a page only when `sourcesHash(module, PROMPT_VERSION)` differs from the parsed header, refreshes matching-hash pages when the re-rendered text differs, records orphans in `removed`, and writes pages and `index.md` through a `${path}.tmp` file followed by rename.
- In `src/wiki/build.ts`, `dryRun` returns before creating directories, deleting orphans, or calling `complete`; non-dry runs stop scheduling after `maxPages` are written or after 3 consecutive failures, recording the rest in `deferred`, and a model reply that sanitizes to an empty body is treated as a failure.
- `sliceText` and `sliceStart` in `src/wiki/build.ts` partition file text by character share, advancing to a nearby newline only within a bounded reach.
- `parsePageHeader` and `parsePage` in `src/wiki/page.ts` return `null` when the header prefix, suffix, JSON fields, provenance marker, or generated marker do not match the expected shape.
- `listSourceFiles` in `src/wiki/plan.ts` includes only git entries matching mode `100644` or `100755`, the source-extension pattern, and the exclusion pattern, and skips files absent on disk or larger than 1,000,000 bytes; `paginate` and `planModules` split by byte budgets.
- `loadWikiContext` in `src/wiki/context.ts` catches errors and returns `{ pages: [], reason }` instead of throwing, limits changed files to 200, pages to 6, page text to 6000 characters, and used-by entries to 20.
- `verdictFor` in `src/wiki/coverage.ts` returns `no-wiki`, `unknown`, `citable`, or `stale` from wiki and main head dates, returning `unknown` for missing main head, non-string dates, non-finite differences, or a wiki head more than one day ahead of main.
- `runWikiCli` in `src/wiki/cli.ts` returns 2 for argument errors, 3 when `buildWiki` throws, 1 when the report has failures, and otherwise 0; `runQueryCli` in `src/wiki/query.ts` dispatches on the parsed command and returns the command handler's exit code.

## Connections

- `src/wiki/build.ts` depends on Node `child_process`, `crypto`, `fs`, and `path`, plus `MuseCompleter` from `src/muse/complete.ts`, `redactSecrets` from `src/redact.ts`, and helpers from `src/wiki/page.ts`, `src/wiki/plan.ts`, and `src/wiki/sanitize.ts`.
- `src/wiki/cli.ts` depends on `createMuseCompleter` from `src/muse/complete.ts` and `buildWiki` from `src/wiki/build.ts`.
- `src/wiki/context.ts` depends on `Run` from `src/ship/types.ts`, `redactSecrets` from `src/redact.ts`, and `src/wiki/page.ts` and `src/wiki/sanitize.ts`.
- `src/wiki/coverage.ts` invokes `gh` through Node `child_process` and reads and writes a JSON cache under the cache directory.
- `src/wiki/events.ts` opens TCP or TLS sockets with Node `net` and `tls` and reads `/etc/substrate/substrate.env`.
- `src/wiki/query.ts` invokes `git` through Node `child_process` and depends on `src/wiki/coverage.ts`, `src/wiki/events.ts`, and `src/wiki/page.ts`.

## Review notes

- When `SYSTEM_PROMPT`, `PROMPT_VERSION`, slicing, redaction order, or sanitizer order in `src/wiki/build.ts` changes, check that stale detection, deferred reporting, and failure counts still align with the report fields.
- When page rendering or parsing in `src/wiki/page.ts` changes, check round-tripping of the header JSON, provenance marker, generated marker, `## Used by`, and `## Files` sections, because `src/wiki/context.ts` and `src/wiki/query.ts` parse those shapes.
- When sanitizers in `src/wiki/sanitize.ts` or `src/wiki/query.ts` change, check `sanitizeBody`, `sanitizeField`, `sanitizeUntrusted`, `codeName`, and `textName` together, since build, context, and query apply different combinations to bodies, headers, and structured fields.
- When git invocation, ref discovery, deadlines, or page loading in `src/wiki/query.ts` changes, check `loadWiki` verdict computation, truncated-corpus handling, fetch-failure handling, and the exit codes returned by each command handler.
- When cache validation or GraphQL pagination in `src/wiki/coverage.ts` changes, check `isValidRow`, `parseCache`, cursor advancement, page limits, and the one-hour cache age test.
- When endpoint resolution or protocol handling in `src/wiki/events.ts` changes, check `resolveEndpoint` precedence, the allowlist in `emitWikiEvent`, timeout handling, and the buffer and ack parsing in `publish`.

<!-- openwiki:generated -->

## Used by

- `src/continuum/jetstream-sink.ts`
- `src/kb/read-interface.ts`
- `src/ship/muse-ci.ts`

## Files

- `src/wiki/build.ts`
- `src/wiki/cli.ts`
- `src/wiki/context.ts`
- `src/wiki/coverage.ts`
- `src/wiki/events.ts`
- `src/wiki/page.ts`
- `src/wiki/plan.ts`
- `src/wiki/query.ts`
- `src/wiki/sanitize.ts`
