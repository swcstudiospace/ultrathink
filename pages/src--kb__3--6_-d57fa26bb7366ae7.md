<!-- openwiki:v1 {"module":"src/kb (3/6)","sourcesHash":"391d9d52d93aa7e65a5ebe6ea369b7f8be3a1e90dfaa7295ba53ebd3f4c7b637","sourceSha":"715bb63bfca0724d8d6e6527dae9711fb8b9fb9d","sources":["src/kb/drift.ts","src/kb/embed.ts","src/kb/generations.ts"]} -->
# src/kb (3/6)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase manages immutable knowledge-base generations, verifies their bundles, detects drift, schedules and runs reconciliation, quarantines bad generations, and provides the remote embedding client used to build them.

## Interface

In `src/kb/drift.ts`: `verifyBundle` returns a `BundleVerification` for one generation (defaulting to the pointer's current generation); `checkGenerationDrift` returns a `DriftReport`, also filing `drift-state.json` and, when gated, probe results via `fileProbeResults`; `readDriftState` reads that filed state; `reconciliationDue` and `lastReconciliationManifest` evaluate `GenerationManifest` histories against a `ReconciliationConfig`; `runReconciliation` delegates to `applyGeneration` for a forced full build; `quarantineGeneration` and `readQuarantineRecords` manage `QuarantineRecord`s. Internal callers include `checkGenerationDrift` calling `verifyBundle`, and `quarantineGenerationLocked` calling `verifyBundle` to choose a revert target.

In `src/kb/embed.ts`: `EMBED_URL_ENV` and `EMBED_MODEL_ENV` name the configuration variables; `resolveEmbedConfig` builds an `EmbedConfig`; `createEmbedClient` returns an `EmbedClient` exposing only `config` and `embedBatch`; error types are `EmbedConfigError`, `EmbedAuthError`, `EmbedNetworkError`, `EmbedTimeoutError`, and `EmbedShapeError`.

In `src/kb/generations.ts`, only the first part was seen: exported types are `ChangedFile`, `GenerationManifest`, `GenerationPointerEntry`, `GenerationPointer`, and `GenerationDeps`, plus `WrongBaseError`, `GenerationLockError`, and `GenerationError`; exported functions shown are `readGenerationPointer` and `deriveChangedSet`.

## Contracts

`readGenerationPointer` in `src/kb/generations.ts` returns `null` only when `generations.json` is absent (`ENOENT`); otherwise it throws `GenerationError` for invalid JSON, unknown fields, non-boolean `pruned`, non-monotonic or duplicate generations, non-canonical `gen-<​n>.db` / `gen-<​n>.manifest.json` names, mixed 40/64-hex `headSha` lengths, non-lowercase or malformed SHAs, a missing current entry, a live entry newer than current, or a current `headSha` differing from the pointer `headSha`, and returns a normalized copy containing only contract fields. `deriveChangedSet` requires resolvable commit SHAs, pins `diff.renames=true`, parses the `-z` name-status stream, maps `U`/`X` to `M`, expands `C` to an add of the destination plus a modification of the source, deduplicates by path, and sorts.

`verifyBundle` in `src/kb/drift.ts` converts pointer corruption, missing pointer, unknown generation, unsafe bundle path, pruned/quarantined status, missing bundle, and unreadable bundle into `ok: false` results rather than throwing for those cases; it then collects `failures` entries for hash mismatch against `entry.sha256`, `sqliteSidecarProblem`, manifest missing or disagreeing on `generation`/`headSha`/`dbSha256`, a chain not starting at generation 0, and — when the hash matches — bundle meta read from a snapshot whose recomputed hash must equal `entry.sha256` and whose `headSha` must equal the entry's. `checkGenerationDrift` throws `GenerationError` when no pointer exists, returns `ok: false` with a `hash-mismatch` signal for a corrupt pointer, emits `missing-manifest`, `not-live`, `missing-bundle`, `hash-mismatch`, `counts-mismatch`, and `probe-top1-changed` signals, runs each probe twice through the injected `embedBatch` and `queryUnifiedIndex` on a single snapshot, compares top-1 against filed previous-generation results (or a freshly re-ranked verified parent) only when none of the probe's files are in `manifest.changedSet`, and files new probe results only when `bundle.ok`, manifest and pointer agree on `dbSha256`/`headSha`, no signals exist, the parent baseline is filed or freshly re-ranked (or the generation is 0), and `checkPointerChain` passes. `fileProbeResults` is a no-op for an already-filed generation or an empty result set.

`reconciliationDue` in `src/kb/drift.ts` reports due when any supplied drift signal exists, when deduplicated non-reconciliation manifests after the baseline reach `maxMergesSince` (default 50), when a real reconciliation baseline is at least `maxDaysSince` old (default 30; a bootstrap baseline yields `daysSince: null`), when the latest manifest's `builderVersion` differs from the baseline's, or when manifests exist but no generation-0 baseline does. `quarantineGeneration` takes the generations lock, throws `GenerationError` for a missing pointer, unknown generation, already-quarantined generation, or a current generation with no prior verified non-quarantined, non-pruned generation to revert to; it writes the quarantine record before the updated pointer, removes the record if the pointer write fails, and does not delete the bundle.

`resolveEmbedConfig` in `src/kb/embed.ts` throws `EmbedConfigError` naming the variable when the URL is unset, blank, unparseable, or not `http:`/`https:`, and omits `model` when the model variable is unset or blank. `createEmbedClient.embedBatch` rejects empty batches, batches over `maxBatch` (default 256), and empty or non-string texts as `EmbedShapeError` before any request; it retries only transport errors, timeouts, and HTTP 408/429/500/502/503/504 up to `maxRetries` (default 2), converts exhausted timeouts to `EmbedTimeoutError` and exhausted transport failures to `EmbedNetworkError`, maps 401/403 to `EmbedAuthError` and other non-2xx to `EmbedShapeError` without retry, propagates a caller-aborted signal unchanged, validates that the reply contains one non-empty finite-number vector per input, and returns the server-advertised `model` when present.

## Connections

`src/kb/drift.ts` depends on `src/kb/generations.ts` (pointer, manifest, locking, safe-file and snapshot helpers, `applyGeneration`), `src/kb/harness.ts` (`checkPointerChain`, `inspectAccounting`, `inspectStructure`, `loadProbeSet`), `src/kb/local-knowledge.ts` (`queryUnifiedIndex`), and the `EmbedClient` type from `src/kb/embed.ts`. `src/kb/embed.ts` depends on `redactSecrets` from `src/redact.ts`, `isRecord` from `src/shared.ts`, and an injectable `EmbedFetch` defaulting to global `fetch` with redirects refused. The shown part of `src/kb/generations.ts` depends on `bun:sqlite`, hardened `git` subprocesses (fixed `-c` options, scrubbed `GIT_*` environment, sanitized status via a throwaway git dir), and indexing, provenance, and containment helpers from `src/kb/code-index.ts`.

## Review notes

When changing `src/kb/generations.ts` pointer parsing, check that every rejected shape above still throws rather than reading as "no generations", and that the normalized return drops unvalidated fields. When changing `verifyBundle` or `checkGenerationDrift`, check that snapshots are hash-bound before `inspectStructure`/`inspectAccounting` read them, that the probe-baseline filing gate is not weakened, and that corrupt inputs still produce `ok: false` results instead of escaping errors. When changing quarantine, check that the revert target is verified before the pointer is mutated and that record-before-pointer ordering is preserved. When changing `src/kb/embed.ts`, check that error messages still pass through `clean` with the token as an exact secret and the 200-character cap, that non-transient statuses are never retried, and that `onInvocation` fires once per HTTP attempt.

<!-- openwiki:generated -->

## Used by

- `scripts/kb-ping.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/host/omp-lanes.ts`
- `src/recall/adapters.ts`
- `src/recall/engine.ts`
- `src/recall/explicit.ts`
- `src/recall/panel-model.ts`
- `src/recall/panel-render.ts`
- `src/recall/turn-panels.ts`
- `src/review/kb-context.ts`
- `src/uplift/commands.ts`

## Files

- `src/kb/drift.ts`
- `src/kb/embed.ts`
- `src/kb/generations.ts`
