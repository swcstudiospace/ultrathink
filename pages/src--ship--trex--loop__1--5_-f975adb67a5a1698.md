<!-- openwiki:v1 {"module":"src/ship/trex/loop (1/5)","sourcesHash":"c3d32af91614916341d8d799ef0bd18411d4751bae20c071e99c247c8dd8ebe8","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/ship/trex/loop/comment.ts","src/ship/trex/loop/config.ts","src/ship/trex/loop/errors.ts","src/ship/trex/loop/ffi-gate.ts","src/ship/trex/loop/fixer.ts","src/ship/trex/loop/index.ts"]} -->
# src/ship/trex/loop (1/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the TREX loop's configuration validation, error extraction, trace-comment rendering, `bun:ffi` gating, and fixer-session input construction.

## Interface

- `src/ship/trex/loop/index.ts` re-exports `config.ts`, `errors.ts`, `sandbox.ts`, `comment.ts`, `fixer.ts`, `scoring.ts`, and `loop.ts`; only the first, second, fourth, and fifth of those files' contents, plus `ffi-gate.ts`, are shown here.
- `src/ship/trex/loop/config.ts` exports `TrexLoopMode`, `TrexSandboxConfig`, `TrexRepoCheck`, `TrexLoopConfig`, `TrexLoopConfigError`, `dangerousInterpreterFlag`, `isCredentialEnvName`, `isForbiddenRequiredArtifact`, `resolveTrexLoopConfig`, `RuntimeCheckResolution`, and `resolveRuntimeCheck`.
- `src/ship/trex/loop/errors.ts` exports `TrexError`, `normaliseSignature`, `trexErrorId`, `extractErrors`, and `missingArtifactError`.
- `src/ship/trex/loop/comment.ts` exports `TrexTrace`, `CodeblockProvider`, `escapeInlineCode`, `TrexCommentInput`, and `buildTrexCommentBody`; within the shown files, `fixer.ts` calls `escapeInlineCode`.
- `src/ship/trex/loop/fixer.ts` exports `FixerSessionInput`, `FixerResult`, `TrexFixer`, and `buildFixerSessionInput`.
- `src/ship/trex/loop/ffi-gate.ts` exports `refuseFfi`. No external callers of these exports are shown in the given source.

## Contracts

- `resolveTrexLoopConfig` in `src/ship/trex/loop/config.ts` rejects non-object roots, unknown keys, and missing required keys via `exactKeys`, throwing `TrexLoopConfigError` naming the key path. A legacy `envGapPatterns` key is shape-validated with `stringList` and deleted before the exact-key check. `configVersion` must be a non-empty string, `mode` must be `"advisory"` or `"gate"`, and `maxFixerRounds` must be a non-negative integer.
- Sandbox numbers pass `positiveNumber` bounds: `timeoutMs` ≤ 2147483647, `maxMemoryMb` ≤ 65536, `maxOutputBytes` ≤ 16 MiB. `envAllowlist` and `commandAllowlist` must be non-empty string lists; `envAllowlist` must include `"PATH"` and must contain no name for which `isCredentialEnvName` returns true. Each repo `command[0]` must be a bare name without `/` or `\`, must appear in `commandAllowlist`, and must not yield a flag from `dangerousInterpreterFlag`; each `requiredArtifacts` entry must not satisfy `isForbiddenRequiredArtifact`.
- `resolveRuntimeCheck` uses `hasOwnProperty` on `config.repos` and returns `{state: "not-runnable", reason}` for an unconfigured repo instead of constructing a command.
- In `src/ship/trex/loop/errors.ts`, `trexErrorId` is `trex-` plus the first 16 hex chars of a SHA-256 over `signature\0file\0command`. `normaliseSignature` strips `file:line[:col]` suffixes only after listed extensions, replaces ISO timestamps, hex literals, `/tmp`-style paths, and durations, collapses whitespace, and lowercases; bare numbers are left literal. `extractErrors` keeps only lines matching its error markers, TAP `not ok`, or failure glyphs, excluding lines classified by `isZeroCountSummary`, groups by ID in a `Map`, increments `occurrences` on repeats, and preserves the first literal line.
- `buildTrexCommentBody` in `src/ship/trex/loop/comment.ts` returns only the header when `traces` is empty. `renderTrace` truncates `line` and `codeblock` to 2000 chars. `sanitizeTraceText` strips ANSI/control/bidi characters, escapes `&` before other substitutions, neutralises spaced `<​/trex_fix>` closers before escaping lone `>`, flattens markdown links, inserts a zero-width space after `@​` and after leading `#`, replaces backtick runs with `'`, and escapes remaining `<​` last. `escapeInlineCode` additionally entity-encodes `\ [ ] ( )` and converts `` ` `` and `*` to `'`, and collapses newlines to spaces.
- `buildFixerSessionInput` in `src/ship/trex/loop/fixer.ts` builds its prompt from the escaped repo, optional PR number, and one escaped `errorId` heading per trace; it does not interpolate trace `command`, `file`, `line`, or `stderrExcerpt` into the prompt. It returns `errorIds` in trace order and `round` unchanged.
- `refuseFfi` in `src/ship/trex/loop/ffi-gate.ts` returns `{armed: true, restore: no-op}` when `bun:ffi` cannot be required, `{armed: false, restore: no-op}` when wrapping throws, and otherwise arms a refusal whose restore splices exactly its own entry; `armed` is then computed by comparing each wrapped name on the imported namespace against its `default`.

## Connections

- `src/ship/trex/loop/errors.ts` depends only on `node:crypto`. `src/ship/trex/loop/ffi-gate.ts` depends on `node:module` and on runtime `bun:ffi`.
- `src/ship/trex/loop/comment.ts` imports the `TrexError` type from `errors.ts`. `src/ship/trex/loop/fixer.ts` imports `escapeInlineCode` and `TrexTrace` from `comment.ts` and the `TrexCommandRunner` type from `sandbox.ts`, whose contents are not shown.

## Review notes

- In `config.ts`, check any change to `dangerousInterpreterFlag` against its per-interpreter branches: name normalisation, Deno's pre-subcommand scan, value-taking-flag consumption, unknown-flag operand consumption, and short-flag cluster walking all affect which configured commands are rejected.
- Check changes to `isCredentialEnvName` and `isForbiddenRequiredArtifact` for both over-broad matches (for example the `MONKEY`/`TURKEY`/`KEYSTONE` exception) and delimiter-free names they are written to catch.
- In `errors.ts`, test marker changes against `isZeroCountSummary`: the two functions interact, so a new benign phrase or marker form can change which lines mint errors. Check `FILE_LINE` changes against host:port and version strings.
- In `comment.ts`, preserve substitution ordering in both sanitizers; moving the `&` escape, the `trex_fix` neutralisation, or the final `<​` escape changes output for entity-smuggled input.
- In `ffi-gate.ts`, check load order and the `NATIVE_CALLS` equality test in `refuseFfi`, since `armed` depends on the wrapped functions being the same objects later importers receive.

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
