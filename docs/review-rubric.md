# Muse Review rubric and findings model

Status: rubric **v2**, in force from the Greptile-Parity Phase 4
amendment. The rubric is versioned in code (`RUBRIC_V2` in
`src/ship/findings.ts`). **Rubric changes are owner-only**: any change
to a value in this document or in `RUBRIC_V2` is a rubric change, lands
as its own PR, and bumps the version. No change may be made to make a
specific review pass.

Amendment history: **v1** (Phase 2) defined the arithmetic and the
findings model with `incumbent` as the only required stage. **v2**
(Phase 4) changes no arithmetic value; it extends the required-stage
roster to the stages that now run in the driver - `incumbent`, `sca`,
`opengrep`, `ai-security` - so a security stage that did not run caps
the driver score at 4 and is disclosed, exactly like any other required
stage.

## Findings

A finding is a record, not a sentence in a comment. Fields:

| Field | Meaning |
| --- | --- |
| `id` | Stable per PR (`F-1`, `F-2`, ...), allocated by the driver, never reused within the PR. |
| `repo`, `pr`, `head_sha` | Where the finding lives and the head it was most recently raised against. |
| `kind` | `correctness`, `security`, `runtime`, `optimisation`, `simplification`, `pattern-consistency`, `test-quality`. |
| `severity` | `blocker`, `major`, `minor`, `nit`. |
| `provenance` | The stage that produced it: `incumbent`, `panel:<lens>`, `opengrep:<rule-id>`, `sca:<advisory-id>`, `ai-security`, `trex`, `human`. |
| `location` | `path`, `line_start`, `line_end`, `side`, when the producer can point at code. |
| `title`, `body` | A one-line title and the full text. The full text is stored in the record; summary renderings never replace it. |
| `evidence` | Code citation, rule match, advisory, reproduction, or reasoning chain, when the producer has one. |
| `disposition` | `open`, `addressed` (with the round, and the fix commit when known), `disputed`, `waived` (with owner and reason), `false-positive` (with evidence). |
| `round_raised`, `round_resolved` | The review rounds that raised and resolved the finding. |
| `rubric_version` | The rubric the finding is scored under. |

Fix rounds bind to finding ids: the fixer is handed the ids it must
address, and a finding counts as addressed only when a fold carries
evidence it no longer reproduces: the fold reviews a different head
than the finding was raised on, per-head diff evidence shows the
change since it was raised touched the finding's file, and the fold
no longer raises it. Severity gate: blocker, major and security-kind
findings require a later round, so a same-round fold of a fresh run
seeded from the prior verdict comment never clears them - a
cosmetic/comment-only touch to its file plus one reviewer miss cannot
launder them; they clear only when a later round no longer reproduces
them on a moved head whose net diff touched the flagged lines/hunks
(not merely the same file) AND a ranges channel was supplied with an
overlapping '-' hunk (F-17); touched-file evidence alone never suffices
for high-stakes findings, and never suffices for any located finding
when a ranges channel is supplied (F-14/F-15),
or by an explicit human
waived/false-positive disposition. Minor and nit non-security
findings likewise require a later round: a same-round fold never
clears any located finding on touched-file evidence alone. The
cross-run latch (SPE-47514) resolves through the driver's bounded
in-run verification fold for minor/nit non-security findings only.
The synthetic refold carries no new review, so blocker, major and
security-kind findings NEVER clear through it (content-blind '-'
overlap alone is not proof of a patch); they clear only in a real
later round that re-reviews the moved head, on the same evidence
gate. Semantically neutral edits produce no '-' evidence: a change
block whose token stream (whitespace and trailing comments removed)
is unchanged - with block-comment state carried across lines and
hunks, change blocks not flushed on hunk headers, and line reorders
treated as neutral - and blank/whitespace-only deletions, are
suppressed in `touchedRangesFromPatch`, so a cosmetic edit cannot
launder a finding through the refold or a real round.
Unlocated findings have no file evidence to fold on and fail closed
at every severity in any evidence-supplied fold; path-only findings
likewise fail closed. A finding the
fold re-raises stays open; a finding covered by a waived or
false-positive disposition is not resurrected by the fold. The
verdict comment records how many findings it addressed. A caller
that supplies ANY evidence channel gets fail-closed behaviour: a
later round with no touched-file evidence for the finding's own
head clears nothing - a cosmetic commit that leaves the finding's
file untouched, followed by a reviewer miss, never addresses it,
and any fold over the same head clears nothing. Ranges evidence is
per-head and required for every located severity when supplied for
the finding's head: a present entry (including the empty entry the
driver records on patch-fetch failure) with no overlapping hunk
fails closed, and only old-side ('-') ranges in raised-head
coordinates can overlap a stale flagged line ('+' new-side ranges
are in shifted current-head coordinates); ranges evidence never
substitutes for a missing per-head touched-path entry, and union
ranges never supply evidence alongside any supplied path channel.
A path-only finding (path with no line) has no flagged line to
overlap: for blocker/major/security it never auto-addresses on any
comparable hunk in its file (an unrelated edit plus a reviewer miss
is not evidence); minor/nit non-security path-only findings likewise
never auto-address on any comparable hunk or touched-path evidence
in any round or channel - with no flagged line, no hunk overlap can
evidence that the flagged code changed. '+' insertion anchors prove only proximity,
not that the flagged code changed, and a dead/no-op insertion is
indistinguishable from a real guard by ranges alone: anchors never
count for any finding in any round (F-12/F-14), nor in the synthetic
verification fold (the `excludeInsertionAnchors` flag on
`reconcileRound` marks the synthetic case). A
LEFT-side (base-anchored) finding carrying a line likewise never
auto-addresses: its line is in base coordinates, unmapped through
the PR diff and therefore incomparable to raised-head '-' ranges,
so it requires a manual waived/false-positive disposition in every
channel (ranges, touched-path-only, or legacy opt-in alike); a
path-only LEFT finding likewise never auto-addresses, per the
path-only rule above. The synthetic verification fold refolds strictly later than
every open finding's round raised, not at a hardcoded round 2. A caller
that supplies NO evidence channel at all is fail-closed by default;
the legacy rule (later round on a moved head addresses on
non-reproduction) applies only on explicit opt-in. The shipped
driver always supplies evidence, so it is always fail-closed.
Unlocated findings have no file to touch:
blocker/major/security unlocated findings never auto-address by
disappearance, and unlocated minor/nit findings fail closed when
evidence is supplied (legacy opt-in only).
Identity across rounds is path + kind + the finding's opening text (the
line number is not part of identity; fixes move lines). A disputed
finding is not auto-addressed by disappearing on any head; a dispute is
settled by a human disposition, not by silence.

The ledger of a PR's findings is stored in the PR's living verdict
comment (base64 JSON in an HTML comment at the foot of the comment), so it
persists across driver runs with no separate store. Located findings are
also posted as line-level review comments; the ledger records the comment
id so a finding is never posted twice.

Defaults when a producer supplies no usable value: severity `major`, kind
`correctness`. The incumbent reviewer is prompted for both on every
finding, so the defaults are a fallback.

A deterministic-layer finding (Opengrep, SCA) cannot be deleted or
downgraded by the AI layer; the AI layer may only annotate it. (Phase 4
builds those layers; the rule is recorded here because the model enforces
it: dispositions are recorded with their author, and the driver never
rewrites a finding's severity.)

## Scoring (driver-computed, rubric v2)

The score is computed by the driver from the open findings. The reviewer's
own score is recorded as data and is never an input to this arithmetic.

- Start at 5.
- Each open **major**: −1.
- Each open **minor**: −0.5, with the total minor deduction capped at −2
  (the volume cap: the fifth open minor and beyond cost nothing further).
- Any open **blocker**: the result is capped at 2.
- **Nits** are counted and listed, never scored.
- Stage completeness: 5/5 requires every required stage to have actually
  run. A required stage that did not run caps the result at 4 and is
  disclosed on the verdict. Rubric v2's required stage list is
  `incumbent`, `sca`, `opengrep`, `ai-security` (v1 required only
  `incumbent`; the roster grows by rubric amendment as stages land).
- The result is floored at 0.
- Findings counted are those open for scoring: disposition `open` or
  `disputed`, plus `waived` / `false-positive` dispositions recorded
  without a reason (an unreasoned waiver does not resolve a finding).

It follows that 5/5 requires zero open findings at minor-or-above and all
required stages run. Any reader can recompute a verdict's driver score
from the finding list on the same comment; the verdict shows the counts
and any caps applied.

## Shadow mode

From the Phase 2 landing, the driver score is computed and recorded on
every review, and shown on the verdict comment next to the incumbent
score. Merge decisions stay on the incumbent rule (the reviewer's
self-assessed score, as before) until Phase 7 flips enforcement per
stage, on calibration-harness evidence. Reports and verdicts must always
say which score decided.
