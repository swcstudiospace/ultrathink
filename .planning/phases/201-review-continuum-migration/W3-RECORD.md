# Phase 201 - Review Continuum Migration, Wave 3 record (2026-12-28)

Programme: Ultrathink Continuum Migration (owner commission 2026-12-28,
`/gsd-poteto` prefix variation: genuine 5/5 via Muse Code Actions).
Wave 3 scope: ULTRATHINK-50..57 (review continuum node, one-truth check
and gate, findings integrity, tier escalation). This record is appended
by the W3 executor seat; the v1.42 milestone position in STATE.md /
ROADMAP.md is unchanged by it.

## Landed before this record

- **Round cap live** (ULTRATHINK-58 family groundwork): 10 rounds
  cumulative per PR (`ULTRATHINK_REVIEW_MAX_ROUNDS`), PR #628 merged
  `aa65293c`, trusted-driver pin PR #630 merged `5a3a1d63` - both under
  the owner's 2026-12-28 16:41 AEDT expedite ruling ("no all Green CI.
  We need it active"); CI was QUEUED at merge time. No green CI and no
  5/5 is claimed for those heads.
- **Gate outage**: the #630 pin move activated a driver whose TREX
  layer appends `[ultrathink "trex-quarantine-..."]` anchors to the
  reviewed tree's `.git/config` mid-run; the PR #587 git shim refuses
  any config change, so every Muse Review run after #630 failed all
  legs in seconds until #631 merged.

## PR #631 - merged as an OWNER GATE EXCEPTION (no 5/5 claimed)

Owner ruling (Ove, 2026-12-28 18:14 AEDT, verbatim): "Force merge #631
now as a gate exception". Executed 2026-12-28: head re-verified
`0ac193ad42ab45ed1453cafc08640eb4ed33a698` OPEN/MERGEABLE; exception
comment posted (id `8142572742`); admin-merged, merge commit
`2409bd7ff88b4e5151c2df2c00a8f006de4d165d`, mergedAt
2026-12-28T07:14:59Z.

The six outstanding findings on that head - F-1, F-5, F-7, F-8, F-9,
F-10 - are **WAIVED BY OWNER GATE EXCEPTION: explicitly NOT
dispositioned and NOT answered on the merits**. Gate state at merge:
driver-computed 1.5/5 after 4 rounds. **No 5/5 is claimed for head
`0ac193ad` anywhere.** Context: #631 is the repair for the gate outage
above (TREX anchors moved out of the reviewed tree's `.git/config`).

**Gate proof after the merge**: Muse Review run `52246228844` on
PR #625 head `3eedccea` ran end-to-end past the shim and posted a
verdict (driver 1/5 vs self-assessed 4/5; the check failed on score,
not on the shim). The review gate runs again.

## The four queued W3 PRs - state at this record

- **PR #625 (ULTRATHINK-56, one truth)** - OPEN, not merged. Fixes
  pushed by the waved Muse session: `80d6de6e` (F-17 doc placement;
  un-export `isScoreLessVerdictReview`, the actual Bun-latest knip
  failure) and `8084551e` (F-18/F-20: `postMuseCheck` now mirrors the
  gate on open comments under `requireNoComments` and judges genuinely
  score-less verdict reviews by their verdict; tests green locally,
  tsc/biome clean). Six ledger findings (F-6, F-7, F-12, F-13, F-14,
  F-15) were verified **stale** against the judged tree - they quote
  code that does not exist at the head (the ledger carry-over defect).
  F-19 challenges the designed shadow-mode rollback switch
  (SPE-47511) - a design question, not a code fix. An owner question
  covering the stale six and F-19 was posted on the PR's wave-1 via
  `bin/ultrathink-wave ask`; Muse holds wave-1. Landing waits on the
  owner's answer.
- **PR #629 (ULTRATHINK-57, findings integrity)** - OPEN, not merged.
  Branch brought current with main (head `3c4a8e34`, conflict-free).
  Verdict: driver 0/5, 11 outstanding - deep challenges to the
  disposition machinery (terminal-decided suppression vs the ruled
  "decided is terminal" design, plus alleged forged-import holes in
  `rederiveImportedDispositions`). Its fix loop stopped on a TREX
  quarantine in the shared cwd. Waved to Muse (wave-1), unclaimed at
  this record. Needs a dedicated seat; the terminal-suppression
  challenges also need an owner/design ruling.
- **PR #632 (ULTRATHINK-50/51/52/53/55, review continuum node)** -
  OPEN, not merged. Opened from `w3/review-continuum-node`; CI type
  fix pushed (`20dbfcb2`: sync `reviewNodes.runOnce()` passed to the
  async `every()` scheduler in `services/review-app/server.ts:277` -
  the services tsconfigs are outside the root tsconfig, which is how
  it escaped the author's tsc pass; both service tsconfigs now pass,
  62 tests green). Verdict: driver 0/5, 14 outstanding on the new node
  code (snapshot divergence, head-binding, decode strictness, replay
  validation). Muse holds wave-1. Needs a dedicated fix pass.
- **PR #633 (ULTRATHINK-54, tier escalation)** - OPEN, not merged.
  Opened from `w3/review-tier-escalation`. Policy failure was real
  (O-R1): fix pushed `8ca22679` registering `src/ship/review-tiers.ts`
  on the `policy/openrouter.rego` allow-list under OD-1 Option A;
  policy check passes 60/60. Verdict on that head: driver 3/5, three
  findings (F-1 tier-2 pin named the wrong env, F-2 empty-pin
  fallback, F-3 empty repeated-finding key). All three fixed and
  pushed (`53b176c0`, tests 10/10, tsc/biome clean); re-judgement in
  flight at this record.

## Wave status

W3 is **not landed**: the gate repair landed by owner exception; the
four content PRs are open at the states above. Nothing in this wave is
marked Done in Plane beyond what the PRs themselves prove.

## Addendum 2026-12-28 (later) — PR #632 landed by owner gate exception

- **PR #632 (ULTRATHINK-50/51/52/53/55, review continuum node)** —
  **MERGED by owner gate exception.** Owner ruling (Ove, 2026-12-28
  19:33 AEDT, via HITL card): "Merge #632 as a gate exception — code
  and CI green, open findings evidenced stale, no 5/5 claimed."
  Exception comment: PR #632 comment `8144421018`. Merge commit
  `6d215e00c69416ebe952966c7de2e33793dca67b` (merged 2026-12-28T08:34:36Z),
  merging head `7389e51a`.
- Gate state at merge: driver-computed 0/5 in all 4 rounds used. The
  intervening fix pass verified all 14 original findings and round-3
  F-15/F-16/F-17/F-18 real and fixed them (`c703a6b8`, `7389e51a`);
  80 tests pass, root + services tsc clean, biome clean, deterministic
  CI fully green on the merged head. The ledger then re-listed the
  fixed findings verbatim without re-verification (the carry-over
  defect): 14 of the 16 open findings were verified stale against
  `7389e51a`, and round-4 F-19 is false at that head (the
  `renderRecordText` escapes it claims missing exist and are
  test-asserted). **No 5/5 is claimed for this head** — the merge is
  an owner gate exception on that evidence, not a gate pass.
- **F-20 carried open:** the node-log format is unsigned, so a planted
  log in any PR comment could be restored and re-emitted under the
  bot's identity. Whether to sign the node-log format is an owner
  design question; this merge does not answer it. (CodeQL also
  reports 2 alerts on `renderRecordText` at `src/ship/review-node.ts:527`
  — backslash not itself escaped — noted on the PR exception comment
  and carried with the F-19/F-20 sanitisation/provenance follow-up,
  not disposed.)
- Plane: ULTRATHINK-50, 51, 52, 53, 55 set to Done, each carrying
  this exception note (merged by owner gate exception, no 5/5
  claimed, code + deterministic CI green at `7389e51a`), read-back
  verified 2026-12-28.
- Wave status update: of the four content PRs, #633 has since landed
  at genuine 5/5 (merge `31497d09`) and #632 has landed by this
  exception. Still open: #625 (owner's wave answer on the stale
  findings + F-19) and #629 (dedicated seat + owner/design ruling on
  terminal-decided). W3 remains not fully landed.
