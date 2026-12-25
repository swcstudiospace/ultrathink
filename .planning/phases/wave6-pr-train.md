# Wave 6 — PR train + collision reconciliation

- **Programme:** Ultrathink Plane MCP + deep forensic (Space task 87) · **Wave:** W6 of 7
- **Where:** Texas worktree `~/src/wave3-plane/claude-ultrathink`, branch `w3/plane-mcp`.
- **Standing holds (unchanged, honoured):** the Ultrathink-release WAIT holds merges; the GitHub billing lock zero-starts CI. This wave **prepared** the train; nothing merged, no 5/5 exists or is claimed.

## Task 1 — Push + draft PR

- `git push -u origin w3/plane-mcp` — first push, branch created at head `0ff87d7e`.
- **PR #577 (DRAFT, OPEN)** — https://github.com/swcstudiospace/ultrathink/pull/577 — base `main`, head `w3/plane-mcp`, `mergeable: MERGEABLE` against current main (the collision is branch-vs-branch, see below). `gh pr checks` reports **no checks on the head** — consistent with the billing lock; no CI result is claimed anywhere.
- PR body carries the full honest evidence chain: per-wave build summary (W3 `9378dc93`, W4 `11d04392`, W5 `0ff87d7e`); full suite **14,481 pass / 162 fail / 7 skip / 2 errors (14,650 tests)** vs W4 baseline **14,463/163/7/2 (14,633)** — delta **+17 = the seed tests, zero new failures**; typecheck **117 pre-existing errors before and after, zero new**; and the four named remainders: (a) live legs await the workspace slug, (b) nginx `/plane/webhooks` location not added (deployment remainder), (c) no writer populates `plane_outbound_writes`, (d) states/labels upsert paths are a named risk the live smoke settles. The PR is titled and labelled as HELD (release WAIT + billing lock).

## Task 2 — Collision reconciliation

Full plan: `wave6-collision-reconciliation.md` (programme folder + copy beside this record in `.planning/phases/`). Headlines:

- Both branches fork the **same base** `81afbfd7`. 11 files changed by both; a real `git merge-tree` shows **7 conflicts** (`src/track/plane.ts` + `plane.test.ts` add/add; content conflicts in `src/config.ts`, `src/config/tracking.ts`, `src/mcp/cli.ts`, `src/track/gateway.ts`, `src/track/types.ts`); 4 overlap files auto-merge — including `src/mcp/providers.ts`, where both lanes independently added the **identical** `plane` key-provider registration.
- **Verdict: `w3/plane-mcp` is canonical for the Plane tracking system** (API v2, server-side upsert, read-back-verified refs, milestone projects + register card, dependencies, labels, webhooks, reconciler — the commissioned surfaces). `feat/plane-tracking` answers a different framing (v1, per-repository projects, no dependencies/webhooks/labels) and carries 127 files of mixed lane work — never merge it wholesale.
- **Salvage from the feat lane** (each a port, none a merge): the machine-wide shared rate limiter (canonical for pacing — strictly stronger than this branch's per-process bucket), the `ULTRATHINK_PLANE=0` kill switch + limiter config fields, the description revision mark (preserves human edits in Plane), the `gsd.ts` `.planning` parser as a Flow B seed source, the provider-seam + StepMover live-movement architecture (as a post-landing follow-up PR), the printed-name lookup + `plane_board` read, and its operator docs.
- **Merge order** (on WAIT lift + billing clear): refresh/merge-tree → land PR #577 → salvage branch (one commit per port) → provider-seam follow-up PR → feat lane retires its Plane commits → live legs per the W5 runbook.
- **One WZ question (Q-WZ-1):** confirm the project model — per-milestone + register (this programme; the uplift's Q2 *default*, never an explicit ruling) vs per-repository (the feat lane's shape). It blocks only the live seed and the retirement of feat's `plane.projects` config, not PR #577. Recommendation recorded: the milestone shape.

## Records

- This record + `wave6-collision-reconciliation.md` committed on `w3/plane-mcp` as a docs commit (`.planning/phases` is gitignored in this repo; force-added, per the W5 precedent) and pushed, so PR #577 carries its own W6 record.
- Programme state file updated (W6 entry). No tracked items ticked by this wave.
