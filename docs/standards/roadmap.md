# Standards Rollout Roadmap

Graph `ut-26dda18058` · Wave 5 (final, n7). Docs only, no code.
Sources: `docs/standards/workflows.md`, `architecture-patterns.md`,
`test-quality-metrics.md`, `compliance-mapping.md`; n1 inventory comment on
SPE-40532; n2 shrinkage causes + gaps G1–G4 on SPE-40561;
`.planning/ROADMAP.md`, `.planning/MILESTONES.md`, `.planning/STATE.md`
(read-only — GSD owns `.planning/`, never edited here).

## A. Outstanding milestone status

| Milestone | Status | Evidence | What remains |
|---|---|---|---|
| v1.15 Enterprise hardening | **Open — external-evidence blocked** | Owner decision 2026-11-03 keeps open (supersedes 2026-10-22 close record); 55 criteria, 18 checked, 37 need external prerequisites (SIEM/pager endpoints, immutability store, live telemetry, failover/restore drills, key custody, Rego/OPA runs); ZT-03 has no criterion text; flow 5 (fair-share refusals not audited) left as built by owner decision | Owner supplies external evidence or records accepted tech debt per criterion; no code work in this roadmap |
| v1.25 P0 drift repair + plan-density recovery | **Closed 2026-11-28** | STATE.md manual closeout (owner-approved): audit `tech_debt` at `milestones/v1.25-MILESTONE-AUDIT.md`; phases 115 (ADR-0006 dense defaults `MIN_NODES=6`) + 116 (plan-check bloat non-blank 480→520) passed; 117–118 honest-deferral (contract + ledger, no live writes); queue `queue/ut-48903afc72-program-queue.json` PQ01–PQ20 preserved `queued` | None — v1.15 stays open is the only carry-forward |
| SPE-40315 [n7] wave execution plan (Emerald stream) | **Done in Linear 2026-11-28** (observed; assignment brief listed it active) | Linear state `Done` since 2026-11-28T21:03:16Z; attachments PR #275 (schema v2 migration + versioned plan repair), PR #274 (merged `424bc2a`) | No roadmap action; if Emerald reopens, file a new phase rather than reopening this row |

## B. Gap-closure phases (n2 G1–G4)

Each gap gets exactly one phase with a measurable outcome. G1–G3 were
deliberate excision (`d641226 refactor(thinking)!: remove Tree-of-Thought and
Codeblocked PRD stage`, +272/−7104, deleted `src/think/tot/`,
`src/track/prd-sync.ts` 1251 lines + test 631 lines,
`src/claude/hook-tot.ts` 252 lines + test 426 lines; ADR-0003 keeps
CompletionGate without PRD verdicts; `docs/how-to/code-blocked-prds.md`
108 lines deleted). G4 is orthogonal (GSD PLAN.md variance 97–614 lines,
n=7 sampled) and belongs to standards, not the engine.

Sequencing: P1 → P2 → P3 → P4 (each restores one excised section; P4 is
independent of P1–P3 and may run in parallel once R0 lands).

| Phase | Gap | Change | Owner | Acceptance metric (measurable) | Done-state |
|---|---|---|---|---|---|
| P1 Alternative-branch section | G1: ToT node fills with rival hypotheses + selection rationale, no substitute exists | Restore an explicit alternative-branch section in the plan template, or record an accepted-loss decision with rationale in the milestone audit | Plan-template owner (think lane) | Generated plans on the fixture set contain the section (or the audit holds a dated accepted-loss entry citing ADR-0003): 5/5 fixture plans conform | Fixture diff + audit entry merged; n2 recommendation closed for G1 |
| P2 PRD-verdict evidence | G2: per-row PRD verdict block missing from CompletionGate output | Re-attach per-row PRD verdict evidence to gate output, or extend ADR-0003 with the detachment rationale | Gate owner (track lane) | Gate output on the fixture set carries a verdict per row (or ADR-0003 amendment merged): verdicts present on 100% of fixture rows | Gate fixture green; ADR updated or verdicts restored |
| P3 Code-blocked remediation | G3: no replacement for deleted 108-line code-blocked-PRD guidance | Restore code-blocked remediation guidance as a plan section or a referenced runbook path | Docs/plan owner (think lane) | Generated code-blocked plans contain actionable remediation steps (or a stable runbook link): 3/3 code-blocked fixtures conform | Fixture plans cite the guidance; n2 recommendation closed for G3 |
| P4 PLAN-length discipline | G4: `.planning` PLAN variance 97–614 lines, no discipline | Enforce via `bun scripts/check-standards.ts` (control `STD-WORKFLOWS` → `workflows.md` §§1–7; `STD-TEST` tier floors) + reviewer duty per `compliance-mapping.md` §2; record overrides in `.planning/records/standards-checks.md` before merge | Standards owner (enforce lane) | `check-standards.ts` passes on the tree; every PLAN outside the agreed band carries a pre-merge override entry: 0 unrecorded deviations per audit-trail review | Check green in CI; audit-trail review (phase R2) confirms 0 silent deviations |

Dependencies: P1–P3 depend on R0 (standards adopted, §C) so restored
sections follow `workflows.md` §§4–5 (new-module checklist,
domain-test mapping). P4 depends on R1 (check-standards gating releases).

## C. Standards rollout phases

| Phase | Change | Owner | Acceptance metric | Done-state | Depends on |
|---|---|---|---|---|---|
| R0 Adopt workflows | Adopt `docs/standards/workflows.md` §§1–7 as the merge bar: one-concern PRs, green CI before merge (`bun test`, `tsc --noEmit`, Biome, CodeQL), Greptile 5/5 on exact head with written skip justification, cheapest check after last edit, squash-merge with recorded artifact (SHA, Greptile round, CI result) | All lanes; standards owner confirms | Next 5 merged PRs each cite covering test files, Greptile 5/5 on head, green CI: 5/5 conform | 5-PR conformance sample logged in the milestone audit | — (first) |
| R1 Enforce via check-standards in CI | Gate releases on `bun scripts/check-standards.ts` presence/shape check (file exists, every required `## N.` section with keyword; content quality stays reviewer duty) wired after the policy pass per `compliance-mapping.md` §4 (`bun "$REPO_DIR/scripts/check-standards.ts" || die ...`); `policy/check.sh` untouched (pinned by `policy/check.test.ts`) | Release/CI owner | Standards failure blocks the release path on a fixture branch: 1/1 negative test + `check-standards.test.ts` green | Negative-test evidence + passing predicate tests recorded | R0 |
| R2 Audit-trail review cadence | Append-only records under `.planning/records/` (`standards-checks.md`: one entry per failed run/override, passing runs one line/day/lane; `test-incidents.md`, `flake-tracker.md`, `coverage-floor.json` machine-owned per `test-quality-metrics.md` §2.2); weekly review confirms no silent bypasses (branch protection never bypassed, `workflows.md` §2) | Standards owner + owning lane per entry | Weekly review finds 0 unrecorded overrides and 0 rewritten history entries: `git log` of records matches append-only rule for 4 consecutive weeks | 4 weekly review notes in `standards-checks.md` | R1 |

## D. Execution order (concrete)

1. R0 (adopt) → 2. P1, P2, P3 (restore-or-accepted-loss; P4 may parallelize
   once R0 lands) → 3. R1 (gate releases; P4 depends on it) → 4. R2 (4-week
   cadence proves the trail). v1.15 external evidence stays owner-side and
   parallel to all of the above; v1.25 is closed and out of scope.
