<!-- openwiki:v1 {"module":"src/pstack (2/2)","sourcesHash":"153af0adb5a3a0b0117737d55eed93a031dfeb8ab7cb6dbe59ff325d00b29bf8","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/pstack/workbook.ts"]} -->
# src/pstack (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `src/pstack/workbook.ts` compiles, validates, and stores content-addressed executable workbooks for one graph node.

## Interface

- `WORKBOOK_SCHEMA_VERSION` — constant `1`, emitted by `compileWorkbook` and required by `validateWorkbook`.
- `Workbook` — schema-v1 document with `schemaVersion`, `id`, `digest`, `playbook`, `node`, `steps`, `context`, and optional `predecessor`.
- `CompileWorkbookInput` — input to `compileWorkbook`, including optional `predecessor` and optional `knownSkills`, `knownTools`, and `knownGuards` allowlists.
- `BoundWorkbookRef` and alias `WorkbookRef` — citation shape `{handle, digest, predecessor?}`; no function in this file constructs it beyond `WorkbookRegistry.put` returning `{handle}`.
- `workbookHandle(digest)` — returns `` `wb:${digest}` `` without validating `digest`; called by `InMemoryWorkbookRegistry.put`.
- `WorkbookValidationResult` — discriminated result `{ok: true, workbook}` or `{ok: false, errors}` returned by `validateWorkbook`.
- `validateWorkbook(value, options?)` — validates an unknown value and optionally checks skill, tool, and guard allowlists; called by `compileWorkbook` and `InMemoryWorkbookRegistry.put`.
- `compileWorkbook(input)` — computes the digest, assembles a `Workbook` with `id` as `` `${graphId}/${nodeId}` ``, validates it, and returns it.
- `WorkbookRegistry` — interface with `put(workbook)`, `get(handle)`, and `listVersions(playbook)`.
- `InMemoryWorkbookRegistry` — `Map`-backed implementation of `WorkbookRegistry`.

External callers are not shown in the given source.

## Contracts

- `validateWorkbook` does not throw in the shown code; for a non-object it returns one error, otherwise it accumulates errors across fields before returning.
- `schemaVersion` must equal `1`; `id`, `playbook.name`, `playbook.version`, `node.graphId`, `node.nodeId`, and `node.phase` must be strings that are non-empty after trimming.
- `digest`, `playbook.digest`, and `predecessor` when present must match `/^[0-9a-f]{64}$/`. `node.correlationId`, when present, must be a string.
- `steps` must be a non-empty array with unique, non-empty `id` values. Each step requires non-empty `instructionRef` and `exitCriteria`; `requiredTools` and `requiredSkills` must be arrays of non-empty-after-trim strings; `guards`, when present, must satisfy the same array check.
- A step `check` must have `kind` `"command"` or `"manual"`; `"command"` also requires a non-empty `command`. Each step requires `evidenceSlot.artifact` and `evidenceSlot.digestField` as non-empty strings.
- `context.graphPosition.phase` and `context.graphPosition.nodeId` must be non-empty strings; `context.dependencies` and `context.acceptanceCriteria` must be arrays of non-empty strings, with empty arrays passing the shown check.
- Allowlist failures are reported only when the corresponding `knownSkills`, `knownTools`, or `knownGuards` option is provided.
- The digest is the SHA-256 hex of canonical JSON over `{playbook, node, steps, context}` plus `predecessor` when included. Canonical JSON recursively sorts object keys, preserves array order, and omits `undefined` members. `validateWorkbook` checks digest equality only when no earlier errors were collected.
- `compileWorkbook` validates after assembling the workbook and throws `Error` with `invalid workbook: ` followed by errors joined with `; ` when validation fails.
- `InMemoryWorkbookRegistry.put` validates without allowlists and throws the same error form on failure; an existing handle is left unchanged. `get` returns `undefined` for a missing handle. `listVersions` returns distinct `playbook.version` values in insertion order for entries whose `playbook.name` matches.

## Connections

- The only import shown is `createHash` from `node:crypto`, used to compute SHA-256 digests.
- Internally, `compileWorkbook` calls the unexported digest helper and `validateWorkbook`; `validateWorkbook` calls the same digest helper; `InMemoryWorkbookRegistry` uses `structuredClone` for stored and returned workbooks.

## Review notes

- Check any change to canonical JSON ordering, `undefined` handling, or the digest payload fields, since `id`, `schemaVersion`, and `digest` itself are excluded from the digest payload.
- Check conditional inclusion of `predecessor` in both `compileWorkbook` and digest recomputation, and of `guards` when copying steps.
- Check that `compileWorkbook` copies `requiredTools`, `requiredSkills`, `guards`, `dependencies`, and `acceptanceCriteria`, while nested step objects such as `check` and `evidenceSlot` are shared through the step spread.
- Check allowlist behaviour when an allowlist is absent versus present, and when arrays are empty.
- Check registry changes for validation on `put`, no replacement of an existing digest entry, cloning on both `put` and `get`, and version de-duplication order.

<!-- openwiki:generated -->

## Used by

- `src/claude/hook.ts`
- `src/doctor/pstack-check.ts`
- `src/gateway/loop-recall.ts`
- `src/gateway/trace.ts`
- `src/workflow/phase-loop.ts`
- `src/workflow/program-closeout.ts`
- `tools/canary/canary.ts`
- `tools/scorecard/scorecard.ts`

## Files

- `src/pstack/workbook.ts`
