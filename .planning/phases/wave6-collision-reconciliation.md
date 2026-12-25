# Wave 6 — Collision reconciliation: `w3/plane-mcp` vs `feat/plane-tracking`

- **Programme:** Ultrathink Plane MCP + deep forensic (Space task 87) · **Wave:** W6
- **Question:** two Plane implementations exist for claude-ultrathink, built in parallel lanes from the **same base** (`81afbfd7`, main at both forks). They collide in `src/track/plane.ts` and ten other files. Which is canonical for each concern, what is salvaged from the loser, and in what order do the pieces land when the standing holds lift?
- **Method:** both trees read file-by-file on Texas (this programme's worktree `~/src/wave3-plane/claude-ultrathink` @ `0ff87d7e`; the parallel lane's `/data/administrator/src/repos/claude-ultrathink/.wt/plane` @ `8a1de9ec`), plus a real three-way merge test (`git merge-tree`) — results in §2. Nothing was merged; this document is the plan.
- **PR train:** this programme's branch is pushed; **PR #577** (draft, held) — https://github.com/swcstudiospace/ultrathink/pull/577

---

## 1. The two implementations at a glance

| | **`w3/plane-mcp`** (this programme) | **`feat/plane-tracking`** (parallel lane) |
|---|---|---|
| Commits | 4 on top of base | 31 on top of base, of which ~14 are Plane; the rest are that lane's ship/think review-fix rounds (127 files, +19,830/−5,093 total — **not** a Plane-only branch) |
| Design of record | `wave2-design.md` (this programme, from the owner's commission) | Its own commit series + `docs/tracking.md` / `docs/how-to/set-up-plane.md` (tracker provider seam framing) |
| REST surface | **API v2** (+ one documented v1 fallback: single-project create) | **API v1** only |
| Client | `src/mcp/plane/client.ts` (629 lines): token bucket 50/min, single serial write queue, 429 honours `Retry-After`, 402 throws immediately, errors scrubbed of the key | `src/plane/client.ts` (426 lines): find-or-create + PATCH (no server upsert), response-size cap, UUID-only path segments, printed-name lookup (`CORE-12`) |
| Rate limiting | Per-process token bucket | **Machine-wide sliding-window limiter in a shared file** (`src/plane/limiter.ts`), 55/min, cross-process, shared 429 block — strictly stronger for a key shared by CLI + hooks + MCP server processes |
| Idempotency | Server-side upsert on `(external_source, external_id)`; content-addressed ids (`ut:graph:…`, `ut:ms:…`); **a ref is recorded only after read-back verification (id + parent + state group)** | Find-by-external-pair (or initial paged list) → create under a per-key file lock → 409 adopts the holder; refs are write-response-derived; **description revision mark** (digest in the stored HTML) makes re-runs skip unchanged rows and preserves human edits made in Plane |
| Project model | **One project per milestone set** (UL115/UL130/UL142) + one register project; a graph's TaskRow becomes a register card | **One project per repository** (config map `plane.projects`), plus an inbox project |
| TrackPlan → Plane | Register card + node issues + step sub-issues + **`blocked_by` dependencies** with `pendingLinks` deferral; reconciler with proposed-only repairs | Node issues + step sub-issues only — **no TaskRow analogue, no dependencies at all** |
| Live board movement | None (materialise at track time only) | **StepMover**: TodoWrite hook moves rows (start/complete, forward-only), completing the last step completes the issue; Plane refs shown in prompt/status/PR body/TUI; closeout mover in `src/track/host-closeout.ts` |
| Milestone ingestion | Hand-built seed JSONs from the W1 forensic (encode forensic status classes: Held+`hitl`, evidence-write-back, no-decision-record…) + Flow B materialiser | **Live `.planning` parser** (`src/plane/gsd.ts`): ROADMAP/STATE → phases as issues, plans/requirements as sub-issues, checkbox state → column. Cannot express the forensic classes |
| States / labels | Ensures both (upsert by external pair, read-back verified); Held = `started` group + `held` label | Neither created nor ensured; maps groups onto the project's existing states only |
| Webhooks | Receiver core (W3) + hosted route `POST /plane/webhooks`, HMAC-before-parse, `event_id` dedupe, mirror → reconciler drift (W4) | **None anywhere on the branch** |
| MCP server | `src/mcp/plane/` — `ultrathink-mcp serve plane`, hand-rolled stdio, **15 tools** (incl. dependencies ×3, reconcile, track_materialise, ensure_webhook) | `services/ultrathink/plane/` — separate binary `bin/ultrathink-plane` on the hosted service's MCP machinery, **9 tools** (incl. a `plane_board` grouped read ours lacks) |
| Credential wiring | `plane` added as key-holding provider (`auth set-key plane`), `PLANE_*` env registry rows | **Identical** key-provider addition (same shape, same env var) — the two branches converge here; `src/mcp/providers.ts` auto-merges |
| Config | `plane: { workspace, baseUrl? }`, user layer only | Full `PlaneConfig` (workspace, baseUrl, appUrl, projects map, inboxProject, requestsPerMinute, timeoutMs) + **kill switch `ULTRATHINK_PLANE=0`** |
| Tests (Plane files) | 78 programme tests (client 14, tools 10, webhook 6, track 18, seed 17, receiver route 13) + full-suite deltas accounted per wave | ~75 in Plane files (client 14, service 27, gsd 4, settings 5, track 14, MCP 11) |
| Live runs | None — the workspace slug never landed; dry-run/fake only | None recorded on the branch (setup docs only) |

**Shared ground worth naming:** same base, same credential store and key-provider registration, same `external_source = "ultrathink"`, same store-first/env-fallback key resolution, same "project layer cannot choose the workspace" config rule. The collision is in the model and the API version, not in the plumbing conventions.

**No live data exists in either external-id scheme** (neither side has run against the workspace), so no data migration is owed. The schemes cannot collide textually (`ut:…` vs `<graphId>/<nodeId>`, `gsd/…`).

---

## 2. The mechanical collision (measured, not estimated)

Files changed by **both** branches vs base (11): `.env.example`, `docs/environment.md`, `src/config.ts`, `src/config/tracking.ts`, `src/env-registry.ts`, `src/mcp/cli.ts`, `src/mcp/providers.ts`, `src/track/gateway.ts`, `src/track/plane.test.ts`, `src/track/plane.ts`, `src/track/types.ts`.

`git merge-tree --write-tree w3/plane-mcp feat/plane-tracking` (2026-12-23): **7 conflicted files** —
- `src/track/plane.ts` and `src/track/plane.test.ts` — **add/add** (two different files at the same path; one must win, the other is deleted or moved);
- content conflicts in `src/config.ts`, `src/config/tracking.ts`, `src/mcp/cli.ts`, `src/track/gateway.ts`, `src/track/types.ts`.
- Auto-merged cleanly: `.env.example`, `docs/environment.md`, `src/env-registry.ts`, `src/mcp/providers.ts`.

PR #577 itself is **MERGEABLE against current main** — the collision is branch-vs-branch, and it only materialises if `feat/plane-tracking` lands first or the two are merged together. **Merging `feat/plane-tracking` wholesale is never the route**: 127 files of unrelated ship/think churn ride it.

---

## 3. Per-concern verdicts

**Canonical = `w3/plane-mcp` for the Plane tracking system as commissioned.** The owner's commission (this programme's prompt + the W2 design it produced) specifies the surfaces the feat lane does not have — webhooks, `blocked_by` dependencies, milestone projects, read-back-verified refs — and the W1 forensic's tracking requirements (its §6) name dependency links and reconciler parity as requirements, which the feat adapter silently drops. The feat lane's own records frame its work differently: a provider seam beside Linear and Notion with live row movement. That framing is a contribution to a different concern, and §3.5/§3.6 salvage exactly it.

1. **REST client / API version — w3 canonical.** v2 is the current documented surface; the server-side upserts the idempotency model rests on are v2 routes in this design. The feat v1 client is superseded. *Salvage from feat:* the printed-name lookup (`getWorkItemByName`, `CORE-12`) — the one genuinely human-facing read w3 lacks — and the response-size cap, as small hardening ports.
2. **Rate limiting — feat canonical.** Plane counts per key, and Ultrathink runs as several processes (CLI, hooks, MCP server) against one key; a per-process bucket cannot honour the limit in aggregate. Port `src/plane/limiter.ts` (shared sliding-window file, 55/min default, shared 429 block) in as the w3 client's pacing backend, with its tests. w3's serial write queue stays (per-key write serialisation is a different concern, and the v2 upsert race the design guards against is real).
3. **Idempotency & refs — w3 canonical.** Server-side upsert + content-addressed `ut:` ids + refs only after read-back verification is the design's honesty rule (§3.6 of the design) and the W3–W5 evidence chain is built on it. Feat's find-or-create + lock + 409-adopt is sound but costs more round trips against a 60/min budget and trusts write responses. *Salvage from feat:* the **description revision mark** — digest-stamped descriptions so re-runs skip unchanged rows and human edits in Plane survive re-materialisation. Port it into w3's upsert payload path.
4. **Project model — w3 canonical (commissioned shape), with one WZ question (§5).** One project per milestone set + register project is the owner's Q2 shape for this programme, and W5's seeds already encode it. Feat's per-repository map (`plane.projects`, inbox project) is superseded as the tracking shape. *Salvage:* none of the model; its config fields retire with it (see §3.8).
5. **TrackPlan materialisation — w3 canonical; feat's gateway architecture salvaged as a follow-up.** w3's adapter carries the TaskRow (register card), dependencies with deferral, and the reconciler; feat's drops the TaskRow and all dependencies. But feat's **provider seam** (`src/track/provider.ts`: a tracker runs as its own gateway branch with checkpoints, refs in its own `TrackingRefs` section, `primaryRefs` for display) is a cleaner gateway integration than w3's hand-wired leg. Port it **after** the canonical stack lands, as its own change (see §4, step 3).
6. **Live board movement — feat canonical (it is the only implementation).** The StepMover + TodoWrite-hook integration + prompt/status/PR-body display (`src/track/plane.ts` feat version, `src/claude/hook.ts`, `hooks/pr-sync.ts`, `src/track/host-closeout.ts`, `src/track/render.ts`) has no w3 counterpart. Port onto the canonical stack in the same follow-up as §3.5: the mover drives `plane_set_work_item_state` semantics over w3 refs (`PlaneTrackRefs`), keeping w3's read-back rule for the refs it records.
7. **Milestone ingestion — split verdict.** For claude-ultrathink's own outstanding milestones, **w3's forensic seeds stay the record of truth** (they encode status classes a ROADMAP parse cannot see). Feat's **`gsd.ts` parser is salvaged as a component**: a general seed source that produces a Flow B `MilestonePlan` from any repo's `.planning`, with the forensic-class mapping named as its known gap.
8. **States/labels, webhooks, reconciler — w3 only; canonical by default.** Feat has none of these surfaces.
9. **MCP server — w3 canonical.** One server, on the existing `ultrathink-mcp` entry, with the full 15-tool roster. Feat's `bin/ultrathink-plane` + `services/ultrathink/plane/` server is superseded; its registration hook (`scripts/mcp-register.ts --providers plane`) is repointed at `ultrathink-mcp serve plane` in the salvage pass. *Salvage:* the `plane_board` grouped-board read as an optional 16th tool.
10. **Config & env — union, w3-shaped.** Keep w3's minimal `plane: { workspace, baseUrl? }`; adopt from feat: `requestsPerMinute` + `timeoutMs` fields (the ported limiter needs them) and the **`ULTRATHINK_PLANE=0` kill switch** (a safety surface w3 lacks). Retire `projects` / `inboxProject` / `appUrl` with the per-repo model (appUrl only if the board tool port wants link rendering — decide in that commit).
11. **Docs — feat's operator docs salvaged.** `docs/how-to/set-up-plane.md` and the `docs/tracking.md` Plane sections are the better operator text; port with the canonical model names. `docs/environment.md` regenerates (auto-merge already proven).

**Superseded, feat side:** `src/plane/client.ts`, `src/plane/service.ts`, `src/plane/settings.ts` (except the pieces ported per §3.2/§3.10), `src/plane/content.ts` (except revision-mark + id-escaping discipline), `src/plane/types.ts`, `src/track/plane.ts` (feat version), `services/ultrathink/plane/*`, `bin/ultrathink-plane`.
**Superseded, w3 side:** only the per-process token bucket (replaced by §3.2). Nothing else — the stack stands as built.
**Out of scope for this programme:** feat's ~17 non-Plane commits (ship/trex/think review-fix rounds). They are that lane's own train; this plan neither lands nor retires them.

---

## 4. Merge order (executes when the release WAIT lifts AND the billing lock clears)

0. **Refresh.** Rebase both branches onto then-current main; re-run `git merge-tree` and refresh §2's conflict list; run the runbook's U1 live probes (needs the workspace slug) and take a live inventory read of the workspace before any seeding — belt-and-braces against any unrecorded live use of either scheme.
1. **Land the canonical stack: PR #577 (`w3/plane-mcp`) first.** It is self-contained and is the winning side of every add/add conflict. Fresh CI on the head + the standing review path; no merge under the WAIT or the billing lock.
2. **Salvage branch (off landed main), one commit per port, each with its tests:** (a) shared rate limiter (+ its settings tests) wired into `src/mcp/plane/client.ts`; (b) kill switch + `requestsPerMinute`/`timeoutMs` config fields; (c) description revision mark in the materialiser; (d) `gsd.ts` parser adapted to emit Flow B `MilestonePlan`; (e) printed-name lookup + `plane_board` read tool (optional, droppable without unblocking anything); (f) operator docs port; (g) `mcp-register` repoint.
3. **Provider-seam follow-up PR (separate review):** gateway refactored onto feat's `TrackProvider` seam with w3's adapter behind it; StepMover + hook/display integration ported onto `PlaneTrackRefs`. This touches live hook surfaces (`src/claude/hook.ts`, `hooks/pr-sync.ts`) and earns its own gate.
4. **Retire the feat lane's Plane commits** once steps 2–3 are in: the lane closes or rebases its branch without the Plane files; the non-Plane commits proceed on that lane's own train.
5. **Live legs** (slug-dependent, per `wave5-live-seed-runbook.md`): U1 probes → webhook registration → live seed → independent read-back. Independent of steps 1–4 except that seeding should use the landed stack.

**Conflict-resolution cheat sheet for step 1–2 executors:** `src/track/plane.ts` / `plane.test.ts` → take w3 wholesale. `src/track/types.ts` → w3's `PlaneTrackRefs` now; feat's `ProviderRefs` arrives with step 3. `src/track/gateway.ts` → w3 leg now, seam in step 3. `src/config.ts` / `src/config/tracking.ts` → union per §3.10. `src/mcp/cli.ts` → w3's `serve plane` branch; check feat's cli diff for its register/test adjustments before discarding. `.env.example`, `docs/environment.md`, `src/env-registry.ts`, `src/mcp/providers.ts` → auto-merge (verified).

---

## 5. The one WZ question

**Q-WZ-1 — Confirm the Plane project model before anything runs live.** This programme's shape (one project per milestone set + a register project) is the uplift's **Q2 default** — a default that rides unless the owner opposes, never an explicit owner ruling. The parallel lane built the opposite shape (one project per repository) a day earlier under the same Plane-migration direction, and its docs present that shape as the design. The code records cannot settle which shape the owner wants as *the* estate shape, because both were built under defaults, not rulings. **Recommendation on the record: the milestone shape** — it is the one the commission's own words describe ("Issues + Sub-Issues into intelligently created Plane projects" for the milestone workload, boards per project), and the W5 seeds + runbook already encode it. The question blocks only the live seed (step 5) and the retirement of feat's `plane.projects` config; it does **not** block landing PR #577, whose materialiser can express the milestone shape the seeds need either way the question is answered for the graph register. If the owner instead rules per-repository, Flow B's target-project derivation changes (a config map, feat-style) and the W5 seeds re-derive their targets — a contained change, named here so it is not discovered later.

No other design-level choice is left open: every other divergence is settled above from the commission, the design, or the code.

---

## 6. Named remainders carried forward

- Live legs await the **workspace slug** (owner-supplied); runbook ready (`wave5-live-seed-runbook.md`).
- The **nginx `/plane/webhooks` location** is a deployment remainder — not added, by design (no new public exposure inside a build wave).
- **`plane_outbound_writes` has no writer yet**; unmatched inbound events read as drift (safe direction).
- **States/labels upsert paths** are a named risk the live smoke settles.
- The feat lane's **non-Plane commits** and the disposition of its branch after step 4 belong to that lane.
- Q-WZ-1 (§5) is WZ's to put to the owner.
