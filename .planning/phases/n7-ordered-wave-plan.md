# n7 - Ordered wave execution plan for GSD v1.42 Phases 187-195

**Graph:** ut-5d94986cd5-20670c24, node n7 (Linear SPE-49683). Produced 2026-12-15 by pool ut-n67.
**Inputs:** n1 baseline matrix (`n1-baseline-evidence-matrix.md`), n2 HITL answers (Q1-Q4, recorded in `187-gsd-drift-repair/CONTEXT.md`), n3/n4/n5 designs (`191-*/DESIGN.md`, `192-*/DESIGN.md`, `193-*/DESIGN.md`, `194-*/DESIGN.md`), n6 unified contracts (`n6-unified-contracts.md`, commit `1c2c7ef0`), n5 195 spike record (`195-hosted-swarm-spike/EVALUATION.md`).
**Authority:** roadmap goal "land the in-flight PR stack first in dependency order"; merge rule "driver-computed 5/5, every required check green, no overrides" (owner kickoff HITL). Where n6 §2/§3 states a hard order, this plan repeats it verbatim; it never overrides it.

## Node status carried into this plan

| Graph node | Linear row | State |
|---|---|---|
| n1 baseline | SPE-49677 | done (matrix committed) |
| n2 ambiguities | SPE-49679 | done, closed with HITL answer record |
| n3 incremental KB design | SPE-49678 | design done -> feeds Phases 191/192 |
| n4 KB-aware review design | SPE-49681 | design done -> feeds Phase 193 |
| n5 security/TREX/confidence design | SPE-49680 | design done -> feeds Phases 193/194/195 |
| n6 unified contracts | SPE-49682 | done, `1c2c7ef0` on ut/phase-187-close |
| n7 this plan | SPE-49683 | this document |

## Standing rules (every wave)

1. **Merge gate:** a PR lands only with driver-computed confidence 5/5 recorded on the exact merged head, all required checks green, zero overrides. Checks: `Ultrathink Muse Review` (muse-review.yml), `CI` (check-and-test Bun matrix incl. tsc/biome/knip/deslop steps; conformance legs), `Policy checks` (policy.yml), `Security scan` (security-scan.yml), `CodeQL`. No branch protection exists yet (n1: 404) - the gate is convention until H4 below is closed; the landing PR author must attest the check list before merge.
2. **Roadmap checkbox:** each phase's landing PR ticks its own `- [ ]` line in `.planning/ROADMAP.md` and advances `.planning/STATE.md` (Phase 187's tick rides PR #514; Phases 188-195 must not repeat the #511 miss).
3. **Conflict-register ownership** (n6 §3): shared files land only via their owner phase's branch - `src/kb/daemon.ts` = 191; `src/ship/ci-suites.ts` = 193 (WP-A then WP-B); `src/ship/findings.ts` `COVERAGE_CAP` = 193, 194 adds the disjoint `redteam` block on a rebase over 193; `src/ship/stage-toggles.ts` `SHIP_STAGE_KEYS` extension = 194. `.muse-review-artifacts/shadow-1.json` add/add conflicts recur on stack PRs until Phase 193 driver-level artifact naming (187 CONTEXT carry-forward) - resolve by taking main's copy on rebase; 193 fixes the root cause.
4. **Linear flips:** flipping a PR-linked stack row (SPE-47514/47652-47656/47756/48001) is mechanical evidence of its merge; plan-graph step rows under SPE-49683 (and kickoff-graph rows SPE-48512-48568 where a step maps to a wave) flip Done at wave close; Notion mirrors every flip (task 437bc1a0.. set Implementing, then Done per wave).

## Wave 0 (in flight) - Phase 187 closure vehicle

**Content:** PR #514 (branch ut/phase-187-close, Fixes SPE-48512) ticks Phase 187; n6 + n7 planning docs ride the same branch.
**Exit proof:** #514 merged 5/5 green; Phases 188-195 remain `- [ ]` (expected, n1 matrix Trackers).
**Flips:** SPE-48512 Done; SPE-49682 (n6) Done; SPE-49683 (n7) Done when this doc merges.

## Wave 1 - Phases 188 + 189 (parallel lanes, land before everything else)

Two independent lanes; within each lane, lower PR number first only to bound the review queue (no file dependency between #503/#505 or #506/#507 beyond stack drift - each rebases onto main as the other lands).

### 188 Stack landing A: #503 (wave2/u-tag) then #505 (wave2/u-shape)

- **Entry criteria:** current reds enumerated in n1 matrix PR stack table - #503: biome useConst/format (already fixed 3ee31ad5/21fc027d), 8 uplift test fails, driver 3/5, 3 open threads; #505: deslop red (grokbot.ts:598), 151 test fails traced to 19ad6baa, stale Muse verdict 0/5, 12 open threads. Fix on the PR branches, not in Wave 2 branches.
- **Blast radius:** wave2 uplift surface (src/** touched by u-tag/u-shape; grokbot.ts). No src/kb, no src/ship/boot.
- **Exit proof:** ROADMAP 188 SC1-SC2 - both PRs merged with every required check green on the merged head, driver 5/5 on the exact merged head (no stale head claims). `CI` green incl. deslop/knip/biome steps; `Ultrathink Muse Review` 5/5; threads resolved.
- **Flips:** SPE-47655, SPE-47656 (#503); SPE-47652, SPE-47653, SPE-47654 (#505) Done; Phase 188 roadmap checkbox.

### 189 Stack landing B: #506 (wave3/boot-pipeline) then #507 (wave3/trex-loop)

- **Entry criteria:** both PRs: CI already green, only Muse Review red - stale verdicts driver 0/5, 20 open threads each (ut-p189-1/2 running); priced CI reds from ROADMAP (knip deadcode, O-R1 policy, biome useConst, deslop long dashes) fixed on-branch.
- **Blast radius:** src/ship/boot/** (BootManifest, fail-closed config, five-tool registry), src/ship/trex/loop.ts + CodeblockProvider (REALM_SOCKET sandbox loop), src/ship/muse-ci.ts wiring.
- **Exit proof:** ROADMAP 189 SC1-SC2 - merged at 5/5 all-green on merged heads; boot pipeline + TREX loop tests, tsc, biome, knip, deslop, Policy all green. **This is the gate that turns Phase 193's BootManifest dependency from PR-only into main reality.**
- **Flips:** SPE-47514 stays open (shared with #508 in Wave 2); SPE-47756 Done on #507; Phase 189 checkbox.

## Wave 2 - Phase 190 (KB generations stack + dispositions) - strictly serial

- **Entry criteria:** Waves 1 lanes merged (owner decision "land the in-flight PR stack first in dependency order"; n1 matrix sequences #508->#509). #508 newly red tests/lint (ut-p190-1/2) must be fixed first; #509 needs-rebase onto post-#508 main with blocker-level findings, 43 open threads (ut-p190 work).
- **Order inside the wave:** **#508 first, then #509 rebased onto it.** generations.ts is the frozen contract n6 §2 hands to Phase 191 - nothing else may consume it pre-merge except 191's stub (deleted at integration).
- **Blast radius:** src/kb/generations.ts, src/kb/code-index.ts (per-file provenance + meta stamps), drift.ts/harness.ts/status-view.ts (#509), src/kb/cli.ts (both #508 and #509 edit it - serialize, no third branch touches it, n6 §3).
- **Dispositions (evidence = `.planning/phases/190-*/CONTEXT.md`, committed with the wave's last PR):**
  - PR #498: closed as superseded (or revived with checks) with the reason recorded on the PR - ROADMAP 190 SC2. n1 matrix already records "closed, superseded"; the CONTEXT file carries the closing evidence.
  - Local main KB commits 477c9f14 + 31bb77af: patch-level residual audit vs merged #510 (a87fcee2); n1 verdict SUPERSEDED - CONTEXT records the audit, only proven residual value (none expected) gets a PR. Files kept for audit, no behavior gap.
- **Exit proof:** ROADMAP 190 SC1-SC3 - both PRs merged in that order at 5/5 all-green; **main-head CI green after the last merge** (run the full check set on main, not just the PR head); disposition evidence on disk and on #498.
- **Flips:** SPE-47514 Done (closes with #508/#509 evidence), SPE-48001 Done; Phase 190 checkbox.

## Wave 3 - Phases 191 + 192 (parallel; disjoint trees)

n6 §2 hard order: 188 -> 189 -> 190 -> 193, with 191 after #508. 192 runs parallel to 191 deliberately: 191 lives in `src/kb/**` (TS daemon/receiver) + a caller-repo workflow; 192 lives in `kb/src/OpenDeepWiki` (vendored C# service). Zero file overlap (n6 §3: "192 never touches daemon.ts").

### 191 KB merge trigger (signed ping -> host daemon -> changed-only generation)

- **Entry criteria:** #508 merged (applyGeneration/GenerationPointer/ChangedFile/wrongBase frozen on main - branch off main immediately post-#508, n6 §2); pre-merge tests may use the faithful `GenerationDeps`-shaped stub, deleted at integration. Host HITL (H3): operator grants the Mac Mini window + `KB_PING_SECRET` custody - **blocking for enablement, not for build/test** (n6 §5).
- **Blast radius:** `.github/workflows/kb-ping.yml` (sender: push-to-default-branch, concurrency group per SHA, continue-on-error fail-open), receiver unit in src/kb (HTTP ingress, HMAC v1 signing string per n6 §1.1, codes 401/408/409/413, `.kb-pings/` queue artifacts), one new call site in src/kb/daemon.ts (drain after kick-poll; ping-reject/ping-apply-fail/ping-incident log events). No edits to generations.ts/code-index.ts/lifecycle.ts/local-knowledge.ts.
- **Exit proof:** ROADMAP 191 SC1-SC3 - probe squash-merge publishes a generation whose provenance names the merge SHA (read live index + pointer: acceptedGeneration -> GenerationPointer.headSha -> kb_files.head_sha join); same-ping replay is a verifiable no-op (200 duplicate + unchanged pointer), unchanged files keep embeddings; no routine merge triggers full ingestion in daemon logs. CI green on the feature PR as always; the SC evidence is host-side probe output attached to the PR.
- **Flips:** Phase 191 checkbox; n3 (SPE-49678) sub-issue step rows for the ping design Done at wave close.

### 192 OpenDeepWiki incremental wiki regeneration

- **Entry criteria:** 191's thin-ping contract §1.1 fixed (192 mirrors its dedupe/duplicate semantics server-side; null-paths + git-range derivation is the compatibility valve); the 60-minute scheduled scan stays as the lost-ping safety net, so no hard merge dependency on 191's receiver landing. Baseline facts per 192 DESIGN §0 (Deleted-skip in GetChangedFilesBetweenCommits, model-decided page set, no auth on incremental endpoints).
- **Blast radius:** kb/src/OpenDeepWiki only (IncrementalUpdateWorker, RepositoryAnalyzer changed-path set incl. Deleted/Renamed, deterministic impact map over RegenerateDocumentAsync, auth on the incremental endpoints, drift-gated full-regen fallback behind existing roll-ups).
- **Exit proof:** ROADMAP 192 goal criteria - only pages affected by a merge regenerate; full regen only on recorded drift. CI verdicts: the C# tree is not covered by the Bun `CI` job; exit = service build/test for kb/src run in the PR + host-side probe-merge evidence (192 §8/§12.1 - SC1 recorded `hitl-pending` until the operator window; design/test itself does not wait).
- **Flips:** Phase 192 checkbox; its 192-side step rows Done at wave close.

## Wave 4 - Phase 193 review parity hardening

- **Entry criteria:** #506 merged (BootManifest on main; WP-B suites extension halts if unmerged - n6 §2) AND #507 merged (WP-C3 contract guard needs trex/loop on main) AND Phase 191 landed (D193-02/03 read 191/#508 pack state: builtAt, generation head_sha; checkpointCommit + kb_stale). n6 hard order satisfied: 188 -> 189 -> 190 -> (191) -> 193.
- **Blast radius:** src/ship/ci-suites.ts (WP-A KB default-on inversion through the kb-context seam + honest degraded record; WP-B five-suite boot-manifest wiring), src/review/kb-context.ts (checkpoint-commit disclosure field), src/ship/findings.ts (puts COVERAGE_CAP there), src/ship/stage-toggles.ts (assert-through), fix-prompt contract tests (/gsd-poteto prefix enforced by test; Omp primary fix-loop), driver-level artifact naming (kills the shadow-1.json add/add class).
- **Exit proof:** ROADMAP 193 SC1-SC3 - probe PR review cites KB pack sources + checkpoint and records kb-unavailable honestly when absent; probe-run boot manifest shows all five suites with modes and no suite gates without an eligible certificate (certificate+live-ledger eligibility remains the advisory->gating promotion path, CALIBRATION_FLOORS unchanged); seeded TREX failure yields an evidence comment whose fix codeblock prompt starts `/gsd-poteto`, and a sub-5/5 PR is refused by the driver gate. All Wave-1 check names green.
- **Flips:** Phase 193 checkbox; n4 (SPE-49681) step rows Done at wave close.

## Wave 5 - Phase 194 security stage + external red-team spike

- **Entry criteria:** Phase 193 merged. Join points are 193-owned: rebase over 193 WP-A before landing; 194 adds the disjoint `redteam` block in findings.ts and extends SHIP_STAGE_KEYS with `redteam`; 194 never edits scores, never flips a stage to enforcing, leaves enforcement.ts advisory-neutral (its test 6 mirrors 193's test 6). H4 branch-protection prerequisite surfaces here: the named stage has teeth only after the repo owner marks `AI review red-team` / `AI Review Red-team Stage` required - forks bypass the stage until then (194 §1.9/§1.10).
- **Blast radius:** one named observable CI security stage (ai-security + adversary/prover gauntlet + fixtures/review-redteam C1-C4 fail-closed set, ceiling/evidence block per n6 §1.6, redaction contract §1.7), muse-review.yml one-line prerequisite comment + docs note (no logic change), Part 2 external Action research doc only (owner Q4 hybrid: no code to external tools this phase; promptfoo PoC needs explicit HITL - H6).
- **Exit proof:** ROADMAP 194 SC1-SC3 - seeded injection fixture cannot score 5 through the named stage; secret values redacted in comments/logs/artifacts with locations actionable; scored shortlist doc records that integration waits for explicit HITL approval.
- **Flips:** Phase 194 checkbox; n5 (SPE-49680) step rows Done at wave close; H4/H6 recorded as human items, not phase blockers for the internal stage.

## Wave 6 - Phase 195 hosted Swarm/Core spike (decision-only)

- **Entry criteria:** #506 merged (manifest honesty record: substrate=snapshot, core=off-from-runner findings are the spike's premises) + main ci-suites after 193. No dependency on 191/192/194 beyond reading them; schedulable any time after Wave 1, deliberately last so the decision sees the merged reality.
- **Blast radius:** zero product code. 195 EVALUATION.md §5 DECISION row + optional draft-PR-only `hosted-swarm-experiment` job (muse-review.yml §6 step 1, ≤200k tokens, ≤45 min, throwaway loopback gsd-server, ULTRATHINK_HOSTED_SWARM=on) only if owner approves the experiment vehicle.
- **Exit proof:** ROADMAP 195 SC1-SC2 - record compares soft-steering status quo vs hosted service on fidelity/latency/cost/secrets/operability; go/no-go recorded with the HITL answer (H5); **a no-go closes the phase as success.**
- **Flips:** Phase 195 checkbox; SPE-49754-adjacent programme rows only if GO (none in v1.42).

## Dependency spine (exact merge order)

```
#503,#505 (188)  ─┐
#506,#507 (189)  ─┼─▶ #508 ─▶ #509 (190) ─▶ 191 ─┬─▶ 193 ─▶ 194 ─▶ 195 (decision)
                 │                                │
                 └────── 192 parallel to 191 ─────┘   (192 feeds nothing blocking;
                                                       193 reads 191, not 192)
```

- 191 after #508 (frozen contract); 192 parallel to 191 (kb/src tree).
- 193 after 189 + 191 (boot manifest default-on needs #506; pack default needs 191 ping state) - transitively after 190 via n6 §2 hard order.
- 194 after 193 (COVERAGE_CAP + stage-toggles join points; caps semantics shared).
- 195 decision-only HITL; closes v1.42.

## Escalations this plan does not decide

H3 host window + secret custody (191/192 enablement), H4 branch protection (194 teeth), H5 hosted go/no-go (195), H6 promptfoo PoC (194 Part 2). All are n6 §5 rows; none blocks building or CI-green merges before its wave.

*Plan layer only - no product code, no gates run (worker scope). Rows flipped when this doc merges with #514.*
