<!-- openwiki:v1 {"module":"src/config","sourcesHash":"003de2c55eeb5a17a4d6ced7a006d8e195b562afe1898e670548cddee4378863","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["src/config/claude.ts","src/config/decisions.ts","src/config/fields.ts","src/config/grok.ts","src/config/hitl.ts","src/config/models.ts","src/config/muse.ts","src/config/pstack.ts","src/config/runtime.ts","src/config/services.ts","src/config/ship.ts","src/config/teach.ts","src/config/think.ts","src/config/tracking.ts","src/config/uplift.ts"]} -->
# src/config

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module merges untyped per-section configuration layers over typed defaults, restricting what a project layer may change.

## Interface

`src/config/fields.ts` exports `asRecord`, `MAX_TIMER_MS`, `projectTimerMs`, `nonEmpty`, `hasControlCharacter`, `selectorField`, `positiveInt`, `unitInterval`, `intInRange`, and `booleanOr`, used internally by most other files here. `src/config/claude.ts` exports `mergeClaude`; `src/config/decisions.ts` exports `mergeDecisions`; `src/config/grok.ts` exports `mergeGrok`; `src/config/muse.ts` exports `mergeMuse`; `src/config/teach.ts` exports `mergeTeach`; `src/config/think.ts` exports `mergeThink`; `src/config/uplift.ts` exports `mergeUplift`. `src/config/hitl.ts` exports `mergeHitl` and `tightenHitl`; `src/config/models.ts` exports `providerDictionary` and `mergeModels`; `src/config/runtime.ts` exports `mergeState`, `mergeSwarm`, and `mergeUi`; `src/config/services.ts` exports `mergeSubstrate`, `mergeGateway`, `mergeHindsight`, and `mergeRagflow`; `src/config/ship.ts` exports `mergeShip` and `tightenShip`. `src/config/pstack.ts` exports `mergePstack`, `validatePstackConfig`, and `PstackConfigValidation`; within the given source `validatePstackConfig` calls `mergePstack`. `src/config/tracking.ts` exports `mergeNotion`, `mergeLinear`, `mergeTrack`, `tightenTrack`, `DEFAULT_LINEAR_PREFIX`, `LinearPrefixResult`, `validateLinearPrefix`, `readLinearPrefixFile`, and `writeLinearPrefixFile`. External callers are not in the given source.

## Contracts

Every `merge*` function returns `defaults` unchanged when its section argument is `undefined`. Invalid, wrong-typed, non-finite, or out-of-range fields generally fall back to the lower-layer value, with numbers rechecked per field (for example `unitInterval` requires [0, 1], timers are capped at `MAX_TIMER_MS` in `src/config/fields.ts`, `mergeDecisions` caps `timeoutMs` at 30,000, and service timeouts in `src/config/services.ts` are capped at 120,000). `selectorField` returns `undefined` for non-strings, `""` for an all-whitespace string, the trimmed value otherwise, and the raw value when the non-blank string contains a control character. When `project` is true, merges restrict fields mechanically: `mergeClaude` in `src/config/claude.ts` keeps `bin`, `auth`, `fallbackToGrok`, and `settingSources` from defaults and applies `projectTimerMs`, which ignores project values that are non-finite, non-positive, or above the existing bound; `mergeGrok` and `mergeMuse` likewise keep `bin` (and for Grok also `home` and `baseUrl`); `mergeModels` ignores project `provider` and `providerDefaults`; `mergePstack`, `mergeState`, `mergeSwarm`, `mergeUi`, `mergeSubstrate`, and `mergeGateway` return defaults entirely; `mergeHindsight` and `mergeRagflow` can only turn `enabled` (and Ragflow `ground`) off; `mergeDecisions` intersects `points`, can only force `zdr` to true, and clamps five thresholds toward stricter values via `strictness`. `tightenHitl`, `tightenShip`, and `tightenTrack` only move booleans toward false or, in `src/config/ship.ts`, raise `minScore` and disable stages. `mergeShip` differs from the general pattern: a present but invalid `reviewer`, `driverScoreGate`, or `openrouterModel` throws an `Error` rather than falling back. `mergeModels` skips unknown hosts and the keys `__proto__`, `constructor`, and `prototype`, and builds `providerDefaults` as a null-prototype object. `writeLinearPrefixFile` in `src/config/tracking.ts` throws for an invalid prefix or a non-object existing file, returns `{unchanged: true}` without writing when the stored prefix already matches, and creates the file with mode `0o600` when missing; `readLinearPrefixFile` returns `undefined` on any read or parse failure.

## Connections

These files depend on shared helpers in `src/config/fields.ts`, on type and constant definitions in `../config.ts`, `../claude/complete.ts`, `../decisions/types.ts`, `../grok/types.ts`, `../muse/types.ts`, `../host/types.ts`, `../hitl/types.ts`, `../gateway/types.ts`, `../hindsight/types.ts`, `../ragflow/types.ts`, `../ship/types.ts`, `../ship/stage-toggles.ts`, `../teach/types.ts`, `../think/types.ts`, and on `checkServiceUrl` from `../net/safe-url.ts`. `src/config/pstack.ts` uses `isAbsolute` from `node:path`; `src/config/tracking.ts` uses `node:fs` and `node:path`.

## Review notes

Check that new fields respect the `project` branches already present in each merge, especially executable paths, URLs, and timers, and that tightening helpers cannot loosen a false gate. Check any change to fallback logic against the throwing behaviour of `mergeShip` and the issue reporting of `validatePstackConfig`. Check changes to `selectorField`, `projectTimerMs`, and the caps in `src/config/fields.ts` and `src/config/services.ts` against every consuming merge. Check `mergeModels` against unknown hosts and the blocked dictionary keys, and `src/config/tracking.ts` write paths against prefix validation and the unchanged-file case.

<!-- openwiki:generated -->

## Used by

- `src/claude/output.ts`
- `src/config.ts`
- `src/doctor/config-check.ts`
- `src/doctor/pstack-check.ts`
- `src/host/engine.ts`
- `src/mcp/cli.ts`

## Files

- `src/config/claude.ts`
- `src/config/decisions.ts`
- `src/config/fields.ts`
- `src/config/grok.ts`
- `src/config/hitl.ts`
- `src/config/models.ts`
- `src/config/muse.ts`
- `src/config/pstack.ts`
- `src/config/runtime.ts`
- `src/config/services.ts`
- `src/config/ship.ts`
- `src/config/teach.ts`
- `src/config/think.ts`
- `src/config/tracking.ts`
- `src/config/uplift.ts`
