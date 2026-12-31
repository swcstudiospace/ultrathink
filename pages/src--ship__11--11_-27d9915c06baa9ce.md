<!-- openwiki:v1 {"module":"src/ship (11/11)","sourcesHash":"3fbcb6422c16c024c390cefe8127b3a4aa6403bff38b916ffe6adbf06bcb04ce","sourceSha":"03c3395cca880c88371c38875c5f37dcea3c69bc","sources":["src/ship/verdict-artifact.ts"]} -->
# src/ship (11/11)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `src/ship/verdict-artifact.ts` defines, validates, builds, and serialises the two possible outcomes of a review run as a JSON artifact.

## Interface

`src/ship/verdict-artifact.ts` exports:

- `NO_VERDICT_DETAIL_MAX` — the constant `500`.
- `ScoredVerdictArtifact`, `NoVerdictArtifact`, and their union `VerdictArtifact`.
- `VerdictArtifactInput` and `NoVerdictInput` — inputs for the two builders.
- `VerdictArtifactError` — an `Error` subclass with a readonly `field` property; its message is `verdict artifact: <​field> <​problem>` and its `name` is `"VerdictArtifactError"`.
- `parseVerdictArtifact(json: unknown): VerdictArtifact` — validates unknown input and returns a newly constructed object containing only the recognised fields.
- `buildVerdictArtifact(input: VerdictArtifactInput): ScoredVerdictArtifact` — fills missing finding counts with `0`, copies only `stage`/`status` from each stage, then delegates to `parseVerdictArtifact`.
- `buildNoVerdictArtifact(input: NoVerdictInput): NoVerdictArtifact` — passes `detail` through `redactSecrets`, truncates the result to 500 characters, then delegates to `parseVerdictArtifact`.
- `renderVerdictArtifactJson(artifact: VerdictArtifact): string` — re-runs `parseVerdictArtifact` on the artifact and returns `JSON.stringify` of the result.

No external call sites are shown in this source; internally, both builders and the renderer all route through `parseVerdictArtifact`.

## Contracts

All validation failures throw `VerdictArtifactError` via the internal `fail` helper, naming the offending field.

Common fields enforced by `checkBase`: `schemaVersion` must equal `1`; `repo` must match `/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/`; `pr` must be a positive integer; `headSha` must match `/^[0-9a-f]{40}$/`. The root input must be a non-null, non-array object, and `outcome` must be `"verdict"` or `"no-verdict"`.

For `outcome: "verdict"`: `reviewerSha` must be `null` or a 40-hex string; `leg` must be a key of the internal `LEGS` object (`muse`, `claude`, `deepseek`, `qwen`, `openrouter`); `runConclusion` must be one of `merged`, `armed`, `blocked`, `failed`; `reviewerScore` and `driverScore` must be finite numbers from 0 to 5 in half-point steps (`Number.isInteger(value * 2)`). `findingCounts` must be a non-null, non-array object whose keys are all keys of the internal `DISPOSITIONS` object, and every key in `DISPOSITION_KEYS` must hold a non-negative integer. `stages` must be an array whose entries have a non-empty string `stage` and a `status` of `ran`, `skipped`, or `failed`; returned stages contain only those two properties.

For `outcome: "no-verdict"`: `reason` must be one of `cancelled`, `uncredentialed`, `all-legs-down`; the presence of `reviewerScore` or `driverScore` keys (checked with `in`) is rejected; `detail` must be a string of at most 500 characters. The returned object contains no score fields. `parseVerdictArtifact` itself does not redact `detail` — redaction happens only in `buildNoVerdictArtifact`.

Unrecognised extra fields (other than the two prohibited score keys on a no-verdict) are not rejected; they are dropped from the returned object.

## Connections

`src/ship/verdict-artifact.ts` imports `redactSecrets` from `src/redact.ts`, and type-only imports `FindingDispositionStatus` and `StageRun` from `src/ship/findings.ts` and `HierarchyLeg` from `src/ship/review-hierarchy.ts`. It performs no I/O, posting, or storage in the code shown.

## Review notes

- Changing `VERDICT_ARTIFACT_SCHEMA_VERSION`, the SHA/repo regexes, the score range or half-point rule, or any enumerated value set changes what `parseVerdictArtifact` accepts and what existing artifacts validate.
- `DISPOSITIONS` is declared `satisfies Record<​FindingDispositionStatus, true>` and `LEGS` `satisfies Record<​HierarchyLeg, true>`, so adding a disposition or leg upstream requires updating these objects; `DISPOSITIONS` and `DISPOSITION_KEYS` must also be kept consistent, since `checkCounts` rejects unknown keys against one and requires values against the other.
- A new artifact field must be added to the relevant interface, builder input, and the object returned by `parseVerdictArtifact`, or it will be silently dropped on parse and render.
- Extending the no-verdict prohibition beyond the two score fields requires an explicit check; other verdict-only fields currently pass through unexamined and are dropped.
- Callers that construct a `NoVerdictArtifact` without `buildNoVerdictArtifact` bypass secret redaction, since neither `parseVerdictArtifact` nor `renderVerdictArtifactJson` redacts.

<!-- openwiki:generated -->

## Used by

- `hooks/stop.ts`
- `scripts/hosted-swarm-experiment.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/escalation.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/review-nodes.ts`
- `services/review-app/watchdog.ts`
- `src/claude/hook.ts`
- `src/claude/origin-seal.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/ship.ts`
- `src/continuum/actor-system.ts`
- `src/continuum/cli.ts`
- `src/github-app/webhook.ts`
- `src/host/grokbot-cli.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-phase.ts`
- `src/kb/cli.ts`

## Files

- `src/ship/verdict-artifact.ts`
