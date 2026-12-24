<!-- openwiki:v1 {"module":"kb/web/app/admin/tools/ai-providers","sourcesHash":"c54bb635f35536e9af1f1806c2063a161d06634f9d3f61ea9eb14c5e5dcefa41","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["kb/web/app/admin/tools/ai-providers/page.tsx"]} -->
# kb/web/app/admin/tools/ai-providers

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the admin workbench in `kb/web/app/admin/tools/ai-providers/page.tsx` for configuring AI providers and their associated models.

## Interface

The only export is the default-exported `AdminAiProvidersPage` React component; no caller is shown in the source. All helpers — `sortProviders`, `toProviderForm`, `buildProviderPayload`, `toModelForm`, `buildModelFormPayload`, `buildModelPayload`, `parseOptionalNumber`, `normalizeModelProviderType`, `getModelProviderType`, `isOpenAIResponsesModelId`, `parseOpenCoworkDescription`, `formatContextWindow`, and `formatModelPrice` — are module-local. The page manages provider selection, provider editing, custom-provider creation, model create/edit dialogs, model search, model enable/disable toggles, bulk model toggles, model discovery, and connectivity testing.

## Contracts

Providers are sorted active-first, then by `sortOrder`, then by title; models for the selected provider use the same ordering with a `zh-CN` title comparison. After loading, selection is preserved if it still exists, otherwise the first active provider, otherwise the first provider, otherwise `null`. Changing the selected provider rebuilds the provider form, resets `apiKeyTouched` and API-key visibility, clears model search, and closes any model dialog. `saveProvider` returns without calling the API when no provider is selected or the trimmed name is empty. `createCustomProvider` rejects empty names and names that case-insensitively match an existing provider's `name` or `displayName`, then creates the provider with `authType: "ApiKey"`, `isBuiltIn: false`, `isActive: false`, `supportsModelDiscovery: true`, and `sortOrder: providers.length * 10 + 10`. Built-in providers cannot be deleted through this UI, and their `name` and `providerType` inputs are disabled; deletion of other providers requires `window.confirm`. `buildProviderPayload` trims string fields, converts empty optional fields to `undefined`, and sends the form API key only when `apiKeyTouched` is true. Model saving requires a non-empty `modelId`; `buildModelFormPayload` falls back to `displayName` then `modelId` for `name`, and `parseOptionalNumber` returns `undefined` for empty or non-finite numeric input. The `inherit` provider-type sentinel becomes `undefined` unless the model ID matches `^gpt-(\d+)` with a number `>= 5`, in which case it becomes `OpenAIResponses`. Connectivity testing uses `providerForm.defaultModelId` or the first selected model, and aborts with a toast when neither exists. API failures are logged with `console.error` and surfaced via `toast.error`; model-save and connectivity errors show `error.message` when the caught value is an `Error`, while other operations use fixed translation keys. Loading, saving, discovering, and checking flags are reset in `finally` blocks. Single and bulk model toggles update local state only after their API calls resolve.

## Connections

The page depends on `@​/lib/admin-api` for `getAiProviders`, `getAiModels`, `createAiProvider`, `updateAiProvider`, `deleteAiProvider`, `createAiModel`, `updateAiModel`, `discoverAiModels`, and `testAiProviderConnectivity`, plus the `AiProviderConfig`, `AiModelConfig`, and `AiProviderConfigRequest` types. It uses `@​/components/ui/button`, `@​/components/ui/dialog`, `@​/components/ui/input`, `@​/components/ui/select`, `@​/components/ui/switch`, and `@​/components/ui/textarea` for controls, `@​/components/admin/provider-icons` for `ProviderIcon` and `ModelIcon`, `@​/hooks/use-translations` for all localized text, `@​/lib/utils` for `cn`, `lucide-react` for icons, and `sonner` for toasts.

## Review notes

Check that any change to the `apiKeyTouched` flow still avoids sending an untouched key on save and on connectivity test, and that switching providers resets it. Verify the `gpt-` version heuristic and the `inherit` sentinel behave consistently across `toModelForm`, `normalizeModelProviderType`, `buildModelPayload`, and discovery, since discovery falls back to the provider's type while form payloads fall back to `undefined`. Confirm discovery still deduplicates case-insensitively on `modelId` and only creates missing models. Note that JSON fields (`oauthConfigJson`, `channelConfigJson`, `accountsJson`, `requestOverridesJson`, `capabilitiesJson`, `thinkingConfigJson`, `tagsJson`) are passed through as trimmed strings with no parsing in this file. Check bulk toggles and discovery under partial `Promise.all` failure, since local state is only reconciled after all calls resolve or via a full `fetchData`.

<!-- openwiki:generated -->

## Files

- `kb/web/app/admin/tools/ai-providers/page.tsx`
