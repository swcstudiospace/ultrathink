<!-- openwiki:v1 {"module":"conformance","sourcesHash":"05895133fd9817ebfb1107f4ea7eb80c6b00c9b4db9ac53ed82af6542bf64552","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["conformance/claude-code-subject.ts","conformance/grok-build-subject.ts","conformance/hermes-subject.ts","conformance/muse-subject.ts","conformance/omp-subject.ts","conformance/prime-agent-subject.ts","conformance/suite.ts"]} -->
# conformance

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines a shared conformance suite and per-host subjects that check each host exposes its declared commands through a common interface.

## Interface

- `conformance/suite.ts` exports `ConformanceSubject` — `name`, boolean-valued `capabilities`, `commands`, and `invoke(command, input, correlationId)` returning `{ ok, error? }` — and `registerConformance(subject)`, which registers `bun:test` cases that read `subject.name`, `subject.commands`, and `subject.capabilities` and call `subject.invoke`.
- `conformance/claude-code-subject.ts` exports `createClaudeCodeSubject()`, `conformance/grok-build-subject.ts` exports `createGrokBuildSubject()`, `conformance/hermes-subject.ts` exports `createHermesSubject()`, `conformance/muse-subject.ts` exports `createMuseSubject()`, `conformance/omp-subject.ts` exports `createOmpConformanceSubject()`, and `conformance/prime-agent-subject.ts` exports `createPrimeAgentSkillSubject()`; each returns a `ConformanceSubject`.
- No call sites for the factory functions appear in the given sources; within them, only `registerConformance` consumes a subject.

## Contracts

- Every factory snapshots its command list at creation into a sorted array, except `conformance/muse-subject.ts`, which keeps manifest order, and `conformance/omp-subject.ts`, which sorts registered names. Later `invoke` calls compare against that snapshot, except Hermes, which also re-reads its registration file.
- Creation throws when the declared set is empty in `conformance/claude-code-subject.ts`, `conformance/grok-build-subject.ts`, `conformance/hermes-subject.ts`, `conformance/muse-subject.ts`, and `conformance/prime-agent-subject.ts`; `conformance/claude-code-subject.ts` also throws when `hooks/hooks.json` is absent, and `conformance/prime-agent-subject.ts` throws when the Controls section is missing. Filesystem and JSON parse errors from reads at creation propagate.
- All `invoke` implementations return `ok: false` with `error.category` `invalid_input` and message `unknown command: <​name>` for undeclared names. Declared names whose backing file or registration has disappeared return `ok: false` with category `internal`; otherwise they return `ok: true`.
- The file-checking subjects in `conformance/claude-code-subject.ts`, `conformance/grok-build-subject.ts`, `conformance/muse-subject.ts`, and `conformance/prime-agent-subject.ts` execute nothing; they only test existence of `commands/<​name>.md`, the manifest `path` per command, or `hosts/prime-agent/commands/<​name>/SKILL.md`. `conformance/hermes-subject.ts` re-parses `hosts/hermes/__init__.py` on each call. `conformance/omp-subject.ts` actually runs the handler in a fresh mocked session per call.
- `registerConformance` in `conformance/suite.ts` asserts: unknown commands fail with `invalid_input`; every declared command succeeds with `{}` input; lowercased error messages contain none of `token`, `secret`, `password`; re-invoking with identical input and correlation id returns the same `ok`; and every capability value is a boolean.
- Capability flags are literal in all subjects except `conformance/omp-subject.ts`, where `supports_slash_commands` and `supports_hooks` derive from whether the probe session registered any commands or events, and `supports_persistent_state` is `true`. Only Hermes and Prime Agent set `supports_subagents: true`; only Hermes, Omp, and Prime Agent set `supports_persistent_state: true`; none sets `supports_interactive_prompts: true`.

## Connections

- All subjects depend on the `ConformanceSubject` type from `conformance/suite.ts` and on `node:fs` and `node:path`; `conformance/suite.ts` depends on `bun:test`, and `conformance/omp-subject.ts` additionally on `node:os` and on `createOmpExtension` and `ExtensionAPI` from `src/host/omp.ts`.
- On-disk inputs are `commands/*.md` and `hooks/hooks.json` for `conformance/claude-code-subject.ts`, `commands/*.md` for `conformance/grok-build-subject.ts`, `hosts/hermes/__init__.py` for `conformance/hermes-subject.ts`, `.muse-plugin/plugin.json` for `conformance/muse-subject.ts`, and `hosts/prime-agent/SKILL.md` plus per-command `SKILL.md` files for `conformance/prime-agent-subject.ts`.

## Review notes

- Check hardcoded capability objects against the suite's boolean and message-substring assertions whenever a host's surface changes; a new error message containing a forbidden substring fails every subject.
- Hermes and Prime Agent parse source and Markdown with regular expressions and line scans, so format changes in `hosts/hermes/__init__.py` or `hosts/prime-agent/SKILL.md` can silently drop commands; verify extracted names after any such edit.
- In `conformance/omp-subject.ts`, check that `openSession` still pins `observedVersion`, restricts inherited environment variables to `PATH` and `TMPDIR`, and that `dispose` restores `process.env` and removes the sandbox on both success and throw paths; also check `safeMessage` withholding against the suite's forbidden substrings.
- Confirm each factory still throws on an empty declaration set, so a moved or renamed commands directory fails at creation rather than passing with zero commands.

<!-- openwiki:generated -->

## Files

- `conformance/claude-code-subject.ts`
- `conformance/grok-build-subject.ts`
- `conformance/hermes-subject.ts`
- `conformance/muse-subject.ts`
- `conformance/omp-subject.ts`
- `conformance/prime-agent-subject.ts`
- `conformance/suite.ts`
