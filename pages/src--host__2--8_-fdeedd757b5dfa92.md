<!-- openwiki:v1 {"module":"src/host (2/8)","sourcesHash":"dad234475a8f3b904cb9dafadd9241b9bf4ac59c9045f22fc4ce97a5220ea714","sourceSha":"4eac4139f95e17ebbc2bbbf2c97cf30e7dc359f2","sources":["src/host/grokbot-hitl.ts","src/host/grokbot-prompts.ts","src/host/grokbot-skills.ts","src/host/grokbot-teach.ts","src/host/grokbot-track.ts","src/host/grokbot.ts","src/host/kill-checkpoint.fixture.ts","src/host/memory-chain.ts"]} -->
# src/host (2/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part provides the grok-bot host layer that records human answers, builds and validates cloud prompts, bridges tracking and teach transcripts, checks skill drift, drives journal-based planning, and pins memory-bank models.

## Interface

- `src/host/grokbot-hitl.ts` exports `AnswersInput`, `parseAnswersInput`, `recordAnswers`, and `mirrorLast`; `recordAnswers` and `recordRefs` in `src/host/grokbot-track.ts` call `mirrorLast`.
- `src/host/grokbot-prompts.ts` exports `DEFAULT_DESK_RULES`, `UnitDispatch`, `untrackedSpec`, `unitSubissueCount`, `buildCloudPrompt`, `wellFormed`, and `validateCloudPrompt`; `validateCloudPrompt` calls `wellFormed` and `unitSubissueCount`, and `buildCloudPrompt` calls `untrackedSpec`.
- `src/host/grokbot-skills.ts` exports `SkillDrift` and `skillsStatus`.
- `src/host/grokbot-teach.ts` exports `GROKBOT_TEACH_HOST` and `grokbotDigest`.
- `src/host/grokbot-track.ts` exports `TrackPayloads`, `buildTrackPayloads`, `RealRefs`, `recordRefs`, and `graphRegisterPayload`.
- `src/host/grokbot.ts` exports `GROKBOT_LABEL`, `GROKBOT_ENGINE_HOST`, `grokbotStateDir`, `hostResolution`, journal types and helpers (`readMeta`, `writeMeta`, `stageOf`, `listPending`, `createJournalCompleter`, `decisionsJournalFetch`, `storeAnswer`), validators (`validateUplift`, `validateGraph`, `validateNodeFill`, `validateClarify`, `validateBranchSelection`), and plan drivers (`thinkingOff`, `checkRecord`, `normalizeTranscript`, `runGrokbotPlan`, `deepenTargets`).
- `src/host/memory-chain.ts` exports `MEMORY_CHAIN`, `MemoryChainEntry`, `MemoryChainViolation`, `MemoryChainError`, `assertMemoryChain`, and `memoryChainFor`.
- `src/host/kill-checkpoint.fixture.ts` exports nothing; it calls `installKillCheckpoint` from `src/host/omp-phase.ts`, then sends itself `SIGTERM`.

## Contracts

- `parseAnswersInput` throws for a non-object input, a non-string answer value, or no answers and no non-blank `response`; `recordAnswers` maps `qN` keys through existing clarification ids, returns early with `unknownIds` for unmatched `qN` keys, and returns `refused` with `UNVERIFIED_ANSWERS_NOTICE` when a key exists and `verifyOriginSealWithKey` fails. `mirrorLast` returns a warning string instead of throwing when refresh or locking fails.
- `buildCloudPrompt` throws when the record lacks graph or plan, when `dispatch.unit` is not a node, or when `dispatch.rules` exceeds 10 entries; `validateCloudPrompt` collects errors for malformed XML, missing required sections, rule count outside 10–20, any mandatory rule absent verbatim, subissue count outside `MIN_STEPS`–`MAX_STEPS`, missing verbatim `ORIGINAL`, missing branch, follow-up without agent id or `FOLLOW_UP` block, placeholder text outside `ORIGINAL`, and `hasSecretShape` matches.
- `skillsStatus` only reads `SKILL.md` files, hashes with SHA-256 truncated to 12 hex characters, and classifies each staged directory as `in-sync`, `drift`, or `not-installed`.
- `grokbotDigest` skips blank and unparseable lines, drops meta and non-user/assistant Claude entries, converts `tool_use` and `tool_result` parts into tool-call and tool-result messages, sets `interrupted` from the interrupted marker only when `meta.outcome` is undefined, and passes other entries through unchanged.
- `buildTrackPayloads` throws without a plan, records only `save_issue`, `list_issues`, `notion-create-pages`, `notion-fetch`, and `notion-query-data-sources` calls, sets `assumesEmptyTracker: true`, and counts Linear and Notion creates by key shape. `recordRefs` calls `assertRefShapes` before any read or write, throws for malformed Linear refs or non-http(s) Notion URLs, and sets tracking status to `complete`, `partial`, or `failed` from configured trackers and ref presence. `graphRegisterPayload` throws without a plan and includes `nodes`, `steps`, and `edges` only when `withNodes` is set and tracking exists.
- In `src/host/grokbot.ts`, `createJournalCompleter` replays a stored answer only for a non-`other` stage, otherwise writes a pending file and aborts through the controller after the debounce; `storeAnswer` rejects keys not matching 32 lowercase hex characters, rejects an already-answered request without `replace`, and `validateAnswer` rejects empty answers, answers over 200,000 characters, and `other`-stage requests. `validateBranchSelection` returns failure when a supplied request presents zero candidates or spans multiple `current_node` elements, and otherwise requires the whole reply to be one `selection` block whose number is in the presented index set. `checkRecord` puts only missing-plan conditions in `errors`; node/step bounds and degraded stages on a usable plan go in `warnings`.
- `assertMemoryChain` accepts exactly `[primary]` or `[primary, fallback]` from `MEMORY_CHAIN` and otherwise throws `MemoryChainError` with violation `length`, `duplicate`, `vendor`, `order`, or `model`; `memoryChainFor` returns the fallback only when `claude.fallbackToGrok` and `grok.enabled` are both true.

## Connections

- `src/host/grokbot-hitl.ts` depends on `../claude/atomic.ts`, `../claude/origin-seal.ts`, `../claude/state.ts`, `../hitl/answers.ts`, `../hitl/format.ts`, and `../hitl/types.ts`.
- `src/host/grokbot-prompts.ts` depends on `../claude/output.ts`, `../claude/state.ts`, `../track/plan.ts`, `../track/render.ts`, `../track/types.ts`, `../uplift/xml.ts`, `../think/types.ts`, and `../redact.ts`.
- `src/host/grokbot-teach.ts` depends on `../teach/digest.ts` and `../teach/types.ts`; `src/host/grokbot-track.ts` depends on `../claude/atomic.ts`, `../claude/origin-seal.ts`, `../claude/state.ts`, `../track/create.ts`, `../track/render.ts`, `../track/types.ts`, `../substrate/surface.ts`, and `mirrorLast` from `src/host/grokbot-hitl.ts`.
- `src/host/grokbot.ts` depends on `../claude/atomic.ts`, `../claude/state.ts`, `../config.ts`, `../decisions/client.ts`, `../hitl/pipeline.ts`, `../hitl/prompts.ts`, `../resilience/throttle.ts`, `../swarm/lane.ts`, `../teach/observe.ts`, `../think/graph.ts`, `../think/prompts.ts`, `../think/types.ts`, `../track/plan.ts`, `../uplift/prompt.ts`, `../uplift/xml.ts`, `../../services/ultrathink/security/events.ts`, and sibling `src/host/engine.ts`, `src/host/plan.ts`, and `src/host/session-transitions.ts`.
- `src/host/memory-chain.ts` depends only on the `UltrathinkConfig` type from `../config.ts`; `src/host/grokbot-skills.ts` uses only Node `crypto`, `fs`, and `path`.

## Review notes

- Check lock scope and atomic-write order in `recordAnswers`, `recordRefs`, and `storeAnswer`, especially early returns that must not write, and the re-seal or seal-deletion branch after verification.
- Check XML escaping in `buildCloudPrompt` attributes and text, the `untrackedSpec` embedding, and that `validateCloudPrompt` still counts subissues only inside the unit block.
- Check placeholder definition order and key derivation in `buildTrackPayloads` against the substitution and status logic in `recordRefs`, including omitted-tracker handling.
- Check fail-closed paths in `validateBranchSelection` for duplicate, out-of-range, gapped, contiguous, index-less, and multi-node candidate payloads, and that `presentedCandidateIndices` uses the first closing candidates tag.
- Check journal owner liveness and abandoned-pending cleanup in `runGrokbotPlan`, replay exclusion for `other` stages in `createJournalCompleter`, and that `decisionsJournalFetch` keys only on URL plus string POST body.
- Check that `MEMORY_CHAIN` values and order stay pinned and that `memoryChainFor` still ignores model, host, and engine config fields.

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
