<!-- openwiki:v1 {"module":"src (4/4)","sourcesHash":"c9fae288cc82c0d09baa11197537bda0786e3f9a2822f30f585779c44722bd4d","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["src/wiki/plan.ts","src/wiki/sanitize.ts"]} -->
# src (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase plans deterministic codebase-wiki pages from tracked source files and transforms page text and names before publication.

## Interface

`src/wiki/plan.ts` exports the `SourceFile` interface (`path`, `digest`, `bytes`, and optional `slice` with `index`/`count`) and the `WikiModule` interface (`key`, `area`, `files`). It exports `isWikiSource(path)`, which tests a path against file-type and exclusion patterns; `listSourceFiles(repoRoot)`, which enumerates and hashes tracked files; `planModules(files, pageBytes, foldBytes)`, which groups files into pages; `sourcesHash(module, salt)`, which hashes a salt plus each file's path, digest, and slice position; and `importersByModule(modules, read)`, which takes a caller-supplied `read(path)` function and returns a map from area to importing file paths. Internal to the file, `paginate` is called by `planModules`, and `byPath` is used for path ordering.

`src/wiki/sanitize.ts` exports `inert(text)`, `sanitizeBody(body)`, `codeName(value)`, and `textName(value)`. Within that file, `sanitizeBody` calls `inert`, and `textName` calls both `codeName` and `inert`. No external callers are shown in the given source.

## Contracts

In `src/wiki/plan.ts`, defaults are 150,000 bytes per page, a 40,000-byte fold threshold, a 1,000,000-byte maximum file size, and at most 20 importers per module. `isWikiSource` accepts listed source extensions (including TypeScript, JavaScript, Python, Rust, Go, C#, Java, Kotlin, Ruby, shell, SQL, and proto) and `.github` YAML files, while excluding paths under `node_modules`, `vendor`, `dist`, `build`, `fixtures`, `test`, `tests`, `__tests__`, `coverage`, or `Migrations`, plus test/spec suffixes, `_test.py`/`_test.go`, and `.min.*` files. `listSourceFiles` parses only stage-0 `git ls-files -s -z` entries with modes `100644` or `100755`, skips paths that are missing on disk or exceed the maximum size, computes a SHA-256 digest from on-disk bytes, and returns entries sorted by path. `planModules` always splits the top level, keeps a non-root directory together when its total is within the page budget or it has no subdirectories, folds subdirectories under the fold threshold into the parent when below the top level, slices files larger than a page into `ceil(bytes / pageBytes)` pieces, packs pieces in path order, names multi-page modules `area (n/m)`, uses `(root)` for the root area, and sorts modules with numeric-aware comparison. `importersByModule` considers only script extensions, only relative imports matched by its `from`/`import`/`require` pattern, resolves targets by trying no suffix, script extensions, and `/index` variants, skips same-area and unresolved targets, and returns sorted importer lists truncated to 20.

In `src/wiki/sanitize.ts`, `inert` inserts a zero-width space (U+200B) after `<​` not already followed by one, after `]` before `(` or `:`, after `:` before `//` (allowing backslashes), inside `www` before `.`, after `@​` not already followed by one, and after `&` before `#` or a letter. `sanitizeBody` removes HTML comments (including unterminated ones), replaces inline links and images with their label text, replaces bare URLs and `www​.` links with `[link removed]`, trims, then applies `inert`. `codeName` replaces runs of control characters, DEL, and backticks with `_`. `textName` applies `codeName`, then `inert`, then backslash-escapes `\`, `[`, and `]`.

## Connections

`src/wiki/plan.ts` depends on `node:child_process` (`execFileSync` for `git ls-files`), `node:crypto` (`createHash`), `node:fs` (`readFileSync`, `statSync`), and `node:path` (`join`, `posix`). `src/wiki/sanitize.ts` has no imports in the given source. The two files do not import each other in the given source.

## Review notes

Check changes to the inclusion/exclusion regexes and extension lists in `src/wiki/plan.ts`, since they change which files are documented. Check page-size, fold, and slice arithmetic, because `sourcesHash` incorporates slice index/count and `paginate` approximates sliced byte sizes with `ceil(file.bytes / count)`. Check `listSourceFiles` failure behaviour: `execFileSync` and `readFileSync` can throw, while a missing file is silently skipped via `statSync`. Check `importersByModule` resolution order and the 20-importer cap when import syntax or layout conventions change. In `src/wiki/sanitize.ts`, check every regex against nested or backslash-containing constructs when modifying `inert` or `sanitizeBody`, and verify `codeName`/`textName` handling of control characters, backticks, and brackets.

<!-- openwiki:generated -->

## Used by

- `hooks/answers.ts`
- `hooks/compact-reset.ts`
- `hooks/engine.ts`
- `hooks/flow-eval.ts`
- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `hooks/uplift.ts`
- `scripts/cursor-hooks.ts`
- `scripts/cursor-plugin.ts`
- `scripts/hosted-swarm-experiment.ts`
- `scripts/mcp-register.ts`
- `scripts/onboard.ts`
- `scripts/reconcile-filing.ts`
- `scripts/render-env-docs.ts`
- `scripts/setup.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/checkout.ts`
- `services/review-app/dispatch.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/jobs.ts`

## Files

- `src/wiki/plan.ts`
- `src/wiki/sanitize.ts`
