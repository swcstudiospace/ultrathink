<!-- openwiki:v1 {"module":"src/uplift (3/3)","sourcesHash":"ea794377a898fe66e4f2b4ec6381fd66cb3e28b485a691c97c60ececdc6988e9","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["src/uplift/skill.ts","src/uplift/skip.ts","src/uplift/tag-registry.ts","src/uplift/xml.ts"]} -->
# src/uplift (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase classifies incoming prompts as skill invocations or plain planning text, records why prompts were skipped, defines the uplift XML tag vocabulary, and validates and sanitises uplift XML replies.

## Interface

- `src/uplift/skill.ts` exports `SkillInvocation`, `SkillLookup`, `CHILD_PROMPT_SENTINEL`, `isNestedChildPrompt`, `parseSkillScaffold`, `parseSlashCommand`, `grokUserQuery`, `resolveSkillFile`, and `planningTarget`. Within the given source, `planningTarget` calls `parseSkillScaffold`, `parseSlashCommand`, `grokUserQuery`, and `resolveSkillFile`.
- `src/uplift/skip.ts` exports `recordLastSkip`, `lastSkipLine`, and `skipNotice`. No caller is shown in the given source.
- `src/uplift/tag-registry.ts` exports `TagContentType`, `RegistryEntry`, `TAG_REGISTRY`, `GENERIC_CONTAINER_TAGS`, `SINGULAR_DOUBLET_OF`, `registryEntry`, and `isRegisteredTag`. No caller is shown in the given source.
- `src/uplift/xml.ts` exports `MAX_UPLIFT_INPUT_LENGTH`, `escapeXml`, `escapeXmlText`, `stripFences`, `looksLikeUpliftXml`, `trailingStagedSiblingTags`, `isValidXmlCode`, `normalizeAttrValue`, `CheckUpliftXmlOptions`, `ensureOriginal`, `UpliftCheck`, `checkUpliftXml`, and `sanitizeUpliftXml`. Within the given source, `sanitizeUpliftXml` calls `checkUpliftXml`, which calls `ensureOriginal`.

## Contracts

- `src/uplift/skill.ts`: `planningTarget` returns `{skip:"nested-child"}` when `isNestedChildPrompt` matches, skips ultrathink skills and `/ultrathink`-namespace commands, skips host commands when no skill file is found, returns plain prompt text when no command is parsed, and otherwise returns planning text derived from the invocation instruction or from `Run the "<​name>" skill.` plus the summary. `resolveSkillFile` returns `undefined` for names failing `NAME_RE` or containing `..`, and for names with more than one `:` segment that do not form a two-part plugin name. Skill-file reads use only the first 64KiB, and summaries are whitespace-collapsed and truncated at 600 characters.
- `src/uplift/skip.ts`: `recordLastSkip` strips characters outside `[A-Za-z0-9:._ ()-]` from the reason, truncates it to 64 characters, returns without writing when the result is empty, overwrites `last-skip.json` in the given state directory, and suppresses errors from the write. `lastSkipLine` returns `undefined` when the stored record is missing, malformed, or has an empty reason or non-finite timestamp. `skipNotice` returns a string only for the two keys present in `NOTICES`.
- `src/uplift/tag-registry.ts`: `registryEntry` and `isRegisteredTag` are exact-key lookups in a `Map` built from `TAG_REGISTRY`; lookup is case-sensitive as written.
- `src/uplift/xml.ts`: `ensureOriginal` returns `""` when input exceeds 1,000,000 characters. `checkUpliftXml` returns `{ok:false,reason:"oversize"}` over the same limit, `"no_root"` when no root in `ROOT_TAGS` is found or the root is self-closing, `"unclosed_root"` when the root open or matching close is not found, `"missing_child"` with the missing required names, `"root_spawn"` for direct root children named `MERGE_GATE`, `SECRETS`, or `SECURITY_REVIEW`, and `"second_root"` for an element after the first matching root close; the `second_root` check runs after the `missing_child` and `root_spawn` checks. `sanitizeUpliftXml` ignores its `opts` argument and calls `checkUpliftXml` with `presence:"strict"` and `allowRootSpawn:false`, returning `null` on any refusal.

## Connections

- `src/uplift/skill.ts` imports `node:fs`, `node:os`, and `node:path` functions, `resolvePstack` from `src/cursor/pstack.ts`, and `isTrivial` from `src/uplift/detect.ts`; it also uses `Bun.Glob` in `globFirst`.
- `src/uplift/skip.ts` imports `join` from `node:path`, `updateJsonAtomic` from `src/claude/atomic.ts`, and `readJson` from `src/shared.ts`.
- `src/uplift/tag-registry.ts` has no imports in the given source.
- `src/uplift/xml.ts` imports `isCorrelationId` from `src/workflow/correlation.ts`, `stripXmlInvalid` from `src/resilience/limits.ts`, and `ROOT_TAGS` from `src/types.ts`.

## Review notes

- In `src/uplift/skill.ts`, check any change to `normalizeName`, `ULTRATHINK_COMMAND_RE`, `GSD_COMMAND_RE`, `HOST_COMMANDS`, `MAX_STACKED_SKILLS`, and the candidate path order in `resolveSkillFile`, including the Cursor branch that prepends Cursor paths and then falls back to `resolvePstack`.
- In `src/uplift/xml.ts`, check the hand-written scanners (`findMatchingClose`, `hasElement`, `hasRootSpawnChild`, `trailingStagedSiblingTags`, `removeOriginal`, `tagEndAt`, `tagEndAtLenient`, `selfClosingSlashAt`, `declarationEndAt`) together: they share assumptions about quoted attribute values, comments, CDATA, processing instructions, declarations, namespace bindings, and malformed tags.
- In `src/uplift/xml.ts`, check `REQUIRED_CHILDREN`, `ROOT_SPAWN_TAGS`, the namespace handling in `hasElement`, `stripCorrAttributes`, and the root-tag rewriting in `ensureOriginal` whenever any one of them changes, and re-check both the pre-sanitise and post-sanitise presence and root-spawn passes in `checkUpliftXml`.
- In `src/uplift/tag-registry.ts`, check additions or changes to `TAG_REGISTRY`, `GENERIC_CONTAINER_TAGS`, and `SINGULAR_DOUBLET_OF` for duplicate tags and for `root` flags that match the intended placement of each entry.
- In `src/uplift/skip.ts`, check `cleanReason` against any new skip reason string, since characters outside its allowed set are removed before storage and before display.

<!-- openwiki:generated -->

## Used by

- `hooks/uplift.ts`
- `services/ultrathink/chaos/pipeline/oracle.ts`
- `src/claude/hook.ts`
- `src/claude/plan-gate.ts`
- `src/claude/state.ts`
- `src/hitl/format.ts`
- `src/host/completion-gate.ts`
- `src/host/grokbot-cli.ts`
- `src/host/grokbot-prompts.ts`
- `src/host/grokbot.ts`
- `src/host/omp-phase.ts`
- `src/host/omp.ts`
- `src/host/plan.ts`
- `src/host/uplift-gate.ts`
- `src/muse/complete.ts`
- `src/test.helpers.ts`
- `src/think/double-uplift.ts`
- `src/think/graph.ts`
- `src/think/pipeline.ts`
- `src/track/render.ts`

## Files

- `src/uplift/skill.ts`
- `src/uplift/skip.ts`
- `src/uplift/tag-registry.ts`
- `src/uplift/xml.ts`
