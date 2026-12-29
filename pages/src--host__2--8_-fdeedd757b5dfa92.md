<!-- openwiki:v1 {"module":"src/host (2/8)","sourcesHash":"27603387455e237df6d7479d4abd3a8d9dcbd3bba67d3938a31ffcac82d68dc6","sourceSha":"156ba13d9dda34e9c215a985ec885c3b9a64b957","sources":["src/host/grokbot-hitl.ts","src/host/grokbot-prompts.ts","src/host/grokbot-skills.ts","src/host/grokbot-teach.ts","src/host/grokbot-track.ts","src/host/grokbot.ts","src/host/kill-checkpoint.fixture.ts","src/host/memory-chain.ts"]} -->
# src/host (2/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/host` contains the Grok Bot host adapters that record human answers, build cloud-agent prompts and tracker payloads, journal model requests for planning, and pin the models allowed for memory-bank inference.

## Interface

- `src/host/grokbot-hitl.ts` exports `AnswersInput`, `parseAnswersInput`, `recordAnswers`, and `mirrorLast`; `recordRefs` in `src/host/grokbot-track.ts` also calls `mirrorLast`.
- `src/host/grokbot-prompts.ts` exports `DEFAULT_DESK_RULES`, `UnitDispatch`, `untrackedSpec`, `unitSubissueCount`, `buildCloudPrompt`, `wellFormed`, and `validateCloudPrompt`.
- `src/host/grokbot-skills.ts` exports `SkillDrift` and `skillsStatus`. `src/host/grokbot-teach.ts` exports `GROKBOT_TEACH_HOST` and `grokbotDigest`.
- `src/host/grokbot-track.ts` exports `TrackPayloads`, `RealRefs`, `buildTrackPayloads`, `recordRefs`, and `graphRegisterPayload`.
- `src/host/grokbot.ts` exports the journal and plan surface: `grokbotStateDir`, `hostResolution`, `journalDir`, `readMeta`, `writeMeta`, `stageOf`, `listPending`, `createJournalCompleter`, `decisionsJournalFetch`, `validateUplift`, `validateGraph`, `validateNodeFill`, `validateClarify`, `validateBranchSelection`, `storeAnswer`, `thinkingOff`, `checkRecord`, `normalizeTranscript`, `runGrokbotPlan`, and `deepenTargets`, plus their types and `GROKBOT_LABEL`/`GROKBOT_ENGINE_HOST`. `storeAnswer` and `runGrokbotPlan` call the internal validators and completer.
- `src/host/memory-chain.ts` exports `MEMORY_CHAIN`, `MemoryChainError`, `assertMemoryChain`, and `memoryChainFor`. `src/host/kill-checkpoint.fixture.ts` exports nothing; it installs a kill hook and signals its own process.

## Contracts

- `parseAnswersInput` throws on non-object input, non-string answer values, and empty answers with no non-blank `response`. `recordAnswers` returns early with `unknownIds` for unmatched `q\d+` keys without writing, and returns `refused` with no write when a seal key exists and verification fails. `mirrorLast` writes only when `last.json` exists and its `sessionId` matches; lock or write failure becomes a returned `warning`, not a throw.
- `buildCloudPrompt` throws when the record lacks graph/plan, the unit is unknown, or extra rules exceed 10. `validateCloudPrompt` reports malformed XML, missing sections, rule-count or mandatory-rule violations, subissue counts outside `MIN_STEPS`–`MAX_STEPS`, missing verbatim `ORIGINAL`, branch or follow-up defects, placeholder text, and secret-shaped strings.
- `skillsStatus` only reads `SKILL.md` files and compares 12-character SHA-256 prefixes as `in-sync`, `drift`, or `not-installed`.
- `grokbotDigest` skips blank and malformed JSONL lines, drops interrupted turns while marking interruption, and converts Claude-shaped and desk tool rows into agent messages before delegating.
- `buildTrackPayloads` throws without a plan and records tracker calls in order with placeholder refs and `assumesEmptyTracker: true`. `recordRefs` validates all refs via `assertRefShapes` before reading state, then sets tracking status to `complete`, `partial`, or `failed` from configured trackers and present refs. `graphRegisterPayload` throws without a plan and omits absent fields and, unless requested, `nodes`/`steps`/`edges`.
- In `src/host/grokbot.ts`, answers replay only for recognised stages; `storeAnswer` requires a 32-char lowercase hex key, rejects duplicate answers unless `replace` is set, validates before storing, and runs under the session record lock. Validators reject oversize or empty answers and fail closed on selector payloads with no presented candidates, multiple current nodes, or invalid candidate indices.
- `assertMemoryChain` accepts only `[primary]` or `[primary, fallback]` from `MEMORY_CHAIN` and throws `MemoryChainError` otherwise. `memoryChainFor` adds the fallback only when `claude.fallbackToGrok` and `grok.enabled` are both true.

## Connections

These files depend on `../claude/atomic.ts`, `../claude/origin-seal.ts`, and `../claude/state.ts` for locking, atomic writes, seals, and `SessionRecord`; on `../hitl/*`, `../think/*`, `../track/*`, `../uplift/*`, `../teach/*`, `../decisions/client.ts`, `../resilience/throttle.ts`, `../substrate/surface.ts`, `../redact.ts`, `../config.ts`, and `./plan.ts`, `./engine.ts`, `./session-transitions.ts`, and `./omp-phase.ts`.

## Review notes

Check lock scope and ordering around state, XML, `last.json`, and journal writes; seal verification and re-sealing paths; XML escaping in prompts and the untracked-spec stripping; placeholder-to-real-ref key mapping in tracker calls; the dense fail-closed branch-selection index logic; and that new stages, vendors, or models cannot bypass the journal validators or `MEMORY_CHAIN`.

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
- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/stdio/main.ts`

## Files

- `src/host/grokbot-hitl.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot-skills.ts`
- `src/host/grokbot-teach.ts`
- `src/host/grokbot-track.ts`
- `src/host/grokbot.ts`
- `src/host/kill-checkpoint.fixture.ts`
- `src/host/memory-chain.ts`
