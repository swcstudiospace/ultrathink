<!-- openwiki:v1 {"module":"src/claude (3/3)","sourcesHash":"edc772c489eb740b4d83922a2a01404e15ba3e5dc928bc24049b62832977dcb8","sourceSha":"3ddf5085b2915fb047011666b10783f2e987fd13","sources":["src/claude/origin-seal.ts","src/claude/output.ts","src/claude/plan-gate.ts","src/claude/resumable-planning.ts","src/claude/resumable-planning.worker.ts","src/claude/state-dir.helpers.ts","src/claude/state.ts","src/claude/transcript.ts"]} -->
# src/claude (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the Claude host's on-disk session state, prompt-context rendering, plan gating, crash-resumable planning, and origin sealing.

## Interface

`src/claude/state.ts` exports `SessionRecord`, `ControlState`, path helpers (`sessionPath`, `legacySessionPath`, `sessionRecordPath`, `skipOncePath`, `controlPath`), readers and writers (`readSession`, `readLast`, `writeSession`, `updateSession`, `readControl`, `writeControl`), skip-flag helpers (`readSkipOnce`, `armSkipOnce`, `clearSkipOnce`, `readSkipOnceStamp`, `hostSessionId`, `newTurnSessionId`, `isTurnSessionId`), lock helpers and policies (`withLastLock`, `lastLockHeld`, `CLI_LOCK`, `HOOK_LOCK`, `OMP_LOCK`), and recall/tracking helpers (`serializeRecallState`, `restoreRecallState`, `restoreTodoSnapshot`, `updateRecall`, `trackingCheckpoint`, `degradedNodeIds`, `defaultStateDir`). `src/claude/origin-seal.ts` exports the anchor-key functions (`anchorKeyPath`, `readAnchorKeyFileBound`, `readTrustedAnchorKey`, `ensureAnchorKey`, `anchorKeyForStateDir`), origin derivation (`effectiveOrigins`, `canonicalOrigins`, `stemOfPath`, `sessionsLexical`), and seal operations (`computeOriginSeal`, `sealForRecord`, `sealForRecordWithKey`, `verifyOriginSeal`, `verifyOriginSealWithKey`, `withOriginSeal`, `resealVerified`, `OriginFields`). `src/claude/output.ts` exports context builders (`formatPromptContext`, `truncateXml`, `formatSummary`, `formatModelSelection`, `formatDecisionsBit`, `formatPlanSkipNotice`, `displayLabel`, `displayId`, `displayToken`, headers and `PromptContextInput`/`TrackerProviders`). `src/claude/plan-gate.ts` exports `planGate`, `PlanGateInput`, `PlanGateVerdict`, `JEV_PLAN_SKIP`. `src/claude/resumable-planning.ts` exports `runResumablePlanning`, `planningRunsDir`, `AnswerStore`; `src/claude/transcript.ts` exports `conversationFromJsonl`, `recentConversationFromTranscript`, `textParts`, `isNoise`, `clipMessage`; `src/claude/state-dir.helpers.ts` exports `savedState`. `src/claude/resumable-planning.worker.ts` is a test worker exporting `PROMPT`, `STEERING`, `Bill`, `questionOf`, `fakeModel`, `stateDirOf`, `planOnce`.

## Contracts

In `src/claude/origin-seal.ts`, `readAnchorKeyFileBound` returns `null` only on `ENOENT` and `undefined` on any other failure; it requires a non-symlink regular file with `nlink === 1`, owner matching `process.geteuid()` when available, size 64 or 65, mode bits `& 0o077 === 0`, and 64 lowercase hex characters decoding to 32 bytes. `readTrustedAnchorKey` pins the first validated key per lexical path by `dev`/`ino`/content hash in a module-level map and returns `undefined` if a later read differs. `ensureAnchorKey` returns an existing key unchanged when `replaceCorrupt` is false, returns `undefined` for a corrupt key in that case, and otherwise writes a fresh key to a unique `0o600` temp file, fsyncs it, lands it with `linkSync` (creation) or `renameSync` (rotation), then re-reads the landed file and pins only if its bytes equal the generated key. The MAC input in `originSealInput` is one JSON array of `stem`, `canonicalOrigins` (valid, lowercased, sorted, deduped via `isValidRepo`), and `canonicalShip` projections of `ship`, `clarifications`, `plan`, `result`, `decisions`, `repoMismatch`; `canonicalShip` distinguishes absent (`["$absent"]`), non-JSON (`["$nonJson"]`), and present (`["$present", sorted]`) values. `verifyOriginSeal` and `verifyOriginSealWithKey` return `false` for a missing record, missing/corrupt key, or non-string/mismatched seal (`macEqual` uses `timingSafeEqual` after a length check). `sealForRecord` returns `undefined` when no key is readable; `withOriginSeal` deletes a stale `originSeal` in that case; `resealVerified` returns `next` unstamped unless `prior` verifies.

In `src/claude/state.ts`, `safeSessionId` (internal) keeps ids matching `/^[a-z0-9_.-]{1,120}$/` and otherwise emits a lowercase slug plus a 16-hex-char SHA-256 prefix after `~`; `readSession` returns `undefined` unless the stored `sessionId` equals the requested id and `result` is an object, and drops a non-string `engineFailover`. `readControl` returns `{}` for a missing file, quarantines a non-object JSON file to `control.json.corrupt-<​epochMs>` (suffixing on collision), and with `strict: true` throws on unreadable files; `writeControl` merges under a file lock (30 s, throw on timeout by default). `withLastLock` returns `false` without running its body if the `last.json` lock stays held past a 3 s wall-clock deadline, reclaims dead-pid and stale empty locks, and throws on other acquisition errors; `writeSession` still saves the session file and returns `lastRefreshMessage` when the mirror fails. `updateSession` returns `undefined` without writing when the record is missing or the mutator returns `undefined`. `restoreRecallState` and `restoreTodoSnapshot` never throw on malformed stored data: bad counters become 0 and bad entries are dropped.

`src/claude/plan-gate.ts` returns `{plan: true}` without consulting decisions for a skill invocation, a typed slash command, a forced `uplift:` prefix, or an inactive `plan` point; otherwise it runs one `plan` decision and returns `{plan: false, p, record}` only when `p <​ planSkipBelow`. `src/claude/resumable-planning.ts` keys a run by SHA-256 over `[FORMAT, prompt, conversationEnd, sessionOrNull, ...scope]`, where `conversationEnd` strips trailing resends/interruption markers and keeps the last 1500 characters; `savedAnswers` keys each answer by system prompt plus payload with the conversation block removed, counts repeats per question, and stores `null` for non-storable answers. `runResumablePlanning` retries busy runs 10 times at 50 ms, discards landed or twice-idle runs and finished runs, prunes runs older than 24 h in `pruneRuns`, and falls back to `plan(complete)` if no work started. `src/claude/transcript.ts` reads only the last 256 KiB, keeps at most 8 user/assistant snippets of 600 characters within 3500 characters, and skips meta entries, malformed lines, and `isNoise` prefixes. In `src/claude/output.ts`, `displayLabel`/`displayId`/`displayToken` return fixed opaque markers or `undefined` for values failing their character, length, endpoint-shape, or redaction-equality checks; `truncateXml` elides `RATIONALE` bodies before cutting and never cuts the `ISSUES` block; `fitHandoff` drops or shrinks linked issues, skills, docs, lessons, then the brief, in that order.

## Connections

`src/claude/origin-seal.ts` depends on `node:crypto`, `node:fs`, `node:path`, and `isValidRepo` from `src/ship/state.ts`. `src/claude/state.ts` depends on `src/claude/atomic.ts` (locks, atomic writes), `src/host/paths.ts`, `src/recall/engine.ts`, `src/shared.ts`, and types from `src/decisions`, `src/hitl`, `src/think`, `src/track`, `src/ship`, `src/kb`, `src/ragflow`, `src/teach`, `src/host`. `src/claude/output.ts` depends on formatters and limits from `src/host`, `src/decisions`, `src/hitl`, `src/kb`, `src/ragflow`, `src/teach`, `src/think`, `src/track`, `src/substrate`, `src/ship`, `src/config`, and `src/redact.ts`. `src/claude/plan-gate.ts` depends on `src/decisions/gate.ts`, `src/decisions/questions.ts`, `src/uplift/detect.ts`, `src/uplift/skill.ts`. `src/claude/resumable-planning.ts` depends on `src/continuum/graph-run.ts`, `src/continuum/run-journal.ts`, `src/continuum/run-log.ts`, `src/completion-report.ts`, `src/resilience/sleep.ts`, `src/uplift/xml.ts`, plus `src/claude/atomic.ts` and `src/claude/transcript.ts`. `src/claude/resumable-planning.worker.ts` drives `runPromptSubmit` from `src/claude/hook.ts` and `planPrompt` from `src/host/plan.ts`, reading back via `readSession` from `src/claude/state.ts`.

## Review notes

When changing `src/claude/origin-seal.ts`, check every field added to `OriginFields` is also added to `originSealInput`, that `canonicalShip`'s tagged sentinels stay distinct from any persisted JSON value, that `stemOfPath` still derives the stem from the actual filename without lowercasing, and that no new path creates or rotates the key outside `ensureAnchorKey` with `replaceCorrupt`. When changing `src/claude/state.ts`, check `safeSessionId` still gives distinct lowercase stems for distinct ids, that lock-policy timeouts (`CLI_LOCK`/`HOOK_LOCK`/`OMP_LOCK`) match each caller's process model, that `updateSession` mutators do not write the record file themselves, and that recall/todo restoration stays total on malformed input. When changing `src/claude/resumable-planning.ts`, check whether a prompt-wording or payload change requires bumping `FORMAT`, and that `withoutConversation` still removes both raw and XML-escaped context. When changing `src/claude/output.ts`, check display helpers still reject control characters and endpoint-shaped ids, and that `fitHandoff`'s sacrifice order and `HANDOFF_MAX_CHARS` handling are preserved. When changing `src/claude/plan-gate.ts`, check the bypass order still precedes the decisions call and that only `p <​ planSkipBelow` skips.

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
- `services/ultrathink/engine/headless-resume.worker.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/plan.ts`
- `services/ultrathink/engine/prompt-store.ts`

## Files

- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/plan-gate.ts`
- `src/claude/resumable-planning.ts`
- `src/claude/resumable-planning.worker.ts`
- `src/claude/state-dir.helpers.ts`
- `src/claude/state.ts`
- `src/claude/transcript.ts`
