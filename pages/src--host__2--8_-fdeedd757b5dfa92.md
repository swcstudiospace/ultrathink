<!-- openwiki:v1 {"module":"src/host (2/8)","sourcesHash":"8d1bb1228d06dae20432091cd2f00574f6595eea8557e4fde1bbda2385843621","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/host/grokbot-hitl.ts","src/host/grokbot-prompts.ts","src/host/grokbot-skills.ts","src/host/grokbot-teach.ts","src/host/grokbot-track.ts","src/host/grokbot.ts","src/host/kill-checkpoint.fixture.ts","src/host/memory-chain.ts"]} -->
# src/host (2/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part provides Grok Bot hosting: journalled planning completions, plus bridges for human answers, cloud-agent prompts, tracker writes, skill drift, teach digests, and a pinned memory-model chain.

## Interface

- `src/host/grokbot.ts`: exports `GROKBOT_LABEL`, `GROKBOT_ENGINE_HOST`, `grokbotStateDir`, `hostResolution`, `journalDir`, `readMeta`/`writeMeta`, `stageOf`, `listPending`, `createJournalCompleter`, `decisionsJournalFetch`, validators `validateUplift`/`validateGraph`/`validateNodeFill`/`validateClarify`/`validateBranchSelection`, `storeAnswer`, `thinkingOff`, `checkRecord`, `normalizeTranscript`, `runGrokbotPlan`, `deepenTargets`, and journal/plan types. Within the shown code, `runGrokbotPlan` calls `planPrompt`, `createJournalCompleter`, `decisionsJournalFetch`, `checkRecord`, and `thinkingOff`; `storeAnswer` calls the stage validators.
- `src/host/grokbot-hitl.ts`: exports `AnswersInput`, `parseAnswersInput`, `recordAnswers`, and `mirrorLast`; `recordAnswers` and, in `src/host/grokbot-track.ts`, `recordRefs` call `mirrorLast`.
- `src/host/grokbot-prompts.ts`: exports `DEFAULT_DESK_RULES`, `UnitDispatch`, `untrackedSpec`, `unitSubissueCount`, `buildCloudPrompt`, `wellFormed`, and `validateCloudPrompt`.
- `src/host/grokbot-skills.ts`: exports `SkillDrift` and `skillsStatus`. `src/host/grokbot-teach.ts`: exports `GROKBOT_TEACH_HOST` and `grokbotDigest`.
- `src/host/grokbot-track.ts`: exports `TrackPayloads`, `RealRefs`, `buildTrackPayloads`, `recordRefs`, and `graphRegisterPayload`.
- `src/host/memory-chain.ts`: exports `MEMORY_CHAIN`, `MemoryChainEntry`, `MemoryChainViolation`, `MemoryChainError`, `assertMemoryChain`, and `memoryChainFor`.
- `src/host/kill-checkpoint.fixture.ts`: exports nothing; it calls `installKillCheckpoint` from `src/host/omp-phase.ts` with environment-derived state dir, session id, and clock, then sends itself `SIGTERM`.

## Contracts

- `parseAnswersInput` throws unless input is a non-array object, each answer value is a string, and at least one answer or non-empty `response` is present. `recordAnswers` runs under `withFileLock` with `CLI_LOCK`; bare `qN` keys resolve to the matching clarification's question text, non-`qN` keys are passed through as question text, and any unknown `qN` key yields `{matched: [], unknownIds}` with no writes shown. Otherwise it applies answers, re-renders clarification XML, and atomically writes the session JSON and sibling `.xml`.
- `mirrorLast` returns `undefined` when `last.json` is absent, unreadable, or has a different `sessionId`; on lock or write failure it returns `lastRefreshMessage(lastPath)` rather than throwing after the session write.
- `buildCloudPrompt` throws when the record lacks graph/plan, the unit is unknown, or unit rules exceed 10 extra rules; values are XML-escaped, and the embedded spec passes through `untrackedSpec`. `validateCloudPrompt` aggregates `wellFormed` errors plus required-section, desk-rule-count and mandatory-rule, subissue-count between `MIN_STEPS`/`MAX_STEPS`, verbatim `<​ORIGINAL>`, branch, follow-up, placeholder, and `hasSecretShape` checks, returning `{ok, errors, chars}` without throwing.
- `skillsStatus` only reads `SKILL.md` files under directories in the staged root and compares 12-char SHA-256 prefixes, classifying each as `in-sync`, `drift`, or `not-installed`.
- `grokbotDigest` skips blank and unparseable JSONL lines, converts Claude-shaped and desk-shaped rows into agent messages, marks interrupted runs, and defers to `digestFromAgentMessages` with host `grok-bot`; an explicit `meta.outcome` is not overridden by the interrupted mark.
- In `buildTrackPayloads`, recording tool callers return empty lookups, mint `PEND-<​n>` Linear placeholders and `[link removed]` Notion URLs, and `assumesEmptyTracker: true` is always set; the emitted list is filtered to five tool names. `recordRefs` validates ref shapes before reading or writing state, throws on malformed refs or a missing plan, computes tracking status as `complete`/`partial`/`failed` from configured-trackers completeness, and atomically rewrites state and XML. `graphRegisterPayload` throws without a plan, omits absent optional fields, and includes `nodes`/`steps`/`edges` only when `withNodes` is set and tracking exists; edges dedupe dependencies and skip self or unknown nodes.
- In `src/host/grokbot.ts`, `readMeta` returns `undefined` only on `ENOENT` and rethrows other errors. `createJournalCompleter` replays a stored answer only when `stageOf(system)` is not `other`; on a miss it writes a pending request, pushes to `missed`, and aborts via the controller after `debounceMs` (default 250). `storeAnswer` rejects keys not matching 32 lowercase hex, missing requests, unreadable requests, and duplicates without `replace`, validates by stage (empty and >200,000 chars always fail; unknown stages fail), then writes the answer and request, and removes the pending file, all under the session record lock. `runGrokbotPlan` throws when the journal already holds a different original prompt, short-circuits a `planned` session unless `replan` is set, clears abandoned pending files whose owners are not alive, forces `ULTRATHINK_SHIP: "0"` and `ULTRATHINK_HOST: GROKBOT_ENGINE_HOST`, and yields `needs-model` when requests remain unanswered.
- `assertMemoryChain` accepts only `[primary]` or `[primary, fallback]` in that order and otherwise throws `MemoryChainError` with violation `length`, `duplicate`, `vendor`, `order`, or `model`. `memoryChainFor` includes the fallback only when `config.claude.fallbackToGrok && config.grok.enabled`.

## Connections

- `src/host/grokbot-hitl.ts` depends on `src/claude/atomic.ts`, `src/claude/state.ts`, `src/hitl/answers.ts`, and `src/hitl/format.ts`.
- `src/host/grokbot-prompts.ts` depends on `src/claude/output.ts`, `src/claude/state.ts`, `src/track/plan.ts`, `src/track/render.ts`, `src/track/types.ts`, `src/think/types.ts`, `src/uplift/xml.ts`, and `src/redact.ts`.
- `src/host/grokbot-teach.ts` depends on `src/teach/digest.ts` and `src/teach/types.ts`. `src/host/grokbot-track.ts` depends on `src/claude/atomic.ts`, `src/claude/state.ts`, `src/track/create.ts`, `src/track/render.ts`, `src/track/types.ts`, `src/substrate/surface.ts`, and `src/host/grokbot-hitl.ts`.
- `src/host/grokbot.ts` depends on `src/hitl/prompts.ts`, `src/hitl/pipeline.ts`, `src/claude/atomic.ts`, `src/claude/state.ts`, `src/config.ts`, `src/decisions/client.ts`, `src/resilience/throttle.ts`, `src/swarm/lane.ts`, `src/teach/observe.ts`, `src/think/graph.ts`, `src/think/prompts.ts`, `src/think/types.ts`, `src/track/plan.ts`, `src/uplift/prompt.ts`, `src/uplift/xml.ts`, `src/host/engine.ts`, `src/host/plan.ts`, and the security logger at `services/ultrathink/security/events.ts`.
- `src/host/memory-chain.ts` depends only on types from `src/config.ts`. Node built-ins used across the module include `node:fs`, `node:path`, `node:crypto`, `node:os`.

## Review notes

- Check lock seams: any new writer of a session record, `last.json`, or journal answer must hold the same locks (`CLI_LOCK`/`withFileLock`/`withLastLock`) and preserve warning-instead-of-throw behaviour after the primary write.
- Check the candidate-selection logic in `validateBranchSelection` and `presentedCandidateIndices` stays fail-closed: duplicate, out-of-range, index-less, partially indexed, or multi-node payloads must yield zero presented candidates, and stamped journal indices must govern over parsing the payload text.
- Check that placeholders minted by `buildTrackPayloads` (`PEND-<​n>`, pending Notion URLs, `?<​n>` keys) can never be persisted by `recordRefs` without shape validation, and that `assumesEmptyTracker` handling is not bypassed.
- Check prompt changes keep the mandatory desk rules, the 10-rule extra cap, and `MIN_STEPS`/`MAX_STEPS` bounds in both `buildCloudPrompt` and `validateCloudPrompt`, since they are enforced in two places.
- Check digest and transcript normalizers keep dropping malformed lines without dropping valid ones, and that the interrupted marker only sets outcome when none was supplied.
- Check `memoryChainFor` and `assertMemoryChain` remain insensitive to other config fields; loosening either reopens the pinned primary/fallback pair.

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
- `services/ultrathink/stdio/main.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`

## Files

- `src/host/grokbot-hitl.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot-skills.ts`
- `src/host/grokbot-teach.ts`
- `src/host/grokbot-track.ts`
- `src/host/grokbot.ts`
- `src/host/kill-checkpoint.fixture.ts`
- `src/host/memory-chain.ts`
