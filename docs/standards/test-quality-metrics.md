# Test-Quality Metrics Framework

Graph: `ut-26dda18058` · Linear: SPE-40535 ([n5]) · Status: standard (binding on new test code)

This document defines how test quality is measured, tracked, and gated in this
repo. Every metric has a formula, a collection point, and a numeric threshold.
No metric is advisory-only: a red metric blocks the lane that produced it.

## 1. Metrics definitions

All metrics are computed per-PR unless stated otherwise. Windows are rolling
7-day for trend metrics.

### 1.1 Pass rate

```
pass_rate = green_runs / total_runs            (per suite, CI only)
```

- **Green bar:** `pass_rate = 1.00` on the merge commit's full suite.
- **Rolling bar:** `pass_rate >= 0.98` over the last 50 CI runs of `main`.
- A PR that lowers the rolling bar below `0.98` must fix `main` before landing
  anything else. No "flake, will fix later" landings.

### 1.2 Flake rate

```
flake_rate(test) =flake_outcomes / total_outcomes   (same commit, ≥3 reruns)
flake_rate(suite) = flaky_tests / total_tests       (rolling 7-day)
```

- A test is **flaky** when it passes and fails on the same commit without code
  changes between runs (retry, rerun, or `bun test --rerun-each`).
- **Bar:** `flake_rate(suite) = 0` tolerated up to `0.01` (1 in 100); above
  `0.01` the suite is red and the flakiest test is quarantined the same day.
- **Quarantine rule:** a test that flakes 3 times in 7 days is moved to
  `quarantine/` with a `// FLAKE(<issue-id>): <symptom>` header, skipped in CI,
  and given a Linear issue. It returns only with a fix plus 50 consecutive
  green runs. Quarantine is capped at 5 tests; exceeding the cap freezes new
  feature lanes until the backlog clears.

### 1.3 Coverage by tier

```
tier_coverage(tier) = covered_lines_in_tier / total_lines_in_tier
```

- Measured with `bun test --coverage` per tier directory (see §4).
- Coverage is a **floor per tier**, not a repo average. A repo-wide 85% that
  hides 40% coordination code is a failure (§3).
- New code in a tier must meet that tier's threshold; existing code below
  threshold is ratcheted (may rise, never fall — enforced in CI by comparing
  against the recorded floor in `.planning/records/coverage-floor.json`).

### 1.4 Time-to-green

```
time_to_green = first_green_timestamp - first_red_timestamp   (per breakage)
```

- Clock starts at the first red CI run on `main`, stops at the first green run
  that contains the fix.
- **Bar:** `p50 time-to-green <= 4h`, `p95 <= 24h` (rolling 30-day).
- Breakages open an incident note in `.planning/records/` within 1h; a breakage
  older than 24h pages the owning lane and freezes unrelated merges.

## 2. Tracking method

Two sources, no others. If it is not in one of these, it did not happen.

### 2.1 CI logs (machine truth)

- Every CI run archives: suite name, commit SHA, per-test outcome
  (pass/fail/skip), duration per test file, coverage report.
- Retention: 90 days raw logs, indefinite for the daily rollup.
- Daily rollup job appends one row per suite to the metrics log:
  `date, suite, runs, pass_rate, flake_rate, p95_duration_s, coverage`.
- Flake detection is automatic: the nightly job reruns each suite 3× on the
  same `main` SHA; divergent outcomes are filed as flake candidates.

### 2.2 `.planning/records/` (human truth)

- `coverage-floor.json` — recorded per-tier coverage floors. Updated only
  upward by the CI promote job; humans never hand-edit.
- `test-incidents.md` — append-only log: every `main` breakage, every
  quarantine add/remove, every threshold change (with ADR link).
- `flake-tracker.md` — one row per flaky test: first seen, count (7-day),
  quarantine status, owning issue.
- Review rule: any PR touching test thresholds must update this file in the
  same PR, or the reviewer rejects it.

## 3. Coverage thresholds per tier

Tiers are ordered by blast radius. Coordination and workflow code gets the
highest bar because a bug there corrupts every lane at once.

| Tier | Code | Line threshold | Branch threshold |
|------|------|----------------|------------------|
| Tier-1 | workflow / coordination (`src/workflow/`, FSM, locks, leases, session registry) | **≥ 90%** | **≥ 85%** |
| Tier-2 | adapters / contracts (`adapters/`, `core/tests/contract/`, conformance) | **≥ 80%** | **≥ 75%** |
| Tier-3 | UI / CLI surface, docs examples, ops scripts | **≥ 60%** | no bar |

- Tier boundaries are by directory, not by judgment call. Moving a file to a
  lower tier to dodge a threshold requires an ADR and reviewer sign-off.
- Mutation spot-check (quarterly, Tier-1 only): kill rate `>= 70%` on sampled
  mutants, else the suite is declared coverage-theatre and rewritten.

### Tier-1 exemplar (binding precedent)

`src/workflow/worktree-fsm-coord.test.ts` (**11 tests**) +
`src/workflow/worktree-lock.test.ts` (**13 tests**) = **24 tests** covering the
FSM-owner election, session registry, and lock lifecycle. This pair is the
minimum shape for Tier-1 coverage of a coordination primitive:

1. Ownership contention (two claimants, one owner, parked side side-effect-free).
2. Stale-heartbeat takeover at exactly `DEFAULT_HEARTBEAT_STALE_MS`.
3. Crash recovery (dead PID releases without manual cleanup).
4. Lock acquire/release/expiry under contention, including double-release safety.
5. Every error path asserts the registry file is **unchanged** (no partial writes).

A new coordination primitive with fewer than ~10 focused tests, or without the
contention + expiry + crash-recovery triple, does not meet Tier-1 regardless of
its line-coverage number.

## 4. Testing tiers: what belongs where

### 4.1 Unit (`*.test.ts` next to source, `bun test <dir>`)

- What: pure functions, single-module logic, state machines in isolation
  (fake clock, fake fs via scratch dirs — see the exemplar's `scratchWorktree()`).
- Budget: each file `< 5s`; the whole unit tier `< 60s`.
- Mock boundary: module under test is real; I/O (fs, network, clock, PID
  liveness) is faked. Never mock the module under test.

### 4.2 Regression (`core/tests/regression/` or `regression/*.test.ts`)

- What: one test per fixed bug, named `regression-<issue-id>-*.test.ts`.
- Rule: the test fails on the pre-fix commit (verified by `git stash` once at
  authoring time) and passes after. Body cites the issue id in a comment.
- Never deleted during refactors; if the behavior is intentionally removed, the
  test is removed in the same PR with a cited reason.

### 4.3 Contract (`core/tests/contract/`, `conformance/`)

- What: adapter interchangeability — every adapter passes the same conformance
  suite (`ports.contract.test.ts`, `*.conformance.test.ts`).
- Rule: adding an adapter means passing the existing contract suite unchanged.
  Weakening a contract assertion requires an ADR; strengthening needs no approval.
- Contract tests never touch the network; provider fakes live here.

### 4.4 E2E (`e2e/`, nightly only)

- What: full-stack paths (CLI end-to-end, multi-worktree flows) against real
  binaries in temp dirs.
- Budget: whole tier `< 15 min`, runs nightly + on `main`, not per-PR.
- E2E failures file incidents (§1.4) but never block a PR unless the PR touches
  `e2e/` or the path it covers. A PR that breaks a covered path owns the fix.

## 5. Quick reference (gates)

- Merge commit suite: `pass_rate = 1.00`.
- Rolling `main` (50 runs): `pass_rate >= 0.98`.
- `flake_rate(suite) <= 0.01`; 3 flakes / 7 days → quarantine + issue.
- Coverage floors: Tier-1 90/85, Tier-2 80/75, Tier-3 60/— (lines/branches).
- `time-to-green`: p50 ≤ 4h, p95 ≤ 24h.
- Records: `coverage-floor.json` (machine), `test-incidents.md` + `flake-tracker.md` (human).
