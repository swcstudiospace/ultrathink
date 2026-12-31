<!-- openwiki:v1 {"module":"src/host (2/8)","sourcesHash":"fa13cc4b2cb1a446863b6b92ece9c412114a0a5015617e32dbff73bedb89a252","sourceSha":"984a2ae545ea5977e942b4ddcb91885e02391272","sources":["src/host/engine.ts","src/host/envelope.ts","src/host/grokbot-cli.ts","src/host/grokbot-hitl.ts","src/host/grokbot-prompts.ts","src/host/grokbot-skills.ts","src/host/grokbot-teach.ts","src/host/grokbot-track.ts"]} -->
# src/host (2/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase selects the planning engine for each host and provides the grok-bot command-line host that lets an external agent drive planning, tracking, review and teaching flows.

## Interface

- `src/host/engine.ts` exports `selectEngine`, `selectJudgeEngine`, `selectNativeEngine`, `engineLabel`, `engineForSessionModel`, `captureFirstError`, `assertMemoryCandidates`, `HOST_DEFAULT_ENGINES`, `GROK_LOGIN_REQUIRED`, and the types `ModelResolution`, `SelectedEngine`, `EngineSkip`, `EngineSelection`, `ModelIntent`, `NativeEngineSelector`, `EngineSelectionContext`, `NativeModelIdentity`, `NativeModelQuery`. `selectJudgeEngine` calls `selectEngine` for non-Grok sessions; internal routes call `captureFirstError`, `grokCandidates` and `failoverRoute`.
- `src/host/envelope.ts` exports `normalizeEnvelope`, `parseEnvelope`, `isSubagentEnvelope`, `responseText`; no internal caller is shown in this module.
- `src/host/grokbot-cli.ts` exports `main`, `summarize`, `reviewRead`, `dirFetcher`, `promoteGuard`, `grokbotStatusLines`. `main` dispatches through `COMMANDS` to handlers calling `listPending`, `storeAnswer`, `recordAnswers`, `skillsStatus`, `buildCloudPrompt`, `validateCloudPrompt`, `buildTrackPayloads`, `recordRefs`, `graphRegisterPayload` and `grokbotDigest` from sibling files.
- `src/host/grokbot-hitl.ts` exports `AnswersInput`, `parseAnswersInput`, `recordAnswers`, `mirrorLast`; `recordAnswers` is called by `cmdAnswers` in `src/host/grokbot-cli.ts`, `mirrorLast` by `recordRefs` in `src/host/grokbot-track.ts`.
- `src/host/grokbot-prompts.ts` exports `DEFAULT_DESK_RULES`, `UnitDispatch`, `untrackedSpec`, `unitSubissueCount`, `buildCloudPrompt`, `wellFormed`, `validateCloudPrompt`.
- `src/host/grokbot-skills.ts` exports `SkillDrift`, `skillsStatus`; `src/host/grokbot-teach.ts` exports `GROKBOT_TEACH_HOST`, `grokbotDigest`; `src/host/grokbot-track.ts` exports `TrackPayloads`, `buildTrackPayloads`, `RealRefs`, `recordRefs`, `graphRegisterPayload`.

## Contracts

- `resolutionRecord` in `src/host/engine.ts` builds every `ModelResolution`: unresolved records carry no `modelId`, selected ids pass through `displayId`, `modelKnown` reflects presence of `modelId`, and `label` is generated from route, target and tag. `unresolvedSkip` returns `skipped` equal to the resolution reason.
- Control characters in a wire model, host override or native selector produce an unresolved `selector-invalid` record in `claudeRoute`, `selectEngine`, `selectNativeEngine` and `nativeDefault`; a provider-only legacy override produces `transport-incompatible`. Grok candidates with control characters are dropped in `grokCandidates`.
- `routeGrok` returns `concrete-model-required` when the wire model is empty, returns `GROK_LOGIN_REQUIRED` when `grokAuthStatusFresh` reports logged-out or expired unless `fallbackToClaude` is set, and `selectEngine` routes Grok to Claude when `grok.enabled` is false. `memoryRoute` always starts from `MEMORY_CHAIN.primary` and `assertMemoryCandidates` forwards candidate vendor/model pairs to `assertMemoryChain`.
- `selectNativeEngine` tries an explicit host override, then a usable live model matching any provider constraint, then `nativeDefault`; a failed explicit or configured selector returns unresolved instead of falling through, and provider mismatch, unsupported or unavailable checks return the mapped reason. `captureFirstError` stores only the first error, passed through `redactLine` and `redactSecrets` bounded by `MAX_ENGINE_ERROR_CHARS`, and builds a report capped at `MAX_REPORT_CAUSE_CHARS`.
- `parseEnvelope` returns `{}` on JSON parse failure; `normalizeEnvelope` returns `{}` for non-objects and arrays, prefers snake_case keys, and maps known Grok event names through `GROK_EVENT_TO_PASCAL`.
- `recordAnswers` in `src/host/grokbot-hitl.ts` runs under `withFileLock`, returns unknown `q\d+` ids without writing, returns `refused` when a seal key exists and verification fails, and only re-seals when the record verified. `parseAnswersInput` throws for non-object input, non-string answers, or empty input.
- `promptPath` in `src/host/grokbot-cli.ts` rejects empty names, separators, `..` and NUL, and paths escaping `--out-dir`. `reviewRead` throws on non-OK GitHub responses, converts timeouts after 15000 ms to an error, and `getAll` stops after 20 pages or a short page. `promoteGuard` rejects `teach promote --install` and requires `--target drafts` unless `--due` is present.
- `buildCloudPrompt` throws without graph/plan, for an unknown unit, or for more than 10 extra rules. `validateCloudPrompt` checks tag balance via `wellFormed`, required sections, rule count, `MIN_STEPS`–`MAX_STEPS` subissues, verbatim `ORIGINAL`, branch presence, follow-up requirements, placeholder patterns and `hasSecretShape`.
- `recordRefs` in `src/host/grokbot-track.ts` validates ref shapes before reading state, then under lock computes tracking status as `complete`, `partial` or `failed` from which configured trackers have all required refs.

## Connections

- `src/host/engine.ts` depends on `../grok/auth.ts`, `../grok/complete.ts`, `../claude/complete.ts`, `../muse/complete.ts`, `../failover/chain.ts`, `../config.ts`, `../route-defaults.ts`, `../resilience/retry.ts`, `../completion-report.ts`, `./detect.ts`, `./memory-chain.ts`, `./paths.ts` and `node:crypto`/`node:path` for cooldown identity and persistence paths.
- `src/host/grokbot-cli.ts` depends on `../decisions/cli.ts`, `../hindsight/cli.ts`, `../ragflow/cli.ts`, `../teach/cli.ts`, `../claude/state.ts`, `../config.ts`, `./grokbot.ts`, `./grokbot-track.ts`, `./grokbot-hitl.ts`, `./grokbot-skills.ts`, `./grokbot-teach.ts` and Node filesystem/path APIs.
- `src/host/grokbot-hitl.ts` depends on `../claude/atomic.ts`, `../claude/origin-seal.ts`, `../claude/state.ts`, `../hitl/answers.ts`, `../hitl/format.ts`. `src/host/grokbot-prompts.ts` depends on `../track/plan.ts`, `../track/render.ts`, `../uplift/xml.ts`, `../redact.ts`. `src/host/grokbot-track.ts` depends on `../track/create.ts`, `../track/render.ts`, `../claude/atomic.ts`, `../claude/origin-seal.ts`, `./grokbot-hitl.ts`. `src/host/grokbot-teach.ts` depends on `../teach/digest.ts`; `src/host/grokbot-skills.ts` uses only Node `crypto`, `fs` and `path`.

## Review notes

- Check any change to precedence in `selectEngine`, `routeGrok`, `claudeRoute` and `selectNativeEngine` against every early return, since several branches return a skip instead of a completer.
- Check new model or provider strings pass `hasControlCharacter` and `displayId` handling before reaching a completer, header or label.
- Check failover changes preserve candidate order, `routeIdentity` inputs, cooldown persistence path, and that `resolution` remains that of the first candidate.
- Check `normalizeEnvelope` key precedence and `GROK_EVENT_TO_PASCAL` additions against both snake_case and camelCase inputs.
- Check writes in `recordAnswers` and `recordRefs` stay inside `withFileLock`, validate before writing, and keep the `last.json` mirror as warning-only.
- Check `buildTrackPayloads` placeholder keys (`PEND-<​n>`, pending Notion URLs) still align with the keys `recordRefs` and `graphRegisterPayload` consume.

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
- `services/ultrathink/engine/record-evidence.ts`
- `services/ultrathink/engine/sessions.ts`

## Files

- `src/host/engine.ts`
- `src/host/envelope.ts`
- `src/host/grokbot-cli.ts`
- `src/host/grokbot-hitl.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot-skills.ts`
- `src/host/grokbot-teach.ts`
- `src/host/grokbot-track.ts`
