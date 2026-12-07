# RUNLOG — Muse Code Review gate program

Branch: `feat/muse-code-review-gate` · Checkout: `~/src/repos/claude-ultrathink` (VPS)
Coder: Omega Prime (Muse session) — single writer since 2026-12-07 ~22:18 AEDT.

## Provenance of the inherited tree

- Base: `6ba360d4` (fix(ci): restore full setup-bun SHA in secret-scan job), up to date with origin.
- Prior writers: (1) an Omp session on the Muse subscription — built the bulk of
  the muse-review module (src/ship/muse-review.ts, muse-fix-loop.ts, muse-check.ts,
  src/github-app/, workflows, ADR-0020/0021, requirements docs) then stopped when
  the subscription 5-hour window was exhausted; (2) Omp session `01a24ebc`
  (GLM-4.7-Flash) — final edits minutes before being stopped on Ove's order
  included `.github/workflows/muse-review-caller.example.yml` and
  `.github/workflows/muse-review-reusable.yml`. Its work is assessed on its
  merits like everything else in the tree.
- Inherited state at takeover: 87 `git status` entries — 46 tracked files
  modified (2029 insertions, 901 deletions), 1 staged change
  (`.planning/STATE.md`), 4 files with unmerged index entries, and a large
  untracked set (workflows, ADRs, requirements docs, `src/github-app/`,
  `src/ship/muse-*.ts` + tests, adapter dirs for 14 hosts, `contracts/`,
  `design/`, `kb/`, `.zcode-plugin/`, `commands/realm.md`).

## Wave 0 — Stabilise + tracking recovery

### W0.1 Conflict resolution (2026-12-07)

- The 4 UU files (`docs/acceptance.md`, `docs/requirements/nfr.md`,
  `docs/requirements/stories.md`, `docs/requirements/traceability.md`) are a
  **stash-pop conflict** (markers read `Updated upstream` vs `Stashed changes`;
  no MERGE_HEAD/CHERRY_PICK_HEAD/REBASE_HEAD exists).
- Both sides are append-only requirements ledgers. Ours (stage 2, the branch's
  own line) carries task blocks T3b18/Tdde6/Tdfe6; theirs (stage 3) carries the
  T836d block ("Uplift Density and Omp UI") from branch `swarm/T836d-be`. The
  two sides reuse the same AC/NFR/US numbers for different tasks, so a textual
  union would interleave colliding identifiers mid-ledger.
- **Resolution: ours (stage 2) for all 4 files.** Nothing is lost: `stash@{0}`
  ("On swarm/T836d-be: fe-prep-stash") still holds exactly these 4 files and
  its `nfr.md` blob is byte-identical (md5 d09061b5…) to stage 3; branch
  `swarm/T836d-be` also still exists. The T836d content belongs to that task's
  own branch, not to this one. Recorded here so the decision is auditable.

### Design tension noted (for Wave 3)

- ADR-0021 (proposed, 2026-12-07) chose rollout = per-repo caller workflow +
  reviewer imported from a second checkout of `swcstudiospace/ultrathink` at a
  pinned `REVIEWER_REF`, and explicitly rejected a reusable workflow (a caller
  with 0 steps fails the rollout spec's AC-1/AC-2; a second reviewer
  implementation risks REQ-MR-01 parity drift).
- The GLM session's `muse-review-reusable.yml` + `muse-review-caller.example.yml`
  implement the rejected option: an org reusable workflow in
  `swcstudiospace/.github` whose review logic is an inline Python
  reimplementation, pinned to a placeholder SHA that does not exist yet.
- Wave 3 will follow ADR-0021's mechanism (one reviewer implementation) while
  keeping the caller-workflow shape; the reusable pair will be reconciled then
  and the outcome recorded here.

### Existing implementation inventory (read before building)

- `src/ship/muse-review.ts` — `reviewWithMuse`: fail-closed OAuth, diff via
  gh/git, `muse exec` review child, REQ-MR-01 score/comment invariants enforced.
- `src/ship/muse-fix-loop.ts` — `runMuseFixLoop` + `fixMuseFindings`:
  cap 10 (`MUSE_FIX_LOOP_MAX_ROUNDS`), blocked state, bot authorship.
- `src/ship/muse-check.ts` — `postMuseCheck`: check-run verdict posting (REQ-MR-05).
- `src/ship/merge.ts` — `mergeGate` (minScore, requireNoComments, CI state).
- `src/ship/cli.ts` — wires reviewer "muse" (line ~456) and the fix loop
  (line ~561) into the ship review step; local-CLI reviewers keep the
  operator `--approve` merge rule (line ~1070).
- `src/github-app/` — manifest (least-privilege permissions) + webhook
  (HMAC verify fail-closed, routes pull_request/check_suite to a
  workflow_dispatch of muse-review.yml). No HTTP server host yet; no
  check_run.requested_action routing yet (Wave 1).
- `.github/workflows/muse-review.yml` — reference workflow: token gate,
  pinned+sha256-verified Muse binary install, single review, check-run post.
  Does not yet run the fix loop or merge (Wave 1).
- `src/muse/complete.ts` — `museComplete` completer over `muse exec`;
  `MUSE_OAUTH_TOKEN` env passthrough (child env only, redacted from errors).
- `src/route-defaults.ts` — `ROUTE_DEFAULT_MODELS.muse` =
  `muse-spark-1.3-contributor` (Wave 2 builds the tier router on this layer).

## Wave boundaries

(Entries appended as each wave completes: what shipped, PRs, CI state,
tracking links, and what was NOT done.)
