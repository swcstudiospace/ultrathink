# Phase 203 - Continuum Migration, Wave 5 record (2026-12-31)

Programme: Ultrathink Continuum Migration (owner commission 2026-12-28,
`/gsd-poteto` prefix variation: genuine 5/5 via Muse Code Actions).
Wave 5 scope (UPLIFT.md): drive a live PR through the new review
continuum end-to-end; census re-run (target: zero class-(a) loops);
.planning write-back; closeout. This record is appended by the W5
executor seat; the v1.42 milestone position in STATE.md / ROADMAP.md
carries only the one-line pointer to it.

## The live proof - this PR

This PR is the proof vehicle: a real change (the F-20 CodeQL facet
fix, below) opened against main and driven through the review
continuum exactly as any PR is - rounds recorded on the review node,
findings reconciled into the ledger, the driver score judging the
check, tier escalation armed at N=2 unresolved rounds, and a terminal
state that carries its evidence. The round-by-round outcome (rounds,
scores, node phases, merge) is recorded where the continuum itself
records it: on this PR's verdict comment and findings ledger, and in
the Task Continuum registry landing evidence for
`ultrathink-continuum-migration-2026-12-28#w5`. It is not restated
here, so this file can be part of the head the continuum judges.

## Census re-run (2026-12-31, against main `acebef21`)

Method: the W1 census (AUDIT.md, 2026-12-28) re-checked construct by
construct against current main, file:line evidence. Classes as in W1:
(a) runtime loop that must become a continuum, (b) bounded iteration,
(c) borderline.

| # | Construct (W1) | W1 | W5 verdict |
|---|----------------|----|------------|
| 1 | Muse fix loop | (a) | **Converted.** `src/ship/muse-fix-loop.ts:10-16`: hard cap FIX_LOOP_MAX_ROUNDS, cumulative per PR, seeded from the ledger's cumulative round so a re-invoked run resumes the count. Tier escalation (ULTRATHINK-54, PR #633) triggers at N=2 unresolved rounds, before the cap (`src/ship/review-tiers.ts`; `review-continuum.machine.ts` - `escalated` is a state whose entry stamps the escalation record, :249-253, :357). Every round records a ShipAttempt and a node transition; a capped stop is a terminal `needs-fixes` handoff naming the cap, never silent. The driver still iterates rounds inside one run - bounded iteration in service of the continuum; round state is no longer process-memory-only. |
| 2 | Planning loop driver | (a) | **Converted** (PR #708, ULTRATHINK-58/59/60). Session status is the transition ledger's replay, recorded at transition time: `src/host/session-transitions.ts`; `services/ultrathink/engine/journal.ts:296-312`; `services/ultrathink/engine/sessions.ts:342-350` ("never derived from file mtimes"). `needs-model` is a recorded gated phase whose named questions are its evidence - the client-answered nature preserved as gates, per the UPLIFT Q1 default. |
| 3 | Review hierarchy failover | (b) | (b), unchanged - an availability chain, as designed. |
| 4 | kb-daemon build cycle | (c) | **Converted** (PR #710, ULTRATHINK-64/65/66). Per-repo build node: freshness is read "from its phase records alone" (`src/kb/daemon.ts:373`). Timers remain as triggers; the state they used to hold implicitly is now phase records. |
| 5 | Review missed-delivery reconciler | (c) | **Converted** as the watchdog's advancement half (PR #709, ULTRATHINK-61/62/63): `services/review-app/watchdog.ts` `advanceNodeForWatchdog` (W4.3) advances a silent head's node to `held` with the reason and the deduped work order, instead of only emitting a side work order. |
| 6 | Review escalation tick | (c) | **Converted**, same evidence as row 5: `silent_round` / `non_converge` now advance the PR's node (watchdog.ts:41-45, :117-120). |
| 7 | TREX agent loop | (c) | (c), unchanged - session-scoped inside one review job; deferred to its own programme if commissioned, as W1 recommended. |
| 8-12 | Ingestion drain, systemd oneshots, nightly drift reconcile, manual fix lane, swarm queue loops | (b) | (b), unchanged. |

**Class-(a) count: 2 -> 0.** Both systems the census indicted now
move their state through recorded continuum transitions whose
terminal states carry evidence. The one-truth fix (W1 S1) is also
verified in place: `src/ship/muse-check.ts:136,152` - the check is
judged by the ledger driver score (PR #625, merged `1deae099`), and
owner-decided findings are terminal (PR #629, merged `03c3395c`).

## F-20 and the CodeQL facet - dispositions

Carried open from W3 (PR #632's gate-exception landing,
W3-RECORD.md addendum 2026-12-28):

- **CodeQL facet - fixed by this PR's change.** CodeQL reported 2
  alerts on `renderRecordText` (`src/ship/review-node.ts`): the
  backslash was not itself escaped, so a recorded `\*` was
  indistinguishable from the renderer's own `\*` escape.
  `renderRecordText` now escapes the backslash first, before every
  escape it applies. Round 3 of this PR's own review added a
  sibling hardening to the same function (its F-4): angle brackets
  are neutralised as well - replaced with HTML entities, the form
  round 5's F-5 required - so a recorded field cannot open or
  close an HTML comment in the republished log. Regression test: "a recorded
  backslash cannot neutralise the escapes (F-20 CodeQL facet)" in
  `src/ship/review-node.test.ts`, extended in the F-4 commit with
  the angle-bracket assertions. Verified by the W5 seat on the
  final head (both changes in): the module suite passes 23/23
  locally, tsc shows only the 3 pre-existing baseline errors in
  untouched test files, and biome is clean on both changed files.
  On this PR, the deterministic legs that judge this surface -
  Bazel build-and-test and CodeQL analysis - pass; the Bun legs
  are baseline-red on main itself (main's own CI run at this PR's
  base, 52899404963 at `acebef21`, fails on exactly those two
  jobs). The PR's own review judges the change; its verdict is
  recorded on the PR, not here.
- **F-20 (sign the node-log format?) - REMAINS AN OWNER DESIGN
  DECISION; this programme does not answer it.** Position on the
  record: the node log is unsigned comment text republished under
  the bot's identity. The parse side binds node keys to repo/PR/head
  and rejects malformed or forged-key text, and after this PR every
  rendered field is inert even if a well-formed log were planted -
  so the residual exposure is provenance (a planted well-formed log
  re-emitted under the bot's identity), not injection. The W5 seat's
  recommendation: sign only if the node log is ever consumed as
  evidence by another system; while it renders for humans on the PR
  that produced it, the head binding plus the verdict-check pairing
  carries the provenance. The decision is the owner's and is carried
  out of this programme as a named open item - not dropped, not
  answered by a seat.

## Closeout

- Waves 1-4 are landed. W5 lands on this PR's merge; immediately
  after it, the W5 seat executes the registry landings for #w5 and
  the parent carrying this PR's merge evidence, ticks the tracked
  items and files the Space task 132 logupdate. Plane: W3/W4 issue
  sets (ULTRATHINK-50..66) already Done per their waves' records.
- The UPLIFT named a milestone close decision via HITL as W5's last
  step. This record is the artefact that decision reads; the
  registry closeout is executed by the W5 seat under the main seat's
  instruction, and the milestone-close switch itself remains the
  owner's to take.
- Remaining open items leaving the programme, each with a home:
  F-20 signing (owner decision, above); TREX loop conversion
  (uncommissioned, census row 7); the review host's production
  release of the landed continuum code follows the estate's normal
  release path, not this programme.
