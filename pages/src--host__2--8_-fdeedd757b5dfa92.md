<!-- openwiki:v1 {"module":"src/host (2/8)","sourcesHash":"9b6aada04b8bee790710683d890340c99b7b59854d4161f48c661d0b72214aa1","sourceSha":"d3fdb5691c6f8e127122b52f7f02ef83d3bfcc50","sources":["src/host/grokbot-hitl.ts","src/host/grokbot-prompts.ts","src/host/grokbot-skills.ts","src/host/grokbot-teach.ts","src/host/grokbot-track.ts","src/host/grokbot.ts","src/host/kill-checkpoint.fixture.ts","src/host/memory-chain.ts"]} -->
# src/host (2/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the Grok Bot host adapters for recorded human answers, cloud-agent prompts, tracker bridging, journalled planning, teach digests, skill checks, and pinned memory-bank inference.

## Interface

- `src/host/grokbot-hitl.ts` exports `AnswersInput`, `parseAnswersInput`, `recordAnswers`, and `mirrorLast`; `mirrorLast` is called by `recordRefs` in `src/host/grokbot-track.ts` within the shown sources.
- `src/host/grokbot-prompts.ts` exports `DEFAULT_DESK_RULES`, `UnitDispatch`, `untrackedSpec`, `unitSubissueCount`, `buildCloudPrompt`, `wellFormed`, and `validateCloudPrompt`.
- `src/host/grokbot-skills.ts` exports `SkillDrift` and `skillsStatus`; `src/host/grokbot-teach.ts` exports `GROKBOT_TEACH_HOST` and `grokbotDigest`.
- `src/host/grokbot-track.ts` exports `TrackPayloads`, `buildTrackPayloads`, `RealRefs`, `recordRefs`, and `graphRegisterPayload`.
- `src/host/grokbot.ts` exports constants `GROKBOT_LABEL` and `GROKBOT_ENGINE_HOST`; types `Stage`, `PendingOwner`, `PendingRequest`, `JournalMeta`, `JournalCompleter`, `Validation`, `PlanCheck`, `TranscriptCopy`, `GrokbotPlanInput`, and `GrokbotPlanResult`; and functions including `grokbotStateDir`, `hostResolution`, `journalDir`, `readMeta`, `writeMeta`, `stageOf`, `listPending`, `createJournalCompleter`, `decisionsJournalFetch`, `validateUplift`, `validateGraph`, `validateNodeFill`, `validateClarify`, `validateBranchSelection`, `storeAnswer`, `thinkingOff`, `checkRecord`, `normalizeTranscript`, `runGrokbotPlan`, and `deepenTargets`.
- `src/host/memory-chain.ts` exports `MemoryChainEntry`, `MEMORY_CHAIN`, `MemoryChainViolation`, `MemoryChainError`, `assertMemoryChain`, and `memoryChainFor`.
- `src/host/kill-checkpoint.fixture.ts` exports nothing; it installs a kill checkpoint from environment values, keeps the event loop alive, and sends itself `SIGTERM`.

## Contracts

- `parseAnswersInput` throws for a non-object, non-string answer values, and empty answers with no non-blank `response`; `recordAnswers` maps `qN` keys to question text, returns early with `unknownIds` for unmatched `qN` keys, and returns `refused` without writing when the seal does not verify and an anchor key exists.
- `buildCloudPrompt` throws when graph/plan is missing, the unit is unknown, or extra desk rules exceed ten; `validateCloudPrompt` reports missing sections, rule-count or mandatory-rule failures, out-of-range subissue counts, missing verbatim `ORIGINAL`, missing dispatch branch, follow-up without agent id/block, placeholder text outside `ORIGINAL`, and secret-shaped strings.
- `recordRefs` validates `RealRefs` shapes before reading or writing state, throws for malformed Linear refs or Notion URLs, and sets tracking status to `complete`, `partial`, or `failed` from configured trackers and stored refs.
- `createJournalCompleter` replays a stored answer only for non-`other` stages; on a miss it writes a pending request and raises an `AbortError` after the debounce abort. `storeAnswer` requires a 32-character lowercase hex key, an existing pending or replaceable request, and no existing answer unless `replace` is set; `validateAnswer` rejects empty, oversize, and unrecognised-stage answers.
- `validateBranchSelection` fails closed for multiple current nodes, zero presented candidates, duplicate or out-of-range candidate indices, and replies not matching the whole `<​selection>` shape with a non-empty reason.
- `assertMemoryChain` accepts only `[primary]` or `[primary, fallback]` for `claude:claude-haiku-5-5` then `grok:grok-build-0.1`, throwing `MemoryChainError` with `length`, `order`, `vendor`, `model`, or `duplicate` violations.

## Connections

These files depend on `src/claude/atomic.ts`, `src/claude/state.ts`, and `src/claude/origin-seal.ts` for locking, atomic writes, session records, and seals; on `src/hitl/answers.ts` and `src/hitl/format.ts` in `src/host/grokbot-hitl.ts`; on `src/track/*`, `src/uplift/xml.ts`, `src/redact.ts`, and `src/substrate/surface.ts` in the prompt and track files; on `src/teach/digest.ts` in `src/host/grokbot-teach.ts`; and on planning, graph, uplift, clarify, decisions, throttle, and config modules in `src/host/grokbot.ts`. `src/host/kill-checkpoint.fixture.ts` depends only on `installKillCheckpoint` from `src/host/omp-phase.ts`, whose implementation is not shown here.

## Review notes

Check that changes preserve the lock scopes and test seams in `recordAnswers`, `recordRefs`, `storeAnswer`, and `runGrokbotPlan`, especially early returns that must not write state. Check seal handling after mutation in `src/host/grokbot-hitl.ts` and `src/host/grokbot-track.ts`, and that companion XML is regenerated from the record rather than trusted from disk. In prompts, keep `buildCloudPrompt` and `validateCloudPrompt` in step on required sections, rule counts, subissue counts, escaping, and `untrackedSpec` use. In `src/host/grokbot.ts`, re-check candidate-index stamping and legacy fallbacks together, journal replay rules for `other` stages, and the different-original and already-planned short-circuits.

<!-- openwiki:generated -->

## Used by

- `conformance/omp-subject.ts`
- `hooks/answers.ts`
- `hooks/compact-reset.ts`
- `hooks/discovery-manifest.helpers.ts`
- `hooks/engine.ts`
- `hooks/flow-eval.ts`
- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `hooks/uplift.ts`
- `scripts/standalone-smoke.ts`
- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/provider.ts`
- `services/ultrathink/chaos/pipeline/run.ts`
- `services/ultrathink/config/config.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/engine/prompt-store.ts`
- `services/ultrathink/stdio/main.ts`
- `src/claude/hook.ts`

## Files

- `src/host/grokbot-hitl.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot-skills.ts`
- `src/host/grokbot-teach.ts`
- `src/host/grokbot-track.ts`
- `src/host/grokbot.ts`
- `src/host/kill-checkpoint.fixture.ts`
- `src/host/memory-chain.ts`
