<!-- openwiki:v1 {"module":"src/claude (3/3)","sourcesHash":"71b2809c8790af7280b81b4a7cad1e773b5213a955cbf3ea0dff79a973b5651d","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["src/claude/origin-seal.ts","src/claude/output.ts","src/claude/plan-gate.ts","src/claude/state.ts","src/claude/transcript.ts"]} -->
# src/claude (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides Claude-host session persistence, prompt-context rendering, a shared plan gate, transcript extraction, and writer-time origin sealing for session records.

## Interface

- `src/claude/origin-seal.ts` exports `sessionsLexical`, `anchorKeyPath`, `readAnchorKeyFileBound`, `readTrustedAnchorKey`, `ensureAnchorKey`, `effectiveOrigins`, `canonicalOrigins`, `computeOriginSeal`, `stemOfPath`, `sealForRecord`, `anchorKeyForStateDir`, `sealForRecordWithKey`, `verifyOriginSealWithKey`, `withOriginSeal`, `resealVerified`, `verifyOriginSeal`, and the `OriginFields` type. Within the supplied sources, `withOriginSeal` calls `sealForRecord`, `resealVerified` calls `verifyOriginSealWithKey` and `sealForRecordWithKey`, and `verifyOriginSeal`/`sealForRecord` each read a key via `readTrustedAnchorKey(sessionsLexical(stateDir))`.
- `src/claude/output.ts` exports context headers (`UPLIFT_CONTEXT_HEADER`, `SKILL_CONTEXT_HEADER`, `SUBSTRATE_CONTEXT_HEADER`), notes (`TRACKING_OFF_NOTE`, `SUB_ISSUE_WORK_ORDER`), opaque markers, `displayLabel`, `displayId`, `displayToken`, `formatModelSelection`, `formatDecisionsBit`, `formatPlanSkipNotice`, `truncateXml`, `formatPromptContext`, `formatSummary`, and the `TrackerProviders`/`PromptContextInput` types. `formatPromptContext` internally uses `formatModelSelection`, `truncateXml`, and the private `fitHandoff` on the handoff branch.
- `src/claude/plan-gate.ts` exports `JEV_PLAN_SKIP`, `PlanGateInput`, `PlanGateVerdict`, and `planGate`.
- `src/claude/state.ts` exports `ControlState`, `SessionRecord`, `defaultStateDir`, `controlPath`, `readControl`, `writeControl`, `hostSessionId`, `sessionPath`, `legacySessionPath`, `sessionRecordPath`, `newTurnSessionId`, `isTurnSessionId`, skip-once helpers (`skipOncePath`, `readSkipOnce`, `armSkipOnce`, `clearSkipOnce`, `SkipOnceStamp`, `readSkipOnceStamp`), `readSession`, `lastLockHeld`, `withLastLock`, `lastRefreshMessage`, `writeSession`, `updateSession`, lock policies `CLI_LOCK`/`HOOK_LOCK`/`OMP_LOCK`, `degradedNodeIds`, `trackingCheckpoint`, `readLast`, recall types and `serializeRecallState`/`restoreRecallState`/`restoreTodoSnapshot`/`updateRecall`.
- `src/claude/transcript.ts` exports `textParts`, `isNoise`, `conversationFromJsonl`, and `recentConversationFromTranscript`. No external callers are shown in the supplied sources.

## Contracts

- Sealing fails closed: `readAnchorKeyFileBound` returns `null` only for `ENOENT` and `undefined` for symlink/non-file, inode mismatch, `nlink !== 1`, uid mismatch, size other than 64/65, any group/other mode bit, short reads, or non-hex content. `verifyOriginSeal`/`verifyOriginSealWithKey` return `false` for a missing record, missing/corrupt key, or non-string seal; `macEqual` checks length before `timingSafeEqual`. `sealForRecord` returns `undefined` when the key is absent/corrupt, and `withOriginSeal` deletes a stale `originSeal` in that case. `effectiveOrigins` keeps only string entries passing `isValidRepo`, then appends a valid `plan.task.repo`; `canonicalOrigins` filters, lowercases, dedupes, and sorts. `computeOriginSeal` HMACs one JSON array of stem, canonical origins, and `canonicalShip` projections of `ship`, `clarifications`, `plan`, `result`, `decisions`, and `repoMismatch`; `canonicalShip` round-trips through JSON, recursively sorts keys, and tags absent/non-JSON values distinctly.
- Key trust is pinned per lexical path: `readTrustedAnchorKey` records the first validated `{dev, ino, hash}` and returns `undefined` if a later read differs. `ensureAnchorKey` without `replaceCorrupt` returns an existing key or `undefined` for a corrupt one; with it, it generates a new key, writes a unique temp file at `0o600`, fsyncs, lands it by exclusive `linkSync` or rotating `renameSync`, then re-reads the landed file and pins/returns it only if its bytes equal the generated key.
- `planGate` returns `{plan: true}` for a skill invocation, a parsed slash command, a forced `uplift:` prefix, an inactive `plan` point, an `inactive` outcome, or any outcome whose `p` is not below `decisions.config.planSkipBelow`; it returns `{plan: false, p, record}` only on an `ok` outcome below that threshold.
- `readControl` returns `{}` for a missing file, quarantines a non-object/unparseable file to `control.json.corrupt-<​epochMs>` (with a suffix loop on collision) and returns `{}`, and throws on a non-`ENOENT` read error only in `strict` mode. `readSession` returns `undefined` unless the stored `sessionId` matches and `result` is an object; non-string `engineFailover` is deleted. `withLastLock` returns `false` on contention after its deadline rather than running the body, and rethrows non-contention errors. `restoreRecallState`/`restoreTodoSnapshot` skip malformed entries field-by-field and start fresh from a non-record.
- `displayLabel`/`displayId` substitute `OPAQUE_MODEL`/`OPAQUE_PROVIDER` when type, character, length, endpoint-shape, or redaction-equality checks fail. `truncateXml` elides `RATIONALE` bodies before cutting and preserves a matched `ISSUES` block; `conversationFromJsonl` keeps at most 8 snippets of 600 chars, skips meta, malformed, empty, and `isNoise` lines, and caps output by slicing the tail.

## Connections

- `src/claude/origin-seal.ts` depends on `node:crypto`, `node:fs`, `node:path`, and `isValidRepo` from `src/ship/state.ts`.
- `src/claude/output.ts` depends on helpers from `src/config/fields.ts`, `src/host/display-limits.ts`, `src/redact.ts`, `src/teach/redact.ts`, `src/substrate/inject.ts`, `src/ship/nudge.ts`, `src/decisions/types.ts`, `src/hitl/format.ts`, `src/think/graph.ts`, `src/think/prompts.ts`, `src/track/create.ts`, `src/track/render.ts`, and `src/track/gateway.ts`, plus types from several other modules.
- `src/claude/plan-gate.ts` depends on `src/decisions/gate.ts`, `src/decisions/questions.ts`, `src/decisions/types.ts`, `src/uplift/detect.ts`, and `src/uplift/skill.ts`.
- `src/claude/state.ts` depends on `src/claude/atomic.ts` for locking and atomic writes, `src/host/paths.ts` for `resolveStateDir`, `src/shared.ts` for `isRecord`/`readJson`, and `src/recall/engine.ts` for recall state creation.
- `src/claude/transcript.ts` depends only on `node:fs`.

## Review notes

- Any change to `originSealInput`, `canonicalShip`, `effectiveOrigins`, or `canonicalOrigins` changes what existing seals verify against, because stamping and verification share `computeOriginSeal`; check both paths and every `OriginFields` field together. Check `anchorKeyPath` derivation and the pin/rotation logic in `ensureAnchorKey` as one unit.
- In `src/claude/output.ts`, check display-projection regexes and redaction-equality tests together, and confirm `truncateXml`/`fitHandoff` sacrifice order still preserves the sections each branch assumes present.
- In `src/claude/state.ts`, check `safeSessionId`/`legacySessionPath` fallback identity matching, lock timeout policies, and the `last.json` mirror path in `saveSessionFile`; a warning return still means the session file was written.
- In `src/claude/transcript.ts`, check tail-read offsets when the file is larger than 256 KiB and the first-line drop that follows.

<!-- openwiki:generated -->

## Used by

- `hooks/answers.ts`
- `hooks/compact-reset.ts`
- `hooks/flow-eval.ts`
- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `hooks/uplift.ts`
- `scripts/cursor-hooks.ts`
- `scripts/mcp-register.ts`
- `scripts/onboard.ts`
- `scripts/setup.ts`
- `services/ultrathink/chaos/faults.ts`
- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/provider.ts`
- `services/ultrathink/engine/graph-view.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/plan.ts`
- `services/ultrathink/engine/prompt-store.ts`
- `services/ultrathink/engine/render.ts`
- `services/ultrathink/obs/audit.ts`

## Files

- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/plan-gate.ts`
- `src/claude/state.ts`
- `src/claude/transcript.ts`
