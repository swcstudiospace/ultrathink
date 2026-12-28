<!-- openwiki:v1 {"module":"src/config","sourcesHash":"149162c9a0e3b603ef2109d3d0dbc8526d9ad570ff190a05dafb3e610caffd2a","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["src/config/claude.ts","src/config/decisions.ts","src/config/fields.ts","src/config/grok.ts","src/config/hitl.ts","src/config/models.ts","src/config/muse.ts","src/config/pstack.ts","src/config/runtime.ts","src/config/services.ts","src/config/ship.ts","src/config/teach.ts","src/config/think.ts","src/config/tracking.ts","src/config/uplift.ts"]} -->
# src/config

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module merges untyped configuration layer values into typed per-subsystem configurations, applying fallback, range, enumeration and project-layer restrictions field by field.

## Interface

Exports are mostly `mergeX(raw: Record<​string, unknown> | undefined, defaults, project?)` functions returning the corresponding typed config: `mergeClaude` in `src/config/claude.ts`, `mergeDecisions` in `src/config/decisions.ts`, `mergeGrok` in `src/config/grok.ts`, `mergeHitl` and `tightenHitl` in `src/config/hitl.ts`, `mergeModels` and `providerDictionary` in `src/config/models.ts`, `mergeMuse` in `src/config/muse.ts`, `mergePstack` and `validatePstackConfig` in `src/config/pstack.ts`, `mergeState`, `mergeSwarm` and `mergeUi` in `src/config/runtime.ts`, `mergeSubstrate`, `mergeGateway`, `mergeHindsight` and `mergeRagflow` in `src/config/services.ts`, `mergeShip` and `tightenShip` in `src/config/ship.ts`, `mergeTeach` in `src/config/teach.ts`, `mergeThink` in `src/config/think.ts`, `mergeNotion`, `mergeLinear`, `mergePlane`, `mergeTrack`, `tightenTrack`, `validateLinearPrefix`, `readLinearPrefixFile`, `writeLinearPrefixFile` and `DEFAULT_LINEAR_PREFIX` in `src/config/tracking.ts`, and `mergeUplift` in `src/config/uplift.ts`. Shared validators in `src/config/fields.ts` are `asRecord`, `MAX_TIMER_MS`, `projectTimerMs`, `nonEmpty`, `hasControlCharacter`, `selectorField`, `positiveInt`, `unitInterval`, `intInRange` and `booleanOr`. No external callers are shown; within the given source, merge functions call the `src/config/fields.ts` helpers, `mergeModels` calls `asRecord` and `selectorField`, and `validatePstackConfig` calls `mergePstack`.

## Contracts

An `undefined` section returns `defaults` or `base` unchanged in every merge and tighten function shown. Most fields fall back to the lower value on wrong type, non-finite number, blank string or out-of-range value rather than throwing. `mergeShip` is the exception: a present but invalid `reviewer`, `driverScoreGate` or `openrouterModel` throws an `Error`, while `undefined` keeps the fallback. Enumerations such as `CLAUDE_AUTH_MODES`, `GROK_EFFORTS`, `GROK_TRANSPORTS`, `MUSE_EFFORTS`, `CAPTURE_MODES`, `THINK_ENGINES` and `MERGE_METHODS` accept only listed values, otherwise the fallback stands. Numbers enforce explicit bounds, for example `decisions.timeoutMs` must be in (0, 30000], timers in `src/config/fields.ts` are capped at `MAX_TIMER_MS`, and `unitInterval` requires [0, 1].

The `project` flag is handled differently per file. It is ignored entirely, returning `defaults`, in `mergeState`, `mergeSwarm`, `mergeUi`, `mergePstack`, `mergeSubstrate` and `mergeGateway`. It restricts selected fields in `mergeClaude`, `mergeGrok`, `mergeMuse`, `mergeDecisions`, `mergeTeach`, `mergeModels` and `mergeUplift`. `mergeHindsight` and `mergeRagflow` under `project` keep `defaults` except that `enabled` (and `ground` for Ragflow) can only change true to false. Tighten functions only move values one way: `tightenHitl` can only enable `enabled` and disable `knowledgeBase`, `tightenShip` can only disable booleans, raise `minScore` and disable stages, and `tightenTrack` can only disable `enabled`.

Other enforced rules include: `mergeDecisions` always returns `enabled: true` and accepts `model` only if `isJevModelId` passes; list fields deduplicate and cap entries; `mergeModels` skips the listed prototype keys in `providerDefaults` and builds dictionaries with `Object.create(null)`; `selectorField` preserves non-blank strings containing control characters untrimmed; and `writeLinearPrefixFile` throws on an invalid prefix or a non-object existing file.

## Connections

Code depends on type and constant providers in `../claude/complete.ts`, `../config.ts`, `../decisions/types.ts`, `../grok/types.ts`, `../hitl/types.ts`, `../host/types.ts`, `../muse/types.ts`, `../think/types.ts`, `../ship/types.ts`, `../ship/stage-toggles.ts`, `../gateway/types.ts`, `../hindsight/types.ts`, `../ragflow/types.ts` and `../plane/types.ts`, on `checkServiceUrl` from `../net/safe-url.ts`, and on `node:path` and `node:fs` in `src/config/pstack.ts` and `src/config/tracking.ts`.

## Review notes

Check that any new field is read explicitly, respects the `project` branch for its file, and follows that file's existing failure mode of fallback versus throw. Verify bounds, caps and deduplication against adjacent fields, that URL fields use the intended validator (`httpUrl`, `checkServiceUrl`, or plain `nonEmpty`), and that tighten functions cannot loosen a value. For `src/config/tracking.ts`, check prefix validation order and that file writes preserve unrelated keys.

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
