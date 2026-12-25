<!-- openwiki:v1 {"module":"src/uplift (1/3)","sourcesHash":"55bb926f1b291281fc3f9e0b8df745dd309a4f9ec9bbd412c3c2d9ccddc5575c","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["src/uplift/commands.ts","src/uplift/detect.ts","src/uplift/fallback.ts"]} -->
# src/uplift (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the `/ultrathink-*` command surface, decides whether a prompt should be uplifted, and provides a static uplifted-prompt fallback.

## Interface

- `src/uplift/commands.ts` exports `UltrathinkVerb`, `ULTRATHINK_VERBS`, and `UltrathinkCommand`, plus `parseUltrathinkCommand(text)` which extracts a known verb and trimmed args from slash-command text, including plugin-qualified and space-separated forms, after unwrapping via `grokUserQuery` and `parseSlashCommand` from `src/uplift/skill.ts`; unknown verbs yield `undefined`.
- `src/uplift/commands.ts` exports `trackingEnabled(config, control, env?)` and `trackingOff(config, control)`, `fsmStatusLine(status)`, `fsmStatusJson(status)`, `PHASE_LIFECYCLES`, `FsmTableRow`, `fsmTableRows()`, `fsmDetailText(status?)`, and `fsmDetailJson(status?)`. Its main entry points are `runControl(args, input)`, `runControlResult(args, input)`, `takeSessionFlag(args)`, `runGrokCommand(args, input)`, and `runInstallCommand(args, input?)`; the `import.meta.main` block in the same file dispatches CLI verbs, routing `install`, `decisions`, `hindsight`, `ragflow`, `teach`, `doctor`, `stack`, `prune`, `review`, and `grok login|check` outside `runControl`.
- `src/uplift/detect.ts` exports `isCommandPrompt(text, opts?)`, `stripPrefix(text)`, `isTrivial(text)`, `isAlreadyUplifted(text)`, `decideUplift(event, state)`, and `overMaxCharsNotice(limit)`.
- `src/uplift/fallback.ts` exports `fallbackUplift(original)`, returning an `<​UPLIFTED_PROMPT>` document with the XML-escaped original and fixed role, context, scope, constraints, acceptance, out-of-scope, and assumptions sections.

## Contracts

- In `decideUplift`, precedence is fixed: `extension` source, then non-idle/`steer`, then empty text, then `raw:` passthrough, then (unless `uplift:` forces) command prompts, already-uplifted text, and planned-graph references, then one-shot skip (which sets `state.skipOnce = false`), then disabled state, then `maxChars`, then trivial acknowledgements unless forced or `skipTrivial === false`; otherwise it returns `uplift`. `uplift:` does not bypass the `maxChars` check as written.
- `isCommandPrompt` treats `<​command-name|command-message|local-command` prefixes and bare `/word` tokens as commands, but not tokens containing a second `/` or naming an existing path; a throwing existence check returns `true`.
- `isAlreadyUplifted` matches a leading XML-style tag or whole text against `ROOT_TAGS` plus `uplifted` and `ultrathink`, case-insensitively. `isTrivial` matches only prompts composed entirely of listed acknowledgement words or exact acknowledgement phrases after normalisation.
- `trackingEnabled` is `(control.trackEnabled ?? config.track.enabled) && env.ULTRATHINK_TRACK !== "0"`. `trackingOff` is true when the control toggle is `false` or both Notion and Linear are unconfigured.
- `runControlResult` catches errors and returns `{ text, failed: true }` instead of throwing; `LockTimeoutError` gets a dedicated message and other messages are first-line only and passed through `redactSecrets`. `runControl` discards the `failed` flag and returns only text.
- `runGrokCommand` and `runInstallCommand` return exit code `2` for usage errors, `1` for caught errors, and otherwise propagate or derive codes from their callees; `runInstallCommand` uses `result.green` for `0` versus `1`. `parseGrokLoginArgs` and `parseGrokCheckArgs` reject unknown flags, repeats, missing values, and transports other than `http|cli`.
- `takeSessionFlag` extracts `--session <​id>` before `runControl` lower-cases args, preserving the id's case; a missing value yields no session id, and `skip` without one arms nothing.
- The internal `writeUserOpenRouterModel` in `src/uplift/commands.ts` throws without writing if the user config is invalid JSON, is not an object, or has a non-object `ship`; on success it writes only `ship.openrouterModel` via `writeFileAtomic`, preserving other keys, file mode, and trailing-newline presence.
- FSM helpers return `undefined` when the `fsm` section is absent or all counts are zero with no refusals; `fsmDetailText` and `fsmDetailJson` substitute zero counts in that case.

## Connections

- `src/uplift/commands.ts` depends on config loading, onboarding, Claude output/atomic/hook/state helpers, decisions, review, doctor, Grok auth/check/login, host detection and engine labelling, think, knowledge-base, MCP store, ragflow, retention, gateway, stack, substrate, teach, hindsight, redaction, and workflow phase-loop modules, plus `node:fs` and `node:path`.
- `src/uplift/detect.ts` depends on `ROOT_TAGS`, `UpliftDecision`, and `UpliftState` from `src/types.ts` and `existsSync` from `node:fs`.
- `src/uplift/fallback.ts` depends only on `escapeXml` from `src/uplift/xml.ts`.

## Review notes

- Check any change to `decideUplift` guard ordering, `force`/`raw` handling, and the `skipOnce` mutation, since reordering changes which skip reason wins.
- Check that new verbs are added consistently to `UltrathinkVerb`, `ULTRATHINK_VERBS`, the dispatch in `controlText`, and the usage text, and that raw-case-sensitive paths (Grok login/check, review model, install, decisions probe) still bypass the lower-casing control path.
- Check status rendering for divergence between text and `--json` paths, especially the FSM empty rule and the separation of live engine label from `Last planned resolution`.
- Check writes to `control.json` and the user config for lock options, atomicity, and preservation of unrelated keys.

<!-- openwiki:generated -->

## Used by

- `hooks/uplift.ts`
- `services/ultrathink/chaos/pipeline/oracle.ts`
- `src/claude/hook.ts`
- `src/claude/plan-gate.ts`
- `src/claude/state.ts`
- `src/hitl/format.ts`
- `src/host/completion-gate.ts`
- `src/host/grokbot-cli.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot.ts`
- `src/host/omp-phase.ts`
- `src/host/omp.ts`
- `src/host/plan.ts`
- `src/host/uplift-gate.ts`
- `src/muse/complete.ts`
- `src/test.helpers.ts`
- `src/think/double-uplift.ts`
- `src/think/graph.ts`
- `src/think/pipeline.ts`
- `src/track/render.ts`

## Files

- `src/uplift/commands.ts`
- `src/uplift/detect.ts`
- `src/uplift/fallback.ts`
