<!-- openwiki:v1 {"module":"src/pstack (2/2)","sourcesHash":"d862676a1756e2ac534deae2d0ddde61d830f6c181bb7216e98ca5118cb89a1d","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/pstack/workbook.ts"]} -->
# src/pstack (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `src/pstack/workbook.ts` compiles, validates, and stores content-addressed executable workbooks bound to one graph node and playbook version.

Interface (exported names and what calls them)

- `WORKBOOK_SCHEMA_VERSION` is the constant `1` assigned to every compiled workbook and required by validation.
- `Workbook`, `CompileWorkbookInput`, `BoundWorkbookRef`, `WorkbookRef`, `WorkbookValidationResult`, and `WorkbookRegistry` are exported types; `WorkbookRef` is an alias of `BoundWorkbookRef`, whose `handle` is `wb:<​digest>`.
- `workbookHandle(digest)` returns `` `wb:${digest}` ``; it is called by `InMemoryWorkbookRegistry.put`.
- `compileWorkbook(input)` builds a `Workbook`, computes its digest, then calls `validateWorkbook` with any supplied `knownSkills`, `knownTools`, and `knownGuards` allowlists.
- `validateWorkbook(value, options?)` returns `{ ok: true, workbook }` or `{ ok: false, errors }`; it is called by `compileWorkbook` and by `InMemoryWorkbookRegistry.put` without allowlists.
- `WorkbookRegistry` declares `put(workbook)`, `get(handle)`, and `listVersions(playbook)`. `InMemoryWorkbookRegistry` implements it with a private `Map` keyed by handle.
- No external callers are shown in the given source; internal helpers `canonicalJson`, `computeWorkbookDigest`, `isRecord`, `isNonEmptyString`, and `isStringArray` are not exported.

Contracts (invariants and failure behaviour the code enforces)

- `compileWorkbook` sets `id` to `<​graphId>/<​nodeId>`, `schemaVersion` to `1`, and `digest` to the sha256 hex of the canonical JSON of `{playbook, node, steps, context}`, plus `predecessor` only when truthy. Canonical JSON sorts object keys lexicographically recursively, omits `undefined` members, and preserves array order.
- `compileWorkbook` shallow-copies `playbook`, `node`, and `graphPosition`, and copies each step plus its `requiredTools`, `requiredSkills`, optional `guards`, and the context arrays. It throws `Error("invalid workbook: ...")` joining all validation errors with `; ` when validation fails.
- `validateWorkbook` collects errors rather than throwing for the checks shown, returning `["workbook must be a JSON object"]` immediately for non-object input. It requires `schemaVersion === 1`, non-empty `id`, and `digest` and optional `predecessor` matching `/^[0-9a-f]{64}$/`.
- Playbook `name`, `version`, and hex `digest`, and node `graphId`, `nodeId`, and `phase` must be non-empty strings; `node.correlationId`, when present, must be a string.
- `steps` must be a non-empty array with unique non-empty `id`s, non-empty `instructionRef` and `exitCriteria`, and `requiredTools`/`requiredSkills` arrays of non-empty strings. Optional `guards` must likewise be an array of non-empty strings when present. When allowlists are supplied, every tool, skill, and guard entry must be included in the corresponding list.
- Each step `check.kind` must be `"command"` or `"manual"`; a `command` check requires a non-empty `command`. Each step requires an `evidenceSlot` object with non-empty `artifact` and `digestField`.
- `context.graphPosition.phase` and `nodeId` must be non-empty strings, and `context.dependencies` and `context.acceptanceCriteria` must be arrays of non-empty strings; `wave` and `index` are not validated in the shown code.
- Only when no other errors exist does `validateWorkbook` recompute the digest over `{playbook, node, steps, context}` plus `predecessor` when it is a string, adding `"digest does not match the workbook content"` on mismatch.
- `InMemoryWorkbookRegistry.put` validates, throws on failure, returns `{ handle }`, and stores nothing new if the handle already exists. `get` returns a `structuredClone` of the stored workbook or `undefined`; `put` also stores a `structuredClone`. `listVersions` returns distinct `playbook.version` values for an exact `playbook.name` match in insertion order.

Connections (what it depends on)

- `src/pstack/workbook.ts` imports only `createHash` from `node:crypto` and uses the global `structuredClone` in the registry.
- Its exported `WorkbookRef`/`BoundWorkbookRef` type names a compiled-artifact citation by digest; the source distinguishes this in type comments from a file-workbook reference in `./outcome.ts`, whose contents were not shown.

Review notes (what to check when it changes)

- Check any change to `canonicalJson`, digest payload fields, or `predecessor` inclusion for digest compatibility, since omitted `undefined` fields and absent `guards` do not enter the digest payload as explicit fields.
- Check that `schemaVersion`, the lowercase-only `HEX64` pattern, duplicate step-id detection, and allowlist gating (`options` supplied versus omitted) remain consistent between `compileWorkbook` and `validateWorkbook`.
- Check registry changes for validation on `put`, no-overwrite behaviour on duplicate handles, clone isolation on both store and retrieval, and insertion-ordered distinct versions in `listVersions`.
- Check that new step or context fields are validated and copied in `compileWorkbook`; fields added to input types without validation or copying would not be enforced by the shown code.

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
