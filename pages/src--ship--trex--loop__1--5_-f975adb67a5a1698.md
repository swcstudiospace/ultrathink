<!-- openwiki:v1 {"module":"src/ship/trex/loop (1/5)","sourcesHash":"f97674db366dee209a2bfe3811dc97c4f18466e7fc05dd6360ac5cbf0e34d098","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/ship/trex/loop/comment.ts","src/ship/trex/loop/config.ts","src/ship/trex/loop/errors.ts","src/ship/trex/loop/ffi-gate.ts","src/ship/trex/loop/fixer.ts","src/ship/trex/loop/index.ts"]} -->
# src/ship/trex/loop (1/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements configuration validation, error extraction, comment rendering, fixer-session input construction, and a `bun:ffi` gate for the TREX loop in `src/ship/trex/loop`.

Interface
- `src/ship/trex/loop/index.ts` is a barrel that re-exports `config.ts`, `errors.ts`, `sandbox.ts`, `comment.ts`, `fixer.ts`, `scoring.ts`, and `loop.ts`; the contents of the last three re-exported implementation files beyond their names were not shown here except where imported by shown files.
- `src/ship/trex/loop/config.ts` exports `TrexLoopMode`, `TrexSandboxConfig`, `TrexRepoCheck`, `TrexLoopConfig`, `TrexLoopConfigError`, `RuntimeCheckResolution`, `resolveTrexLoopConfig`, `resolveRuntimeCheck`, `dangerousInterpreterFlag`, `isCredentialEnvName`, and `isForbiddenRequiredArtifact`. `resolveTrexLoopConfig` calls the latter three during validation; no external caller is shown.
- `src/ship/trex/loop/errors.ts` exports `TrexError`, `normaliseSignature`, `trexErrorId`, `extractErrors`, and `missingArtifactError`. `extractErrors` and `missingArtifactError` call the first two exported helpers internally.
- `src/ship/trex/loop/comment.ts` exports `TrexTrace`, `CodeblockProvider`, `TrexCommentInput`, `escapeInlineCode`, and `buildTrexCommentBody`. `buildTrexCommentBody` calls the internal `renderTrace`, which calls `escapeInlineCode` and the internal `escapeFence`/`sanitizeTraceText`.
- `src/ship/trex/loop/fixer.ts` exports `FixerSessionInput`, `FixerResult`, `TrexFixer`, and `buildFixerSessionInput`, which calls `escapeInlineCode` from `comment.ts`. The shown `buildFixerSessionInput` uses only each trace's `errorId` plus repo/PR/round inputs; its declared `cwd` field is not read in the shown body.
- `src/ship/trex/loop/ffi-gate.ts` exports only `refuseFfi`; installation runs at module load through the internal `install` and `wrap`.

Contracts
- In `src/ship/trex/loop/config.ts`, `resolveTrexLoopConfig` requires a JSON object, enforces exact keys at root, sandbox, and per-repo levels (with legacy `envGapPatterns` shape-validated then dropped before the root exact-key check), requires non-empty `configVersion`, `mode` of `advisory` or `gate`, non-negative integer `maxFixerRounds`, bounded positive numbers for sandbox limits, non-empty string lists where required, and `PATH` in `envAllowlist`. Every violation throws `TrexLoopConfigError` whose message is `trex loop config invalid at ${key}: ${detail}` and whose `name` is `TrexLoopConfigError`.
- The same validator rejects credential-shaped env names via `isCredentialEnvName`, rejects repo commands whose `argv[0]` contains `/` or `\` or is absent from `commandAllowlist`, rejects commands where `dangerousInterpreterFlag` returns a flag, and rejects required artifacts where `isForbiddenRequiredArtifact` returns true. `resolveRuntimeCheck` returns `{state:"not-runnable"}` for a repo not present as an own key in `config.repos`, otherwise `{state:"ok", check}`.
- `dangerousInterpreterFlag` normalises the binary basename (path stripped, `.exe` stripped, lowercased, trailing version suffix stripped for the base-name check, Python-family and JRuby names mapped) and scans only operands before `--` and, for non-Bun interpreters, before the first bare script operand (with Bun subcommands allowed through); known value-taking flags consume the next operand, and unknown flags without `=` cause the next bare operand to be skipped as a presumed value.
- In `src/ship/trex/loop/errors.ts`, `trexErrorId` is `trex-` plus the first 16 hex chars of SHA-256 over `${signature}\0${file}\0${command}`. `normaliseSignature` strips `:line(:col)` only after a known extension, replaces ISO timestamps, hex literals, temp paths, and durations, collapses whitespace, trims, and lowercases; bare numbers are left literal. `extractErrors` groups by that ID in first-seen order, incrementing `occurrences`, keeping the first line. `errorLines` keeps trimmed lines matching `ERROR_MARKER`, `^not ok`, or `✗✕✘✖` unless `isZeroCountSummary` stripped all markers; `×` is not a failure glyph. File extraction uses `FILE_LINE`, which requires a known extension followed by `:line`.
- In `src/ship/trex/loop/comment.ts`, `sanitizeTraceText` strips ANSI CSI/OSC sequences, normalises `\r\n`, removes control and bidi/format characters, escapes `&`, neutralises `trex_fix` closers, escapes tags and lone `>`, rewrites markdown links to `text (url)`, inserts a zero-width space after `@​` and after leading heading `#`, and replaces every backtick run with `'`, with a final pass escaping remaining `<​` and spaced `trex_fix` closers. `escapeInlineCode` applies a similar strip/escape pipeline, entity-encodes `\` and renders backtick/`*` as `'`, and collapses newlines to spaces. `renderTrace` caps `line` and `codeblock` at 2,000 chars; `stderrExcerpt` is rendered through `escapeFence` without a cap in this file. `buildTrexCommentBody` returns only the header when `traces` is empty.
- In `src/ship/trex/loop/ffi-gate.ts`, `install` returns `null` when requiring `bun:ffi` throws, `undefined` when wrapping throws, and otherwise a frozen gate stored under `Symbol.for("ultrathink.trex.ffi-gate")`; if that symbol is already present it returns the existing gate. Wrapped `dlopen`, `linkSymbols`, `CFunction`, and `cc` call the most recently armed refusal if any, else delegate via `Reflect.apply` or `Reflect.construct` depending on `new.target`. `refuseFfi` returns `{armed:false with a no-op restore}` semantics split as: when there is no gate it returns `armed: gate === null`; otherwise it arms and computes `armed` by comparing each native name on the dynamically imported namespace against its `default`.

Connections
- `src/ship/trex/loop/errors.ts` depends on `createHash` from `node:crypto`.
- `src/ship/trex/loop/ffi-gate.ts` depends on `createRequire` from `node:module` and a dynamic `import("bun:ffi")`.
- `src/ship/trex/loop/comment.ts` depends on the `TrexError` type from `errors.ts`; `CodeblockProvider` is defined in terms of it.
- `src/ship/trex/loop/fixer.ts` depends on `escapeInlineCode` and `TrexTrace` from `comment.ts` and on the `TrexCommandRunner` type from `sandbox.ts` (whose implementation was not shown).
- `src/ship/trex/loop/config.ts` has no imports in the shown source.

Review notes
- Check any change to `normaliseSignature`, `FILE_LINE`, `ERROR_MARKER`, or `isZeroCountSummary` in `errors.ts` for its effect on ID stability and on which lines mint errors, since grouping, recurrence, and `missingArtifactError` all flow through the same ID function.
- Check ordering inside `sanitizeTraceText` and `escapeInlineCode` when editing them: `&` escaping precedes tag handling, `trex_fix` neutralisation interacts with the `>` escape, and backtick replacement is total rather than length-capped.
- Check additions to exact-key lists, allowlist checks, `isCredentialEnvName`, `isForbiddenRequiredArtifact`, or `dangerousInterpreterFlag` name/flag tables in `config.ts`, because `resolveTrexLoopConfig` rejects unknown keys and unlisted binaries outright.
- Check `ffi-gate.ts` load order assumptions: `install()` runs once at import, and `refuseFfi`'s `armed` result depends on identity between the imported namespace and its `default` for every name in `NATIVE_CALLS`.
- Check that `buildFixerSessionInput` in `fixer.ts` continues to derive `errorIds` from traces without copying other trace fields into the prompt string.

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
