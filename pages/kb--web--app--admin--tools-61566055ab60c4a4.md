<!-- openwiki:v1 {"module":"kb/web/app/admin/tools","sourcesHash":"636eece0495d5d734d3d6e3fa9ee858a52649e0089862bfd2e5bab5d90053c17","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/app/admin/tools/mcps/page.tsx","kb/web/app/admin/tools/model-configs/page.tsx","kb/web/app/admin/tools/models/page.tsx","kb/web/app/admin/tools/skills/page.tsx"]} -->
# kb/web/app/admin/tools

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides admin UI pages under `kb/web/app/admin/tools` for managing MCP server configs, system/general model bindings, AI model metadata, and uploaded skills.

## Interface

- `kb/web/app/admin/tools/mcps/page.tsx`: default-exports `AdminMcpsPage`; no call site is shown in the given source.
- `kb/web/app/admin/tools/model-configs/page.tsx`: default-exports `AdminModelConfigsPage`; internally defines `SYSTEM_MODEL_BINDINGS` for `content`, `catalog`, `translation`, and `graphify`, plus non-exported helpers such as `createEmptyTaskBindings`, `formatCompactNumber`, `formatPrice`, `getProviderLabel`, `getModelLabel`, and `getCapabilityKeys`.
- `kb/web/app/admin/tools/models/page.tsx`: default-exports `AdminAiModelsPage`; internally defines `providerTypes`, `modelTypes`, `emptyModelForm`, and helpers such as `parseOptionalNumber`, `isOpenAIResponsesModelId`, `normalizeModelProviderType`, `getEffectiveProviderType`, and `getModelIconKey`.
- `kb/web/app/admin/tools/skills/page.tsx`: default-exports `AdminSkillsPage`; internally defines `formatBytes`.

## Contracts

- All pages load data on mount via `useEffect` calling a local `fetchData`, set a loading flag, and clear it in `finally`; failures log to console where shown and display a translated `toast.error`.
- `kb/web/app/admin/tools/mcps/page.tsx` blocks save when trimmed `name` or `serverUrl` is empty; delete requires the confirmation dialog and a non-null `deleteId`; toggling calls `updateMcpConfig` with inverted `isActive`, then refetches.
- `kb/web/app/admin/tools/model-configs/page.tsx` requires provider and model for a single task save, rejects dirty-but-incomplete tasks in save-all, and requires `name`, `aiProviderId`, and `modelId` for general bindings. It tracks `taskBindings` against `savedTaskBindings` for dirty counts, updates `savedTaskBindings` only after successful `updateSettings`, and sends general-binding `provider` from the selected provider's `providerType` with fallback `"OpenAI"`. Model lists filter out inactive models/providers except when the item is the current selection. General-binding delete uses `window.confirm`.
- `kb/web/app/admin/tools/models/page.tsx` requires `providerId` and `modelId` before save, derives `name` from `name || displayName || modelId`, converts empty optional numeric strings to `undefined` via `parseOptionalNumber`, and maps `sortOrder` with `Number(...)`. Inherited provider type becomes `"OpenAIResponses"` when the model id matches `gpt-(\d+)` with number `>= 5`; otherwise inherited type is sent as `undefined`. Empty JSON/text fields are sent as `undefined`. Delete uses `window.confirm`.
- `kb/web/app/admin/tools/skills/page.tsx` rejects uploads whose filename does not end with `.zip`, resets the file input in `finally`, and requires the confirmation dialog for delete; toggle and refresh-from-disk refetch after success.

## Connections

- All four pages depend on `@​/lib/admin-api`, `sonner` toasts, `@​/hooks/use-translations`, `@​/components/admin/page-header`, and shared UI components under `@​/components/ui/*`.
- `kb/web/app/admin/tools/mcps/page.tsx` uses `getMcpConfigs`, `createMcpConfig`, `updateMcpConfig`, `deleteMcpConfig`, and type `McpConfig`.
- `kb/web/app/admin/tools/model-configs/page.tsx` uses `getAiProviders`, `getAiModels`, `getModelConfigs`, `getSettings`, `updateSettings`, `createModelConfig`, `updateModelConfig`, `deleteModelConfig`, plus `@​/components/admin/provider-icons` and `@​/lib/utils`.
- `kb/web/app/admin/tools/models/page.tsx` uses `getAiProviders`, `getAiModels`, `createAiModel`, `updateAiModel`, `deleteAiModel`, plus `@​/components/admin/provider-icons` and `@​/lib/utils`.
- `kb/web/app/admin/tools/skills/page.tsx` uses `getSkillConfigs`, `getSkillDetail`, `uploadSkill`, `updateSkillConfig`, `deleteSkillConfig`, `refreshSkills`, and types `SkillConfig`/`SkillDetail`; it also links externally to `[link removed]` in the header.

## Review notes

- Check any change to provider/model selection keeps inactive-but-selected items visible, preserves the `` `${providerId}:${modelId}` `` lookup keying, and keeps auto-picked defaults consistent between task bindings, general bindings, and model editing.
- Check changes to dirty tracking update `savedTaskBindings` only after successful saves and do not enable save buttons incorrectly while `savingTaskId` is non-null.
- Check numeric and JSON fields in `kb/web/app/admin/tools/models/page.tsx` for unvalidated `Number(...)` results and raw JSON strings passed through on save; `getModelIconKey` swallows JSON parse errors and returns `undefined`.
- Check the GPT-number rule in `isOpenAIResponsesModelId`/`normalizeModelProviderType` when provider types or model naming change.
- Check mutation flows still refetch after success, surface failure via toast, clear loading/saving/uploading flags in `finally`, and keep delete confirmation behaviour consistent between `AlertDialog` and `window.confirm` usages.

<!-- openwiki:generated -->

## Files

- `kb/web/app/admin/tools/mcps/page.tsx`
- `kb/web/app/admin/tools/model-configs/page.tsx`
- `kb/web/app/admin/tools/models/page.tsx`
- `kb/web/app/admin/tools/skills/page.tsx`
