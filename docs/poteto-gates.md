# Poteto gates audit (Phase 124, Wave 1 - LOCKS Wave 2 scope)

Source of rule wording: `adapters/pstack/skills/poteto-mode/SKILL.md` (+ `worker.md` for
operator rules). Gate machinery reused, not rebuilt: `src/workflow/fsm-strict.ts`
(`gateTransition` / `GateOutcome`: strict-throw vs non-strict-record),
`src/workflow/phase-loop.ts` (`attemptPhase`, `confirmShip`, `recordAudit`,
`open`/`resolve` HTIL), `docs/poteto-autohook.md` (kickoff wiring, fail-open).
New Wave 2 gates go in new file `src/workflow/gates.ts`, wired minimally into the
existing gate call sites - never a second gate framework.

Refusal contract (binding on every checkable row): a refusal returns
`GateOutcome { accepted: false, state, refusals: string[] }`, changes nothing, and each
refusal string names **rule name + current state + legal events/next action**.
This is the existing `GateOutcome` shape (`phase-loop.ts:105-112`) and the
`InvalidTransitionError` shape (`fromState`/`event`/`allowedEvents`); Wave 2 refusal
strings follow the existing `applyAttempt` / `applyShipConfirmation` / `closeRefusals`
string style, never bare throws.

## Rule audit table

| Rule (SKILL.md principle) | Checkable? | Encoded where | Judgment rationale (if not) | Evidence (test or run) |
|---|---|---|---|---|
| prove-it-works (Verify against the real artifact before declaring done) | **yes** | Wave 2: extend `AuditRecord` (`phase-loop.ts:38-44`) + `ShipConfirmationInput` (`phase-loop.ts:27-36`) with an evidence reference (e.g. `evidenceRef`); check it in `closeRecord`/`closeRefusals` (`phase-loop.ts:992-1056`) via new `src/workflow/gates.ts` predicate wired into `applyShipConfirmation`. Current `confirmShip` already requires cited recorded-passing audit/override + Verify-last + zero-open-HTIL, but `AuditRecord` has only `id/kind/result/recordedAt` - no evidence field, so the evidence half is unenforced today. | - | Existing: `src/workflow/phase-loop.test.ts:822-848+` (confirmShip accept/refuse paths). New: Wave 2 test - close citing a passing audit *without* evidence ref is refused; with it is accepted. |
| sequence-verifiable-units (each unit ends in a check; order proves itself) | **yes (partial)** | Existing: `applyAttempt` Execute gate (`phase-loop.ts:851-867`): `completeUpliftCount >= 1 && unansweredBlockingClarifications === 0`, refusal `"Execute gates are unmet"`. Wave 2: add verification-command precondition (Execute input must name the verification command for the unit) in `gates.ts`, wired into the same `applyAttempt` branch; refusal names the missing precondition. | Sequencing *quality* (unit size, order) stays judgment; only the machine-checkable precondition (command present) is gated. | Existing: `attemptPhase` Execute-gate tests in `phase-loop.test.ts`. New: Wave 2 test - Execute attempt without verification command refused. |
| test-behaviour-not-implementation (tests assert observable behavior) | **yes (narrow)** | Wave 2: a Verify record must cite the test run covering the changed behavior - new `gates.ts` predicate on the Verify path (`attemptPhase` Verify branch, which today has no input checks), wired like the Execute gate. What counts as "behavioral" stays reviewer judgment; the gate checks *citation presence*, not assertion quality. | - | No encoding today (Verify attempt takes no evidence input). New: Wave 2 test - Verify without test-run citation refused. |
| deslop / no-comments (unslopped prose; `/deslop` before commit, `no-comments` before review) | **yes - CI, NOT FSM** | Wave 2: CI lint-style check (new script + `ci.yml` job), following the `scripts/grep-gate.ts` / `scripts/check-standards.ts` pure-predicate pattern. Never a `GateOutcome`: prose style has no phase-loop state to refuse on. Current `bun run lint` (Biome 2.6.7, `ci.yml:70-95`) + knip cover format/dead-code only, not comment/slop patterns. | - | Existing: `scripts/grep-gate.test.ts`, `scripts/check-standards.test.ts` as pattern precedent. New: Wave 2 check test + CI job. |
| guard-the-context-window (route bulk to subagents, summaries in main thread) | no | - | No checkable predicate: "bulk" vs "summary" is a per-call judgment about token budgets and task shape. There is no state in the loop or FSM that records context size, and any threshold (e.g. output bytes) would gate legitimate large diffs. Enforced by prompt (SKILL.md delegation section + `worker.md` bar) and review. | n/a (prompt-only) |
| laziness-protocol (smallest change; bias to deletion) | no | - | Diff-size heuristics punish necessary large changes (migrations, vendoring) and reward gaming (splitting diffs). "Smallest sufficient" requires understanding intent. Enforced by reviewer + `worker.md` ("no worse than base"). | n/a (prompt-only) |
| fix-root-causes (trace to first wrong state; guards are fixes only for legitimate states) | no | - | "First wrong place" is a causal judgment about system semantics, not a syntactic property. A gate could require a linked cause field, but presence of the field proves nothing about correctness of the diagnosis. Enforced by review. | n/a (prompt-only) |
| explain-the-number (name the limiter; rule out measuring the wrong thing) | no | - | Requires judging whether a benchmark methodology is sound - same class as peer review of an experiment. A gate could require a "limiter" string next to each number, but string presence ≠ valid analysis. Candidate for a PR-template prompt, not a gate. | n/a (prompt-only) |
| encode-lessons-in-structure (second occurrence → lint/check/script, not more text) | no | - | Meta-rule about the *author's* repeated behavior across sessions; not observable in a single diff. The output of following it (this gates wave itself) is structure, but compliance is only visible in hindsight. Enforced by planning review (this table is the instance). | n/a (this doc is the instance) |
| subtract-before-you-add (remove dead weight first, then build) | no | - | Order-of-operations judgment: whether deletions "should" precede an addition depends on coupling only the author sees. Knip already flags dead code (`ci.yml:97-98`); sequencing deletions first is reviewer judgment. | Partial machine cover: knip dead-code gate; sequencing stays prompt-only. |

## Locked Wave 2 scope

Only the four `yes` rows above get implemented: (1) ship evidence reference on the
`confirmShip` path, (2) Execute verification-command precondition, (3) Verify test-run
citation, (4) deslop/no-comments CI check. All six `no` rows stay prompts in SKILL.md /
`worker.md` / review - Wave 2 must not gate them.

Wave 2/3 must also satisfy the plan's anti-drift rule: single source for gate↔rule
mapping - generated docs table from the gate registry if feasible, else a CI cross-check
that every gate names its rule AND every checkable row names its gate - plus the demo
(one non-compliant fixture refused with the correct refusal code, one compliant
Discuss→Ship fixture completing).
