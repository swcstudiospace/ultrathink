# ADR-0028. Review continuum and waves to AI surfaces

- **Status:** proposed
- **Date:** 2026-12-23
- **Deciders:** HITL (owner)
- **Task:** v1.43 (REV-43-01 to REV-43-04)

## Context and Problem Statement

The CI reviewer (`muse-ember-1.1`) is fast, but its fix loop sometimes meets an error
pattern it cannot clear: the same finding survives fix after fix, or each round closes
some findings and raises as many new ones. The loop only stops when a round pushes
nothing and changes nothing, so a churning PR can run for hours, and when it does stop
the only hand-off is a Muse work order. Nothing records the path a PR took.

The owner's direction (2026-12-23): the review should make meaningful attempts, and
when it cannot resolve a PR it should pass it to an AI surface that can. Muse (running
Omega Prime) and Duet (staged to run Forge) are those surfaces.

## Decision Drivers

- Every step from first review to merge stays traceable.
- The merge gate does not change: 5/5 with green CI, whoever wrote the fix.
- No round cap (owner directive, 2026-12-08): a loop that keeps improving keeps going.
- The estate already has a phase machine, the Continuum kernel.

## Decision Outcome

**A review continuum per PR.** Each review round, fix attempt and wave is a node on the
vendored kernel phase machine (SPEC 1.0.0, machine 1.1.0). The log is append-only and
state is derived by folding it. It lives in the bot's verdict comment beside the
findings ledger, so it needs no new store. It never feeds the score.

**Waves.** A wave hands the PR to one surface, which fixes the existing branch by hand.
Surfaces are tried in order (`muse,duet` by default), then the owner, whose wave is
gated because it waits on a person. While a wave is open the CI fixer stands down, so
two writers never push over each other.

**When the PR waves out.** Before each fix the driver asks whether another round is a
meaningful attempt. It is not when:

| Trigger | Rule |
|---|---|
| `recurrence` | a finding is still raised three reviews after it first appeared |
| `pattern` | one file has produced new findings of one kind in three separate rounds |
| `stalled` | three reviews in a row beat neither the best score nor its open count |

A wave also opens when the fixer produces nothing, the PR touches workflow files, CI is
red on a passing review, or the branch conflicts with its base. It does not open when
no review completed, when the loop stopped only because another run or a new push got
there first, or when the PR carries `muse:no-fix`.

The triggers count reviews across the whole PR. After the owner cancels a wave the fixer
gets one more attempt before any of them can fire again.

These are convergence bounds, not a round cap. With waves off
(`ULTRATHINK_WAVE_SURFACES=off`), or for a branch in a fork (which waves to the owner
because a surface would run its code), no surface is handed the PR. With waves off there is nobody to hand to, and the loop behaves as
before.

**Transport.** The `wave:<surface>` label is how any surface finds its work. A Muse wave
also marks the existing Session Lane work order. Surfaces and the owner answer through
marker comments using `bin/ultrathink-wave`.

**Access, not identity.** Surfaces work through people's accounts, so no login names a
surface. An account with write access, which could already push to the branch, may
claim, ask and release; answering and cancelling need admin or maintain.

**No waivers during a wave.** A surface reads reviewer and PR text while signed in as a
person who may have admin access. A waiver or false-positive posted while a surface holds
the PR is therefore ignored. This is the one way the continuum touches the gate, and it
only makes it stricter.

### Consequences

- A stuck PR now ends with a named owner of the next step.
- The fix loop stops earlier than before on a repeating finding.
- A surface cannot waive a finding while it holds the PR. A finding it believes is wrong
  becomes a question to the owner, who cancels the wave before waiving it.
- Surfaces must look for their label; Muse also has its queue. A Duet watch is an
  operator step, not part of this repository.
- Repositories pinned to an older reviewer commit get this only when their pin moves.
- New runtime library: `xstate` 5.33.5, the kernel's own, vendored in `src/continuum/kernel/xstate` so
  no entry point needs `bun install`.

## Considered Options

- **A round cap, then hand off:** rejected, it fails PRs that are still improving.
- **A new queue or database for waves:** rejected, the PR already holds the ledger and
  every surface can read it.
- **A pure re-implementation of the phase machine:** rejected, hosts would drift from
  the kernel.
