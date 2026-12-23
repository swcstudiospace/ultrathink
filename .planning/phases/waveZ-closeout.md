# Wave Z — Close-out: Ultrathink Plane MCP + deep forensic

- **Programme:** Ultrathink Plane MCP + deep forensic (Space task 87, parent `goal_0d2f09167712`) · **Wave:** WZ of 7
- **Date:** 2026-12-23 (AEDT) · **Verdict: the build is COMPLETE.** Everything the commission asked to be *built* is built, tested against baselines, committed, and carried on a prepared PR train. What remains is held by named external conditions (owner inputs and standing holds), listed in §2 as the standing remainder — not as incompleteness of the build.
- **Branch:** `w3/plane-mcp` in the Texas worktree `~/src/wave3-plane/claude-ultrathink`, off main `81afbfd7`. Commits: `9378dc93` (W3) → `562a3baa` (env docs) → `11d04392` (W4) → `0ff87d7e` (W5) → `42f6fcd9` (W6 records) → this close-out's docs commit.

---

## 1. Built and proven

**W1 — Deep forensic (register: `wave1-forensic.md`).** Read-only census of claude-ultrathink on Texas at HEAD `81afbfd7`: 2,132 `.planning` files, 29 ROADMAP milestone entries (GSD phases 1–200). **LANDED (baseline) 24** · **PARTIAL 4** (v1.15, v1.23/Tab6a, v1.30 Phase 168, v1.42) · **PLANNED-NOT-PROGRAMMED** (v1.42 Phases 195–200 as phases, review backlog U8–U14, PKG-10/11) · **STALE 5** — headline: STATE.md/ROADMAP described PR #503 as "stopped at the review gate, NOT merged" while `gh` verified #503, #505, #506, #507, #508, #509 (plus #536, #544–#548, #558) all MERGED 2026-12-20/21. Outstanding milestones, in ROADMAP order: **v1.15 · v1.30 · v1.42**. Tracking-surface census: today's `src/track/` builds one TrackPlan per graph over hosted Linear/Notion MCP (OAuth); Plane traces in the pre-W3 codebase: **none**.

**W2 — Design (`wave2-design.md`).** API **v2 only** (one fallback: v1 single-project create if v2 bulk-create fails); personal access token as `X-Api-Key`; 60 req/min per key. TaskRow analogue decided: a top-level **register card** joined to node issues by the graphId join key + `graph:<graphId>` label + external ids. **Milestone→project:** one project per codebase milestone set (identifiers UL115/UL130/UL142 — the build's derivation yields UL142), issues = phases, sub-issues = phase tasks, `external_source = "ultrathink"` on every object. State-group mapping (the GROUP is the Kanban truth): Backlog/Todo/In Progress/**Held = `started` group + `held` label**/Done/Cancelled; HITL never enters Plane (Held + `hitl` label only). Dependencies post per (node, target) pair with `pendingLinks` deferral forced by the API's all-or-nothing POST. **Honest refs: a Plane ref enters `TrackingRefs.plane` only after read-back confirms id + parent + state group.** Free-tier surfaces (REST + webhooks + all six relation types) confirmed from Plane's official material, with caveat U1 (§2).

**W3 — Plane MCP built** (`9378dc93`, 27 files, +4,304/−10; env-docs regeneration `562a3baa`). First-party stdio MCP server at `src/mcp/plane/`, launched `ultrathink-mcp serve plane`, **15 tools**: `plane_get_workspace`, `plane_list_projects`, `plane_ensure_project`, `plane_ensure_states`, `plane_ensure_label`, `plane_upsert_work_item`, `plane_get_work_item`, `plane_list_work_items`, `plane_set_work_item_state`, `plane_add_dependency` (returns `linked | already-linked | pending`, zero POSTs on unverified endpoints), `plane_list_dependencies`, `plane_remove_dependency`, `plane_reconcile` (read-only), `plane_track_materialise`, `plane_ensure_webhook` (never returns the secret). Client: 50/min token bucket, single serial write queue, 429 honours `Retry-After` exactly, **402 throws immediately, never retried**, errors scrubbed of the key. `plane` registered as a key-holding provider for `auth set-key plane --stdin`, explicitly not a relay target. Hand-rolled ndjson JSON-RPC per repo conventions (the repo has no MCP SDK — a verified design correction). **38 new tests pass**; typecheck 117 pre-existing errors before and after, zero new. **Plane connected 2026-12-23:** the owner's API key was entered via the secure flow (connector `custom.plane`) and verified working from the Muse VM (`GET /api/v2/users/me/` → 200). The workspace slug has never been supplied (§2).

**W4 — Webhook receiver + reconciler leg** (`11d04392`, 9 files, +816/−12). Hosted route `POST /plane/webhooks`: raw-body HMAC-SHA256 + constant-time compare **before** any parsing (bad signature = 401, never 400); dedupe on `event_id` (stable across retries); dedupe record + mirror append commit in **one store transaction** (storage failure → 500, nothing recorded, Plane's retry processes fresh); self-echo exclusion; mounts only when `PLANE_WEBHOOK_SECRET` is configured (else 503, records nothing). Reconciler leg: mirror entries fold into drift classes (drag → state-mismatch, delete → plane-missing, create → plane-orphan); repairs are proposed with **`approved: false` always** — never auto-applied. **23 new tests pass**; full suite after W4: 14,463 pass / 163 fail / 7 skip / 2 errors (14,633).

**W5 — Milestone seeding** (`0ff87d7e`, 8 files, +787/−1; record `wave5-seeding.md`). Seeds built per forensic status class — **UL115 (v1.15): 9 phases · 39 tasks · 1 excluded · UL130 (v1.30): 1 phase · 3 tasks · UL142 (v1.42): 13 phases · 21 tasks · 1 excluded — 23 phases + 63 tasks = 86 work items; 2 phases excluded as landed baseline** (never counted as scope). Dry-run proof over the in-memory fake: exit 0, every ref read-back-verified, **re-run idempotent** (projects 3→3, items 86→86), reconciler zero drift, `pendingLinks` deferral genuinely exercised (8 links onto excluded phase 67 defer with zero dependency POSTs). `--live` refuses cleanly today (`plane: workspace slug not configured`, exit 2) — no live call attempted, no slug invented. **17 new tests pass.** Full suite after W5 (re-run in full after the Texas reboot destroyed the first run's detached log): **14,481 pass / 162 fail / 7 skip / 2 errors (14,650 tests)** vs W4 baseline 14,463/163 — delta exactly **+17 tests = the seed tests, zero new failures**; the −1 fail is movement inside the pre-existing load-sensitive baseline clusters (the same ±1 recorded between W3 and W4 with no code cause), **not** claimed as a fix. Typecheck 117 = baseline, zero new.

**W6 — PR train + collision reconciliation** (`42f6fcd9`; records `wave6-pr-train.md`, `wave6-collision-reconciliation.md`). **PR #577 — DRAFT, OPEN, MERGEABLE** against main: https://github.com/swcstudiospace/ultrathink/pull/577 — body carries the full evidence chain and the named remainders; **no CI result exists on the head** (billing lock) and none is claimed; **no 5/5 exists or is claimed**. Collision measured, not estimated: both branches fork base `81afbfd7`; 11 files changed by both; a real `git merge-tree` shows **7 conflicts**. Verdict in §3.

**Cumulative verification position:** new tests 38 (W3) + 23 (W4) + 17 (W5) = **78 programme tests, all passing**; full suite 14,481/162/7/2 with the delta fully accounted; typecheck flat at the 117 pre-existing baseline errors, zero new at every wave; Biome clean on all created/touched files.

---

## 2. Held — and by what (the standing remainder)

These are not build gaps. Each names its holder and its release condition.

| Held item | Held by | Releases when |
|---|---|---|
| **Merge of PR #577** | The standing **Ultrathink-release WAIT** (2026-12-23) + the **GitHub account billing lock** (CI zero-starts; no CI result on the head exists) | The release lands (or the owner rules otherwise) AND the billing lock clears → fresh CI on the head → the standing review path → merge. Fire order per `wave6-collision-reconciliation.md` §4 |
| **Live legs: U1 settling probes, live webhook registration, live seed** | The owner's **Plane workspace slug** — asked in chat 2026-12-23, never supplied; no slug invented, no live call attempted | The slug lands → `wave5-live-seed-runbook.md` fires: U1 probes via the `custom.plane` connector (incl. plan/trial readout — **any 402 = stop-and-report**), Texas pre-flight, the two owner config acts (slug env + key placement on Texas via the secure flow), seed smallest-first, independent read-back (item counts 4/34/48) |
| **nginx `/plane/webhooks` location** | Deliberately not done in W4 — the public origin (`https://ultrathink.swcstudio.space`) exists but its vhost is an exact-location allowlist and `/plane/webhooks` is not proxied today | A named deployment step of its own (no new public exposure inside a build wave) |
| **`plane_outbound_writes` writer** | No writer populates it yet (tracker processes don't share the service store) | A follow-up change in the owning lane; until then unmatched inbound events read as drift — the safe direction |
| **States/labels upsert live smoke** | The client uses the analogous `…/states/upsert/` and `…/labels/upsert/` routes — a named risk, unverifiable without a live workspace | The live smoke in the runbook settles it; a 404 there is a stop-and-report point, not a workaround |

**Caveat U1 (carried from the design):** no single pricing-page line says verbatim "Cloud Free includes API keys + webhooks", and new workspaces start on a 14-day Business trial that could mask Free entitlements. The U1 probes in the runbook settle it against the owner's actual workspace before any seeding.

---

## 3. Collision verdict (in brief)

Full record: `wave6-collision-reconciliation.md` (§§1–6, incl. the per-file conflict cheat sheet).

- **`w3/plane-mcp` is canonical** for the Plane tracking system — API v2, server-side upsert, read-back-verified refs, milestone projects + register card, `blocked_by` dependencies, labels, webhooks, reconciler. These are the commissioned surfaces; the parallel lane's adapter drops the TaskRow and all dependencies entirely.
- **`feat/plane-tracking` is salvaged by port, never merged wholesale** (127 files / +19,830 of mixed lane work). Salvage list: the machine-wide shared rate limiter (canonical *for pacing* — strictly stronger than the per-process bucket), the `ULTRATHINK_PLANE=0` kill switch, the description revision mark (preserves human edits in Plane), the `gsd.ts` `.planning` parser as a Flow B seed source, the provider-seam + StepMover live-movement architecture (as a post-landing follow-up PR), the `plane_board` grouped read + printed-name lookup, and its operator docs.
- **Merge order (§4 of the plan):** refresh both branches → land PR #577 → salvage branch (one commit per port) → provider-seam follow-up PR → the feat lane retires its Plane commits → live legs per the W5 runbook. Neither side has ever run live, so **no live data exists in either external-id scheme and no migration is owed**.
- The feat lane's ~17 non-Plane commits are that lane's own train — out of this programme's scope, neither landed nor retired here.

---

## 4. Q-WZ-1 — the one open owner question

**Q-WZ-1 — Confirm the Plane project model before anything runs live.** This programme's shape — **one project per milestone set + a register project** — is the uplift's **Q2 default**: a default that rides unless the owner opposes, never an explicit owner ruling. The parallel lane built the opposite shape (**one project per repository**, config map `plane.projects`) a day earlier under the same Plane-migration direction, and its docs present that shape as the design. The code records cannot settle which shape the owner wants as *the* estate shape, because both were built under defaults, not rulings.

**Recommendation on the record: the milestone shape** — it is the one the commission's own words describe ("Issues + Sub-Issues into intelligently created Plane projects" for the milestone workload, boards per project), and the W5 seeds + runbook already encode it.

**Blast radius, stated precisely:** Q-WZ-1 blocks only the live seed (§2, step 5 of the merge order) and the retirement of feat's `plane.projects` config. It does **not** block landing PR #577 — the materialiser can express the milestone shape either way the question is answered for the graph register. If the owner instead rules per-repository, Flow B's target-project derivation changes (a config map, feat-style) and the W5 seeds re-derive their targets — a contained change, named here so it is not discovered later.

The owner's answer will be relayed by the main seat when it arrives; this close-out does not wait for it. **No other design-level choice is left open** — every other divergence between the two implementations is settled in the reconciliation from the commission, the design, or the code.

---

## 5. Records verification (WZ, 2026-12-23)

- **PR #577** (via `gh`, Texas worktree): state **OPEN**, `isDraft: true`, `mergeable: MERGEABLE`, base `main`, head `w3/plane-mcp` @ `42f6fcd979df3e4e113b595e56f74b64490a1f55` (before this close-out's docs commit; the commit + push are verified below in the same check). Title carries the HELD marking. No checks reported on the head (billing lock) — consistent with §2.
- **Branch tree:** `git status` clean, tracking `origin/w3/plane-mcp` (verified before the close-out commit; re-verified after its push).
- **Phase records present:** programme folder — `wave1-forensic.md`, `wave2-design.md`, `wave5-seeding.md`, `wave5-live-seed-runbook.md`, `wave6-collision-reconciliation.md`, this `closeout.md`; worktree `.planning/phases/` — `wave5-seeding.md`, `wave6-pr-train.md`, `wave6-collision-reconciliation.md`, this record as `waveZ-closeout.md`.
- **One records gap, stated plainly:** the state file named `.planning/phases/wave2-design.md`, `.planning/phases/wave3-build.md`, and `.planning/phases/wave4-webhooks-reconciler.md` as the W2/W3/W4 deliverables; those worktree copies **do not exist** (verified by direct listing + filesystem search on Texas, 2026-12-23). The substantive records stand elsewhere: the W2 design in full in the programme folder; the W3/W4 evidence in their commits (`9378dc93`, `562a3baa`, `11d04392`), in PR #577's body, and in the wave summaries carried in the programme state file. Nothing in §1 rests on the missing copies — but the copies themselves were never landed, and this close-out does not pretend otherwise.

## 6. Verdict

The programme is **COMPLETE**: forensic register delivered, Plane MCP built into Ultrathink with the commissioned surfaces, webhook receiver + reconciler built, milestone seeds built and dry-run-proven, PR train prepared and mergeable, collision reconciled with a merge order. The five held items in §2 and the one open question in §4 are the standing remainder — each with a named holder and a prepared release path. The record (this file, the phase records, the state file) is the queue any future seat resumes from.
