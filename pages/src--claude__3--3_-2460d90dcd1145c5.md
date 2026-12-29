<!-- openwiki:v1 {"module":"src/claude (3/3)","sourcesHash":"e0b249c55fb71f4485765fc009ad00f81dab3a900a339420ca43670d12bd2bf8","sourceSha":"5a8980a929343d841dada88acad7c51aab1a127b","sources":["src/claude/origin-seal.ts","src/claude/output.ts","src/claude/plan-gate.ts","src/claude/resumable-planning.ts","src/claude/resumable-planning.worker.ts","src/claude/state-dir.helpers.ts","src/claude/state.ts","src/claude/transcript.ts"]} -->
# src/claude (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase persists Claude-host session state and builds the hook context, plan gate, resumable planning, and origin-seal proof around it.

## Interface

- `src/claude/state.ts` exports `SessionRecord`, `ControlState`, `RecallRecord`, `readSession`, `writeSession`, `updateSession`, `readLast`, `readControl`, `writeControl`, `sessionPath`, `legacySessionPath`, `sessionRecordPath`, `skipOncePath`, `readSkipOnce`, `armSkipOnce`, `clearSkipOnce`, `readSkipOnceStamp`, `hostSessionId`, `newTurnSessionId`, `isTurnSessionId`, `withLastLock`, `lastLockHeld`, `lastRefreshMessage`, `CLI_LOCK`, `HOOK_LOCK`, `OMP_LOCK`, `degradedNodeIds`, `trackingCheckpoint`, `serializeRecallState`, `restoreRecallState`, `restoreTodoSnapshot`, and `updateRecall` for hook, CLI, and OMP writers.
- `src/claude/origin-seal.ts` exports `sessionsLexical`, `anchorKeyPath`, `readAnchorKeyFileBound`, `readTrustedAnchorKey`, `ensureAnchorKey`, `effectiveOrigins`, `canonicalOrigins`, `computeOriginSeal`, `stemOfPath`, `sealForRecord`, `anchorKeyForStateDir`, `sealForRecordWithKey`, `verifyOriginSealWithKey`, `withOriginSeal`, `resealVerified`, and `verifyOriginSeal`.
- `src/claude/output.ts` exports `formatPromptContext`, `formatSummary`, `truncateXml`, `displayLabel`, `displayId`, `displayToken`, `formatModelSelection`, `formatDecisionsBit`, `formatPlanSkipNotice`, `UPLIFT_CONTEXT_HEADER`, `SKILL_CONTEXT_HEADER`, `SUBSTRATE_CONTEXT_HEADER`, `TRACKING_OFF_NOTE`, and `SUB_ISSUE_WORK_ORDER`.
- `src/claude/plan-gate.ts` exports `planGate`, `PlanGateInput`, `PlanGateVerdict`, and `JEV_PLAN_SKIP`; `src/claude/resumable-planning.ts` exports `runResumablePlanning` and `planningRunsDir`; `src/claude/state-dir.helpers.ts` exports `savedState`.
- `src/claude/transcript.ts` exports `textParts`, `isNoise`, `clipMessage`, `conversationFromJsonl`, and `recentConversationFromTranscript`; `src/claude/resumable-planning.worker.ts` exports test helpers `PROMPT`, `STEERING`, `Bill`, `questionOf`, `fakeModel`, `stateDirOf`, and `planOnce`.

## Contracts

- `src/claude/origin-seal.ts` returns `null` for an absent anchor key and `undefined` for corrupt, unreadable, wrong-mode, wrong-owner, multiply-linked, non-hex, or non-32-byte key material; verification returns `false` for missing records, missing keys, non-string seals, and MAC mismatches. `readTrustedAnchorKey` pins the first validated key by lexical path, device, inode, and content hash for the process; `ensureAnchorKey` creates keys with exclusive sibling-temp writes and re-reads the landed file before pinning it.
- Seal input is one JSON array containing the file stem, canonicalised origins, and tagged canonical projections of `ship`, `clarifications`, `plan`, `result`, `decisions`, and `repoMismatch`; `effectiveOrigins` keeps only string entries passing `isValidRepo`, and `canonicalOrigins` lowercases, dedupes, and sorts. `sealForRecord` stamps nothing when the key is absent or corrupt; `withOriginSeal` removes a stale seal in that case; `resealVerified` re-stamps `next` only when `prior` verifies.
- `src/claude/state.ts` rejects session records whose stored `sessionId` differs from the requested id or whose `result` is not an object, drops non-string `engineFailover`, quarantines non-object `control.json` content to a `corrupt-<​epochMs>` sibling, and makes `writeControl` fail on unreadable existing control state under `strict`. `withLastLock` returns `false` on contention within its deadline rather than writing `last.json` unlocked; `updateSession` writes nothing when the record is missing or the mutator returns `undefined`.
- `src/claude/plan-gate.ts` plans unconditionally for skill invocations, typed slash commands, forced prefixes, and inactive plan decisions; otherwise a `plan` decision below `planSkipBelow` is the only skip path shown, and inactive or failed outcomes return `{ plan: true }`, preserving any record present on the outcome.
- `src/claude/resumable-planning.ts` keys runs by prompt, trimmed conversation tail, conditional session id, and caller scope, keys answers by system prompt plus conversation-stripped payload, discards landed or repeatedly idle runs, prunes entries older than `MAX_AGE_MS`, and falls back to direct completion when run persistence fails. `src/claude/transcript.ts` skips malformed, meta, non-user/assistant, and noise lines and reads only a bounded transcript tail.

## Connections

- `src/claude/origin-seal.ts` depends on Node `crypto`, `fs`, and `path`, plus `isValidRepo` from `src/ship/state.ts`.
- `src/claude/state.ts` depends on `src/claude/atomic.ts` for locking and atomic writes, `src/host/paths.ts` for the state directory, `src/shared.ts` for JSON record reads, and types from decisions, HITL, think, track, ship, recall, host, and teach modules.
- `src/claude/output.ts` depends on config field checks, host display limits and engine types, secret redaction, substrate sanitisation, ship nudges, HITL formatting, knowledge and docs types, think workflow helpers, and tracking rendering and shell quoting.
- `src/claude/plan-gate.ts` depends on decision gates and question builders, uplift prefix stripping, and Grok/slash-command parsing; `src/claude/resumable-planning.ts` depends on continuum graph runs, run journals and logs, completion reporting, resilient sleep, XML escaping, and `src/claude/atomic.ts` locks.

## Review notes

- Check any change to seal-covered fields, canonicalisation, stem derivation, or key-file validation against every writer that stamps records, because `computeOriginSeal` and `verifyOriginSeal` must stay byte-identical in input construction.
- Check `src/claude/state.ts` path changes for collisions between plain, legacy, slugged, turn, and skip-flag names, and verify lock-policy changes against the caller class: hook, CLI, or OMP.
- Check `src/claude/output.ts` truncation and handoff fitting for preserved `ISSUES` content, dropped-section order, and display projection of labels, ids, and tokens before summaries or context blocks.
- Check `src/claude/resumable-planning.ts` identity changes for accidental answer reuse across prompts, sessions, scopes, or payload wording, and check busy, corrupt-log, and unfinished-plan paths for direct-completion fallback.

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
- `src/claude/resumable-planning.ts`
- `src/claude/resumable-planning.worker.ts`
- `src/claude/state-dir.helpers.ts`
- `src/claude/state.ts`
- `src/claude/transcript.ts`
