# Projection fixtures

Committed byte-pinned outputs of the phase-loop projection generator
(`src/workflow/projection.ts`). CI runs
`bun policy/projection-check.ts --check --root policy/projection-fixtures`
and fails on any byte drift, which is how generator regressions surface.

- `record.json`: the canonical closed-loop record. Covers a non-empty
  `phaseOrder` (2 of 5 phases done), an explicit `correlationId` (the null
  stub path is covered by unit tests), and an explicit `transitionSeq`.
- `STATE.fragment.md`, `ROADMAP.fragment.md`: exact generator output for a
  fixed `generatedAt`. Do NOT hand-edit: regenerate instead.

Regenerate (idempotent - a second run writes byte-identical files):

    bun policy/projection-fixtures/regenerate.ts
