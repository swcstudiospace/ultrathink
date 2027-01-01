# Wave 5 — Milestone seeding (Flow B seed data + driver; live leg pending the workspace slug)

- **Programme:** Ultrathink Plane MCP + deep forensic (Space task 87) · **Wave:** W5 of 7 (tracked `goal_2aa1008f1b32`)
- **Where:** Texas worktree `~/src/wave3-plane/claude-ultrathink`, branch `w3/plane-mcp`. Nothing pushed; no PR (W6 owns the train).
- **Live leg:** NOT RUN. The Plane workspace slug has been asked of the owner and not supplied; no slug was invented and no live Plane call was attempted. The live runbook is filed at `~/workspace/programmes/ultrathink-plane-mcp-forensic/wave5-live-seed-runbook.md`, ready to fire the moment the slug lands.
- **Commit status:** COMMITTED on `w3/plane-mcp` (see git log; this record rides that commit). The build was executed before the 2026-12-23 Texas outage; the commit and the full-suite numbers were the two remainders the outage blocked, discharged after the host returned (it had rebooted; the detached `/tmp/w5-full-suite.log` from the first attempt did not survive, so the suite was re-run in full — numbers below).

## What was built

| Artefact | What it is |
|---|---|
| `src/track/plane-seeds/v1.15.json` | Seed for UL115 — phases 68–76 (human-verification), phase 67 in `excluded` |
| `src/track/plane-seeds/v1.30.json` | Seed for UL130 — phase 168 (partial-applied) |
| `src/track/plane-seeds/v1.42.json` | Seed for UL142 — phases 188–200 by forensic class, phase 187 in `excluded` |
| `src/track/plane-seed.ts` | Loader/validator (closed forensic-class set, unique ids, every status mappable through §3.4 — never defaulted; a landed-baseline phase in the seeded set is refused), `seedToMilestonePlan`, `countSeed`, `expectedRecordsForSeed`, `runSeed` over Flow B |
| `src/track/plane-seed-dry-run.ts` | The seeding driver: default = dry run over the in-memory fake with the full proof printed; `--live` resolves a real client and refuses with the resolver's named reason when slug/key are absent (verified: `plane: workspace slug not configured`, exit 2) |
| `src/track/plane-seed.test.ts` | 17 tests: loader refusals, exact counts/class tallies, the dry-run proof, deferral, idempotency, Held+hitl shapes, reconciler-zero-drift |

Programme-folder copies of the three seeds: `~/workspace/programmes/ultrathink-plane-mcp-forensic/wave5-seeds/`.

## Seed counts (per milestone, by forensic class)

**UL115 — v1.15 Enterprise hardening** (project `ut:ms:claude-ultrathink:v1.15`): 9 phases, 39 tasks, 1 excluded.
- Phases: human-verification 9 (68–76, all Held + `hitl` — code merged in PR #46/#50; remainder is external/human evidence only, milestone held open by owner decision 2026-11-03).
- Tasks: human-verification 36 · owner-decision 3 (ZT-03 documented gap; the two phase-71 owner rulings).
- Excluded: phase 67 (landed-baseline — P67-1..5 all Complete; no human-verification remainder in the record).
- Source detail: per-phase BLOCKED items are the seeded tasks, taken from v1.15-ROADMAP status lines and the named runbook sections (14–20). One source inconsistency recorded in the seed itself: phase 73's status line says 5 BLOCKED while runbook section 18 names four items — the four named items are seeded; no fifth was invented.

**UL130 — v1.30 Session-model review and uplift**: 1 phase, 3 tasks, 0 excluded.
- Phase 168 partial-applied (In Progress): applied on host 2026-12-10 (3 applied, 1 already done, 0 failed; harness 19/19). Tasks = the recorded remainder: bun suite/CI, PR/merge, tracker sync.

**UL142 — v1.42 KB incremental upgrade and Greptile-parity review**: 13 phases, 21 tasks, 1 excluded.
- evidence-write-back 3 (188, 189, 190 — code merged 2026-12-20 per gh; the stale "stopped at the review gate" record is the remainder) · partial-code-present 4 (191–194) · no-decision-record 1 (195 — Held + `hitl`; the kickoff record's round-2 "GO" claim is noted in the seed, but no phase decision record exists, so it is seeded as undecided, never as planned work) · planned-not-programmed 5 (196–200, Backlog).
- Excluded: phase 187 (landed-baseline — PR #511 merged at driver 5/5, close recorded by PR #514).

**Totals: 23 phases + 63 tasks seeded; 2 phases excluded as landed baseline.**

## Dry-run proof (in-memory fake, executed this wave)

`bun run src/track/plane-seed-dry-run.ts` → exit 0:

- `v1.15 (UL115): status=complete phases=9/9 tasks=39/39 excluded=1 pendingLinks=8 errors=0`
- `v1.30 (UL130): status=complete phases=1/1 tasks=3/3 excluded=0 pendingLinks=0 errors=0`
- `v1.42 (UL142): status=complete phases=13/13 tasks=21/21 excluded=1 pendingLinks=0 errors=0`
- Re-run over the same fake: projects 3 → 3, items 86 → 86 (idempotent; no duplicates). Call log: 429 calls (204 POST / 225 GET+other) across both passes.
- **pendingLinks deferral exercised genuinely:** the 8 deferred links are v1.15 phases 68–75 → phase 67, which is excluded as landed baseline, so no verified ref exists and the adapter defers with zero dependency POSTs for them (§3.5). The one seedable v1.15 link (76 → 75) posted exactly once; UL142's three landing-order links (189→188, 190→189, 191→190) posted per pair.
- Every ref in the outcomes is read-back-verified by the adapter's own rule (§3.6); after each run the reconciler reports **zero drift** against the seed's expected records (asserted in tests).

## Tests / gates (baseline-first, W4 numbers)

- New: `bun test src/track/plane-seed.test.ts` → **17 pass / 0 fail**.
- Targeted sets: `bun test src/track src/mcp` → **624 pass / 0 fail**.
- Typecheck: **117 errors — identical to the W4 baseline, zero new** (set unchanged; none in touched files).
- Biome: clean on all created/touched files (formatter applied once, re-checked clean).
- Full suite (`sh scripts/run-tests.sh`, re-run in full after the Texas reboot destroyed the first run's detached log): **14,481 pass / 162 fail / 7 skip / 2 errors — 14,650 tests across 639 files, 572.73s, exit 1** (baseline W4-after: 14,463 pass / 163 fail / 7 skip / 2 errors — 14,633 tests, 638 files, exit 1). Delta accounted: **+17 tests = exactly this wave's new seed tests** (+1 file = `plane-seed.test.ts`); **+18 pass** (the 17 new tests all pass — verified 17/0 inside the full run — plus one fewer baseline failure); **−1 fail**. The −1 cannot be diffed name-by-name against W4: the W4 record preserved counts, not its baseline name list (its own record states this). What is verified from this run's log: all 162 failing names sit in the same pre-existing baseline cluster files W4 named — `src/ship/trex/*` (sandbox/runner-host/loop), `src/ship/muse-ci.test.ts`, `src/ship/cli.test.ts`, `src/ship/muse-fix-loop.test.ts`, `src/kb/generations.test.ts`, `src/kb/drift.test.ts`, `src/kb/harness.test.ts`, `src/host/view.test.ts`, `src/think/graph.test.ts`, `src/swarm/classify.test.ts`, `src/router/accounting.test.ts` — **none in any file this programme touched** (`src/track/*`, `src/mcp/*`, `services/*` all fully green). W4 itself recorded the pristine baseline at 162 fails vs its own 163, i.e. this same ±1 movement inside the load-sensitive clusters occurred between W3 and W4 with no code cause; the −1 is recorded as that cluster noise, not as a fix this wave claims.
- The services suite was not re-run separately: this wave touches nothing under `services/` (the full-suite run above covers it).

## State of the live leg

Pending exactly one input: the **workspace slug**. On its arrival the runbook fires in order: U1 settling probes from this VM via the `custom.plane` connector (workspace readout incl. plan/trial state, project list, webhook list; any 402 = stop-and-report) → Texas pre-flight → owner config acts (slug env, key placement on Texas via the secure flow) → seed smallest-first (v1.30, v1.42, v1.15) → independent read-back verification (item counts 4 / 34 / 48; state-group and label spot checks; excluded phases absent; link counts 3 and 1+8-deferred). The states/labels upsert-path assumption (W3's named risk) is settled by that run and is a named stop point in the runbook.

## Notes for W6

- The seed JSONs and `plane-seed.ts` ride the same `w3/plane-mcp` branch; the `feat/plane-tracking` collision recorded in W3 is unchanged by this wave (no new overlap: this wave adds new files only, touches no W3/W4 file).
- The repo's own `.planning/STATE.md` GSD position (v1.42 / Phase 188) was not rewritten — it is the stale record the W1 forensic flagged; STATE.md carries only a dated separate-workstream note for this branch, per the file's own convention. The programme's state lives in the programme state file, updated with this wave.

---

## Re-fire addendum — 2027-01-01 (client fixes landed in this lane; seed COMPLETE)

Full record: programme folder wave5-seeding.md, "Re-fire addendum — 2027-01-01". Summary:

- Fix 1 (4fcdeae7): PlaneClient.list() accepts the v2 data envelope alongside v1 results — the defect that stopped the first live seed. Four new discriminating tests (v2 tests fail pre-fix, pass after; v1 unchanged; UL130 adoption by externalId).
- Fix 2 (8a018290): found during the re-fire — addDependency posted {blocked_by_id}, rejected by Plane v2 with HTTP 400; now posts the documented {relation_type: "blocked_by", work_item_ids: [...]} (client, FakePlane, wire assertions, new pinning test).
- Evidence: bun test src/track src/mcp = 628 pass / 1 fail (the failure is the host-store-sensitive resolvePlaneClient test, failing identically on pristine code on this host); tsc 117 errors = W5 baseline, none in touched files; biome clean.
- Live re-fire: v1.30 complete (UL130 adopted by external pair, id bdb9b241-a6e5-4a84-aa4b-13a262907a24), v1.42 complete pendingLinks=0 after Fix 2, v1.15 complete pendingLinks=8 (by-design phase-67 deferrals); errors=0 throughout.
- Independent read-back (Muse VM, raw v2 API): counts 4 / 34 / 48 = 86 items, all external_source=ultrathink; excluded phases 67/187 absent; links exact (UL142 3 blocked_by; UL115 1 + 8 deferred); state/label spot checks all as specified; states/labels upsert risk settled live.
- PR #577 stays HELD (release wait + billing lock), head 8a018290; no checks/review on the new head yet (billing lock); mergeable CONFLICTING vs advanced main — W6 train work when the lane unholds.
