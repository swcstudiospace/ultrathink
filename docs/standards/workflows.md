# Developer Workflow Practices

Enforceable standards for the SOTA code-quality program (graph `ut-26dda18058`, Linear SPE-40533 [n3]).
Grounded in this repo; terse; no exceptions without written justification in the PR.

## 1. Small focused PRs

- One PR = one concern. Split unrelated changes even if both are "small".
- Prefer stacked or sequential PRs over one large PR (evidence: milestone follow-ups shipped as PR #71 test-only and PR #72 doc-fix after PR #70, `.planning/PROJECT.md:37`).
- Rebase onto current `main` before requesting review when `main` has moved.

## 2. Green CI before merge

- Required: full PR CI green (unit tests via `bun test`, `tsc --noEmit`, Biome lint, CodeQL where configured). Evidence of the bar: PR #27 merged only "with zero unresolved threads, green PR CI/CodeQL, and fresh main CI/CodeQL" (`.planning/PROJECT.md:69`); v1.21 shipped "CI 11 of 11" (`.planning/PROJECT.md:37`).
- A main-CI failure caused by your PR is yours to fix with a follow-up PR the same day (precedent: PR #71 fixed the timing-ratio test PR #70 added).
- Never merge over a red required check; fix the code or fix the check, never bypass branch protection.

## 3. Greptile review: 5/5, skip only with justification

- Target Greptile 5/5 on the exact merge head (precedent: "Greptile 5/5 in round 7", `.planning/PROJECT.md:37`; "5/5 in round 3", `.planning/PROJECT.md:49`).
- Re-trigger Greptile after every substantive push; do not merge a stale 5/5 scored against an older head without re-review.
- A Greptile skip or dismissal requires a written justification in the PR (which rule, why it does not apply, what compensating check covers it). "Noisy bot" is not a justification.

## 4. New-module checklist

- Before adding a file under `src/`, confirm no existing module owns the behavior: check `.planning/codebase/ARCHITECTURE.md`, `STRUCTURE.md`, and `CONVENTIONS.md`.
- Every new module ships with: a colocated `*.test.ts`, explicit exports (no barrel re-export surprises), and no second convention for an already-solved pattern.
- Concurrency/shared state must follow the proven pattern, not invent one: CAS-retry-then-quarantine as in `src/workflow/phase-loop-store.ts` (`CAS_ATTEMPTS = 3`; corrupt records quarantined via `PhaseLoopCorruptError`, never silently overwritten). New stores/mutations copy that shape.

## 5. Domain-test mapping: every behavior change names its test file

- Every PR that changes behavior must name the test file(s) covering it in the PR description (e.g. "covered by `src/workflow/phase-loop.test.ts`").
- No behavior change lands test-only-elsewhere: if no existing test file covers the domain, add or extend the colocated `*.test.ts` in the same PR.
- Test files live next to the code they cover (`src/workflow/phase-loop.ts` ↔ `src/workflow/phase-loop.test.ts`); do not create a distant `tests/` directory for unit coverage.

## 6. Cheapest check after last edit, no yield unverified

- After your last edit, run the cheapest check that can falsify it before handing off: single-file `bun test <file>` for a focused change, `tsc --noEmit` for type-touching changes, full `bun test` only when the change crosses modules.
- Never report "done" on unverified work: no yield, no merge, no handoff with failing or unrun tests.
- If a check is genuinely unrunnable locally, say exactly which one and why in the PR — that is a flagged gap, not a pass.

## 7. Merge discipline and traceability

- Squash-merge to `main` after gates pass (precedent: PR #27 "squash-merged to main `21ad341` after Greptile review ... scored 5/5 on exact head", `.planning/PROJECT.md:69`).
- Record the merge artifact: commit SHA, Greptile score/round, CI result — in the milestone audit or PR closeout, as done for PRs #65/#70/#72 in `.planning/PROJECT.md`.
- Keep `.planning/` conventions intact: phase artifacts, audit records, and project history stay current with what shipped; a milestone is not closed until its audit record exists.
