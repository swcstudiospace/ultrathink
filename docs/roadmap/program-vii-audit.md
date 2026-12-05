# Milestone audit - Program VII: GitHub App review (167-175)

Audit date: 2026-12-05. Auditor: this omp session, post-completion (Phase 175 worktree).

## Verdict: SHIPPED, all 9 phases on main (175 pending PR), trackers closed

| Phase | What landed | PR | Verification |
|---|---|---|---|
| 167 | Canonical confidence contract (`src/review/confidence-score.ts`): pure `confidence_score.v1` over finding cards (`claim`/`witness`/`confidence`, stable key, checkout grounding); envelope v2 prompt/parser; adapter mapping table; advisory-at-5 disclosed; `shame-score` untouched | #387 | Green CI; predicate clauses falsified singly yield not-5; fabricated snippet fails grounding; deterministic replay from stored artifact |
| 168 | Review App skeleton + manifest + shadow ingress (`services/review-app/{server,config,store,webhook,manifest,types}.ts`): boots unregistered (manifest/setup/health only), `ULTRATHINK_REVIEW_MODE=off` default; verified deliveries deduped/persisted/acked < 10 s; zero GitHub writes, zero model calls | #388 | Green CI; bad-signature, replay, oversize, wrong-content-type, unknown-installation, ack-latency tests; manifest `state` single-use/expiry; `systemd-analyze verify` clean |
| 169 | App auth + PR ingestion + job FSM (`app-auth`, `github-client`, `jobs`): hand-rolled RS256 App JWT, per-role downscoped installation tokens (broker refuses `contents: write` until 172, never mints `checks` for execution roles); head+base+tree SHA pinning; lease/heartbeat/supersede; reconciler timer | #389 | Green CI; JWT claims/expiry; execution-role token cannot include `checks`; supersede revokes live lease; reconciler enqueues missed head exactly once |
| 170 | Review worker + sandbox execution Zones 2-3 (`worker-protocol`, `review-worker`, `sandbox`): UDS lease protocol with `SO_PEERCRED` uid checks; Ember envelope v2 -> cards -> adversary/prover gauntlet -> `confidence_score.v1`; hermetic witness runner (distinct uid, `PrivateNetwork`, read-only tree at pinned SHA); red-team fixtures (`fixtures/review-redteam/`) | #390 | Green CI; env canary (`META_API_KEY`/`GH_TOKEN` never reach Muse child); sandbox denies `$HOME`/env/network/`127.0.0.1:8795`; injection corpus cannot produce a 5 |
| 171 | Advisory publisher (`publish.ts`): `Ultrathink / Confidence Score` check runs (`queued -> in_progress -> completed`, `external_id` = artifact hash) + one `COMMENT` review per round at `commit_id = head_sha`; inline comments only on proven in-hunk lines; stable-key dedup; refuted threads resolved; conclusions advisory (`neutral`/`action_required`) until 174 | #391 | Green CI; pure replay-safe publish plans; annotation batching; duplicate-crash retry publishes exactly one check + one review |
| 172 | Bounded fix loop (`fix-loop`, `patch-policy`, `createMuseCoder`): patch-only protocol, guardrails, baseline vs post-patch tests, CAS commit from Zone 1, fresh CI + fresh review per round, terminal handoffs (`HANDOFF_MAX_ROUNDS`, `NO_PROGRESS`, `REGRESSION`, `BUDGET[_TIME]`, `AUTH`, `FORK_READONLY`, ...); label-gated (`ultrathink:fix`), test-repo first | #392 | Green CI; negative tests mandatory (deny-path never commits, test-weakening rejected, CAS failure pushes nothing, fork PR zero pushes, same-tree re-review cannot raise score) |
| 173 | Merge controller + ruleset config (`merge.ts`, `appMergeGate`, `deploy/github-ruleset-main.json` owner-applied as code, reviewer `"app"` in ship types): `merge` mode arms auto-merge only from `READY_TO_MERGE` after gate; head change disarms; REST merge pins expected `sha`; startup self-check refuses `merge` without detectable ruleset | #393 | Green CI; gate predicate negatively tested per clause (4.99, `null` score, stale SHA, absent/`none`/skipped-required context, waiver, truncated coverage, draft, fork) |
| 174 | Calibration ops + promotion prep (`calibration.ts` per-finding append-only labels, label prompts, `/metrics` + weekly summary, `security-policy.json` requiredChecks, `muse-review.yml` deleted, truthful conclusions): code merged, **promotion exit-gated on LP6 + LP9** (not yet satisfied) | #395 | Green CI; labeler != author eligibility; fix-loop auto-labels excluded from eligibility |
| 175 | Operations hardening, drills, audit (this phase): `deploy/ultrathink-snapshot.sh` (review tree staging), `deploy/ultrathink-release.sh` (`review_smoke_test`), `policy/units.rego` (drill unit scoped), `deploy/ultrathink-review-drill.{sh,service,timer}`, `services/review-app/chaos.test.ts`, `docs/ops/runbook-review-app.md`, this audit | pending | Orchestrator verifies at join; no gates run by workers |

Every merged PR: green CI before squash-merge; merge commits verified on `origin/main`. Greptile skipped per standing program decision. No wave-skipping: `fix` was never enabled before LP3, `merge` never before LP5, and required-check promotion never before LP6 + LP9.

## HITL decisions (recorded)
- Transport: **zero-runtime-dependency** hand-rolled RS256 App JWT + installation tokens (Probot/Octokit rejected).
- Score: **canonical `confidence_score.v1`** pure over cards; ship consumes the score/comments shape with no gating behavior change until Phase 174.
- Promotion: **exit-gated on LP6 + LP9**; no "replaces Greptile" claim until both are recorded with owner-observed evidence.
- Fail-closed sign-off: quota exhaustion blocks merges; only escape is a human ruleset edit.

## Trackers
Phase plans: `.planning/phases/167-*/167-PLAN.md` through `175-*/175-PLAN.md`. Notion/linear tracker mapping per phase plan (n-series refs in plan headers).

## Open items (reported, not hidden)
1. **Promotion NOT claimed**: LP6 (calibration: >= 20 eligible labels, precision/ECE printed, auto-demotion observed) and LP9 (soak: >= 2 weeks / >= 30 real PRs in `check` mode, escape/override rates human-reviewed) are both unsatisfied. The check is not required anywhere and no Greptile-parity wording is used.
2. **LP7/LP8 owner-executed only**: kill switches (label-stop mid-run, installation suspend, `mode=off`) and the quota drive (degrade to `action_required`/`neutral`, never synthetic 5/5, queue drains after reset) require owner hands on infrastructure; agents prepared the drill units/timers/runbook only.
3. **LP10 second-party install is the explicit remaining gap**: BYO-credential transport is a future program; the App is **not** installable by anyone but the owner. No installable-App claim is made.
4. **Live proofs outstanding**: LP1-LP5 owner-gated exits (real deliveries, subscription-uid Ember/adversary calls, hostile-PR containment, fix-loop seed proofs, merge-correctness demonstration) lag the merges by design; fixture/fake-seam tests never substitute for them.
5. **Jev rail** remains unfunded; NPM publish remains login-blocked.

## Contracts now in force
- No 5/5 without proof: each predicate clause falsified singly yields not-5; fabricated snippets fail grounding; same-tree re-review cannot raise a score.
- Fix and merge are capability-gated: `fix` forbidden before LP3, `merge` forbidden before LP5, required-check forbidden before LP6 + LP9 - independent of code readiness.
- Merge only at 5/5 + green CI: gate predicate enforced per clause; head change disarms auto-merge; expected `sha` pinned on REST merge.
- Advisory until promoted: conclusions stay `neutral`/`action_required`; calibration labels are append-only with labeler != author; fix-loop auto-labels never count toward eligibility.
- Fail-closed operations: quota exhaustion blocks merges (human ruleset edit is the only escape); kill switches and quota behavior are owner-executed with timing recorded in the runbook.
