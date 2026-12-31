<!-- openwiki:v1 {"module":"src/uplift (3/3)","sourcesHash":"dff4c31a5afcd47160a47adf5139f801ce757f68d8443dda5fd5df347776d4d7","sourceSha":"b64d80162530635111a927dc63dac12ec9ab5027","sources":["src/uplift/skill.ts","src/uplift/skip.ts","src/uplift/spec-quality.ts","src/uplift/tag-registry.ts","src/uplift/xml.ts"]} -->
# src/uplift (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/uplift` decides whether a prompt should be planned, extracts skill and slash-command invocations, records why planning was skipped, scores uplifted specs, and validates and sanitises uplift XML.

## Interface

- `src/uplift/skill.ts` exports `SkillInvocation`, `SkillLookup`, `CHILD_PROMPT_SENTINEL`, `isNestedChildPrompt`, `parseSkillScaffold`, `parseSlashCommand`, `grokUserQuery`, `resolveSkillFile`, and `planningTarget`. `planningTarget` is the entry point that returns either planning text with an optional `SkillInvocation`, or a skip of `slash-command`, `ultrathink-skill`, `ultrathink-command`, or `nested-child`; internally it calls `parseSkillScaffold`, `parseSlashCommand`, `grokUserQuery`, and `resolveSkillFile`.
- `src/uplift/skip.ts` exports `recordLastSkip`, `lastSkipLine`, and `skipNotice`, operating on `last-skip.json` in a caller-supplied state directory.
- `src/uplift/spec-quality.ts` exports `SPEC_QUALITY_BAR`, `extractSection`, `ambiguitySignals`, `criteriaLines`, `scoreSpec`, `ambiguityRadar`, and `renderSpecQuality`, plus the `AmbiguitySignal`, `SpecQuality`, and `RadarQuestion` types.
- `src/uplift/tag-registry.ts` exports `TAG_REGISTRY`, `GENERIC_CONTAINER_TAGS`, `SINGULAR_DOUBLET_OF`, `registryEntry`, and `isRegisteredTag`, plus `TagContentType` and `RegistryEntry`.
- `src/uplift/xml.ts` exports `MAX_UPLIFT_INPUT_LENGTH`, `escapeXml`, `escapeXmlText`, `stripFences`, `looksLikeUpliftXml`, `trailingStagedSiblingTags`, `isValidXmlCode`, `normalizeAttrValue`, `ensureOriginal`, `checkUpliftXml`, and `sanitizeUpliftXml`, plus `CheckUpliftXmlOptions` and `UpliftCheck`. `sanitizeUpliftXml` delegates to `checkUpliftXml`; `checkUpliftXml` calls `ensureOriginal` on the accepted slice.

## Contracts

- In `src/uplift/skill.ts`, `planningTarget` checks `isNestedChildPrompt` first, then Omp/Hermes scaffolds, then slash commands including Grok's `<​user_query>` fallback. A typed name containing `/` is treated as a plain prompt; an unrecognised non-host command with no file becomes `Unrecognised command "/<​name>"…`, while an existing `/`-path returns the prompt unchanged. Bare or trivial instructions fall back to ``Run the "<​name>" skill.`` plus the summary, and any resulting text starting with `/` is prefixed with that lead. `resolveSkillFile` rejects names failing `NAME_RE` or containing `..`, reads at most 64 KiB per file, and returns `undefined` on any filesystem error. `walkStacked` examines at most `MAX_STACKED_SKILLS` (5) stacked commands.
- `src/uplift/skip.ts` sanitises reasons to `[A-Za-z0-9:._ ()-]` and 64 characters, drops empty results, and swallows write errors in `recordLastSkip`. `lastSkipLine` returns `undefined` unless the stored record has both a non-empty cleaned reason and a finite numeric `at`.
- `src/uplift/spec-quality.ts` scores the five required sections (`SYSTEM_ROLE`, `CONTEXT`, `SCOPE`, `CONSTRAINTS`, `ACCEPTANCE_CRITERIA`) at 0.85 of completeness and three extended sections at 0.15, subtracts 0.15 per ambiguity signal floored at 0, and sets testability to the fraction of criteria matching both a modal-verb pattern and `CHECK_SHAPED`. `belowBar` compares the rounded overall score against `SPEC_QUALITY_BAR` (0.7). `AMBIGUITIES` content is excluded from `ambiguitySignals`.
- `src/uplift/xml.ts` refuses input over `MAX_UPLIFT_INPUT_LENGTH` (1,000,000): `checkUpliftXml` returns `oversize` and `ensureOriginal` returns `""`. Acceptance requires a closed root from `ROOT_TAGS` with all five required child groups (`CONTEXT` satisfied by `APP_CONTEXT`), re-checked after sanitisation. Presence is strict by default — direct root children only, root-namespace only, case-sensitive, inert regions skipped — and direct root children named `MERGE_GATE`, `SECRETS`, or `SECURITY_REVIEW` in any case or namespace return `root_spawn` unless `allowRootSpawn` is set. `sanitizeUpliftXml` ignores caller options and always forces strict presence with root spawns rejected, returning `null` on any refusal. `ensureOriginal` removes model-written `ORIGINAL` elements and any unprefixed root `corr` attribute, minting `corr` only when `isCorrelationId` accepts the caller value.

## Connections

- `src/uplift/skill.ts` depends on `node:fs`, `node:os`, `node:path`, `resolvePstack` from `src/cursor/pstack.ts`, `isTrivial` from `src/uplift/detect.ts`, and `Bun.Glob`.
- `src/uplift/skip.ts` depends on `node:path`, `updateJsonAtomic` from `src/claude/atomic.ts`, and `readJson` from `src/shared.ts`.
- `src/uplift/xml.ts` depends on `isCorrelationId` from `src/workflow/correlation.ts`, `stripXmlInvalid` from `src/resilience/limits.ts`, and `ROOT_TAGS` from `src/types.ts`.
- `src/uplift/spec-quality.ts` and `src/uplift/tag-registry.ts` have no imports in the source shown.

## Review notes

- For `src/uplift/skill.ts`, check candidate ordering in `resolveSkillFile` (notably the `cursor` host branch and plugin-cache glob patterns), name normalisation in `normalizeName`, and every `planningTarget` branch: scaffold, stacked commands, GSD fallback, host commands, and existing-path prompts.
- For `src/uplift/xml.ts`, check inert-region handling (comments, CDATA, processing instructions, declarations, quoted attributes) in `hasElement`, `hasRootSpawnChild`, `findMatchingClose`, `trailingStagedSiblingTags`, and `removeOriginal`, plus the ordering that defers `second_root` until after `missing_child` and `root_spawn`.
- For `src/uplift/tag-registry.ts`, check that new entries set `root` consistently with how subsection vocabulary is expected to nest, and that `SINGULAR_DOUBLET_OF` stays detection-only.
- For `src/uplift/spec-quality.ts`, check that section lists stay aligned with the required children enforced in `src/uplift/xml.ts`, since the two files maintain separate copies.

<!-- openwiki:generated -->

## Used by

- `hooks/uplift.ts`
- `services/ultrathink/chaos/pipeline/oracle.ts`
- `src/claude/hook.ts`
- `src/claude/plan-gate.ts`
- `src/claude/resumable-planning.ts`
- `src/claude/state.ts`
- `src/grok/complete.ts`
- `src/hitl/format.ts`
- `src/host/completion-gate.ts`
- `src/host/duet-model.fixture.ts`
- `src/host/duet-plan.ts`
- `src/host/grokbot-cli.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot.ts`
- `src/host/omp-phase.ts`
- `src/host/omp.ts`
- `src/host/plan.ts`
- `src/host/uplift-gate.ts`
- `src/muse/complete.ts`
- `src/test.helpers.ts`

## Files

- `src/uplift/skill.ts`
- `src/uplift/skip.ts`
- `src/uplift/spec-quality.ts`
- `src/uplift/tag-registry.ts`
- `src/uplift/xml.ts`
