# Phase 187 Context: GSD drift repair and v1.42 scaffolding (SPE-48512)

Graph `ut-5d94986cd5-9ea86f32`, node n1 (Linear SPE-48512). This is the reconciled context record for the closed phase, committed to origin/main reality after PR #511 landed. The pre-merge discovery ledger lived in the local (untracked) workspace copy at `.planning/phases/187-gsd-drift-repair/CONTEXT.md`; this file carries forward only what stayed true after the merge.

## Goal

Make GSD tooling see the v1.42 milestone again: STATE switched to v1.42 via the SDK, the ROADMAP current-milestone section parseable by `gsd-tools`, and milestone requirements written and mapped to exactly one phase each. Deliverable merged as PR #511, commit `3b74d3b2`, 2026-12-14.

## Owner decisions (HITL answers of 2026-12-15)

- **Q1 (Greptile parity baseline):** build a provisional Greptile parity matrix from vendor docs, labeled unverified, until live measurement exists. The matrix is not a source of truth for scoring or merge decisions while unverified.
- **Q2 (5 Tools scope):** discover-then-confirm. The "5 Tools" set is NOT FOUND as a defined set in-repo (no registry names five tools; candidates from configs: greptile MCP, substrate, Linear, Notion, GitHub/gh - see `../n1-baseline-evidence-matrix.md`). Inventory what exists first, ratify the set via HITL, confirm each tool's real state against code, and only then plan promotion work. No assumed parity. (The five CI suites - panel/TREX/enforcement/calibration/KB feed in `src/ship/ci-suites.ts` - are a distinct, already-wired set, not the Q2 "5 Tools".)
- **Q3 (gap handling):** build-all-missing-pieces after discovery verdicts. Phases 191-195 stay sequenced behind the confirmed verdicts from Q2, not behind the pre-discovery assumptions.
- **Q4 (security):** hybrid, PoC first. The internal security stage (ai-security, adversary/prover, review-redteam fixtures) ships now as a named CI stage; external hosted red-team tooling is research-and-score only and returns to HITL before any integration or data egress.

Earlier kickoff HITL (persisted in the session spec XML, carried forward): land the in-flight PR stack first in dependency order; work on branches off origin/main only, local-main KB commits `477c9f14` and `31bb77af` dispositioned by residual audit in Phase 190; the KB merge trigger is a thin signed ping to the KB host; OpenDeepWiki gains true incremental page regeneration in this milestone; Omp with the `/gsd-poteto` prefix is primary for the fix loop while review keeps the Muse to Qwen to Omp hierarchy; merges only at driver-computed 5/5 with every required check green and no overrides.

## Evidence status against origin/main after `3b74d3b2`

| System | Status | Evidence on merged main |
|---|---|---|
| GSD planning (.planning) | REPAIRED | `roadmap.analyze` lists phases 187-195; `init.milestone-op` reports v1.42, phase_count 9; STATE frontmatter `milestone: v1.42` |
| Tracked .planning surface | 14 files after this PR (11-file pre-PR baseline) | ROADMAP, STATE, PHASES-INVENTORY, milestones/* (incl. v1.42-REQUIREMENTS.md force-added by #511); this PR force-adds three phase files (187-01-SUMMARY.md and CONTEXT.md in this directory, ../n1-baseline-evidence-matrix.md), bringing the post-merge tracked surface from the 11-file pre-PR baseline to 14 files; phase dirs are workspace state unless force-added |
| KB incremental refresh | PARTIAL | #510 (`a87fcee2`) merged syncKb/embedding reuse/daemon presync; merge-trigger ping MISSING (Phase 191); `reconcile-schedule.yml` is a nightly drift report, not a KB merge trigger |
| OpenWiki incremental wiki | MISSING | full generation only; Phase 192 |
| Five CI suites (distinct from Q2 "5 Tools") | EXISTS, all advisory | panel/TREX/enforcement/calibration/KB-feed in `src/ship/ci-suites.ts` wired into `src/ship/muse-ci.ts` (shadow, advisory); Phase 193 promotes behind certificates. Q2 "5 Tools" itself: NOT FOUND as a defined set (see Q2 above and the baseline matrix) |
| TREX loop | PARTIAL | `src/ship/trex/` at HEAD without `loop.ts`; the loop lives on open PR #507 |
| Confidence score merge gate | CONFIRMED | `src/review/confidence-score.ts`; PR #511 itself merged at driver 5/5, 0 findings, all green |
| Omp fix-loop primacy | PARTIAL | three-bot hierarchy merged (#499); Omp currently the OpenRouter fallback leg (`src/review/omp-openrouter.ts`); `/gsd-poteto` prefix emitted by `src/ship/ci-uplift.ts` |
| Security stage | PARTIAL | `src/ship/ai-security.ts`, `src/review/adversary.ts` + `prover.ts`, `fixtures/review-redteam` exist; no named CI stage yet (Phase 194) |
| Trackers | CONFIRMED | Linear team Spectrum Web Co (SPE-48512 to SPE-48568); Notion mirror; graph tracking complete |

## Carry-forward

- Open stack PRs #503, #505, #506, #507, #508, #509 remain the Phase 188-190 landing queue.
- `.muse-review-artifacts/shadow-1.json` add/add conflicts recur on stack PRs until Phase 193 driver-level artifact naming.
- The stock new-milestone `phases.clear` step was deliberately not run by #511 (untracked local phase dirs span many closed milestones); archive hygiene stays a dedicated housekeeping decision.

Baseline evidence matrix: ../n1-baseline-evidence-matrix.md
