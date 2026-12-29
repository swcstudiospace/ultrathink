<!-- openwiki:v1 {"module":"src/uplift (3/3)","sourcesHash":"48e49472b0e8b0078e372c478dfb9544ae76089e88ac52abeff85a0387f883a3","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/uplift/skill.ts","src/uplift/skip.ts","src/uplift/tag-registry.ts","src/uplift/xml.ts"]} -->
# src/uplift (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module decides what text gets planned from skill and slash-command prompts, records why planning was skipped, registers uplift XML tags, and validates and rewrites uplift XML.

## Interface

- `src/uplift/skill.ts` exports `SkillInvocation`, `SkillLookup`, `CHILD_PROMPT_SENTINEL`, `isNestedChildPrompt`, `parseSkillScaffold`, `parseSlashCommand`, `grokUserQuery`, `resolveSkillFile`, and `planningTarget`; `planningTarget` calls `parseSkillScaffold`, `parseSlashCommand`, `grokUserQuery`, `resolveSkillFile`, and its internal stacked-command walker.
- `src/uplift/skip.ts` exports `recordLastSkip`, `lastSkipLine`, and `skipNotice`; the last two read the record written by the first.
- `src/uplift/tag-registry.ts` exports `TagContentType`, `RegistryEntry`, `TAG_REGISTRY`, `GENERIC_CONTAINER_TAGS`, `registryEntry`, `isRegisteredTag`, and `SINGULAR_DOUBLET_OF`; lookups use an internal `Map` built from `TAG_REGISTRY`.
- `src/uplift/xml.ts` exports `MAX_UPLIFT_INPUT_LENGTH`, `escapeXml`, `escapeXmlText`, `stripFences`, `looksLikeUpliftXml`, `trailingStagedSiblingTags`, `isValidXmlCode`, `normalizeAttrValue`, `CheckUpliftXmlOptions`, `ensureOriginal`, `UpliftCheck`, `checkUpliftXml`, and `sanitizeUpliftXml`; `sanitizeUpliftXml` delegates to `checkUpliftXml`, which calls `ensureOriginal`.

## Contracts

- In `src/uplift/skill.ts`, `planningTarget` returns `{skip: "nested-child"}` when the prompt starts with `CHILD_PROMPT_SENTINEL` (after an optional Grok `<​user_query>` unwrapping), `{skip: "ultrathink-skill"}` or `{skip: "ultrathink-command"}` for listed ultrathink names and the `ultrathink` command namespace, and `{skip: "slash-command"}` for host commands; `walkStacked` checks at most `MAX_STACKED_SKILLS` (5) stacked commands. A `/gsd-*` name with no installed file still produces planning text, and an unknown slash name becomes `Unrecognised command "/<​name>"` text unless `/${name}` exists on disk, in which case the prompt is returned unchanged. `resolveSkillFile` rejects names failing `/^[A-Za-z0-9._:-]+$/` or containing `..`, glob-matches `plugin:skill` names under `~/.claude/plugins/cache`, and otherwise tries candidate paths in listed order, with Cursor candidates first only when `host === "cursor"`.
- In `src/uplift/skip.ts`, `recordLastSkip` strips characters outside `[A-Za-z0-9:._ ()-]` from the reason, truncates to 64 chars, writes nothing when the result is empty, and swallows write errors. `readLastSkip` (internal) accepts only a string reason and a finite numeric `at`; `skipNotice` returns a notice only for `graph-reference` and `already-uplifted`.
- In `src/uplift/tag-registry.ts`, each entry carries `root: boolean`; `GENERIC_CONTAINER_TAGS` contains `ITEM`, `CONTENT`, `SECTION`, `SURFACE`, `SUBSECTION`; `SINGULAR_DOUBLET_OF` maps three singular tags to plural forms.
- In `src/uplift/xml.ts`, input longer than `MAX_UPLIFT_INPUT_LENGTH` (1,000,000) makes `ensureOriginal` return `""` and `checkUpliftXml` return `{ok: false, reason: "oversize"}` before scanning. `checkUpliftXml` requires direct root children (in strict mode) for `SYSTEM_ROLE`, `CONTEXT` or `APP_CONTEXT`, `SCOPE`, `CONSTRAINTS`, and `ACCEPTANCE_CRITERIA`, and returns reasons `no_root`, `unclosed_root`, `missing_child`, `root_spawn`, or `second_root`; `root_spawn` covers direct root children named `MERGE_GATE`, `SECRETS`, or `SECURITY_REVIEW`. `sanitizeUpliftXml` ignores caller options and always calls `checkUpliftXml` with `presence: "strict"` and `allowRootSpawn: false`, returning `null` on any refusal. `ensureOriginal` removes model-written `ORIGINAL` elements, inserts `<​ORIGINAL>` with the escaped caller text as the first root child, strips unprefixed `corr` attributes from the root tag, and mints `corr` only when `isCorrelationId(correlationId)` holds. `escapeXml` also escapes `"`; `escapeXmlText` does not.

## Connections

- `src/uplift/skill.ts` depends on `node:fs`, `node:os`, `node:path`, `resolvePstack` from `src/cursor/pstack.ts`, `isTrivial` from `src/uplift/detect.ts`, and `Bun.Glob`; it reads at most 64 KiB from a skill file via `readPrefix`.
- `src/uplift/skip.ts` depends on `node:path`, `updateJsonAtomic` from `src/claude/atomic.ts`, and `readJson` from `src/shared.ts`, using the file name `last-skip.json`.
- `src/uplift/tag-registry.ts` has no imports in the shown source.
- `src/uplift/xml.ts` depends on `isCorrelationId` from `src/workflow/correlation.ts`, `stripXmlInvalid` from `src/resilience/limits.ts`, and `ROOT_TAGS` from `src/types.ts`; its scanners skip comments, CDATA, processing instructions, and declarations as units and jump quoted attribute values when tokenising tags.

## Review notes

- When changing `src/uplift/skill.ts`, check candidate-path order in `resolveSkillFile`, the Cursor-only prepend and pstack fallback, stacked-command walk bounds, and the order of skip checks in `planningTarget` relative to the GSD and unknown-command fallbacks.
- When changing `src/uplift/skip.ts`, check the reason character filter and 64-char bound, the finite-timestamp check, and the `NOTICES` key set.
- When changing `src/uplift/tag-registry.ts`, check every new entry's `type` and `root` value against existing entries, and whether a new singular/plural pair needs a `SINGULAR_DOUBLET_OF` entry.
- When changing `src/uplift/xml.ts`, check strict versus legacy presence behaviour, namespace and case matching in `hasElement`, inert-region skipping in each scanner, the post-sanitise re-checks in `checkUpliftXml`, and that malformed or unclosed tags fail closed rather than crediting presence.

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

## Files

- `src/uplift/skill.ts`
- `src/uplift/skip.ts`
- `src/uplift/tag-registry.ts`
- `src/uplift/xml.ts`
