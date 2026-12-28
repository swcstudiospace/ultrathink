<!-- openwiki:v1 {"module":"src/host (2/8)","sourcesHash":"ebce7efa580d15417ffac56c32afe4cb09c4871eba464bfe5519a79ee835e715","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/host/grokbot-hitl.ts","src/host/grokbot-prompts.ts","src/host/grokbot-skills.ts","src/host/grokbot-teach.ts","src/host/grokbot-track.ts","src/host/grokbot.ts","src/host/kill-checkpoint.fixture.ts","src/host/memory-chain.ts"]} -->
# src/host (2/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the Grok Bot host adapter that runs planning, clarifying-question answers, tracker bridging, prompt building, and related checks without a native plugin hook.

## Interface

`src/host/grokbot.ts` exports `GROKBOT_LABEL`, `GROKBOT_ENGINE_HOST`, `grokbotStateDir`, `hostResolution`, `journalDir`, `readMeta`, `writeMeta`, `stageOf`, `listPending`, `createJournalCompleter`, `decisionsJournalFetch`, `validateUplift`, `validateGraph`, `validateNodeFill`, `validateClarify`, `validateBranchSelection`, `storeAnswer`, `thinkingOff`, `checkRecord`, `normalizeTranscript`, `runGrokbotPlan`, `deepenTargets`, with types `Stage`, `PendingOwner`, `PendingRequest`, `JournalMeta`, `JournalCompleter`, `Validation`, `PlanCheck`, `TranscriptCopy`, `GrokbotPlanInput`, and `GrokbotPlanResult`. `runGrokbotPlan` calls `planPrompt` unless a test seam replaces it, and passes `createJournalCompleter` as the engine completer. `src/host/grokbot-hitl.ts` exports `AnswersInput`, `parseAnswersInput`, `recordAnswers`, and `mirrorLast`; `recordAnswers` and `src/host/grokbot-track.ts:recordRefs` both call `mirrorLast`. `src/host/grokbot-prompts.ts` exports `DEFAULT_DESK_RULES`, `UnitDispatch`, `untrackedSpec`, `unitSubissueCount`, `buildCloudPrompt`, `wellFormed`, and `validateCloudPrompt`. `src/host/grokbot-skills.ts` exports `SkillDrift` and `skillsStatus`. `src/host/grokbot-teach.ts` exports `GROKBOT_TEACH_HOST` and `grokbotDigest`. `src/host/grokbot-track.ts` exports `TrackPayloads`, `buildTrackPayloads`, `RealRefs`, `recordRefs`, and `graphRegisterPayload`. `src/host/memory-chain.ts` exports `MemoryChainEntry`, `MEMORY_CHAIN`, `MemoryChainViolation`, `MemoryChainError`, `assertMemoryChain`, and `memoryChainFor`. `src/host/kill-checkpoint.fixture.ts` exports nothing; it installs a kill checkpoint and sends itself `SIGTERM`.

## Contracts

`parseAnswersInput` in `src/host/grokbot-hitl.ts` throws unless the input is a non-array object with string answer values and at least one answer or non-empty response. `recordAnswers` returns early with `unknownIds` when a `q\d+` key matches no clarification, and returns `refused` with `UNVERIFIED_ANSWERS_NOTICE` when a seal key exists and verification fails, without writing. On success it rewrites the session JSON, companion `.xml`, and reseals only if previously verified, otherwise deletes `originSeal`. `mirrorLast` never throws for lock or write failure; it returns a warning string or `undefined`, and only overwrites `last.json` when `sessionId` matches.

`buildCloudPrompt` in `src/host/grokbot-prompts.ts` throws for a missing graph/plan, unknown unit, or more than 10 extra desk rules. `validateCloudPrompt` requires the eight named sections, 10–20 `<​RULE>` entries including every `DEFAULT_DESK_RULES` entry verbatim, `MIN_STEPS`–`MAX_STEPS` unit subissues, verbatim `<​ORIGINAL>`, matching branch, a follow-up block and agent id for follow-up mode, and rejects placeholders outside `<​ORIGINAL>` and secret-shaped strings. `wellFormed` checks balanced tags, stray `<​`, bare `&`, and exactly one root. `skillsStatus` in `src/host/grokbot-skills.ts` only reads; it hashes `SKILL.md` files to 12 hex characters and reports `in-sync`, `drift`, or `not-installed`.

`grokbotDigest` in `src/host/grokbot-teach.ts` skips blank and malformed JSONL lines, converts Claude-shaped and flat tool rows into agent messages, and marks an interrupted outcome when the interruption marker appears and no explicit outcome is given. `buildTrackPayloads` in `src/host/grokbot-track.ts` throws without a plan and records `assumesEmptyTracker: true`. `recordRefs` validates ref shapes before reading or writing state, throws on malformed refs, and computes tracking status as `complete`, `partial`, or `failed` from configured trackers.

`createJournalCompleter` in `src/host/grokbot.ts` replays a stored answer only for a known `stageOf` result, otherwise writes a pending request and throws an `AbortError` named error after abort. `storeAnswer` requires a 32-character lowercase hex key, an existing pending or replaceable request, and a valid answer before writing; it refuses duplicates without `replace`. `validateBranchSelection` fails closed on zero presented candidates, duplicate or out-of-range indices, multi-node payloads, and non-whole-reply selections. `runGrokbotPlan` throws when the session already holds a different original prompt. `assertMemoryChain` in `src/host/memory-chain.ts` accepts only `[primary]` or `[primary, fallback]` and throws `MemoryChainError` otherwise; `memoryChainFor` adds the fallback only when both config flags are true.

## Connections

`src/host/grokbot-hitl.ts` and `src/host/grokbot-track.ts` depend on `../claude/atomic.ts`, `../claude/origin-seal.ts`, and `../claude/state.ts` for locking, atomic writes, and sealing. `src/host/grokbot-hitl.ts` also uses `../hitl/answers.ts` and `../hitl/format.ts`; `src/host/grokbot-track.ts` uses `../track/create.ts`, `../track/render.ts`, and `../substrate/surface.ts`. `src/host/grokbot-prompts.ts` depends on `../track/plan.ts`, `../track/render.ts`, `../uplift/xml.ts`, `../think/types.ts`, and `../redact.ts`. `src/host/grokbot-teach.ts` depends on `../teach/digest.ts` and `../teach/types.ts`. `src/host/grokbot.ts` depends on `../hitl/prompts.ts`, `../hitl/pipeline.ts`, `../think/graph.ts`, `../think/prompts.ts`, `../uplift/prompt.ts`, `../uplift/xml.ts`, `../decisions/client.ts`, `../resilience/throttle.ts`, `../swarm/lane.ts`, `../teach/observe.ts`, `../config.ts`, `./engine.ts`, `./plan.ts`, and `../../services/ultrathink/security/events.ts`. `src/host/grokbot-skills.ts` uses only Node `crypto`, `fs`, and `path`. `src/host/memory-chain.ts` depends only on the `UltrathinkConfig` type from `../config.ts`.

## Review notes

Check that any change to `recordAnswers` or `recordRefs` in `src/host/grokbot-hitl.ts` and `src/host/grokbot-track.ts` keeps writes inside `withFileLock` with `CLI_LOCK`, preserves the seal-or-delete behaviour, and keeps `mirrorLast` failures as warnings after the session write. Check that `buildTrackPayloads` placeholder keys (`PEND-<​n>`, `pending-<​n>`) still align with the `keys` recorded per call, since `recordRefs` routes on `.` and `task`. Check that changes to `presentedCandidateIndices` and `validateBranchSelection` in `src/host/grokbot.ts` keep the fail-closed branches for duplicates, gaps, index-less, and partially indexed payloads. Check that `storeAnswer` still validates before writing and that `createJournalCompleter` still refuses replay for `other` stage. Check that `validateCloudPrompt` limits in `src/host/grokbot-prompts.ts` stay aligned with `MIN_STEPS`/`MAX_STEPS` and the 10-rule cap. Check that `MEMORY_CHAIN` in `src/host/memory-chain.ts` is not made configurable.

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
