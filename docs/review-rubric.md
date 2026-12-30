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

Fix rounds bind to finding ids: the fixer is handed the ids it must address.
A finding counts as addressed only on evidence, never because a review stopped
mentioning it. Three conditions must hold: the reviewed head differs from the
head that raised it (rounds restart at 1 on every CI run, so the head is what
separates a fresh review from a repeat); the cited line lies in a range that a
`git diff -U0` between the two heads removed or rewrote (a pure insertion
removes no line and never counts, so a guard added above a flagged line needs
an owner resolution); and the review no longer raises the finding. A finding
that cites only a file clears on any change in that file; one that cites no
file is never auto-addressed (a human waives or disposes of it). Whitespace-only
edits produce no hunk (`git diff -w`) and never clear a finding; a comment-only
edit on the flagged line does count (no language-aware filtering), so a clear
still depends on the review dropping the finding. Identity
across rounds is
path + kind + the finding's opening text (the line number is not part of
identity; fixes move lines). A disputed finding is not auto-addressed by
disappearing from a later round; a dispute is settled by a human
disposition, not by silence.

Each review is told which notes earlier reviews left, and can name one by id
instead of raising it again in new words. Two things follow.

A second kind of evidence closes a minor note or nit whose fix is not on the
cited line: the reviewer names the note and quotes one line that fixes it, and
the driver checks that the diff since the note was raised added exactly that
line to the file the note cites. Short and comment-only lines do not count.
Majors, blockers, security findings and deterministic-stage hits never close
this way: they keep the cited-line rule or need a maintainer. A reviewer that
says nothing about a note closes nothing. The check proves the line is new,
not that it fixes the problem, which is why it stops at minor.

A note a maintainer waived or marked false-positive stays closed when it is
raised again in identical words while the code it cited is unchanged; once the
file has changed, only within 20 lines of the note, and never for a blocker or a
security finding. A reworded repeat that
names the note is dropped only while the cited file is untouched, and never
when it is a blocker or a security finding, has another kind or a higher
severity, or sits more than 20 lines away. Naming an open note follows the same
20 lines. The verdict lists every dropped repeat.

The ledger of a PR's findings is stored in the PR's living verdict
comment (base64 JSON in an HTML comment at the foot of the comment), so it
persists across driver runs with no separate store. A large ledger is
stored gzipped, so the comment stays under GitHub's size limit. Located findings are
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
