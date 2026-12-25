<!-- openwiki:v1 {"module":"src/config","sourcesHash":"b9059725bfa8c77521a39c0f81a7aa8cfc5fe6da614d389305a8d78fe78feb3f","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["src/config/claude.ts","src/config/decisions.ts","src/config/fields.ts","src/config/grok.ts","src/config/hitl.ts","src/config/models.ts","src/config/muse.ts","src/config/pstack.ts","src/config/runtime.ts","src/config/services.ts","src/config/ship.ts","src/config/teach.ts","src/config/think.ts","src/config/tracking.ts","src/config/uplift.ts"]} -->
# src/config

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module merges untyped per-section configuration layers into typed defaults, with stricter handling for project layers.

## Interface

No external callers are shown in the provided sources; the following are exported for use elsewhere.

- `src/config/fields.ts`: `asRecord`, `MAX_TIMER_MS`, `projectTimerMs`, `nonEmpty`, `hasControlCharacter`, `selectorField`, `positiveInt`, `unitInterval`, `intInRange`, `booleanOr`.
- `src/config/claude.ts`: `mergeClaude`; `src/config/grok.ts`: `mergeGrok`; `src/config/muse.ts`: `mergeMuse`; `src/config/decisions.ts`: `mergeDecisions`; `src/config/think.ts`: `mergeThink`; `src/config/teach.ts`: `mergeTeach`; `src/config/uplift.ts`: `mergeUplift`. Each takes `Record<​string, unknown> | undefined`, defaults, and, except `mergeThink`, a `project` boolean.
- `src/config/hitl.ts`: `mergeHitl`, `tightenHitl`; `src/config/ship.ts`: `mergeShip`, `tightenShip`; `src/config/tracking.ts`: `mergeNotion`, `mergeLinear`, `mergePlane`, `mergeTrack`, `tightenTrack`.
- `src/config/models.ts`: `mergeModels`, `providerDictionary`; `src/config/pstack.ts`: `mergePstack`, `validatePstackConfig`, `PstackConfigValidation`; `src/config/runtime.ts`: `mergeState`, `mergeSwarm`, `mergeUi`; `src/config/services.ts`: `mergeSubstrate`, `mergeGateway`, `mergeHindsight`, `mergeRagflow`.
- `src/config/tracking.ts` also exports `DEFAULT_LINEAR_PREFIX`, `LinearPrefixResult`, `validateLinearPrefix`, `readLinearPrefixFile`, `writeLinearPrefixFile`. Internally, `validatePstackConfig` calls `mergePstack`, and several merges call helpers from `src/config/fields.ts`.

## Contracts

- An `undefined` section returns defaults unchanged in every merge; invalid, wrong-typed, blank, non-finite, or out-of-range fields generally fall back per-field rather than throwing.
- `mergeShip` is the exception: a present but invalid `reviewer`, `driverScoreGate`, or `openrouterModel` throws an `Error`. `writeLinearPrefixFile` throws for an invalid prefix or a non-object existing file; `readLinearPrefixFile` returns `undefined` on missing or unparsable files.
- Project restrictions vary by file: `src/config/claude.ts`, `src/config/grok.ts`, and `src/config/muse.ts` ignore `bin`, and additionally `auth`, `fallbackToGrok`, and `settingSources` for Claude and `home` and `baseUrl` for Grok; timers via `projectTimerMs` can only shorten a positive base value. `src/config/pstack.ts`, `src/config/runtime.ts`, `mergeSubstrate`, and `mergeGateway` ignore project layers entirely.
- `src/config/decisions.ts` always returns `enabled: true`, accepts `model` only when `isJevModelId` passes, caps `timeoutMs` at 30,000, intersects project `points` with defaults, forces project `zdr` to `defaults.zdr || zdr`, and applies `strictness` so project thresholds move only in the stricter direction. `src/config/services.ts` and `src/config/teach.ts` let project layers only disable boolean features or lower `capture`. `tightenHitl`, `tightenShip`, and `tightenTrack` only turn values off or raise `minScore`; `tightenShip` also only fills an empty `greptileOrganization`.
- `src/config/models.ts` ignores unknown hosts and the keys `__proto__`, `constructor`, `prototype` in `providerDefaults`, builds dictionaries with `Object.create(null)`, and lets project layers set only host `model`. `src/config/fields.ts` caps timers at `MAX_TIMER_MS` (`2_147_483_647`); `selectorField` preserves non-blank strings containing control characters untrimmed.

## Connections

- `src/config/fields.ts` has no imports shown. Others import types and constants from `../config.ts`, `../claude/complete.ts`, `../decisions/types.ts`, `../grok/types.ts`, `../muse/types.ts`, `../hitl/types.ts`, `../host/types.ts`, `../gateway/types.ts`, `../hindsight/types.ts`, `../ragflow/types.ts`, `../ship/types.ts`, `../ship/stage-toggles.ts`, `../teach/types.ts`, `../think/types.ts`, and `../plane/types.ts`.
- `src/config/grok.ts` depends on `checkServiceUrl` from `../net/safe-url.ts`; `src/config/pstack.ts` and `src/config/tracking.ts` use `node:path` and, for tracking, `node:fs`.

## Review notes

- Check that any new field is validated per-field, falls back on invalid input, and is classified for project layers: ignored, tighten-only, or freely settable, consistent with neighbouring fields in the same file.
- Check timer, interval, and integer bounds against `src/config/fields.ts` helpers, and that new dictionary merges exclude prototype keys and unknown enum values.
- Check that throwing paths in `src/config/ship.ts` and `src/config/tracking.ts` remain throwing rather than becoming silent fallbacks, and that `validatePstackConfig` still reports every value `mergePstack` drops.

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
