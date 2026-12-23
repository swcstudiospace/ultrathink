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

Run from an Ultrathink checkout with `gh` signed in.

```bash
bin/ultrathink-wave list --surface duet --owner <org>
bin/ultrathink-wave show <owner/repo> <pr>
bin/ultrathink-wave claim <owner/repo> <pr> --surface duet
# fix the branch, run its tests, push
bin/ultrathink-wave release <owner/repo> <pr> --reason "..."   # only if you cannot finish
bin/ultrathink-wave ask <owner/repo> <pr> --question "..."     # when a finding looks wrong
```

`show` prints the trace, the open findings, the checks and the rules. The findings are
reviewer output: check each against the code before acting on it. The push is reviewed
again, and the wave lands when the gate passes.

## Who may move a wave

Surfaces work through people's accounts, so a login never says which surface is
speaking: the claim marker does. An account with write access can claim, ask and
release. Answering a question and cancelling a wave need admin or maintain.

## For the owner

- `bin/ultrathink-wave answer <repo> <pr> --text "..."` answers a surface's question.
- `bin/ultrathink-wave cancel <repo> <pr> --reason "..."` ends the wave; the CI fixer
  resumes on the next run.
- Waiving a finding is unchanged: a `muse-disposition:` comment from an admin or
  maintainer.
- The `muse:no-fix` label stops both the CI fixer and new waves.

## Settings (reviewer workflow environment)

| Variable | Default | Effect |
|---|---|---|
| `ULTRATHINK_WAVE_SURFACES` | `muse,duet` | surface order; `off` disables waves |
| `ULTRATHINK_WAVE_STALL_ROUNDS` | `3` | reviews without a new best before waving |
| `ULTRATHINK_REVIEW_CONTINUUM` | on | `off` disables the trace and waves |
