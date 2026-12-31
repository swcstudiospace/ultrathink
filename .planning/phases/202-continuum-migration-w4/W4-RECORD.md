# Phase 202 - Continuum Migration Wave 4 record (2026-12-31)

Programme: Ultrathink Continuum Migration (owner commission 2026-12-28).
Wave 4 scope: ULTRATHINK-58..66 - the three remaining loop conversions
(planning loop driver, review reconciler/escalation, kb-daemon). This
record is appended by the W4 executor seat (Space task 132); the v1.42
milestone position in STATE.md / ROADMAP.md is unchanged by it.

## How Wave 4 landed

The three conversions were built and merged on 2026-12-29 by the
earlier `w4/*` lane, two days before this programme's W3 wave closed:

- **PR #708** - `feat(engine): planning journal as append-only
  transition ledger (ULTRATHINK-58/59/60, W4-A)`, merged 2026-12-29
  22:35 AEDT, merge commit `156ba13d`. The ledger lives in
  `src/host/session-transitions.ts`: append-only `transitions.jsonl`
  entries (seq, at, from, to, phase, event, evidence) written under
  the journal file lock at the plan/answer cycle boundaries in
  `src/host/grokbot.ts`. `needs-model` is recorded as the continuum's
  `gated` phase, its evidence the pending model requests projected to
  their declared fields as the gate's named questions (key, stage,
  nodeId/nodeKind/nodeTitle). The client protocol is unchanged.
  ULTRATHINK-60: `sessionStatus` (journal.ts) and the sessions listing
  (sessions.ts) read status as the ledger's replay; the journal meta
  is the marked pre-ledger backfill, and an mtime survives only as
  that backfill's last-resort timestamp - status is never derived
  from mtimes. One adjudicated exception, from the PR #708 review
  rounds: ledger appends are best-effort, so when a failed append
  leaves the meta newer than the ledger tail (detectable from the
  recorded timestamps alone), the newer record wins until the
  ledger's next successful append; the next append first records a
  `meta-recovery` entry so the from-chain never silently skips a
  transition.
- **PR #709** - `feat(review): continuum watchdog - proposed nodes,
  held advancement, run evidence (ULTRATHINK-61/62/63, W4-B)`,
  merged 2026-12-29 22:26 AEDT, merge commit `78da6cd8`. The shared
  advancement half is `services/review-app/watchdog.ts`: the
  escalation tick advances a silent (`silent_round`, no numeric
  verdict after 20 min) or non-converging (`non_converge`, 2+
  sub-5/5 rounds) PR's own node to `held` with the reason and the
  deduped work order as evidence; a `gated` node (driver/owner gate
  open) is never double-escalated, a `held` node stands, a `landed`
  node is final. The reconciler's enqueue path (jobs.ts) records a
  proposed node for every unseen head before its first review, and a
  reconciler run that cannot act (mode off, GitHub App
  unregistered) records that fact as run evidence in the store
  instead of exiting silently (reconcile.ts). Everything fails open:
  a watchdog failure never wedges the tick or the exit contract.
- **PR #710** - `feat(kb): per-repo build node - daemon transitions
  as continuum phases (ULTRATHINK-64/65/66, W4-C)`, merged
  2026-12-29 22:30 AEDT, merge commit `7dcca63d`. `src/kb/build-node.ts`
  records one build node per repo in `build-node.json` beside the KB
  dir, folded through the continuum kernel phase machine:
  proposed -> active -> landed per cycle, HOLD to `held` at the park
  (5 consecutive failures; failure count and last error ride the
  hold), RESUME on the kick. `buildFreshness` reads only the phase
  record - never daemon state, never the lock - so freshness answers
  with the daemon stopped, naming the last landed run's build SHA
  and time; the daemon's status surface serves it (daemon.ts).

All three PRs went through the Muse Code Actions review leg
with fix-up rounds recorded on the PRs (PR #708 rounds 3-4, PR #709
F-5, PR #710 F-10/F-12 among them); no score is re-claimed here -
the recorded verdicts on the PRs stand as achieved.

## Acceptance verification by this seat (2026-12-31, on main 03c3395c)

The W4 seat's brief fired after W3 closed (PRs #625 + #629 + #634
merged). With the builds already on main, this seat ran the gap
audit instead of rebuilding:

- Change-surface suites, pristine clone of `origin/main` at
  `03c3395c`: `bun test` over `src/host/session-transitions.test.ts`,
  `services/ultrathink/engine/journal.test.ts`,
  `services/ultrathink/engine/sessions.test.ts`,
  `services/review-app/watchdog.test.ts`,
  `services/review-app/escalation.test.ts`,
  `src/kb/build-node.test.ts`, `src/kb/daemon.test.ts` -
  **107 pass, 0 fail** (833 expect() calls).
- PRD acceptance points read in code: ledger replay reproduces
  session status (journal.ts `sessionStatus`, sessions.ts
  `summarize`); gated phase carries its pending questions
  (session-transitions.ts); watchdog fixtures hold a silent head
  and a non-converging head with the work order as evidence
  (watchdog.test.ts); reconciler off/unregistered runs record run
  evidence (reconcile.ts); freshness reads the phase record alone
  (build-node.ts `buildFreshness`, daemon.ts status surface).
- Static gates on the surface: `tsc -p services/ultrathink` clean;
  `tsc -p services/review-app` shows only the 3 pre-existing errors
  in untouched test files (`sota-roster.test.ts`,
  `../../src/mcp/server.test.ts` x2), identical on pristine main;
  biome clean on all 12 surface files.
- Baseline-red, re-proven against then-current main before citing:
  main's own CI run `52893544841` at `b64d8016` fails on exactly
  `Check and test (Bun 1.2.x)` and `Check and test (Bun latest)`;
  every other job, Bazel included, succeeded. The latest completed
  CI run at `03c3395c` itself (`52896194759`) was cancelled and
  proves nothing either way.
- Plane: ULTRATHINK-58..66 all stand in Done (verified 2026-12-31).

## Wave state after this record

- W3 landed 2026-12-31: PR #629 merged (merge `03c3395c`), closing
  the set #625 + #629 + #634. The Phase 201 record's "W3 not
  landed" line is superseded by this one.
- W4 landed on this record: conversions merged (#708/#709/#710),
  acceptance verified on main, Plane issues Done.
- Remaining: W5 (proof + closeout - a live PR through the new
  review continuum), under its own seat.
