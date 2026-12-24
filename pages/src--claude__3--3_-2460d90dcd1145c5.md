<!-- openwiki:v1 {"module":"src/claude (3/3)","sourcesHash":"31fe96937bd3e57c056d9400ce3df09f608f847fb4f505b47f1fa5ded1fe86f4","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["src/claude/origin-seal.ts","src/claude/output.ts","src/claude/plan-gate.ts","src/claude/state.ts","src/claude/transcript.ts"]} -->
# src/claude (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides on-disk session state, prompt-context formatting, transcript extraction, a shared plan gate, and HMAC origin sealing for Claude-host sessions.

## Interface

- `src/claude/origin-seal.ts` exports `sessionsLexical`, `anchorKeyPath`, `readAnchorKeyFileBound`, `readTrustedAnchorKey`, `ensureAnchorKey`, `effectiveOrigins`, `canonicalOrigins`, `computeOriginSeal`, `stemOfPath`, `sealForRecord`, `anchorKeyForStateDir`, `sealForRecordWithKey`, `verifyOriginSealWithKey`, `withOriginSeal`, `verifyOriginSeal`, and the `OriginFields` type. Internally, the `*WithKey` variants and `sealForRecord` funnel into `computeOriginSeal`; `verifyOriginSeal` and `verifyOriginSealWithKey` funnel into a timing-safe comparison helper.
- `src/claude/output.ts` exports `UPLIFT_CONTEXT_HEADER`, `SKILL_CONTEXT_HEADER`, `SUBSTRATE_CONTEXT_HEADER`, `TRACKING_OFF_NOTE`, `SUB_ISSUE_WORK_ORDER`, `OPAQUE_PROVIDER`, `OPAQUE_MODEL`, `displayLabel`, `displayId`, `displayToken`, `formatModelSelection`, `formatDecisionsBit`, `formatPlanSkipNotice`, `truncateXml`, `formatPromptContext`, `formatSummary`, and the `TrackerProviders` and `PromptContextInput` types. `formatPromptContext` internally calls `truncateXml` or a private handoff-fitting helper.
- `src/claude/plan-gate.ts` exports `JEV_PLAN_SKIP`, `PlanGateInput`, `PlanGateVerdict`, and `planGate`, which returns a discriminated plan/skip verdict.
- `src/claude/state.ts` exports the `ControlState` and `SessionRecord` types plus path, control, session, skip-flag, last-file lock, lock-policy, recall, and todo helpers, including `readControl`, `writeControl`, `readSession`, `writeSession`, `updateSession`, `withLastLock`, `updateRecall`, `restoreRecallState`, and `restoreTodoSnapshot`. `updateRecall` and the tracking checkpoint are built on `updateSession`.
- `src/claude/transcript.ts` exports `textParts`, `isNoise`, `conversationFromJsonl`, and `recentConversationFromTranscript`; the latter calls the former two through `conversationFromJsonl`.

## Contracts

- In `src/claude/origin-seal.ts`, key reading returns `null` only for `ENOENT` and `undefined` for other errors or for files failing checks on type, link count, owner, size (64 or 65), mode bits (`& 0o077`), or 64-hex content decoding to 32 bytes. A process-level map pins the first validated key by lexical path; a later file with different device, inode, or content hash returns `undefined`. `ensureAnchorKey` returns an existing key unchanged unless rotation is requested, writes a fresh key to an exclusive `0600` temporary file, lands it by hard link for creation or rename for rotation, re-reads the landed file, and returns `undefined` on any mismatch or error.
- Sealing in `src/claude/origin-seal.ts` MACs only the fields enumerated in its seal-input construction: stem, canonical origins, and canonicalised `ship`, `clarifications`, `plan`, `result`, `decisions`, and `repoMismatch`. `canonicalOrigins` filters by `isValidRepo`, lowercases, deduplicates, and sorts. Verification returns `false` for a missing record, a `null`/`undefined` key, a non-string seal, or a length/MAC mismatch; the stem is the file basename minus `.json`, preserving case.
- `src/claude/state.ts` reads a missing `control.json` as `{}`; a non-object file is renamed aside to a `.corrupt-<​epochMs>` name and also read as `{}`, while an unreadable file throws only under the strict read inside `writeControl`. `readSession` returns `undefined` unless the stored `sessionId` matches and `result` is an object, and deletes a non-string `engineFailover`. `withLastLock` does not run its body when the lock stays held past its deadline and returns `false`; `writeSession` still writes the session file and returns a warning string when the `last.json` mirror cannot be refreshed.
- `src/claude/output.ts` label/id/token helpers return an opaque marker or `undefined` for wrong types, control characters, over-length values, regex failures, or values changed by the imported redaction helpers. `truncateXml` elides rationale bodies before cutting and re-attaches an issues block and root close tag when present.
- `src/claude/plan-gate.ts` returns `{plan: true}` without consulting decisions for a skill invocation, a typed slash command, a forced prefix, or an inactive plan point; otherwise a probability below the configured threshold returns a skip verdict and any other `ok` outcome plans.
- `src/claude/transcript.ts` skips malformed lines, meta entries, empty text, and noise-prefixed text, caps snippets at 8 and each message at 600 characters, and reads at most a 256 KiB tail of the transcript file.

## Connections

- `src/claude/origin-seal.ts` depends on `node:crypto`, `node:fs`, `node:path`, and `isValidRepo` from `src/ship/state.ts`.
- `src/claude/output.ts` imports helpers and types from `src/config/fields.ts`, `src/host/engine.ts`, `src/host/display-limits.ts`, `src/redact.ts`, `src/teach/redact.ts`, `src/substrate/inject.ts`, `src/ship/nudge.ts`, `src/decisions/types.ts`, `src/hitl/format.ts`, `src/think/graph.ts`, `src/think/prompts.ts`, `src/track/create.ts`, `src/track/render.ts`, `src/track/gateway.ts`, and several type-only modules.
- `src/claude/plan-gate.ts` depends on `src/decisions/gate.ts`, `src/decisions/questions.ts`, `src/decisions/types.ts`, `src/uplift/detect.ts`, and `src/uplift/skill.ts`.
- `src/claude/state.ts` depends on `src/claude/atomic.ts` for file locking and atomic writes, `src/host/paths.ts` for the state directory, `src/shared.ts` for JSON reading, and `src/recall/engine.ts` for fresh recall state, plus `node:crypto`, `node:fs`, and `node:path`.
- `src/claude/transcript.ts` depends only on `node:fs`.

## Review notes

- Changing the seal-input field list in `src/claude/origin-seal.ts` changes every MAC; check that stamping and verification use the same list and that records sealed before the change fail as intended rather than verifying.
- Check stem, session-id-to-filename, and key-path derivations in `src/claude/origin-seal.ts` and `src/claude/state.ts` together, since a change on one side silently breaks lookup or verification on the other.
- In `src/claude/state.ts`, preserve the strict/non-strict split in control reads, the lock policies `CLI_LOCK`, `HOOK_LOCK`, and `OMP_LOCK`, and the guarantee that a failed `last.json` refresh never discards the session write.
- In `src/claude/output.ts`, check every new context section against both the inline and handoff paths, the truncation sacrifice order, and the display helpers' fallbacks for malformed values.
- In `src/claude/plan-gate.ts`, test each early-`{plan: true}` branch separately from the threshold boundary (`p` equal to the threshold plans).
- In `src/claude/transcript.ts`, verify behaviour on a transcript larger than the tail window and on a file whose first retained line is partial.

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
- `services/ultrathink/engine/render.ts`
- `services/ultrathink/obs/audit.ts`
- `services/ultrathink/routes/router.ts`

## Files

- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/plan-gate.ts`
- `src/claude/state.ts`
- `src/claude/transcript.ts`
