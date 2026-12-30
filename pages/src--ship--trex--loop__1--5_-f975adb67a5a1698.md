<!-- openwiki:v1 {"module":"src/ship/trex/loop (1/5)","sourcesHash":"019e9fa0de29999922b9626f673e1c52833cb8c35df8f054ff2f41f86d163d70","sourceSha":"99ee50fd6899a86109cee3618d99a98d81961955","sources":["src/ship/trex/loop/comment.ts","src/ship/trex/loop/config.ts","src/ship/trex/loop/errors.ts","src/ship/trex/loop/ffi-gate.ts","src/ship/trex/loop/fixer.ts","src/ship/trex/loop/index.ts","src/ship/trex/loop/kb-access.ts"]} -->
# src/ship/trex/loop (1/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the TREX loop's configuration validation, error extraction, trace-comment rendering, fixer-session inputs, `bun:ffi` refusal, and KB-context assembly.

## Interface (exported names and what calls them)

- `src/ship/trex/loop/index.ts` re-exports `config.ts`, `errors.ts`, `comment.ts`, `fixer.ts`, and `kb-access.ts`; it also re-exports `sandbox.ts`, `scoring.ts`, and `loop.ts`, whose contents are not shown here.
- `src/ship/trex/loop/config.ts`: `TrexLoopMode`, `TrexSandboxConfig`, `TrexRepoCheck`, `TrexLoopConfig`, `TrexLoopConfigError`, `dangerousInterpreterFlag`, `isCredentialEnvName`, `isForbiddenRequiredArtifact`, `resolveTrexLoopConfig`, `RuntimeCheckResolution`, `resolveRuntimeCheck`. Internal validation calls the three predicates.
- `src/ship/trex/loop/errors.ts`: `TrexError`, `normaliseSignature`, `trexErrorId`, `extractErrors`, `missingArtifactError`.
- `src/ship/trex/loop/comment.ts`: `TrexTrace`, `CodeblockProvider`, `TrexCommentInput`, `escapeInlineCode`, `buildTrexCommentBody`. `buildFixerSessionInput` in `fixer.ts` calls `escapeInlineCode`; `renderTrace` is internal.
- `src/ship/trex/loop/fixer.ts`: `FixerSessionInput`, `FixerResult`, `TrexFixer`, `buildFixerSessionInput`.
- `src/ship/trex/loop/ffi-gate.ts`: only `refuseFfi`.
- `src/ship/trex/loop/kb-access.ts`: `TrexKbQueryFn`, `TrexKbContext`, `TrexKbAccess`, `trexKbMissingContext`, `createTrexKbAccess`, `summarizeTrexKbContext`. `createTrexKbAccess` returns the `TrexKbAccess` function; no external callers are shown in these files.

## Contracts (invariants and failure behaviour the code enforces)

- `resolveTrexLoopConfig` throws `TrexLoopConfigError` naming the key for: non-object roots, unknown or missing keys, empty `configVersion`, `mode` other than `"advisory"`/`"gate"`, negative or non-integer `maxFixerRounds`, and non-finite or out-of-range `sandbox.timeoutMs` (≤2,147,483,647), `maxMemoryMb` (≤65,536), and `maxOutputBytes` (≤16 MiB). A legacy `envGapPatterns` key is shape-validated then deleted before the exact-key check. `envAllowlist` and `commandAllowlist` must be non-empty string arrays; `envAllowlist` must include `"PATH"` and rejects any name matching `isCredentialEnvName`. Each repo command must be non-empty, start with a bare basename (no `/` or `\`) present in `commandAllowlist`, and return `undefined` from `dangerousInterpreterFlag`. Every `requiredArtifacts` entry must return `false` from `isForbiddenRequiredArtifact`, which rejects absolute/`..` paths, `.git`/`.github`/`node_modules` segments, `.env*`, key/certificate files, manifests and generic lockfiles, executable build wiring, `.cargo`, patch paths, and test/fixture directories and files. `resolveRuntimeCheck` uses `hasOwnProperty` and returns `{state:"not-runnable"}` for unconfigured repos.
- `dangerousInterpreterFlag` normalises basenames (`.exe` removal, version-suffix stripping, Python/Ruby variant mapping) and returns a flag string for inline-code invocations across `deno`, `bun`/`node`, Python, shells, PowerShell, Perl, Ruby, Lua, PHP, and Rscript, with subcommand/script-operand-aware scanning and value-flag skipping.
- `normaliseSignature` strips `:line(:col)` only after listed extensions, timestamps, hex addresses, temp paths, and durations, then collapses whitespace and lowercases; bare numbers are left literal. `trexErrorId` is `trex-` plus the first 16 hex chars of SHA-256 over `signature\0file\0command`. `extractErrors` trims lines, excludes zero-count summaries via `isZeroCountSummary`, requires an error marker, TAP `not ok`, or `✗✕✘✖`, extracts files only via the extension-constrained `FILE_LINE`, and groups by ID incrementing `occurrences`. `missingArtifactError` synthesises an error whose `file` is the artifact name.
- `sanitizeTraceText` strips ANSI/control/bidi characters, escapes `&` before other replacements, neutralises `<​/trex_fix>` closers and remaining tags/`>`, flattens markdown links, inserts a zero-width space after `@​` and in headings, and replaces every backtick run with `'`, with a final `<​` escape. `escapeInlineCode` applies similar stripping plus entity-encoding of `\ [ ] ( )` and `'` for backtick/`*`, and joins newlines to spaces. `renderTrace` slices `line` and `codeblock` to 2,000 chars (`CODEBLOCK_MAX_CHARS`); `stderrExcerpt` is not sliced in the shown code. `buildTrexCommentBody` always emits the header and outcome line; labels and per-trace sections appear only when non-empty.
- `buildFixerSessionInput` puts only the escaped repo, optional PR number, and one escaped `errorId` heading per trace into the prompt; it does not interpolate trace `file`, `command`, `line`, `stderrExcerpt`, or `codeblock`. `TrexFixer` callers receive a required `runSandboxed` in `ctx`.
- `refuseFfi` returns `{armed:false, restore:noop}` when `install()` returned `undefined`, `{armed:true, restore:noop}` when `bun:ffi` could not be required (`null`), and otherwise arms a refusal where the latest armed entry wins; the returned `restore` removes only its own entry. `armed` after arming requires every native name on the dynamically imported module to equal its `default` counterpart.
- In `kb-access.ts`, `fetchTrexKbContext` caps results at 12 hits and 6,000 excerpt chars total with a per-part limit of 4, sets `truncated` when caps drop hits, records per-part query failures as `freshness:null` plus `error`, and derives `status` as `present` if any hit, else `empty` if any part was readable, else `missing`. `createTrexKbAccess` catches all failures into `trexKbMissingContext`.

## Connections (what it depends on)

- `src/ship/trex/loop/errors.ts` imports `createHash` from `node:crypto`; `ffi-gate.ts` imports `createRequire` from `node:module` and dynamically imports `bun:ffi`.
- `comment.ts` type-imports `TrexError` from `errors.ts`; `fixer.ts` imports `escapeInlineCode`/`TrexTrace` from `comment.ts` and the `TrexCommandRunner` type from `sandbox.ts` (not shown).
- `kb-access.ts` type-imports `KbQueryResult` from `src/kb/read-interface.ts`, imports `deriveKbParts` from `src/ship/kb-context.ts`, and lazily imports `queryKb` from `src/kb/read-interface.ts`, clearing its cached promise on import rejection so a later call retries.

## Review notes (what to check when it changes)

- Check replacement ordering in `sanitizeTraceText`/`escapeInlineCode`: `&`-escaping, `trex_fix` handling, and the final `<​` pass interact, and backtick removal must stay total.
- Check any change to `dangerousInterpreterFlag` against script-operand boundaries, value-flag consumption, unknown-flag handling, and short-flag clusters, since it is the only check on configured commands beyond the basename allowlist.
- Check `ERROR_MARKER`, `isZeroCountSummary`, and `normaliseSignature` together: loosening one changes which lines mint errors and whether distinct failures merge into one ID.
- Check `refuseFfi`'s `armed` computation and `install()` ordering relative to other `bun:ffi` imports; a change to `NATIVE_CALLS` must match what `wrap` replaces.
- Check that `buildFixerSessionInput`'s prompt gains no trace fields beyond `errorId`, and that KB caps, `interfaceVersion ??=` (first result only), and verbatim per-part `freshness` are preserved.

<!-- openwiki:generated -->

## Used by

- `src/ship/ci-suites.ts`
- `src/ship/muse-ci.ts`
- `src/test.setup.ts`

## Files

- `src/ship/trex/loop/comment.ts`
- `src/ship/trex/loop/config.ts`
- `src/ship/trex/loop/errors.ts`
- `src/ship/trex/loop/ffi-gate.ts`
- `src/ship/trex/loop/fixer.ts`
- `src/ship/trex/loop/index.ts`
- `src/ship/trex/loop/kb-access.ts`
