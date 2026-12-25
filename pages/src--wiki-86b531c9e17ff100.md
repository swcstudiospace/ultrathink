<!-- openwiki:v1 {"module":"src/wiki","sourcesHash":"e3e88e86af168a5950e502bbdb5f5bdd35fe8f6a2b0bd50899564baf1c443b1c","sourceSha":"ddeb3f168ee47d2ef5e76be7501935851c89d8b2","sources":["src/wiki/build.ts","src/wiki/cli.ts","src/wiki/context.ts","src/wiki/coverage.ts","src/wiki/events.ts","src/wiki/page.ts","src/wiki/plan.ts","src/wiki/query.ts","src/wiki/sanitize.ts"]} -->
# src/wiki

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/wiki` builds model-written Markdown pages from tracked source files and provides build, query, coverage, and review-context readers for those pages.

## Interface

- `src/wiki/build.ts` exports `buildPagePrompt(module, read, fence?)` and `buildWiki(options)`; `src/wiki/cli.ts` `runWikiCli` calls `buildWiki`, and `parseWikiArgs` parses `--out`, `--repo`, `--max-pages`, `--model`, and `--dry-run`.
- `src/wiki/plan.ts` exports `isWikiSource`, `listSourceFiles`, `planModules`, `sourcesHash`, and `importersByModule`, plus `SourceFile` and `WikiModule`; `buildWiki` calls these to plan pages and compute importers.
- `src/wiki/page.ts` exports `pageFileName`, `renderPage`, `parsePageHeader`, `parsePage`, and `renderIndex`; build, context, and query code call them to write, split, and list pages.
- `src/wiki/sanitize.ts` exports `inert`, `sanitizeBody`, `codeName`, and `textName`; build and page code apply them to bodies and names.
- `src/wiki/query.ts` exports `parseQueryArgs`, `runQueryCli`, `loadWiki`, `repoNameOf`, `topicTerms`, `scorePage`, `specificTerms`, `sanitizeUntrusted`, `sanitizeField`, `relatedMatches`, and `sliceSafe`; `runQueryCli` dispatches `index`, `search`, `page`, `related`, `freshness`, `coverage`, and `consult`.
- `src/wiki/context.ts` exports `wikiContextEnabled` and `loadWikiContext`; the latter takes a `Run` function, cwd, timeout, and changed files, and returns `{text?, pages, reason?}`.
- `src/wiki/coverage.ts` exports `isSafeComponent`, `verdictFor`, `preferredEstateCheckout`, `defaultCacheDir`, `defaultReposRoot`, and `deriveCoverage`; `src/wiki/query.ts` calls `deriveCoverage` for `coverage`.
- `src/wiki/events.ts` exports `endpointFromUrl`, `resolveEndpoint`, `sanitizeDetail`, `emitWikiEvent`, and `publish`; `src/wiki/query.ts` wraps `emitWikiEvent` with its own queueing wrapper.

## Contracts

- `buildWiki` rewrites a page only when `sourcesHash(module, PROMPT_VERSION)` differs from the parsed header, re-renders unchanged-hash pages when the computed importer section differs, deletes orphan `pages/*.md` files, and writes pages and `index.md` via write-to-`.tmp` then rename.
- `buildWiki` caps a run by `maxPages`, orders stale modules by most recent `git log -300` path rank, records per-page failures with redacted messages truncated to 300 characters, defers remaining pages after 3 consecutive failures, and throws on an empty sanitized model body.
- `src/wiki/cli.ts` returns 2 for argument errors, 3 when `buildWiki` throws, 1 when `report.failed` is non-empty, otherwise 0; a dry run substitutes a completer that throws if called and `buildWiki` returns before creating directories, deleting orphans, or writing refreshed pages.
- `src/wiki/page.ts` `parsePageHeader` and `parsePage` return `null` unless the header prefix/suffix, JSON field types, provenance marker, and generated marker are present in order; `renderPage` JSON-escapes `>` in the header.
- `src/wiki/plan.ts` `listSourceFiles` includes only `git ls-files -s -z` entries with mode `100644`/`100755` matching `isWikiSource`, skips files over 1,000,000 bytes, and hashes on-disk bytes; `planModules` groups by directory with 150,000-byte pages and 40,000-byte folding by default, slicing oversized files.
- `src/wiki/context.ts` `loadWikiContext` catches all errors and returns `pages: []` with a `reason`; it fetches `refs/heads/openwiki`, caps changed files at 200, chooses at most 6 pages ordered by covered-file count then module, and truncates bodies to 6,000 characters.
- `src/wiki/coverage.ts` `verdictFor` returns `no-wiki` without a wiki head, `unknown` without a main head, with non-string or unparseable dates, or when the wiki is more than one day ahead, `citable` within 7 days behind, else `stale`; `deriveCoverage` validates cached rows and reuses a cache younger than one hour unless `refresh` is set.
- `src/wiki/events.ts` `emitWikiEvent` resolves to `null` when disabled, unconfigured, or on any publish failure, copies only allowlisted detail keys, and `publish` resolves to `null` on socket error, timeout, oversized buffer, or malformed acknowledgement.
- `src/wiki/query.ts` `loadWiki` returns `null` when the `openwiki` ref is unreadable, forces verdict `unknown` when truncated or when a fetch failed, and `parseQueryArgs` returns `{error}` for unknown, duplicate, misplaced, or command-mismatched options.

## Connections

- `src/wiki/build.ts` and `src/wiki/plan.ts` invoke `git` via `execFileSync`; `src/wiki/query.ts` and `src/wiki/context.ts` invoke `git` through injected or local runners, and `src/wiki/query.ts` prefixes commands with fixed `-c` overrides and a restricted `GIT_ALLOW_PROTOCOL`.
- `src/wiki/build.ts` depends on `MuseCompleter` from `src/muse/complete.ts` and `redactSecrets` from `src/redact.ts`; `src/wiki/cli.ts` creates a completer with `createMuseCompleter`, using `tmpdir()` as cwd and a 10-minute timeout.
- `src/wiki/coverage.ts` invokes `gh api graphql`, reads and writes `coverage.json` under `~/.local/share/openwiki` by default, and checks checkouts under `~/src/repos` by default.
- `src/wiki/events.ts` opens TCP or TLS sockets to a NATS endpoint resolved from `OPENWIKI_NATS_*`, `SUBSTRATE_NATS_URL` in `/etc/substrate/substrate.env`, or returns `null` when neither resolves.

## Review notes

- Check any prompt or slicing change in `src/wiki/build.ts` against `PROMPT_VERSION`, fence generation, `redactSecrets` ordering before `sanitizeBody`, and the refreshed-versus-stale branch.
- Check changes to `src/wiki/plan.ts` regexes, byte limits, and pagination for their effect on `sourcesHash`, page keys, and `importersByModule` resolution suffixes.
- Check changes to `src/wiki/sanitize.ts`, `sanitizeUntrusted`, `sanitizeField`, and `sectionList` in `src/wiki/query.ts` together, since page bodies, headers, and computed tails pass through different combinations of them.
- Check exit-code and event-emission paths in `src/wiki/cli.ts` and `src/wiki/query.ts` for every command, including unavailable, miss, truncated, and stale-fetch cases.
- Check `src/wiki/coverage.ts` cache validation, GraphQL pagination bounds, and checkout-name mapping when verdict or row-shape logic changes.

<!-- openwiki:generated -->

## Used by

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
