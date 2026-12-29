<!-- openwiki:v1 {"module":"src/muse","sourcesHash":"35bef15c3aa7ee4801f941939abeb5c8ef16a487947a993a7017ccd2632ee200","sourceSha":"c35adc598beac0845766766f453b00d9076ca3b7","sources":["src/muse/coder.ts","src/muse/complete.ts","src/muse/headless.ts","src/muse/pro-provider.ts","src/muse/types.ts"]} -->
# src/muse

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides tool-free Muse completions, patch generation, headless-run detection, Pro-tier routing, and shared Muse configuration types.

## Interface

`src/muse/coder.ts` exports `FixFinding`, `MuseCoder`, `ParsedFixPatch`, `parseFixPatch(raw)`, and `createMuseCoder(completer)`. `createMuseCoder` invokes the injected `MuseCompleter` with a generated system prompt and a nonce-fenced user prompt, then returns the parsed patch string.

`src/muse/complete.ts` exports `MUSE_OAUTH_TOKEN_ENV`, `MUSE_API_KEY_ENV`, `resolveMuseOAuthToken`, `buildMuseChildEnv`, `MuseCompleteOptions`, `MuseCompleter`, `buildMuseArgs`, `buildMusePrompt`, `parseMuseJsonl`, `resolveMuseBin`, `museComplete`, `createMuseCompleter`, and `createFallbackCompleter`. `createMuseCompleter` binds options into a `MuseCompleter`; `museComplete` spawns the child, and `createFallbackCompleter` calls its fallback completer once after a primary throw. No external callers are shown in the given source.

`src/muse/headless.ts` exports `isHeadlessCompletion(read?, start?)`, which walks process ancestry to detect a one-step `muse exec`.

`src/muse/pro-provider.ts` exports `PRO_PRIMARY_ROUTE`, `PRO_BACKUP_ROUTE`, `ProRouteId`, `ProCompleter`, `ProRouteFailure`, `ProCompletionError`, `classifyProFailure`, `proBackupRouteArmed`, `ProCompletionInput`, `ProCompletionResult`, and `completePro`, which defaults to `museComplete` from `src/muse/complete.ts`.

`src/muse/types.ts` exports `MUSE_MODEL_DEFAULT`, `OPENROUTER_REVIEW_MODEL`, `ReviewProvider`, `OPENROUTER_REVIEW_PREFIX`, `isReviewModel`, `isOpenRouterModelId`, `UnknownReviewModelError`, `ResolvedReviewModels`, `resolveReviewModels`, `resolveEffectiveReviewModels`, `MUSE_EFFORTS`, `MuseEffort`, `MuseConfig`, and `DEFAULT_MUSE_CONFIG`.

## Contracts

In `src/muse/coder.ts`, `parseFixPatch` trims an optional JSON code fence, requires exactly one `patch` string with no unknown keys, rejects patches over 512 KiB, and requires a non-empty patch to start with `diff --git `. Empty patches are accepted. `createMuseCoder` throws `muse coder: <​error>` on any parse failure. Fencing escapes `<​<​<​` immediately before the fence marker and uses a 16-byte random hex nonce.

In `src/muse/complete.ts`, `buildMuseChildEnv` copies only `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `PATH`, `TMPDIR`, `LANG`, `LC_ALL`, and `TZ`, sets the child marker, and drops Jev keys. The API key is read only from an explicit options env; the OAuth token takes precedence over it. `buildMuseArgs` always passes the disable flags and a floored positive `maxModelSteps` or `1`; the `echo` provider omits model, preset, and reasoning effort. `parseMuseJsonl` uses the last `run.terminal.completed` payload, throws a truncated-reply error for truncation or missing text, and redacts exact secrets from other failures.

In `src/muse/headless.ts`, `isHeadlessCompletion` checks at most eight ancestors with `pid > 1`, returns `false` when a process cannot be read, and stops option scanning at `--`.

In `src/muse/pro-provider.ts`, `completePro` rejects a non-Pro `decision.tier`, tries routes in order, rethrows abort and truncated/empty failures without fallback, and throws `ProCompletionError` after all configured routes fail. Accounting callbacks fire only when sink, `runtimeId`, and `nodeId` are all present.

In `src/muse/types.ts`, blank review-model values mean no pin, unknown values throw `UnknownReviewModelError`, and a fallback identical to the primary is dropped.

## Connections

`src/muse/complete.ts` depends on `src/claude/complete.ts`, `src/redact.ts`, `src/resilience/child.ts`, `src/resilience/retry.ts`, `src/route-defaults.ts`, and `src/uplift/skill.ts`, plus Node `fs`, `os`, and `path`. `src/muse/pro-provider.ts` depends on `src/github-app/oauth-store.ts`, `src/redact.ts`, and `src/route-defaults.ts`. `src/muse/coder.ts` depends on Node `crypto` and the `MuseCompleter` type from `src/muse/complete.ts`.

## Review notes

Check changes to the child-env allowlist, credential precedence, and secret redaction in `src/muse/complete.ts`; fence escaping and strict patch parsing in `src/muse/coder.ts`; the ancestor limit and `--max-model-steps` matching in `src/muse/headless.ts`; fallback classification and non-availability rethrows in `src/muse/pro-provider.ts`; and allowlist, OpenRouter grammar, and primary/fallback deduplication in `src/muse/types.ts`.

<!-- openwiki:generated -->

## Used by

- `hooks/uplift.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/repo-config.ts`
- `services/review-app/review-pipeline.ts`
- `services/review-app/review-worker.ts`
- `src/config.ts`
- `src/config/muse.ts`
- `src/config/ship.ts`
- `src/host/engine.ts`
- `src/review/api-providers.ts`
- `src/review/cli.ts`
- `src/review/muse-ember.ts`
- `src/review/omp-openrouter.ts`
- `src/review/openrouter.ts`
- `src/review/provider-registry.ts`
- `src/review/qwen.ts`
- `src/ship/ai-security.ts`
- `src/ship/ci-suites.ts`
- `src/ship/muse-fix-loop.ts`

## Files

- `src/muse/coder.ts`
- `src/muse/complete.ts`
- `src/muse/headless.ts`
- `src/muse/pro-provider.ts`
- `src/muse/types.ts`
