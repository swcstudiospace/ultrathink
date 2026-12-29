<!-- openwiki:v1 {"module":"src/uplift (1/3)","sourcesHash":"7aef1cbf99a2d9344de37b6664e75c43e088f7d9644a8c3350d17d6441e8d4e8","sourceSha":"ffc033a0b263dde8463c3c3e4c04c56f5cd8e699","sources":["src/uplift/commands.ts","src/uplift/detect.ts","src/uplift/fallback.ts"]} -->
# src/uplift (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the `/ultrathink-*` control surface, decides whether a submitted prompt is uplifted or passed through, and provides a static fallback uplift when planning cannot produce one.

## Interface

- `src/uplift/commands.ts` exports `UltrathinkVerb`, `ULTRATHINK_VERBS` (`quick`, `skip`, `off`, `on`, `track`, `status`, `skills`), `UltrathinkCommand`, and `parseUltrathinkCommand(text)`, which parses bare, plugin-qualified, colon-separated, and `<​user_query>`-wrapped forms case-insensitively and returns `undefined` for unknown verbs.
- `src/uplift/commands.ts` exports `trackingEnabled(config, control, env)` and `trackingOff(config, control)` for the Linear/Notion tracking gates, `fsmStatusLine`, `fsmStatusJson`, `PHASE_LIFECYCLES`, `FsmTableRow`, `fsmTableRows`, `fsmDetailText`, and `fsmDetailJson` for phase-loop FSM rendering, and `takeSessionFlag(args)` to extract `--session <​id>` before any lower-casing.
- `src/uplift/commands.ts` exports `runControl(args, input)` (text only) and `runControlResult(args, input)` (`{text, failed}`) handling `status`, `on`, `off`, `skip`, `last`, `track`, `think`, `hitl`, `grok`, `skills`, and `review`; `runGrokCommand(args, input)` and `runInstallCommand(args, input)` for the raw-argument lanes. When run as `import.meta.main` it dispatches `install`, `dataplane`, `decisions`, `hindsight`, `ragflow`, `teach`, `doctor`, `stack`, `prune`, `review`, and `grok login|check` outside `runControl`, and everything else through `runControlResult`.
- `src/uplift/detect.ts` exports `isCommandPrompt`, `stripPrefix` (`raw:` / `uplift:` prefixes), `isTrivial`, `isAlreadyUplifted`, `decideUplift(event, state)`, and `overMaxCharsNotice(limit)`.
- `src/uplift/fallback.ts` exports `fallbackUplift(original)`, which wraps the XML-escaped original in a fixed `<​UPLIFTED_PROMPT>` template.

## Contracts

- `decideUplift` in `src/uplift/detect.ts` applies gates in fixed order: `extension` source, then `steer`/`idle === false`, then empty, then `raw:` passthrough, then command/already-uplifted/planned-graph skips, then `skipOnce`, then disabled, then `over-max-chars`, then trivial, else `uplift`. The `uplift:` force flag bypasses the command, already-uplifted, graph-reference, disabled, and trivial gates, but not `maxChars`; `raw:` returns before all later gates. A matched `skipOnce` is consumed by setting `state.skipOnce = false`.
- `isCommandPrompt` treats a leading `<​command-name|command-message|local-command>` tag or a bare `/word` whose token is not an existing path as a command; a token containing a second `/` is prose, and a throwing existence check yields `true`.
- In `src/uplift/commands.ts`, `trackingEnabled` is `(control.trackEnabled ?? config.track.enabled) && env.ULTRATHINK_TRACK !== "0"`, while `trackingOff` is true only for explicit `trackEnabled === false` or when both Notion and Linear are unconfigured. `fsmStatusLine`/`fsmStatusJson` return `undefined` unless the FSM section exists and has nonzero counts or a refusal.
- `controlText` lower-cases and trims all args, so case-sensitive lanes (`grok login|check`, `review model`, plus the `import.meta.main` services) bypass it; `takeSessionFlag` preserves the session id exactly, and `skip` refuses without one. `runControl`/`runControlResult` never throw: errors become a one-line redacted message, with distinct wording for `LockTimeoutError`, and `failed` set. `runGrokCommand` returns exit `2` on usage errors and `1` on other errors; `runInstallCommand` returns `0` only when verify is green, `2` on usage errors, `1` otherwise.
- `writeUserOpenRouterModel` in `src/uplift/commands.ts` (internal) throws without writing when the user config is invalid JSON, not a JSON object, or has a non-object `ship`; otherwise it writes only `ship.openrouterModel` atomically, preserving file mode and trailing-newline state.

## Connections

- `src/uplift/commands.ts` depends on `src/config.ts` for configuration, `src/claude/state.ts` and `src/claude/atomic.ts` for control state and locked atomic writes, `src/claude/hook.ts` for the skills prompt, `src/host/*` for host/engine resolution, and delegates to `scripts/onboard.ts`, `src/decisions/*`, `src/review/*`, `src/doctor/cli.ts`, `src/grok/*`, `src/hindsight/*`, `src/ragflow/*`, `src/retention/cli.ts`, `src/stack/cli.ts`, `src/substrate/*`, `src/teach/*`, `src/workflow/phase-loop.ts`, and `src/redact.ts`.
- `src/uplift/detect.ts` depends on `ROOT_TAGS`, `UpliftDecision`, and `UpliftState` from `src/types.ts` and on `grokUserQuery` from `src/uplift/skill.ts`. `src/uplift/fallback.ts` depends only on `escapeXml` from `src/uplift/xml.ts`.

## Review notes

- Check gate ordering and the `force`/`raw` interactions in `decideUplift` in `src/uplift/detect.ts`: reordering changes which skip reason wins, and `skipOnce` must remain consumed exactly once.
- Check that any new case-sensitive argument keeps bypassing `controlText`'s lower-casing in `src/uplift/commands.ts`, and that `--session` extraction stays ahead of it.
- Check status rendering in `src/uplift/commands.ts` for secret exposure: model ids go through `displayId`, homes and error messages through `redactSecrets`, and the decisions key is shown by source only.
- Check that `parseUltrathinkCommand` still rejects unknown verbs and that new verbs are added to both `UltrathinkVerb` and `ULTRATHINK_VERBS`.

<!-- openwiki:generated -->

## Used by

- `hooks/uplift.ts`
- `services/ultrathink/chaos/pipeline/oracle.ts`
- `src/claude/hook.ts`
- `src/claude/plan-gate.ts`
- `src/claude/resumable-planning.ts`
- `src/claude/state.ts`
- `src/grok/complete.ts`
- `src/hitl/format.ts`
- `src/host/completion-gate.ts`
- `src/host/duet-model.fixture.ts`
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

## Files

- `src/uplift/commands.ts`
- `src/uplift/detect.ts`
- `src/uplift/fallback.ts`
