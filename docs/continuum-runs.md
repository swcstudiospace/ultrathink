# Continuum runs

A continuum run is a graph of work that survives being killed. Every step is on disk before it takes
effect, so running it again picks up where it stopped. This is the runtime of ADR-0029. Planning
(phase 212) moves onto it next; nothing uses it yet.

The CI review loop follows the same rules with its own store: a CI runner's disk goes with the job, so
its rounds are kept in the pull request. See [Review continuum](review-continuum.md#when-a-review-job-is-killed).

## Use it

```ts
import { runGraph } from "../src/continuum/graph-run.ts";

const outcome = await runGraph({
	dir: join(stateDir, "runs"),
	runId: "owner/repo#7@abc123",
	nodes: [
		{
			id: "review-1",
			title: "Review round 1",
			owner: "review",
			run: ({ effect }) => effect("model", () => askReviewer(), { repeatable: true }),
			next: (result) => ((result as Review).score < 5 ? [fixNode(1)] : []),
		},
	],
});
```

To resume, call `runGraph` again with the same `runId` and the same graph. There is no separate resume
call. `readRun(dir, runId)` in `src/continuum/run-journal.ts` gives the state of a run without taking
its lock.

| Part | What it does |
|---|---|
| `run(context)` | Does the node's work and returns a JSON result. After an interruption it runs again from the top, and effects that finished return their recorded value. |
| `context.effect(name, perform, options)` | Does one thing outside the process. The intent is recorded before it and the value after it. |
| `next(result)` | Returns the nodes that follow. This is how a cycle is written: another attempt is a new node, never a step back. It must depend only on the result. |
| `needs` | Nodes that must land first. Their results are in `context.inputs`. |
| `concurrency` | Most nodes working at once. |
| `signal` | Stops the run in order. Killing the process is also safe. |
| `release` | Held nodes to try again. |

## Effects that may have happened

A crash between the intent and the receipt leaves one question open: did it happen? Say how to answer it.

| Option | Use it for | On resume |
|---|---|---|
| `repeatable: true` | Reads and model calls | Runs again |
| `recover: (key) => ...` | Commits, pushes, comments | Looks for the earlier attempt. Returns its value, or `undefined` to run it |
| neither | Anything nobody can check | Holds the node for a person |

An effect that throws is treated the same way, because an error such as a timeout does not say whether
it happened. `perform` and `recover` get a key that stays the same for every attempt. Leave it where
`recover` can find it, for example in a commit trailer or a comment marker.

## Held, never failed

A run ends as `landed` or `held`.

- **Interrupted.** The process stopped or was killed under the node. The next run resumes it.
- **Failed.** The work threw. The reason is recorded, nodes that do not need this one still finish, and
  it runs again only when its id is in `release`.

## The log

Each run has one file in `dir`, readable only by its owner, with one entry per line. An entry has a
position, a stable id, a time and a checksum that also covers the entry before it.

| Situation | What happens |
|---|---|
| The same event is recorded twice | The second one changes nothing |
| Another live process has the run | `RunBusyError`. A dead process loses its lock at once |
| The last line was cut off | It was never acknowledged, so it moves to `<log>.torn-...` and the run goes on |
| Any other line is damaged | The whole file moves to `<log>.corrupt-...` and the run stays closed with `RunLogError` |
| The entry comes from a newer version | `RunLogError`, and the file is left alone |
| The graph changed since the log was written | `RunLogError`. A changed plan is a new run id |

To reopen a run after damage, restore a good copy at the original name, or remove the `.corrupt-` file
to start the run from nothing, which repeats its effects.

The log holds results in full, so keep secrets out of them.

## How it is built

`run-log.ts` writes and checks the file. `run-journal.ts` says what the entries mean: it folds them through
the kernel phase machine, and refuses an event the kernel refuses before anything is written.
`kernel/graph-run.machine.ts` holds the XState actors: one for the graph, one for each node with work to do,
and an invoked promise actor for that work. An actor records a transition in the action that makes it, so
when the write fails the actor has not moved. Actor snapshots are not stored. The log is enough to build the
actors again.
