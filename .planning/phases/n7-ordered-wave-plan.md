# n7 — Ordered wave plan for v1.42 (Phases 187–195)

**Purpose:** the single execution schedule for milestone v1.42: which phases land in which wave, what
unblocks each wave (entry), what proves it done (exit), and the merge-order dependencies that make
the lanes safe. Contracts referenced here are owned by `n6-unified-contracts.md` (ids, interfaces,
conflict register, fixture matrix, HITL list); baseline evidence by `n1-baseline-evidence-matrix.md`.
This file adds no behavior and changes no contract — it orders them.

**Sources (read 2026-12-15):** `.planning/ROADMAP.md` current-milestone section (phases 187–195 goals +
success criteria) · `.planning/milestones/v1.42-REQUIREMENTS.md` (13 requirements, one phase each) ·
`n6-unified-contracts.md` §2 (cross-phase interfaces), §3 (conflict register + aggregate merge order),
§4 (fixture matrix), §5 (HITL H1–H6) · `n1-baseline-evidence-matrix.md` (PR gate states) · live `gh`
check 2026-12-15: **#503, #505, #506, #507, #508, #509 OPEN; #498 CLOSED (superseded); #510 merged
a87fcee2; #511 merged 3b74d3b2; #514 merged a9018f87**.

**Baseline for all claims:** origin/main `a9018f87` (Phase 187 closed; eight phases remain `- [ ]`).

---

## 0. Invariants (every wave)

- **Merge gate:** manual merges only, at driver-computed 5/5 with every required check green on the
  exact merged head; no score claimed from an earlier head; no auto-merge is added (owner kickoff
  decision; n6 §3 aggregate note).
- **Branch hygiene:** all work branches off current origin/main at wave entry; rebase, never merge
  main into a lane branch, except where §3 of n6 names a rebase target (194 over 193 WP-A; #509
  onto post-#508 main).
- **Docs bookkeeping:** each merged wave ticks its ROADMAP checkbox and its `v1.42-REQUIREMENTS.md`
  entries in the closing PR; `.planning/` moves in `add -f` commits only.
- **Branch protection caveat (H4):** protection on main is ABSENT (n1: 404 — gate is convention
  only). Until the owner enables it, "5/5 merges" is self-enforced by the driver; H4 is a wave-6
  entry item for the 194 red-team gate to have teeth (see §3).
- **Pre-flight (not a phase):** Dependabot Muse-Review red (`QWEN_AUTH_JSON`, `muse-ci.ts:950`,
  no legs credentialed for dependabot origin; fix in flight on `ut-cifx`) must land so waves 1–3
  check-green statements are meaningful on every PR. Tracked here, not a ROADMAP phase.

## 1. Wave summary

| Wave | Phase(s) | Merge content | Requirements | Blocked by |
|---|---|---|---|---|
| W0 | 187 (done) | — closed via #511 + #514 | GSD-42-01 | — |
| W1 | 188 | PR #503, PR #505 (wave2 uplift) | LAND-42-01 | pre-flight |
| W2 | 189 | PR #506, PR #507 (wave3 boot + TREX) | LAND-42-02 | W1 merged |
| W3 | 190 | PR #508 → PR #509 (KB generations stack) + dispositions | LAND-42-03 | W2 merged |
| W4 | 191 (+ build: 192, 193 WP-A/C1, 194 T1–T3) | ping sender/receiver + daemon drain | KB-42-01, KB-42-02 | W3 (#508) merged |
| W5 | 193 | KB-pack default review path, boot manifest, cert-only promotion, fix-prompt contract | REV-42-01..03 | W2 + W4 merged |
| W6 | 194 | named security stage + external shortlist (research) | SEC-42-01, SEC-42-02 | W5 WP-A merged |
| W7 | 192 | incremental wiki regen (server side) + T6 merge-ping forwarding | KB-42-03 | #510 (met) + W4 merged |
| W8 | 195 | decision record only — no product code | SPK-42-01 | W5–W7 merged (reads their state) |

W4 and W7 build in parallel with W5/W6 (n6 §3 allows it); only their **merges** are ordered as above.
The aggregate merge sequence is exactly n6 §3: **188 → 189 → 190 → 191 → 193 → 194 → 192 → 195.**

## 2. Waves in detail

### W0 — Phase 187: GSD drift repair (COMPLETE)

- **Exit (met):** `roadmap.analyze` lists 187–195; STATE at v1.42; every requirement maps to exactly
  one phase; no phase dirs moved. Merged as #511 (`3b74d3b2`, 5/5, 0 findings); closed by #514
  (`a9018f87`). ROADMAP checkbox `[x]`; GSD-42-01 ticked.

### W1 — Phase 188: Stack landing A (uplift PRs)

- **Entry:** main = `a9018f87`; pre-flight cifx fix merged.
- **Fix work before merge (from n1, 2026-12-15 gates):** #503 — biome useConst/format already fixed
  (`3ee31ad5`, `21fc027d`), 8 uplift test failures, driver 3/5, 3 open review threads. #505 — deslop
  red (`grokbot.ts:598`), 151 test fails traced to `19ad6baa`, stale Muse verdict (driver 0/5),
  12 open threads. Both: rerun full gate set, resolve threads, new verdict on the final head.
- **Merge order:** #503 and #505 are siblings (wave2/*); either order, but the second rebases onto
  the first's merge.
- **Exit (LAND-42-01):** both merged with every required check green on the merged head and driver
  5/5 recorded **for the exact merged head**.

### W2 — Phase 189: Stack landing B (boot pipeline + TREX loop)

- **Entry:** W1 merged — #506/#507 are wave3 branches stacked on wave2; rebase onto post-188 main
  first, then re-run gates.
- **Fix work:** priced CI reds at root cause (knip deadcode, O-R1 policy, biome useConst, deslop
  long dashes — ROADMAP goal line); n1: #506 already CI green, only Muse Review red (stale verdict
  driver 0/5, 20 open threads); #507 same shape.
- **Merge order:** #506 then #507 if #507 touches boot seams; otherwise sibling order. #506 is the
  hard input to W5 (BootManifest), so it never lands after W4.
- **Exit (LAND-42-02):** both merged at 5/5, all-green CI on merged heads; boot pipeline tests,
  TREX loop tests, tsc, biome, knip, deslop and policy checks pass on the merged tree.

### W3 — Phase 190: Stack landing C (KB generations stack + dispositions)

- **Entry:** W2 merged.
- **Fix work:** #508 newly red tests/lint (n1) — fix at root cause, then retarget #509 onto
  post-#508 main (it conflicts today; blocker-level findings + 43 open threads — close them).
- **Merge order (strict):** **#508 first, then #509** — #509's harness drifts against #508's
  `generations.ts` API; the pair freezes the contract n6 §1.1/§2 marks **frozen** for W4.
- **Dispositions (evidence-backed, on-tracker):** PR #498 — CLOSED as superseded (record the reason
  on the PR if not already posted). Local KB commits `477c9f14` + `31bb77af` — SUPERSEDED by #510;
  patch-level residual audit recorded per Phase 190 CONTEXT; only proven residual value is PR'd.
- **Exit (LAND-42-03):** #508 → #509 merged in that order at 5/5 all-green; main-head CI green after
  the last merge; dispositions on tracker.

### W4 — Phase 191: KB merge trigger (sender + receiver + daemon drain)

- **Entry (hard):** **#508 merged** — 191 consumes only frozen #508 exports (`applyGeneration`,
  `readGenerationPointer`, `ChangedFile`, `GenerationPointer`, `notifyDaemon`; n6 §2) and branches
  off main immediately post-#508. Pre-merge tests use the faithful `GenerationDeps`-shaped stub,
  **deleted at integration**.
- **File discipline (n6 §3):** one call site in `src/kb/daemon.ts` (drain `.kb-pings` after
  kick-poll; log events `ping-reject`/`ping-apply-fail`/`ping-incident`); `src/kb/cli.ts`,
  `generations.ts`, `code-index.ts`, `lifecycle.ts`, `local-knowledge.ts` untouched.
- **Parallel builds this wave (no merge yet):** Phase 192 (any time after #510 — met), Phase 193
  WP-A/WP-C1 (main from W2), Phase 194 T1–T3 (fixtures F3/F4 per n6 §4).
- **Exit (KB-42-01/02):** offline evidence — probe squash-merge publishes a new generation whose
  provenance names the merge SHA (live index + generation pointer read); replay of the same ping is
  a verifiable no-op; unchanged files keep embeddings measurably; no routine merge triggers full
  repo/org ingestion in daemon logs. **Enablement caveat:** H3 (KB-host receiver unit, ingress,
  `KB_PING_SECRET` custody) is blocking for production enablement only — build and merge proceed.

### W5 — Phase 193: Review parity hardening

- **Entry (hard):** W2 merged (WP-B extends merged #506 BootManifest — **halt WP-B if #506
  unmerged**, n6 §1.2) **and** W4 merged (D193-02/03 read 191/#508 pack state: `builtAt`,
  generation `head_sha`, `checkpointCommit`). WP-A/WP-C1 may build during W4 but merge only now.
- **Scope (ROADMAP + n6 §1.2–1.9):** KB pack default-on through the `kb-context` seam with honest
  degraded record; five suites (panel, TREX, enforcement, calibration, KB feed) through one boot
  manifest; advisory→gating only behind certificate + ledger + ≤30d pilot (n6 §1.4 — no pilot
  exists, so honest manifest = all advisory); `COVERAGE_CAP` in `src/ship/findings.ts` (coverage-
  driven only, one cap for two causes); every fix prompt starts with `/gsd-poteto` exactly,
  contract-guarded on `FIXER_SESSION` (#507 seam); Omp primary fix-loop agent, Muse→Qwen→Omp
  fallback with attributed legs; register `MUSE_KB_MAX_AGE_H` + `MUSE_KB_FEED` semantics in
  `src/env-registry.ts`.
- **Exit (REV-42-01..03):** probe PR cites KB pack sources + checkpoint and records kb-unavailable
  honestly; probe boot manifest shows all five suites with modes, no suite gates without an eligible
  certificate; seeded runtime failure yields a TREX evidence comment whose fix codeblock prompt
  starts `/gsd-poteto`; a sub-5/5 PR is refused merge by the driver gate.

### W6 — Phase 194: Security stage and red-team spike (external = research only)

- **Entry (hard):** W5 **WP-A merged** — 194 branches after 193 WP-A and rebases over it (shared
  `src/ship/findings.ts` block ownership: 193 owns cap arithmetic, 194 owns the optional `redteam`
  block; `src/ship/stage-toggles.ts` extension adds `redteam` to `SHIP_STAGE_KEYS`, advisory-neutral
  test lands in the same PR; n6 §3).
- **Additional entry item (H4):** before the gate "has teeth", owner marks
  `AI review red-team / AI Review Red-team Stage` required on main (exact name) — forks bypass the
  stage until protection exists. Recorded as HITL, does not block the merge itself.
- **Scope:** one named CI security stage = internal ai-security + adversary/prover gauntlet +
  review-redteam fixtures; fail-closed critical set C1–C4 in order (n6 §1.5); per-finding evidence
  + score ceilings (n6 §1.6); secret-value redaction everywhere while locations stay actionable
  (n6 §1.7); external red-team Actions scored on licence/provenance/maintenance/permissions/data
  handling/CI fit in a written shortlist — **no code leaves the sandbox; integration waits for
  explicit HITL** (promptfoo PoC = H6, unanswered ⇒ research-only).
- **Exit (SEC-42-01/02):** named stage runs per PR and the seeded injection fixture (F1) cannot
  score 5; canary secret absent byte-for-byte in comments/logs/artefacts; scored shortlist exists
  and records the HITL-wait; no stage flips to enforcing (`enforcement.ts` frozen).

### W7 — Phase 192: OpenDeepWiki incremental wiki regeneration

- **Entry:** #510 merged (met, a87fcee2) + **W4 merged** for T6 only — merge-ping forwarding targets
  the 191 receiver contract (n6 §1.1/§2); the C# service build itself never waited. `greptile.json`
  allow-list additions belong to 192 (T5); daemon.ts untouched.
- **Scope:** regenerate only pages affected by a merge's changed paths; full regen only on recorded
  drift or explicit operator action; behind existing rollout controls; scheduled scan (60 min)
  stays the safety net.
- **Exit (KB-42-03):** probe merge regenerates only affected pages (page-level diff or build log);
  tests cover add/modify/delete/rename page impacts (F6 change-set shape reused, D+A ↔ `Renamed`
  with `OldPath`); full regen reachable as recorded fallback. Host enablement evidence rides H3 like
  W4 — SC1 live proof may remain `hitl-pending` at merge with the runbook landed.

### W8 — Phase 195: Hosted Swarm/Core evaluation spike (decision, not infrastructure)

- **Entry:** W5–W7 merged so the record reads final main state (BootManifest honesty from #506,
  ci-suites posture, 194 C1 fixture reachable through the hosted path).
- **Scope (EVALUATION.md):** soft-steering status quo vs hosted AgentSwarm/GSD-Core on fidelity,
  latency, cost, secrets posture, operability; bounded experiment only if GO (§6: ≤200k tokens,
  ≤45 min, throwaway loopback gsd-server, `ULTRATHINK_HOSTED_SWARM=on`, draft-PR-only workflow job
  that is transient-by-contract). No v1.42 product code unless GO.
- **Exit (SPK-42-01):** written record + HITL go/no-go filled in §5 DECISION (H5); a no-go closes
  the phase as success.

## 3. HITL gates mapped to waves (from n6 §5)

| HITL | Blocks | Not blocking |
|---|---|---|
| H1 5-tools ratification | naming in 193 WP-B manifest docs | W1–W4 merges |
| H2 parity-matrix ratification | any claim the matrix is fact | all merges (n6 marks rows UNVERIFIED) |
| H3 KB-host access / ingress / secret custody | W4+W7 **production enablement + live SC1 evidence** | W4/W7 build, test, merge |
| H4 branch protection on main | 194 gate teeth; true "required checks green" | W1–W5 merges (driver convention until then) |
| H5 hosted-swarm go/no-go | W8 exit | everything before |
| H6 promptfoo PoC | any external integration | W6 research-only shortlist |

## 4. Rebase / conflict quick table (n6 §3 condensed, wave-order view)

| Lane | Branch off | Rebase target before merge | Never edits |
|---|---|---|---|
| 188 | `a9018f87` | onto each other's merge | — |
| 189 | post-W1 main | onto W1 merge (stacked wave2→wave3) | — |
| 190 | post-W2 main | #509 retargets onto post-#508 main | — |
| 191 | post-#508 main | W3 tip | `src/kb/cli.ts`, `generations.ts`, `code-index.ts`, `lifecycle.ts`, `local-knowledge.ts` |
| 193 | post-W2 main (build), merge post-W4 | W4 tip | `stage-toggles.ts` (assert-only), `enforcement.ts` |
| 194 | after 193 WP-A | rebases over 193 WP-A | `ci-suites.ts`, `enforcement.ts` (test-only), `security-scan.yml` |
| 192 | anytime post-#510 | W4 tip (T6) | `daemon.ts` |
| 195 | final main | — | everything (decision record only) |

---

*Produced by n7 (pool ut-n67) 2026-12-15. Ordering layer only — contracts live in
`n6-unified-contracts.md`; no product code, no gates run.*
