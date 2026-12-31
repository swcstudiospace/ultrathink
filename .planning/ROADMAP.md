# Roadmap: Ultrathink

## Milestones

- Completed **v1.0 Ultrathink on Hermes** - Phases 1-3 (2026-09-25) - [archive](milestones/v1.0-ROADMAP.md).
- Completed **v1.1 Ultrathink for everyone** - Phases 4-6 (2026-09-26) - [archive](milestones/v1.1-ROADMAP.md).
- Completed **v1.2 Greptile-aware planning and merging** - Phases 7-8 (2026-09-26) - [archive](milestones/v1.2-ROADMAP.md).
- Completed **v1.3 Teachable Moments** - Phases 9-14 (2026-10-03) - [archive](milestones/v1.3-ROADMAP.md).
- Completed **v1.4 Session-native reasoning and cross-agent discovery** - Phase 15 (2026-10-08) - [archive](milestones/v1.4-ROADMAP.md).
- Completed **v1.5 Hardening and operability** - Phases 16-22 (2026-10-09) - [archive](milestones/v1.5-ROADMAP.md).
- Completed **v1.6 Cursor pstack bridge** - Phases 23-25 (2026-10-10) - [archive](milestones/v1.6-ROADMAP.md).
- Completed **v1.7 Native Omp GenUI** - Phase 26, 4/4 plans, 10/10 requirements (2026-10-10) - [roadmap](milestones/v1.7-ROADMAP.md), [requirements](milestones/v1.7-REQUIREMENTS.md), [audit](milestones/v1.7-MILESTONE-AUDIT.md).
- Completed locally **v1.8 Unbounded Omp Planning** - Phase 27 (2026-10-10) - [roadmap](milestones/v1.8-ROADMAP.md).
- Completed **v1.9 Measured token savings** - Phases 28-34 (2026-10-17) - [roadmap](milestones/v1.9-ROADMAP.md), [requirements](milestones/v1.9-REQUIREMENTS.md), [audit](milestones/v1.9-MILESTONE-AUDIT.md). Audit: tech_debt. Phase artifacts backfilled 2026-10-17.
- Completed **v1.14 Connector commands and Graph x Chain views** - Phases 63-66, 15 requirements - [roadmap](milestones/v1.14-ROADMAP.md), [requirements](milestones/v1.14-REQUIREMENTS.md), [audit](milestones/v1.14-MILESTONE-AUDIT.md). (v1.10-v1.13 shipped as the vendored token-opt plugin and are not GSD phases; see the Next Milestone note below.)
- Open **v1.15 Enterprise hardening and feature enhancements** - Phases 67-76 (open by owner decision on 2026-11-03; kept open on 2026-10-21; human verification pending for phases 68 to 76, see STATE.md Deferred Verification; the 2026-10-22 closed-and-archived record is superseded) - [roadmap](milestones/v1.15-ROADMAP.md), [requirements](milestones/v1.15-REQUIREMENTS.md), [audit](milestones/v1.15-MILESTONE-AUDIT.md).
- Completed **v1.16 Code quality sweep** - Phases 77-81, tech debt accepted, 2026-10-26 - [roadmap](milestones/v1.16-ROADMAP.md), [requirements](milestones/v1.16-REQUIREMENTS.md), [audit](milestones/v1.16-MILESTONE-AUDIT.md).
- Completed **v1.17 Code quality: verified defects and residuals** - Phases 82-84, 10 requirements, 3 milestone gates, tech debt accepted, 2026-10-26 - [roadmap](milestones/v1.17-ROADMAP.md), [requirements](milestones/v1.17-REQUIREMENTS.md), [audit](milestones/v1.17-MILESTONE-AUDIT.md). Gate evidence: audit addendum 2026-10-27.
- Completed **v1.18 Coding-plan inference** - Phases 85-88, 11 requirements, 3 milestone gates, tech debt accepted, 2026-10-28 - [roadmap](milestones/v1.18-ROADMAP.md), [requirements](milestones/v1.18-REQUIREMENTS.md), [audit](milestones/v1.18-MILESTONE-AUDIT.md). Shipped as PR #65 (`d752bc5`, Greptile 5/5 in round 3, main CI 8 of 8).
- Completed **v1.19 Memory lane and Jev-only OpenRouter** - shipped as PR #66 to #68 (2026-10-28), no GSD phases and no archive (out of that plan's scope) - record in [v1.19-findings.md](v1.19-findings.md).
- Completed **v1.20 USSR Stack interconnect and deployable MCP** - Phases 89-95, 33 requirements, 7 phases, 24 plans, tech debt accepted, 2026-10-28 - [roadmap](milestones/v1.20-ROADMAP.md), [requirements](milestones/v1.20-REQUIREMENTS.md), [audit](milestones/v1.20-MILESTONE-AUDIT.md). Shipped as PR #69 (`20dd8a2`, CI 11 of 11 on head `3ecc125`).
- Completed **v1.21 Pipeline resilience under load** - Phases 96-100, 46 requirements, 5 phases, 17 plans, tech debt accepted, 2026-10-29 - [roadmap](milestones/v1.21-ROADMAP.md), [requirements](milestones/v1.21-REQUIREMENTS.md), [audit](milestones/v1.21-MILESTONE-AUDIT.md). Shipped as PR #70 (`29142a1`, Greptile 5/5 in round 7, CI 11 of 11) and the test-only follow-up PR #71 (`d3cc069`, main CI green).
- Completed **v1.22 CIMD and MCP stateless revision** - Phases 101-108, 30 requirements, tech debt accepted, 2026-11-12 - [roadmap](milestones/v1.22-ROADMAP.md), [requirements](milestones/v1.22-REQUIREMENTS.md), [audit](milestones/v1.22-MILESTONE-AUDIT.md). CIMD withdrawn by owner 2026-11-10; phase 107 is locally verified and not deployed; phase 108 and MCP-12/13 closed as accepted tech debt, no hosted evidence.
- **Tab6a complete for v1.23** (graphId association, Omp gate, GSD 18 adapters) - direct GoT execution (n2/n4/n6 waves, gsd-n6-18-plugin-connection example); no GSD phases. Recorded in .planning/milestones/v1.23-plugin-portability.md (updated), STATE.md Graph Association + Tab6a GoT close, docs/gsd-review.md. Plugin portability ACs remain partial (AC3/AC5).
- Completed **v1.24 Phase lifecycle design and remaining-work decomposition** - Phases 109-114 (109-113 passed, 114 withdrawn 2026-11-21), 8 requirements, audit tech_debt, 2026-11-22 - [roadmap](milestones/v1.24-ROADMAP.md), [requirements](milestones/v1.24-REQUIREMENTS.md), [audit](milestones/v1.24-MILESTONE-AUDIT.md).
- Completed **v1.25 P0 drift repair and plan-density recovery** - Phases 115-118 (115 ADR-0006 dense defaults `MIN_NODES=6`; 116 plan-check bloat non-blank 480->limit 520; 117 second-uplift degraded-fallback reliability; 118 depth-based completeness contract) - 5 requirements (DRIFT-01..DRIFT-05) - executed and verified 2026-11-27 - queue `ut-48903afc72-program-queue.json` (PQ01-PQ20, all `queued`; phases 117-118 honest-deferral: contract + ledger, no live writes) - audit tech_debt 2026-11-28 ([audit](milestones/v1.25-MILESTONE-AUDIT.md)); closed 2026-11-28, v1.15 stays open.
- Completed **v1.26 USSR stack orchestration upgrades** - GSD phases 119-127 (program phases 8,1,2,3,4,5,6,7,9, merged PRs #281-289, 2026-11-29/30) - audit tech_debt, no v1.26 blockers ([audit](milestones/v1.26-MILESTONE-AUDIT.md)); closed 2026-11-30, v1.15 stays open - [roadmap](milestones/v1.26-ROADMAP.md), [requirements](milestones/v1.26-REQUIREMENTS.md).
- Completed **v1.27 Close the gaps, ship the console** - Phases 128-130 (POL-01/02 Policy freshness + nightly green; V115-01/02 v1.15 verification prep + rollback drill, handoff at external-evidence gate; CAN-01/02/03 canary console staged verify/promote/rollback, no auto-promote) - PRs #293-295, audit tech_debt (7/7 requirements; v1.15 external evidence remains owner-pending), 2026-12-01 - [audit](milestones/v1.27-MILESTONE-AUDIT.md). Phase numbering continues at 128.
- Completed **v1.28 OpenCode plugin packaging** - Phases 131-133 (PKG-01..08: plugin scaffold with native tools and skill, MCP setup story remote plus local, allowlist zip plus install verification gate) - PRs #296, #297, #301, audit tech_debt (8/8 requirements; stub-based install verification, no live OpenCode session proof), 2026-12-01 - [audit](milestones/v1.28-MILESTONE-AUDIT.md). PKG-09 (npm publish) approved as @swcstudio/ultrathink@1.0.0, in progress; PKG-10/11 deferred to v2.
- Completed **v1.29 FSM graph-engineering hardening** - 8 improvements (budget HTIL enforcement, correlation minting, evidence-presence gates, reconciler live views and filing, worktree heartbeat wiring, stable refusal codes, store validator hardening, mutation survivors and floor ratchet) - PRs #311-316, audit tech_debt (8/8; workflow suite 400/400, coverage floors OK), 2026-12-02 - [audit](milestones/v1.29-MILESTONE-AUDIT.md). PKG-09 npm publish remains blocked on host npm login.
- In progress **v1.30 Session-model review and uplift** - Phase 168 (no default review/uplift model: the session answers; explicit OpenRouter option `meta/muse-ember-1.1:free` via `openrouter:` selection; Muse Spark 1.3 Contributor remains only the legacy inference-route/tier source; Omp native path proven provider-agnostic for the new Qwen provider - live `qwen-subscription/qwen4-max` selected as-is) - implemented and APPLIED on host 2026-12-10 via `node .planning/evidence/phase168-run3-apply.js` (3 applied, 1 already done, 0 failed): live config unpinned (engine auto, muse.model blank; backup config.json.bak-20261210-pre-unpin), config.test/actions-fix/.env.example patches landed and cmp-verified; node real-module harness 19/19 green post-apply; bun suite/CI + PR/merge + Linear/Notion sync pending host tooling; see [v1.30-phase168-summary.md](v1.30-phase168-summary.md), [v1.30-phase168-run3.md](v1.30-phase168-run3.md), [v1.30-phase168-run4.md](v1.30-phase168-run4.md). v1.15 stays open.
- In progress **v1.42 KB incremental upgrade and Greptile-parity review** - Phases 187-195 (land in-flight review/KB stack at strict 5/5, then merge-triggered incremental KB, incremental wiki, review parity hardening, security stage, hosted Swarm/Core spike) - [requirements](milestones/v1.42-REQUIREMENTS.md). Tracking graph `ut-5d94986cd5-9ea86f32` (Linear SPE-48512 to SPE-48568). Phase 187 landed (PR #511, merged at driver 5/5; close recorded by PR #514). Phases 188-190 closed 2026-12-30 by owner decision with the gate shortfall on record; Phase 191 is current (see Phases list below).
# 4 Tab6a todo items (n2 Omp gate, n6 GSD 18 adapters+graph assoc) MARKED DONE 2026-11-17 (verification: targeted phase-loop/inventory/omp green 10/30/9p; GSD18 confirmed 18, graph threaded).
Verification correction (2026-11-17): the "complete" and "MARKED DONE" claims above are superseded. Tab6a is implemented in the working tree, uncommitted and unshipped, with the review findings fixed and the Omp host suites at 235 of 235. See STATE.md (Tab6a close) for the open decisions.
## Current Milestone: v1.42 KB incremental upgrade and Greptile-parity review

**Goal:** Every PR merged to main incrementally upgrades the KB with no routine full re-ingestion, and Muse Code Review reviews against that KB index with the five suites, TREX runtime evidence, and a driver confidence score that gates merge at 5/5 on all-green CI.

**Scope:** `src/kb` (generations, daemon, merge trigger), `kb/` OpenDeepWiki (incremental wiki regeneration), `src/ship` and `src/review` (boot pipeline, KB context, five suites, TREX loop, security stage), `.github/workflows` callers, and this `.planning` repair. Requirements live in [milestones/v1.42-REQUIREMENTS.md](milestones/v1.42-REQUIREMENTS.md). The in-flight stack PRs keep their existing Linear programme issues (SPE-47514, SPE-47652 to SPE-47656, SPE-47756, SPE-48001); this milestone's graph `ut-5d94986cd5-9ea86f32` (SPE-48512 to SPE-48568) tracks the discovery-to-waves plan and the gap phases.

**Owner decisions (HITL at kickoff):** land the in-flight PR stack first in dependency order; work on branches off origin/main only, with local-main KB commits `477c9f14` and `31bb77af` dispositioned by residual audit in Phase 190; the KB merge trigger is a thin signed ping to the KB host and the host daemon publishes changed-only generations; OpenDeepWiki gains true incremental page regeneration in this milestone; Omp with the /gsd-poteto uplift prefix is primary for the fix loop while review keeps the Muse to Qwen to Omp hierarchy; the security stage is internal-first with an external red-team research spike returning to HITL; merges happen only at driver-computed 5/5 with every required check green and no overrides; v1.15 phases 68-76 human verification stays an owner action outside this milestone. Round-2 ratifications recorded 2026-12-15: five integration tools confirmed (Greptile MCP, Agent Substrate, Linear, Notion, GitHub/gh); Greptile parity gaps TREX-42-01, IMPACT-42-01 and LEARN-42-01 added; hosted Swarm/Core GO overruling the proposed no-go; promptfoo PoC approved local-only; branch protection on main to enable after Wave 1 lands; Mac Mini deploy deferred to owner runbook execution. Source of truth: this ROADMAP, execution state in Linear, Notion mirrors Linear.

### Phases

- [x] **Phase 187: GSD drift repair and v1.42 scaffolding** - Parseable current-milestone roadmap, STATE at v1.42, requirements mapped to phases
- [x] **Phase 188: Stack landing A (uplift PRs)** - PR #503 and PR #505 merged at 5/5 with all-green CI. IN PROGRESS, stopped at the review gate (2026-12-17): PR #503 open at head b5b69c5d, MERGEABLE/BLOCKED, 17 checks SUCCESS, only the Muse Review checks FAILURE, driver-computed 0/5 (reviewer 3/5, 30 ledger-open findings). F-13 fixed in 8cd3d137 (multiplicity-bounded dedupe in cappedList; grammar 121/121); F-21/F-22 fixed in 89934359 (suites 275/275, tsc/biome exit 0; reviewer 5/5 on that head and both findings flipped to addressed); b5b69c5d deleted the stale tracked .muse-review-artifacts/shadow-1.json (literal resolution of F-4..F-9). Proven driver pathology: fixes at the exact site in the push under review are credited, but incumbent ledger findings are never re-adjudicated against the current diff and each run raises fresh findings (22 -> 20 -> 30), so the loop is non-convergent by construction; on executable-probe evidence 0 unfixed defects remain from the original 22. PR #503 NOT merged; no owner exception given or used. Adjudication: PR #503 comment 7783964839; stop record: comment 7784408663. Closing the gap needs a driver/ledger re-adjudication fix or an owner ruling. PR #505: conflict analysis done - exactly one conflict (.muse-review-artifacts/shadow-1.json); worktree move deferred (three candidate 505 surfaces carry other sessions' work; canonical surface is the owner's call); merge blocked behind #503 in the landing order. WRITE-BACK 2026-12-28 (SI Waves W4.1 verdict audit): PR #503 and PR #505 both merged 2026-12-20 in the v1.42 landing window - NEITHER at a genuine 5/5 on its merged head with all-green CI (#503: last verdict reviewer 5/5 on scored head fe0cd72d, merged head bb08ab59, CI 16 SUCCESS / 2 FAILURE / 1 NEUTRAL; #505: last verdict 3/5, CI 16/2/1). Phase 188 is landed in substance with the gate deficit on record; the checkbox stays unticked because Success Criterion 1 was not met. Full table: v1.42 landing verdict audit under Phase 191 below. CLOSED 2026-12-30 by owner decision: the recorded gate shortfall is accepted. Criterion 1 was not met and no 5/5 is claimed.
- [x] **Phase 189: Stack landing B (boot pipeline and TREX loop)** - PR #506 and PR #507 merged at 5/5 with all-green CI. WRITE-BACK 2026-12-28 (SI Waves W4.1 verdict audit): both merged 2026-12-20 - NEITHER at a genuine 5/5 on its merged head with all-green CI (#506: reviewer 5/5 on scored head 903a1e5c with 19 findings outstanding, merged head 097fde33, CI 15/3/1; #507: driver 0/5, CI 14/2/1 + 1 CANCELLED). Landed in substance with the gate deficit on record; checkbox stays unticked (Criterion 1 not met). CLOSED 2026-12-30 by owner decision: the recorded gate shortfall is accepted. Criterion 1 was not met and no 5/5 is claimed.
- [x] **Phase 190: Stack landing C (KB generations stack plus dispositions)** - PR #508 then PR #509 merged at 5/5; PR #498 and the two local KB commits dispositioned with evidence. WRITE-BACK 2026-12-28 (SI Waves W4.1 verdict audit): PR #508 and PR #509 both merged 2026-12-20 - NEITHER at a genuine 5/5 on its merged head with all-green CI (#508: reviewer 5/5 on scored head c3cc51cb with 1 finding outstanding, merged head 72c39ded, CI 14/2/1 + 1 CANCELLED; #509: 3/5, CI 14/4/1). PR #498 stands CLOSED as superseded with evidence; local KB commits 477c9f14 + 31bb77af dispositioned SUPERSEDED by #510 (190 CONTEXT audit 2026-12-14), preserved on origin branch archive/orphan-2026-12-27/b85aff66df76. Landed in substance with the gate deficit on record; checkbox stays unticked (Criterion 1 not met). CLOSED 2026-12-30 by owner decision: the recorded gate shortfall is accepted. Criterion 1 was not met and no 5/5 is claimed.
- [ ] **Phase 191: KB merge trigger** - Signed thin ping per adopted repo, host daemon consumer, atomic changed-only generation publish with provenance. STATUS 2026-12-28: T1-T3 landed via PR #519 (merged 2026-12-20, gate deficit - see audit below); T4 (applyGeneration publish wired for real) verified on main and recorded in the Phase 191 detail section. Checkbox stays unticked: Success Criteria 1-3 are host-side probe evidence (H3 deploy + live probe merge), still owner-runbook work.
- [ ] **Phase 192: OpenDeepWiki incremental wiki regeneration** - Only affected wiki pages regenerate on a merge
- [ ] **Phase 193: Review parity hardening** - KB pack default review path, five-suite boot manifest, certificate-only promotion to gating, Omp fix-loop primacy
- [ ] **Phase 194: Security stage and red-team spike** - Internal security stage named in CI; external candidates scored and returned to HITL
- [ ] **Phase 195: Hosted Swarm/Core evaluation spike** - Recorded go/no-go on a hosted service CI can call
- [ ] **Phase 196: Verdict integrity** - Hardening from PR #558 landed as small scoreable PRs; one machine-readable verdict artifact per run; "no verdict" is a first-class outcome
- [ ] **Phase 197: Self-review bootstrap** - Lawful candidate-driver channel so ultrathink's own driver PRs are graded by the driver they carry without satisfying the merge gate early
- [ ] **Phase 198: Fix-loop trust** - Oscillation guard with cycle report; closure re-verification for findings whose cited code changed
- [ ] **Phase 199: Committable suggestions** - Per-finding suggestion blocks on line comments with adoption recorded as ledger evidence
- [ ] **Phase 200: Calibration gate for driver changes** - Golden corpus run on every driver PR; regression beyond tolerance blocks the pin bump

### Phase Details

### Phase 187: GSD drift repair and v1.42 scaffolding

**Goal**: Make GSD tooling see this milestone again: STATE switched to v1.42 via the SDK, this current-milestone section in parseable shape, and requirements written and mapped to exactly one phase each.
**Requirements**: GSD-42-01
**Completed**: 2026-12-14, merged as PR #511 (commit `3b74d3b2`, driver 5/5, 0 findings, all required checks green).
**Success Criteria**:
1. `gsd-tools query roadmap.analyze` lists phases 187-195 for v1.42 and `init.milestone-op` reports v1.42.
2. Every requirement in milestones/v1.42-REQUIREMENTS.md maps to exactly one phase; no phase has zero requirements.
3. No phase directories are moved or archived by this repair (archive hygiene stays out of scope and is recorded as a deliberate deviation from the stock new-milestone cleanup).

### Phase 188: Stack landing A (uplift PRs)

**Closed (2026-12-30)**: owner decision to accept the recorded gate shortfall (see the v1.42 landing verdict audit below). The success criteria are kept as written and were not all met.

**Status (2026-12-17)**: In progress, stopped at the review gate. PR #503 (wave2/u-tag) open at head b5b69c5d: F-13, F-21 and F-22 fixed and probe-verified; driver-computed 0/5 with 30 ledger-open findings because incumbent ledger findings are not re-adjudicated against the current diff (non-convergent loop, evidence on PR #503 comments 7783964839 and 7784408663). Not merged; no owner exception. PR #505 merge blocked behind #503; its only merge conflict is .muse-review-artifacts/shadow-1.json.

**Goal**: Merge PR #503 (wave2/u-tag, SPE-47655/SPE-47656) and PR #505 (wave2/u-shape, SPE-47652/SPE-47653/SPE-47654), whose only red check was the quota-era Muse Review failure.
**Requirements**: LAND-42-01
**Success Criteria**:
1. Both PRs merged to main with every required check green on the merged head.
2. Driver confidence 5/5 recorded on each PR for the exact merged head; no score is claimed from an earlier head.

### Phase 189: Stack landing B (boot pipeline and TREX loop)

**Closed (2026-12-30)**: owner decision to accept the recorded gate shortfall (see the v1.42 landing verdict audit below). The success criteria are kept as written and were not all met.

**Goal**: Merge PR #506 (wave3/boot-pipeline, SPE-47514) and PR #507 (wave3/trex-loop, SPE-47756) after fixing their priced CI reds (knip deadcode, O-R1 policy, biome useConst, deslop long dashes).
**Requirements**: LAND-42-02
**Success Criteria**:
1. Both PRs merged at 5/5 with all-green CI on the merged heads.
2. Boot pipeline tests, TREX loop tests, tsc, biome, knip, deslop and policy checks pass on the merged tree.

### Phase 190: Stack landing C (KB generations stack plus dispositions)

**Closed (2026-12-30)**: owner decision to accept the recorded gate shortfall (see the v1.42 landing verdict audit below). The success criteria are kept as written and were not all met.

**Goal**: Merge PR #508 (kb/incremental-updater, SPE-47514) then retarget and merge PR #509 (kb/harness-drift, SPE-48001), and record evidence-backed dispositions for stale PR #498 and local commits `477c9f14` plus `31bb77af` against merged PR #510.
**Requirements**: LAND-42-03
**Success Criteria**:
1. PR #508 and PR #509 merged in that order at 5/5 with all-green CI; main-head CI green after the last merge.
2. PR #498 closed as superseded or revived with checks, with the reason recorded on the PR.
3. Patch-level residual audit of the two local KB commits recorded; only proven residual value, if any, is PR'd.

### Phase 191: KB merge trigger

**Goal**: A merge to main in an adopted repo sends one thin signed ping (repo, merge SHA, changed paths when available) to the KB host; the host daemon consumes pings idempotently by repo plus SHA and publishes a changed-only generation (add/modify re-index, delete tombstone, rename re-point, unchanged embeddings reused) with provenance. Failure leaves the last-known generation serving. Ultrathink repo first, org template rollout after proof.
**Requirements**: KB-42-01, KB-42-02
**Success Criteria**:
1. A probe squash-merge publishes a new generation whose provenance names the merge SHA, proven by reading the live index and generation pointer.
2. Replay of the same ping is a verifiable no-op; unchanged repos and unchanged files keep their embeddings measurably.
3. No routine merge triggers a full repo or org ingestion in daemon logs or metrics.

**Status (2026-12-28, SI Waves W4.1):**
- T1-T3 (signed envelope, host queue, receiver, consumer, sender workflow, ping-main entry, alert) landed via PR #519, merged 2026-12-20 - with the gate deficit recorded in the verdict audit below (last verdict 2/5 on the merged head).
- T4 (applyGeneration publish): at PR #519's merge the daemon call site was an honest unwired drain (runtime check for `generations.ts`, returning `{status: "unwired"}`). The real binding landed in commit d2cbcf13 (2026-12-24, "fix(kb): apply queued pings, never delete unowned docs, and keep reviewed lessons"), on main via PR #617 (merged 2026-12-27). Verified 2026-12-28: `drainPingsIfWired` binds the real `applyGeneration`/`readGenerationPointer`; the daemon's `runOnce` drains through it inside the single-flight funnel; the real-stack integration test in `src/kb/ping-consumer.test.ts` ("drainPingsIfWired with the real generation stack") publishes the pinged merge SHA and advances the generation pointer; ping suites 64/64 and the full `src/kb/` suite 414/414 green. The T4 PR also corrects that test file's stale "T4 GATE FLAG" header, which still described PR #508 as unmerged.
- Remaining before this phase can close: H3 host enablement (Mac Mini deploy + `KB_PING_SECRET` custody, owner runbook) and the SC1-SC3 live probe evidence on the host. Record gap: the Phase 191 DESIGN.md was authored in a worktree that no longer exists and is not in repo history; the surviving design contracts are `.planning/phases/n6-unified-contracts.md` (sections 1.1 and 2) and `.planning/phases/n7-ordered-wave-plan.md`.

### v1.42 landing verdict audit (2026-12-28, SI Waves W4.1)

Last muse-code-review verdict on record vs merged head; CI rollup at merged head (via gh API):

| PR | Phase | Last verdict on record | Scored head vs merged head | CI at merged head |
|---|---|---|---|---|
| #503 | 188 | reviewer 5/5, 2026-12-17T20:04Z | fe0cd72d != bb08ab59 | 16 SUCCESS / 2 FAILURE / 1 NEUTRAL |
| #505 | 188 | 3/5, 2026-12-17T22:30Z (29 addressed / 8 outstanding) | not recorded | 16 SUCCESS / 2 FAILURE / 1 NEUTRAL |
| #506 | 189 | reviewer 5/5, 2026-12-16T16:32Z (8 addressed / 19 outstanding) | 903a1e5c != 097fde33 | 15 SUCCESS / 3 FAILURE / 1 NEUTRAL |
| #507 | 189 | driver 0/5, 2026-12-16T17:29Z (23 major + 12 minor open) | not recorded | 14 SUCCESS / 2 FAILURE / 1 NEUTRAL + 1 CANCELLED |
| #508 | 190 | reviewer 5/5, 2026-12-16T10:18Z (5 rounds; 26 addressed / 1 outstanding) | c3cc51cb != 72c39ded | 14 SUCCESS / 2 FAILURE / 1 NEUTRAL + 1 CANCELLED |
| #509 | 190 | 3/5, 2026-12-15T01:22Z (75 addressed / 49 outstanding) | not recorded | 14 SUCCESS / 4 FAILURE / 1 NEUTRAL |
| #519 | 191 T1-T3 | 2/5, 2026-12-16T16:04Z (18 addressed / 83 outstanding) | 55265f87 = merged head | 17 SUCCESS / 2 FAILURE |

**Conclusion:** all seven PRs merged 2026-12-20 in the v1.42 landing window; **none** merged with a genuine 5/5 on its merged head AND all-green CI. Phases 188-190 are landed in substance with the gate deficit on record; the owner accepted that deficit and closed them on 2026-12-30; Phase 191 is T1-T3 landed (same deficit), T4 verified as above. No retro-verdict is possible on merged PRs; nothing in this record claims one.

### Phase 192: OpenDeepWiki incremental wiki regeneration

**Goal**: The C# wiki service regenerates only the pages affected by a merge's changed paths, falling back to full regeneration only on recorded drift, behind the existing rollout controls.
**Requirements**: KB-42-03
**Success Criteria**:
1. A probe merge regenerates only affected pages in the built wiki output, shown by page-level diff or build log.
2. Wiki tests cover add, modify, delete and rename page impacts; full regeneration remains reachable as the recorded fallback.

### Phase 193: Review parity hardening

**Goal**: The review initial prompt reads the KB pack by default through the existing kb-context seam (checkpoint stated, sources cited, honest degraded record when absent); the five suites (panel, TREX, enforcement, calibration, KB feed) run through one boot manifest and promote from advisory to gating only behind certificate and ledger eligibility; every generated fix prompt starts with /gsd-poteto, enforced by test; Omp is the primary fix-loop agent.
**Requirements**: REV-42-01, REV-42-02, REV-42-03
**Success Criteria**:
1. A probe PR review cites KB pack sources and its KB checkpoint, and records kb-unavailable honestly when no pack exists.
2. The boot manifest on a probe run shows all five suites with modes; no suite gates without an eligible certificate.
3. A seeded runtime failure receives a TREX evidence comment with a fix codeblock whose prompt starts with /gsd-poteto, and a sub-5/5 PR is refused merge by the driver gate.

### Phase 194: Security stage and red-team spike

**Goal**: Promote the internal ai-security stage, adversary/prover gauntlet and review-redteam fixtures into one named, observable CI stage with per-finding evidence and score ceilings; research external open-source red-team GitHub Actions against licence, provenance, maintenance, permissions, data handling and CI fit, and return the vendor choice to HITL. No code leaves the sandbox to a hosted tool in this phase.
**Requirements**: SEC-42-01, SEC-42-02
**Success Criteria**:
1. The named security stage runs per PR and a seeded injection fixture cannot score 5.
2. Secret values are redacted in comments, logs and artefacts while locations stay actionable.
3. A scored shortlist document exists and records that integration waits for explicit HITL approval.

### Phase 195: Hosted Swarm/Core evaluation spike

**Goal**: Decide, with evidence, whether a hosted AgentSwarm/GSD-Core service that CI can call is worth building, given the accepted PR #506 soft-steering swarm variants and core-off-from-runner finding. Output is a decision record, not infrastructure.
**Requirements**: SPK-42-01
**Success Criteria**:
1. Spike record compares soft-steering status quo against a hosted service on fidelity, latency, cost, secrets posture and operability.
2. Go/no-go recorded with the HITL answer; a no-go closes the phase as success.

### Phase 196: Verdict integrity

**Goal**: Land the built hardening from open PR #558 (DeepSeek finish-reason retry, gate-check provenance, reviewer self-declaration, base-governed caller pattern) as small, individually scoreable PRs, then add one machine-readable verdict artifact per run and a first-class "no verdict" outcome so cancelled, uncredentialed and all-legs-down runs are never read as a failure or a score.
**Requirements**: REV-42-04
**Success Criteria**:
1. A seeded DeepSeek empty-content response retries once at a 4x output cap (ceiling 16384) and a second failure names the finish reason.
2. A historical degraded ACTION_REQUIRED verdict check on a head cannot classify as failing CI; the gate check is identified by exact name, bare details URL and born-completed provenance, pinned by tests.
3. Every run posts a JSON verdict artifact (repo, PR, head, reviewer SHA, leg, reviewer and driver scores, finding counts by disposition, stages, run conclusion) and a no-verdict outcome renders distinctly in the verdict comment and check.
4. PR #558 is closed with a disposition record naming each PR that replaced it.

### Phase 197: Self-review bootstrap

**Goal**: A driver PR on ultrathink is graded by the driver it carries under a candidate check that cannot satisfy the merge gate until the change lands and the merged driver re-scores it. The channel is chosen by ADR between a review-app sandbox host and a candidate-pin check name.
**Requirements**: REV-42-05
**Success Criteria**:
1. A probe driver PR receives a candidate verdict computed by its own head.
2. The candidate check name cannot satisfy the required Ultrathink Muse Review check.
3. After merge the merged driver re-scores the same change and the re-score is recorded.

### Phase 198: Fix-loop trust

**Goal**: The fix loop stops and escalates when it revisits a prior state or two automated actors alternate the same hunk, naming the actors in a cycle report, and every open finding whose cited code changed is re-adjudicated with evidence (generalising PR #549).
**Requirements**: REV-42-06
**Success Criteria**:
1. A seeded alternating-hunk fixture stops the loop with a cycle report and an escalation, not a failure.
2. A finding whose cited line was removed or rewritten closes with evidence or re-anchors with a stated reason; none stays open silently.
3. A slow honest loop with new findings each round is not stopped.

### Phase 199: Committable suggestions

**Goal**: Findings carry an optional suggested patch rendered as a GitHub suggestion block where the range is valid; adoption is recorded as disposition evidence and a suggestion never softens a finding.
**Requirements**: REV-42-07
**Success Criteria**:
1. A finding with a valid range renders a committable suggestion block; an invalid range falls back to plain text without a gate event.
2. Committing the suggestion closes the finding with adoption evidence in the ledger.
3. Unverified major-or-higher suggestions are labelled as such.

### Phase 200: Calibration gate for driver changes

**Goal**: A small estate-real golden corpus runs on every driver PR and publishes reviewer-versus-driver divergence, per-leg score distribution, stale-finding rate and oscillation rate on the PR; a regression beyond tolerance blocks the pin bump.
**Requirements**: REV-42-08
**Success Criteria**:
1. The corpus runs in driver CI and posts its deltas on the PR.
2. A seeded regression beyond tolerance blocks the pin bump.

## Review upgrade backlog (forensic report 2026-12-20)

Phase 193 owns U5 (KB pack in the incumbent prompt) and U7 (certificate-gated panel promotion); Phase 194 owns the security stage. Fast-follows, programmed as Linear issues only and not scheduled: U8 estate analytics, U9 owner verbs, U10 Linear ticket validation (advisory), U11 model-inversion shadow trial, U12 chunked oversize diffs, U13 base-branch reviewer instructions, U14 quota-aware scheduling.

## Completed Milestone: v1.22 CIMD and MCP stateless revision

Phases 101-108 (107 verified; 108 closed as accepted tech debt), 30 requirements (CIMD withdrawn; MCP-01-11 satisfied; MCP-12/13 accepted as tech debt), 2026-11-12 - [roadmap](milestones/v1.22-ROADMAP.md), [requirements](milestones/v1.22-REQUIREMENTS.md), [audit](milestones/v1.22-MILESTONE-AUDIT.md).

## Tab6a / v1.23 reconciliation note (2026-11-17; no new phases)

**Tab6a complete** (graphId association, Omp gate, GSD 18 adapters) for v1.23 plugin portability. Direct GoT execution (n2/n4/n6 waves, gsd-n6-18-plugin-connection example); no GSD phases. Recorded in .planning/milestones/v1.23-plugin-portability.md (status + Graph Association updated), STATE.md (Graph Association + Tab6a GoT close updated), docs/gsd-review.md. v1.23 plugin AC3/AC5 remain partial; Tab6a marked complete.

## Planned Milestone: v1.43 Review continuums and waves

**Goal**: A PR the CI fix loop cannot resolve is handed to an AI surface with a traceable record, and still merges only at 5/5 with green CI. Design: [ADR-0028](../docs/adr/0028-review-continuum-and-waves.md).

- [ ] **Phase 201: Review continuum core** (wave 1) - REV-43-01
  - Vendor the Continuum kernel phase machine; append-only per-PR log; state only by folding
  - Carry the log in the verdict comment; drop unusable entries on read; stay inside the comment budget
- [ ] **Phase 202: Wave-out policy and driver integration** (wave 2) - REV-43-02
  - Recurrence, pattern and stalled signals; no round cap
  - Waves on fixer stop, workflow files, red CI and merge conflict; the CI fixer stands down while a wave is open
- [ ] **Phase 203: Surface pickup** (wave 2) - REV-43-03
  - `wave:<surface>` labels; marker comments from write-access accounts only
  - `ultrathink-wave` list, show, claim, ask, answer, release, cancel
- [ ] **Phase 204: Landing and rollout** (wave 3) - REV-43-04
  - Merge at 5/5 with green CI; move the reviewer pins of adopted repositories
  - Muse and Duet watch their wave labels; one real PR waves out and lands

## Milestone v1.45 Continuum authority (merged 2026-12-30)

**Goal**: The continuum drives orchestration, so a crashed run picks up where it stopped, in every host including Claude Duet. Design: [ADR-0029](../docs/adr/0029-continuum-authority.md). Requirements: [v1.45](milestones/v1.45-REQUIREMENTS.md).

**Waves**: wave 1 is phases 210 then 211; wave 2 is phases 212, 214 and 215 in parallel; wave 3 is phases 213, 216 and 217.

- [x] **Phase 210: Continuum runtime foundation** (wave 1) - CONT-45-01 - merged (PR #717)
- [x] **Phase 211: Durable log and resume** (wave 1, after 210) - CONT-45-02, CONT-45-03 - merged (PR #718)
- [x] **Phase 212: Resumable planning** (wave 2) - CONT-45-04 - merged (PR #720)
- [x] **Phase 213: Hosted planner resume** (wave 3) - CONT-45-05 - merged (PR #722)
- [x] **Phase 214: Review and fix continuum** (wave 2) - CONT-45-06 - merged (PR #721)
- [x] **Phase 215: Claude Duet runner** (wave 2) - CONT-45-07 - merged (PR #719; gsd-pstack PR #290)
- [x] **Phase 216: Phase loop statechart** (wave 3, owner decision on the loop contract) - CONT-45-08 - merged (PR #724; the loop contract is unchanged)
- [x] **Phase 217: Remaining loops** (wave 3) - CONT-45-09 - merged (PR #723)

## Next Milestone
**v1.13 vendored.** Plugin source is `plugins/omp-token-opt`, commit `40f34b9`, finished in `1392f75`, with fixes in `5f2281b` and `bbef5f6`, linked as `omp-token-opt`.

- v1.10 phases 35-41: missing-graph fast-fail, RTK delta, empty-result collapse, payload size, ledger lock, compact command, TTFT. Bar commit `945f23a`.
- v1.11 phases 42-48: session-scoped dedupe, idle gap, cost cents, graph ready text, source skim, warm-cost note, session-id gate. Bar commit `785797e`.
- v1.12 phases 49-55: cache reads are not savings; bill totals; prefix and tool drift; graphReady flag. Bar commit `abda201`.
- v1.13 phases 56-62: prefix hashes reset on session start, a late usage event is billed once, and `read_span` serves a bounded skim archive. Included in `40f34b9`.
## Backlog after v1.13

- Do not auto-run `graphify extract`.
- Do not inject `cache_control` until a captured Anthropic payload proves the field.
- Do not spend tokens on keep-warm.
- Do not bidirectional-sync generated notes into the human vault.
- One-way `graph.html` publish stays a human browse path, not a prompt input.

## Backlog

- **HERMES-02:** Live proof after a Hermes inference route is funded.
- **JEV-03:** Superseded by PR #77 (the Vercel rail is removed; Decisions run on OpenRouter only). Green live Jev leg needs paid OpenRouter credits: HTTP 402 observed on 2026-10-30.
- **CONNECTOR-LIVE:** First real Grok Chat and Claude Desktop connection (USER_ACTION_1, VALIDATION_1 in `ultrathink-mcp/BLOCKER_LEDGER.md`); needs the operator's accounts and is not claimed by v1.14.
- **MCP-2026-07-28:** Serve the stateless revision (`server/discover`, `Mcp-Method`/`Mcp-Name` headers, `resultType`, `ttlMs`/`cacheScope`) if a hosted client stops falling back; delta and prototype in `milestones/v1.14-phases/63-client-protocol-compatibility/evidence/R1-mcp-2026-07-28-findings.md`. Scheduled as v1.22 phases 106 to 108; 107 and 108 are gated on the trigger.
- **CIMD:** Client ID Metadata Document support to relieve the 10 registrations per hour per IP limit when a hosted client registers on every connect. Scheduled as v1.22 phases 101 to 105. Withdrawn by owner 2026-11-10; phases 104 and 105 are withdrawn.

- **Review Continuum Migration (Phase 201):** W3 record at `.planning/phases/201-review-continuum-migration/W3-RECORD.md` - #631 gate exception merged 2026-12-28, gate restored; #632 merged by owner gate exception, #633 landed at genuine 5/5, #625 landed 2026-12-31 (merge 1deae099, genuine 5/5); #629 merged 2026-12-31 (merge 03c3395c); W3 landed.

- **Continuum Migration Wave 4 (Phase 202):** W4 record at `.planning/phases/202-continuum-migration-w4/W4-RECORD.md` - the three remaining conversions merged 2026-12-29 (PR #708 planning transition ledger, ULTRATHINK-58/59/60; PR #709 continuum watchdog, ULTRATHINK-61/62/63; PR #710 kb build node, ULTRATHINK-64/65/66); acceptance re-verified on main by the W4 seat 2026-12-31; W4 landed. Remaining: W5 proof + closeout.

- **Continuum Migration Wave 5 (Phase 203):** W5 record at `.planning/phases/203-continuum-migration-w5/W5-RECORD.md` - the closing PR driven live through the review continuum as proof; census re-run at zero class-(a) loops (both W1 indictments verified converted on main); F-20 CodeQL facet (unescaped backslash in `renderRecordText`) fixed with a regression test; F-20 node-log signing carried out as a named owner design decision, unanswered. W1-W4 are landed; W5 lands on the closing PR's merge, and the registry landing for W5 follows that merge.
