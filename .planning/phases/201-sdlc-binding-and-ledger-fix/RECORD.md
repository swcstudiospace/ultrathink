# Phase 201 (record-only) — SDLC session↔PR binding leg + ledger carry-over fix

Written back 2026-12-31 by the Omp → Muse Migration programme (Wave 4
close-out). This repo's `.planning/` previously carried no record of the
SDLC binding work built in it; this phase folder is that record. It is a
historical record, not a plan: both legs below are landed.

## 1. SDLC session↔PR binding (design v2.1, PR #515)

- The binding writer (`src/ship/cli.ts`: `stepBind`, `stepMarkMerged`,
  the `find` command, anchor-sealed session records) binds an Ultrathink
  planning session to its PR in the session record's `ship` section.
- Trustfix build 2026-12-17 (design v2.1): origin seal
  (`src/claude/origin-seal.ts`, commit `04bc46f2`), verify-and-lock
  F-2/F-3 fixes, green tree at `578c2f90` (src/ship suite 1090 pass).
  The `bindingProof` HMAC redesign from the driver fix generations was
  deliberately NOT integrated there — held for its own PR (see §3).
- PR #515 was merged by the owner (SomeRandmGuyy) on 2026-12-20 as a web
  merge, head `2fded45a62f75206cb7b248f6531ca43b6ef5bff`, merge commit
  `839152276ae2f38da2546625a60c47c3d752c415`, with the review gate unmet
  at its last recorded verdict (driver 0/5). No 5/5 exists for #515 and
  none is claimed.
- **Binding proof (session `772cb1d0-30e3-4386-865f-9a6edb5adcdb` ↔
  #515): FAILED on the record side, permanently.** No `ship` section was
  ever written in any session record (the bind was gated on a merge that
  arrived as an owner web merge; the live store was never anchored for
  ship-CLI use), and the shipped writers refuse retroactive binding by
  design (`stepBind` requires an OPEN PR; `stepMarkMerged` is a no-write
  on unbound records). **Owner disposition (2026-12-29): the PR-body
  attestation is accepted as #515's historical binding record; no
  retroactive-bind mechanism will be built for #515.** Full evidence:
  programme record `wave4-resume-record.md` §6.

## 2. Ledger carry-over fix (PR #732)

- Defect: `readjudicateLedger` re-verifies open findings' PATHS against
  the head tree but is content-blind by design, so an open finding whose
  cited construct was rewritten away in place was re-listed verbatim in
  every round forever (walled #620/#625/#629/#632).
- Fix: `reverifyLedger` in `src/ship/findings.ts` — the stale-verified
  pass, sibling to `readjudicateLedger`, wired into `muse-ci.ts`
  `reconcile()` after re-adjudication and before scoring. An open finding
  with a location path+line whose cited construct (fenced code citation;
  inline spans only as fallback) is verifiably absent from the head file
  content (whitespace-normalised comparison) settles `superseded` with
  evidence `stale-verified: cited construct absent at <headSha>`. Fails
  open toward listing; disputed/closed findings exempt; no new status,
  no scoring-surface change; ULTRATHINK-57 (`decided`) untouched.
- Review: round 1 verdict 3/5 (driver 1.5/5), findings F-1..F-5 all
  dispositioned by the originating session (F-1..F-4 fixed in `73b3b9ab`;
  F-5 residual accepted and documented in the pass comment).
- Merged 2026-12-31 under the owner's directive ("merge into main
  without all Green CI's", 04:17 AEDT): merge commit
  `1101a8227b64fd3315a3615bbee8f240d4cfd9b2`. CI state at merge and local
  verification (105/105 findings suites on the merged main) are recorded
  on the PR and in the programme close-out record. No post-fix review
  score was recorded before the merge; none is claimed.

## 3. Carried remainder — PR-2 (rescoped 2026-12-31, not built)

- Substance: the F-1/F-2/F-3 trust-model findings on the binding writer
  (ai-security provenance, from the #515 gate) plus the `bindingProof`
  HMAC redesign held by `578c2f90` "for its own PR". The redesign
  (+573 lines) is preserved at the `sdlc-bind-writer` branch-history tip
  `a3dcd869`; `bindingProof` does not exist on current main.
- Starting point: extract the redesign from `a3dcd869` onto a fresh
  branch off current main and land it green end-to-end (it broke the
  anchor, bound/find and archive contracts last time — those contracts
  are the acceptance bar).
- Open scoping question for PR-2: whether future owner-web merges need a
  designed retroactive-binding mechanism (§1's gap). Not needed for
  #515 itself (owner disposition above).
