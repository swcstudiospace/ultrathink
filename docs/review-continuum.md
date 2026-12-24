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
PR in a separate worktree or clone. Run `bun install --frozen-lockfile` in that checkout
first: the review continuum needs `xstate`. Never run `bin/ultrathink-wave` from the PR's own
tree: a PR can change the script, and it would run with your credentials.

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

## The fix loop as a statechart

The CI driver runs the review -> fix -> review cycle as an XState statechart
(`src/ship/muse-fix-machine.ts`) with the fixer and the reviewer as actors. The local ship
CLI drives the same rules (`src/ship/fix-loop-rules.ts`) with a plain loop, so a plugin
install still needs no `bun install`.

```text
judging -> fixing -> checking -> reviewing -> judging
                              any stop -> settled
```

## The progress collapse

Before each fix, two branches are weighed: `fix` (another round) and `hand_off`. They start
at 3 to 1 in favour of fixing. The rounds so far are the evidence: the change in findings
and score, and how many rounds in a row set neither a new best score nor a new low finding
count. The heavier branch wins, a tie goes to `fix`, and the same rounds always give the
same answer. The job log carries one line per decision:

```text
muse-ci: round 5 collapsed to hand_off (fix 43%, hand_off 57%; stalled; shadow)
```

In `shadow` (the CI default) nothing changes. With `ULTRATHINK_COLLAPSE=enforce` a
`hand_off` ends the fix loop, and the PR escalates as any other convergence stop does. It is
not a round cap: a new best resets the count.

## Settings (reviewer workflow environment)

| Variable | Default | Effect |
|---|---|---|
| `ULTRATHINK_WAVE_SURFACES` | `muse,duet` | surface order; `off` disables waves and ends an open one; waivers posted while it was held stay ignored |
| `ULTRATHINK_WAVE_STALL_ROUNDS` | `3` | reviews without a new best before waving |
| `ULTRATHINK_REVIEW_CONTINUUM` | on | `off` disables the trace and waves |
| `ULTRATHINK_COLLAPSE` | `shadow` | `enforce` lets a `hand_off` collapse stop the fix loop; `off` asks nothing |

## What changes for a pinned repository

A finding still raised three reviews after it first appeared now ends the CI fix loop
after three fixes, where it used to keep going while rounds were productive. Set
`ULTRATHINK_WAVE_SURFACES=off` to keep the old behaviour.
