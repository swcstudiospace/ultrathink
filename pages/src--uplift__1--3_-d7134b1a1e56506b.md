<!-- openwiki:v1 {"module":"src/uplift (1/3)","sourcesHash":"6d20f2cc40cfcb11fa770c7e929f1c9bb6c886ea08b39c3691a41b3ff8abe3fa","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/uplift/commands.ts","src/uplift/detect.ts","src/uplift/fallback.ts"]} -->
# src/uplift (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the `/ultrathink` command surface, decides whether an incoming prompt should be uplifted, and builds a static fallback uplift when no planner output is available.

## Interface

- `src/uplift/commands.ts` exports `UltrathinkVerb`, `ULTRATHINK_VERBS`, `UltrathinkCommand`, `parseUltrathinkCommand`, `trackingEnabled`, `trackingOff`, `fsmStatusLine`, `fsmStatusJson`, `PHASE_LIFECYCLES`, `FsmTableRow`, `fsmTableRows`, `fsmDetailText`, `fsmDetailJson`, `runControlResult`, `runControl`, `takeSessionFlag`, `runGrokCommand`, and `runInstallCommand`. Its `import.meta.main` block dispatches `install`, `decisions`, `hindsight`, `ragflow`, `teach`, `doctor`, `stack`, `prune`, `review`, and `grok login|check` to separate runners; other input goes through `takeSessionFlag` and `runControlResult` using `resolveStateDir()` and `process.cwd()`, exiting `1` when `failed` is true.
- `src/uplift/detect.ts` exports `isCommandPrompt`, `stripPrefix`, `isTrivial`, `isAlreadyUplifted`, `decideUplift`, and `overMaxCharsNotice`.
- `src/uplift/fallback.ts` exports `fallbackUplift(original)`, which returns fixed XML sections with the original prompt escaped through `escapeXml`.

## Contracts

- `parseUltrathinkCommand` in `src/uplift/commands.ts` unwraps Grok `<​user_query>` text, accepts `ultrathink-<​verb>`, `ultrathink:<​verb>`, plugin-qualified, and spaced forms case-insensitively, trims args, and returns `undefined` for unknown verbs or non-commands.
- `trackingEnabled` gives the control value precedence over `config.track.enabled`, with `ULTRATHINK_TRACK=0` forcing false. `trackingOff` is true only for explicit control `false` or when both `notion.dataSourceUrl` and `linear.team` are blank.
- `controlText` lower-cases and trims args before dispatch, so lane-specific entry points that need original case bypass it: `takeSessionFlag` extracts `--session` before lower-casing, `runGrokCommand` and `runInstallCommand` receive raw args, and `review model` re-reads raw tokens for the model id. `skip` arms nothing and returns an explanatory line when no session id is present.
- `runControlResult` catches all errors from `controlText`; `LockTimeoutError` gets dedicated wording, other errors are redacted and truncated to the first line, with `failed: true`. `runControl` returns only the text. `runGrokCommand` and `runInstallCommand` return `{code, text}` pairs, use code `2` for usage errors, and convert thrown errors to code `1` with redacted messages.
- `review model` with a valid id writes only `ship.openrouterModel` in the user config via `writeUserOpenRouterModel`: it preserves other keys, the existing file mode (`0o600` for a new file), and the trailing-newline state, writes through `writeFileAtomic`, and throws before writing when the file is not valid JSON, not a JSON object, or `ship` is not an object. An invalid model id changes nothing. `ULTRATHINK_REVIEW_MODEL` is reported as still overriding after a save.
- `decideUplift` in `src/uplift/detect.ts` checks in a fixed order: `extension` source, then steer/idle, then empty, then `raw:` passthrough, then — unless `uplift:` forced — command, already-uplifted, and planned-graph-reference skips. It then consumes `state.skipOnce` by setting it false, checks disabled, then `maxChars` (which force does not lift), then trivial (which force or `skipTrivial === false` bypasses), otherwise returning `uplift`.
- `isCommandPrompt` treats Claude command tags and bare `/word` tokens as commands, but not tokens with a second `/` or naming an existing path; an exception from the existence check returns `true`.
- The FSM helpers in `src/uplift/commands.ts` share one emptiness rule: the section is shown only when `fsm` exists and attempts, accepted, refused, or recent refusals are non-empty. `fsmDetailJson` substitutes zero counts when no status is given.

## Connections

- `src/uplift/commands.ts` depends on `src/config.ts`, `src/claude/state.ts`, `src/claude/atomic.ts`, `src/claude/hook.ts`, `src/host/detect.ts`, `src/host/paths.ts`, and many feature modules including `src/decisions/cli.ts`, `src/review/artifact-cli.ts`, `src/doctor/cli.ts`, `src/grok/check.ts`, `src/grok/login.ts`, `src/hindsight/cli.ts`, `src/ragflow/cli.ts`, `src/teach/cli.ts`, `src/stack/cli.ts`, `src/retention/cli.ts`, and `scripts/onboard.ts`, plus `node:fs` and `node:path`.
- `src/uplift/detect.ts` depends on `src/types.ts` (`ROOT_TAGS`, `UpliftDecision`, `UpliftState`), `grokUserQuery` from `src/uplift/skill.ts`, and `existsSync` from `node:fs`.
- `src/uplift/fallback.ts` depends only on `escapeXml` from `src/uplift/xml.ts`.

## Review notes

- Check any change to `decideUplift` ordering: moving the `skipOnce` consumption, the `maxChars` check, or the `force` guards changes which prompts consume a one-time skip and which limits a forced prompt can bypass.
- Check case handling when adding control verbs: `controlText` lower-cases everything, so paths, model ids, and session ids must enter through the raw-args lanes (`takeSessionFlag`, `runGrokCommand`, `runInstallCommand`, `review model`) or they will be mangled.
- Check `runInstallCommand` flag handling: it strips every `--json` token before parsing, including one that was a preceding flag's value.
- Check `writeUserOpenRouterModel` against project config: it must keep writing only the user config path, atomically, preserving mode and trailing newline. Note the `review label` path in the same file writes the ledger with `writeFileSync` directly.
- Check FSM display changes in both text and JSON paths together, since `fsmStatusLine`, `fsmStatusJson`, `fsmDetailText`, and `fsmDetailJson` must keep agreeing on the empty-section rule.
- Check `referencesPlannedGraph` changes against quoted ids, mid-sentence mentions, and hand-off sentences, since its sentence-boundary and filler-word rules decide between re-planning and skipping.

<!-- openwiki:generated -->

## Used by

- `hooks/uplift.ts`
- `services/ultrathink/chaos/pipeline/oracle.ts`
- `src/claude/hook.ts`
- `src/claude/plan-gate.ts`
- `src/claude/state.ts`
- `src/grok/complete.ts`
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

## Files

- `src/uplift/commands.ts`
- `src/uplift/detect.ts`
- `src/uplift/fallback.ts`
