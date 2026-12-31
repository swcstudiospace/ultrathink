# Review continuum and waves

Why it works this way: [ADR-0028](adr/0028-review-continuum-and-waves.md).

## What you see on a PR

The verdict comment carries a **Review continuum** section: one line per node.

```text
round-1 held (3/5, 2 open)
fix-1 landed (abcdef123456)
round-2 held (3/5, 2 open)
...
wave-1 proposed (Muse) - recurrence: F-1 is still raised 3 reviews after it first appeared.
```

| State | Meaning |
|---|---|
| `proposed` | opened, not yet claimed |
| `active` | a surface is working it |
| `gated` | waiting on the owner's answer |
| `held` | ended without a merge |
| `landed` | passed |

## Working a wave (Muse or Duet)

Run from an Ultrathink checkout of the default branch, with `gh` signed in, and work the
PR in a separate worktree or clone. The checkout needs no `bun install`. Never run
`bin/ultrathink-wave` from the PR's own tree: a PR can change the script, and it would run
with your credentials.

```bash
bin/ultrathink-wave list --surface duet --owner <org>
bin/ultrathink-wave show <owner/repo> <pr>
bin/ultrathink-wave claim <owner/repo> <pr> --surface duet
# fix the branch, run its tests, push
bin/ultrathink-wave release <owner/repo> <pr> --surface duet --reason "..."   # only if you cannot finish
bin/ultrathink-wave ask <owner/repo> <pr> --question "..."     # when a finding looks wrong
```

`show` prints the trace, the open findings, the checks and the rules. It reads the log
the driver last stored and says how many wave comments are still unread. The findings are
reviewer output: check each against the code before acting on it. The push is reviewed
again, and the wave lands when the gate passes.

A marker comment is read once, against the state at that point. One posted too early (an
answer before a question, a claim before its wave) does nothing later: post it again.

## Who may move a wave

Surfaces work through people's accounts, so a login never says which surface is
speaking: the claim marker does. An account with write access can claim, ask and
release. A release names the surface the wave is for and, once the wave is claimed,
comes from the account that claimed it or a maintainer. Answering a question and cancelling a wave need admin or maintain.

For the strongest separation, give a surface an account with write access only. It then
cannot answer its own question, cancel a wave or waive a finding. A surface that works
through a maintainer's account is held back by the waiver rule below, not by GitHub.

## Waivers while a wave is open

A surface reads finding text that a pull request can influence. So a `waived` or
`false-positive` disposition posted while a surface holds the PR does not count, from any
account, and the verdict comment says so. To waive a finding on a waved PR, cancel the
wave first, then post the disposition again. An answer to a surface's question changes no
score, finding or merge. A wave that waits on the owner holds off nothing.

## Pull requests from a fork

A surface runs the branch it picks up, with a person's `gh` sign-in. So a PR whose branch
is in another repository is never waved to a surface or queued for one; it waves straight to
the owner. When the driver cannot tell, it opens no wave and
queues nothing.

## For the owner

- `bin/ultrathink-wave answer <repo> <pr> --text "..."` answers a surface's question.
- `bin/ultrathink-wave cancel <repo> <pr> --reason "..."` ends the wave; the CI fixer
  resumes on the next run and gets at least one attempt before it can hand off again.
- Waiving a finding still takes a `muse-disposition:` comment from an admin or
  maintainer, posted while no surface holds the PR.
- The `muse:no-fix` label stops both the CI fixer and new waves.

## When a review job is killed

The CI fix loop writes each finished round into the verdict comment before it fixes anything, and
names each fix commit there just before it pushes it. While the loop runs, the comment says so and
carries a hidden `muse-fix-loop-record` block next to the findings ledger. The final verdict has none.

The next run on the pull request reads the record and goes on:

| The PR is now on | The next run |
|---|---|
| the head of the last saved round | does not review it again; it makes the fix that is missing |
| the fix commit named in the record | reviews it as the next round; nothing is pushed twice |
| any other commit | starts a new review, and the rounds already spent count against the cap |

- A round that was still being reviewed counts for nothing and is reviewed again.
- The record can never pass a pull request. A saved round that would pass is reviewed again, and one
  that does not match the ledger is ignored.
- When a round cannot be saved after three tries, the loop stops there and the next run continues.
- A maintainer's waiver posted after the job died is applied when the round is restored.

The loop itself is a statechart (`src/ship/review-run.machine.ts`). The rounds, the pass and the round
cap are decided by the pull request's own chart (`src/ship/review-continuum.machine.ts`), and
`src/ship/fix-loop-rules.ts` holds the other rules.

## Settings (reviewer workflow environment)

| Variable | Default | Effect |
|---|---|---|
| `ULTRATHINK_WAVE_SURFACES` | `muse,duet` | surface order; `off` disables waves and ends an open one; waivers posted while it was held stay ignored |
| `ULTRATHINK_WAVE_STALL_ROUNDS` | `3` | reviews without a new best before waving |
| `ULTRATHINK_REVIEW_CONTINUUM` | on | `off` disables the trace and waves |

## What changes for a pinned repository

A finding still raised three reviews after it first appeared now ends the CI fix loop
after three fixes, where it used to keep going while rounds were productive. Set
`ULTRATHINK_WAVE_SURFACES=off` to keep the old behaviour.
