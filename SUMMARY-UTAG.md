# SUMMARY - U-TAG (Wave 2, P-SPE-23): adaptive XML tag spawning grammar + validation gate

- Programme: Ultrathink GoT×ToT + XML tagging upgrade (P-SPE-23), Wave 2, unit U-TAG
- Enhancements: (4) SPE-47655 spawning grammar, (5) SPE-47656 validation gate
- Baseline: origin/main `290ceaff0723dd32836c9f8797a2c956b6ffad6c` (P-SPE-21 PR #502 merged; the local clone's
  HEAD was the pre-merge `3fe7e7b3`, origin/main confirmed by `git fetch origin` + `git rev-parse origin/main`)
- Branch: `wave2/u-tag`, fresh worktree from origin/main. No edits to `src/ship/`, `src/think/`,
  the connector `bin/`, or `.gsd/`/`.planning/` state.

## Per-enhancement outcome

### (4) Spawning grammar - DONE
`src/uplift/prompt.ts` now carries the GRAMMAR §3 rule set instead of the single spawning sentence:
the 8 content types with their spawn triggers and nesting parents (mid-spec, content-triggered
spawning; duplicate-spawn forbidden), the §4.1 shared FSM vocabulary used exactly (state,
transition, guard, entry action, exit action, phase, wave - with the §4.2 form: state names are
`name` attribute values, every TRANSITION carries exactly one GUARD), hoisting rules for
ambiguities/constraints (§3.5/§3.8), the §3.7 data-flow pattern `<SOURCE>_TO_<DESTINATION>_FLOW`
under the destination surface (D-G2: as specified; property P-P4 stays inactive until ratified),
nesting discipline target 3-4 / cap 4 with promote-to-surface as the escape hatch (D-G3), generic
containers forbidden (W2), and vocabulary discipline (§6: reuse-before-coining against the new
registry, one concept one tag, no singular/plural doublets). Per §9's binding sequencing rule, the
prompt change and the validator's skeleton promotion (§7.2) land in this same PR:
ASSUMPTIONS/AMBIGUITIES/OUT_OF_SCOPE are now hard-required in both the prompt text and the grammar
validator (D-G4: present-and-possibly-empty, except research AMBIGUITIES asserted non-empty by P-R1).

`src/uplift/tag-registry.ts` (new) is the D-G1 coined-tag registry: a single checked-in registry
file beside the grammar, amended by PR - core skeleton, FSM vocabulary, and the per-type
registered tags drawn from GRAMMAR §3/§4 and the forensic 212-tag union, each with its content
type and root-placement rule, plus the forbidden generic containers and the singular→plural
doublet map.

### (5) Validation gate - DONE
`src/uplift/grammar.ts` (new) validates the CANONICAL SPEC RECORD (root intact, §2) - never the
rendered plan text. Four checks (§7): parse (well-formedness; a root-stripped fragment fails with
the dedicated `no_root` line so the F6 mistake is diagnosable), skeleton (§7.2 core as amended by
D-G4), nesting (depth cap 4, orphan-spawn placement, FSM integrity - dangling from/to, exactly one
GUARD; the §4.2 FSM leaf elements GUARD/ENTRY_ACTION/EXIT_ACTION are exempt from the depth count
because the normative form places them at depth 5 by construction), duplicate-surface (sibling
duplicates + singular/plural doublets). Every failure is one line in the §7.5 normative format
naming the offending tag and its path. Warnings (`grammar_extension_proposed`,
`generic_container`, `grammar_stamp_missing`) are returned separately and do not fail the spec
(D-G6: session record only - this module returns them; no plan-record field is written).
`repairSpecOnce` is the exactly-one repair pass (§7.6): doublet normalisation, duplicate-sibling
merge, orphan re-nesting only when exactly one well-formed surface candidate exists; it never
invents content (a `missing_child` is never repairable) and the repaired record is re-validated in
full - a still-failing result is the rejection list.

`checkUpliftXml()` in `src/uplift/xml.ts` is deliberately NOT behaviour-changed: it has many
existing callers (host gates, fallback, chaos oracle) whose contract is the legacy 5-child
skeleton, and the grammar validator is the stricter gate layered at the same seam for canonical
records. This is recorded here rather than silently widening the legacy function.

Canonical record artefact (D-G5): `toCanonicalSpecRecord()` produces the repo-side artefact -
root intact, ORIGINAL code-owned via `ensureOriginal()`, `grammar="adaptive-tag-grammar/1"`
stamped on the root (V7), sha256 `specDigest`, and the sibling path form `state/<id>.spec.xml`
(`canonicalSpecPath`). The driver-side write of that sibling file lives in the connector `bin/`
driver (P-SPE-22's surface) and is DEFERRED to the joint P-SPE-22 schema change, with this
evidence: the only writer of `state/<id>.*` session files is `bin/ultrathink-loop.py`
(`emit_planned`), which this unit is forbidden to edit.

## Files changed
- `src/uplift/prompt.ts` - spawning grammar transcription (enhancement 4)
- `src/uplift/tag-registry.ts` - NEW: coined-tag registry (D-G1)
- `src/uplift/grammar.ts` - NEW: parser, validator, `repairSpecOnce`, canonical-record production
- `src/uplift/grammar.test.ts` - NEW: property acceptance (§8.1), malformed fixture (§8.2), baseline regression
- `src/uplift/fixtures/baseline-specs.json` - NEW: the 10 forensic sessions (FORENSIC §2.5) reduced to session id + distinct-tag list only. The full fragment text is deliberately NOT committed: it exposed extensive internal programme architecture and operational detail far beyond what the distinct-tag-count regression test needs, so text is omitted entirely (not merely artefact-redacted) and the test synthesises a placeholder element per tag; distinct-tag counts unchanged
- `SUMMARY-UTAG.md` - this file
- `.muse-review-artifacts/shadow-1.json` through `.muse-review-artifacts/shadow-6.json` - STALE shadow-review artifacts for superseded heads (F-11 round-1 correction): an explicit tombstone for shadow-1 IS committed - `.muse-review-artifacts/` is otherwise gitignored (`*` with a `!shadow-1.json` exception; bot-written artifacts are never committed) and this PR replaces the stale signed shadow-1 (for superseded PR #510 head aa9a2b2, containing signature/spend/stage runs) with that tombstone (explicit null `briefHash`/`verdict`/`incumbentScore`/`panelScore` plus the superseded-head reason), so the deletion stays auditable in-repo rather than silent; shadow-2..6 simply have no committed files. None is evidence for the current head and none must be cited for score/signature/spend. Consumer contract (F-9, F-13 round-1, corrected F-11 round-1): a missing artifact file means no evidence - external tooling must treat absence (or the committed shadow-1 tombstone) as an error, never as `{}` empty/zero evidence; no in-repo code parses these artifacts as evidence (`src/ship/ci-suites.ts` regenerates `shadow-<round>.json` per run outside the committed tree, and tests assert only the artifact filename); current-head evidence is regenerated per head by the shadow-review tooling outside the committed tree, never committed as a stale artifact

## Property results per request type (§8.1)
All asserted in `grammar.test.ts` over benchmark specs per type (13 tests, all pass):
- Universal P-U1-P-U6: PASS for build/fix/research/change/programme specs (parse, root matches
  type, corr + grammar stamps, no orphan spawns, depth ≤ 4, no duplicates/doublets, no generics).
- Build: P-B1/P-B2/P-B3 PASS. Fix: P-F1/P-F2 PASS. Research: P-R1/P-R2 PASS.
  Change: P-C1/P-C2 PASS. Programme: P-P1/P-P2/P-P3 PASS; P-P4 INACTIVE (D-G2 unratified -
  the `_FLOW` form is asserted as shape only).
- P-U7 fit-to-data differential: PASS (cross-type symmetric difference beyond the core is
  non-empty; two build specs on different surfaces each name their own surface).

## Malformed fixture (§8.2) - catch evidence
Validator output on the fixture (unclosed surface, missing AMBIGUITIES, root-spawned
CURRENT_STATE, duplicate MARKETING_WEBSITE, TRANSITION to undeclared ARCHIVED):
```
GRAMMAR/parse/malformed: <KATALYST_ENGINE_3D> at /BUILD_PROMPT/KATALYST_ENGINE_3D &mdash; element not closed before </BUILD_PROMPT>
GRAMMAR/skeleton/missing_child: <AMBIGUITIES> at /BUILD_PROMPT &mdash; grammar-required core child absent
GRAMMAR/duplicate/duplicate_surface: <MARKETING_WEBSITE> at /BUILD_PROMPT &mdash; second sibling section with this tag; merge into the first
GRAMMAR/nesting/orphan_spawn: <CURRENT_STATE> at /BUILD_PROMPT/CURRENT_STATE &mdash; spawned tag at root; belongs under its surface (GRAMMAR §3)
GRAMMAR/nesting/fsm_dangling_transition: <TRANSITION> at /BUILD_PROMPT/MARKETING_WEBSITE/TRANSITIONS/TRANSITION &mdash; to="ARCHIVED" names no declared STATE
```
`repairSpecOnce` repairs exactly (c) and (d)
(`merged duplicate sibling <MARKETING_WEBSITE>…`, `re-nested orphan <CURRENT_STATE> under <MARKETING_WEBSITE>`);
the re-run still fails on (a) parse/malformed, (b) skeleton/missing_child, (e)
nesting/fsm_dangling_transition, no `<AMBIGUITIES>` is invented, and the spec is rejected with
that list.

## Baseline vs new numbers
- Parse: forensic baseline raw plan-text parse 0/10 (root stripped by render.ts). The committed
  fixture now carries only each session's distinct tags (full fragment text omitted - see the
  F-5 note under Files changed); the regression test reconstructs a placeholder element per tag,
  re-wraps them in a root element, and each such record parses standalone **10/10** with zero
  parse failures, and each spec's distinct-tag count reproduces FORENSIC §2.5 exactly
  (32/18/26/39/26/52/39/22/30/30, plus root + ORIGINAL from the re-wrap). Round-1 correction
  (F-11): the regression test also runs `validateSpecGrammar` on each re-wrapped baseline and
  asserts only zero *parse* failures plus well-formed failure lines - the baselines predate the
  grammar, so several legitimately fail full-gate checks (root-level generic/orphan sections,
  depth, skeleton). No claim is made that baseline-shaped records pass the new gate as-is.
- Contract compatibility (F-12): ASSUMPTIONS/AMBIGUITIES/OUT_OF_SCOPE are additive over the legacy
  five-child skeleton. `checkUpliftXml()` is presence-only (checks required children exist,
  ignores extra core sections), so models emitting the additional sections - empty if genuinely
  nothing to record - cannot be refused by existing host gates; the stricter grammar gate stays
  unwired from the live path until the joint P-SPE-22 change (Deferred item 3).
- Nesting: forensic measured fragment depth 2-3 (counted under a synthetic wrapper), i.e. 3-4
  counted on the canonical artefact (root = depth 1). That figure is retained as the historical
  forensic measurement only - the committed fixture is now text-free (tags only, no nesting), so
  it is no longer re-derivable from the fixture; new specs are held to target 3-4 / cap 4 by the
  validator.

## Verification receipts
- `bun test src/uplift/` - 364 pass / 0 fail (exit 0), including the 13 new grammar tests.
- `bun run check` (tsc --noEmit) - exit 0.
- `bun run lint` (biome, repo-wide) - clean, exit 0.
- `bun run test` (full suite) - 13,216 pass / 13 skip / 6 fail. All 6 failures are ~5 s timeouts
  in `src/host/grokbot.test.ts` (track bridge / answers / headless planner describes). That file
  passes standalone 64/64 on BOTH pristine origin/main (118 s) and this branch (168 s) - the
  failures appear only under full-suite load on this host and are not in this unit's surface;
  CI is the arbiter and is reported in the PR.

## Cross-unit note
Enhancement (9)'s FSM graph-state record (U-SHAPE, `src/think/`) must import the §4.1 vocabulary
from `src/uplift/tag-registry.ts` rather than re-deriving it (GRAMMAR §4.3). No `src/think/` file
was edited by this unit; no think/ hook was needed by the validator.

## Deferred items
1. Driver-side write of `state/<id>.spec.xml` - connector `bin/` (P-SPE-22 surface), deferred to
   the joint schema change (D-G5); repo-side production + digest surfacing is built here.
2. P-P4 / D-G2 ratification of the `_FLOW` pattern - pattern implemented as specified, property
   inactive until ratified.
3. Wiring `validateSpecGrammar` into the live uplift acceptance path (`src/uplift/run.ts`,
   `src/host/grokbot.ts`) - the validator is built and tested at the xml.ts seam; switching the
   live gate over changes refusal behaviour for every in-flight caller and should land with the
   P-SPE-22 joint schema/driver change, not inside this unit's file boundary.
4. Merge gate: merge only at Code Review 5/5 + all-green CI (see PR for the live gate state).
