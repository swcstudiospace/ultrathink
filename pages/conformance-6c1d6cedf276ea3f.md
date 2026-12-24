<!-- openwiki:v1 {"module":"conformance","sourcesHash":"75651d29f06fdceacc0517f871bb73518cb4e5cd81922dee4481e2994f67f0d4","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["conformance/claude-code-subject.ts","conformance/grok-build-subject.ts","conformance/hermes-subject.ts","conformance/muse-subject.ts","conformance/omp-subject.ts","conformance/prime-agent-subject.ts","conformance/suite.ts"]} -->
# conformance

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides conformance subjects that expose different host entry points through a common interface for shared behavioural tests.

## Interface

`conformance/suite.ts` exports `ConformanceSubject` — with `name`, `capabilities`, `commands`, and `invoke(command, input, correlationId)` — and `registerConformance(subject)`, which registers `bun:test` tests against a subject. No call sites for the factory functions below appear in the given sources.

The other files export one factory each, all returning a `ConformanceSubject`: `createClaudeCodeSubject` in `conformance/claude-code-subject.ts`, `createGrokBuildSubject` in `conformance/grok-build-subject.ts`, `createHermesSubject` in `conformance/hermes-subject.ts`, `createMuseSubject` in `conformance/muse-subject.ts`, `createOmpConformanceSubject` in `conformance/omp-subject.ts`, and `createPrimeAgentSkillSubject` in `conformance/prime-agent-subject.ts`. Helper functions such as `readCommandNames` and `registeredNames` are module-private.

## Contracts

`registerConformance` enforces five properties: an unknown command returns `ok: false` with `error.category` `"invalid_input"`; every declared command returns an object with a boolean `ok`; error messages, lowercased, contain none of `"token"`, `"secret"`, `"password"`; re-invoking with the same input and correlation id returns the same `ok`; and every capability value is a boolean.

All subjects except the Omp one execute nothing in `invoke`: they return `invalid_input` for undeclared commands, `internal` when a previously declared backing file or registration is no longer found, and `{ ok: true }` otherwise. Declared commands are captured in a `Set` at creation, so `invoke` compares against the creation-time list before re-checking the backing source.

Creation-time behaviour differs by subject. `conformance/claude-code-subject.ts` and `conformance/grok-build-subject.ts` read `*.md` filenames from `commands/`, strip the extension, sort them, and throw if none exist; the Claude Code subject additionally throws at creation if `hooks/hooks.json` is missing, while the Grok Build subject performs no such check. `conformance/hermes-subject.ts` extracts names from `register_command(...)` string literals in `hosts/hermes/__init__.py`, adds `ultrathink-<​key>` for each key of its `COMMANDS` table when the f-string verb registration is present, deduplicates and sorts, and throws if no names are found; its `invoke` re-reads that file on each call. `conformance/muse-subject.ts` reads `capabilities.commands` from `.muse-plugin/plugin.json`, throws if empty, keeps manifest order for `commands`, and maps each `id` to its `path` resolved from the repo root. `conformance/prime-agent-subject.ts` collects `/ultrathink-*` tokens from table lines in the `## Controls` section of `hosts/prime-agent/SKILL.md`, throwing if the section or any such token is absent.

`conformance/omp-subject.ts` is the exception: `invoke` actually runs the command handler. Each call opens a fresh session — a temporary sandbox, a mocked `ExtensionAPI` recording registrations, and a pinned environment that keeps only `PATH` and `TMPDIR` from the inherited environment — and disposes of it in a `finally` block, restoring the saved environment and deleting the sandbox. Its capabilities are derived from a probe session at creation (`supports_slash_commands` and `supports_hooks` from recorded registrations and events) rather than fixed. Handler errors become category `"internal"`, with the message replaced by a fixed withheld-details string when it matches the secret-like pattern. Input is reduced to a string: the input itself if a string, its `args` property if that is a string, otherwise `""`.

## Connections

All subjects depend on `node:fs` and `node:path`; `conformance/omp-subject.ts` also uses `node:os` and imports `createOmpExtension` and the `ExtensionAPI` type from `src/host/omp.ts`, deriving its mock's types from that interface. `conformance/suite.ts` depends on `bun:test`. Filesystem dependencies are `commands/` and `hooks/hooks.json` (Claude Code, Grok Build), `hosts/hermes/__init__.py` (Hermes), `.muse-plugin/plugin.json` (Muse), `hosts/prime-agent/SKILL.md` and `hosts/prime-agent/commands/<​name>/SKILL.md` (Prime Agent), resolved relative to each subject file's directory.

## Review notes

Check creation-time versus invoke-time divergence: declared lists are snapshots, so added commands are rejected as unknown and removed ones surface only through the invoke-time existence re-check. Check the parsers when their sources change format — the Hermes regexes over Python source, the Prime Agent Controls-table scan, and the Muse manifest shape all silently change the declared set, and an empty result throws everywhere except in `conformance/omp-subject.ts`, where an empty command list makes `supports_slash_commands` false instead. Check capability literals against what is actually probed: most subjects hardcode them, including `supports_hooks: true` in subjects that check no hook artefact at invoke time. For `conformance/omp-subject.ts`, check environment save/restore and sandbox cleanup on handler failure, and that error-message filtering still covers the suite's forbidden substrings, noting that other subjects interpolate the requested command name into their `invalid_input` messages.

<!-- openwiki:generated -->

## Files

- `conformance/claude-code-subject.ts`
- `conformance/grok-build-subject.ts`
- `conformance/hermes-subject.ts`
- `conformance/muse-subject.ts`
- `conformance/omp-subject.ts`
- `conformance/prime-agent-subject.ts`
- `conformance/suite.ts`
