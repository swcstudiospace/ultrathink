# Continuum runs

A continuum run is a graph of work that survives being killed. Every step is on disk before it takes
effect, so running it again picks up where it stopped. This is the runtime of ADR-0029. Planning
uses it.

The CI review loop follows the same rules with its own store: a CI runner's disk goes with the job, so
its rounds are kept in the pull request. See [Review continuum](review-continuum.md#when-a-review-job-is-killed).
The GSD phase loop has its own statechart and events in the same log format. See
[Harness FSM](fsm-harness.md#persistence-and-recovery).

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

## Planning

The prompt hook and the omp extension plan inside a run (`src/claude/resumable-planning.ts`). It has one node, and
each model call is an effect: the uplift, the graph, every branch and selection of a fill, the clarifier and the second
uplift. An answer is on disk before the planner uses it. When a plan dies, sending the same prompt again (or omp's own
relaunch) runs the planner from the top, and every question that was answered is answered from the log. The rest is
asked. Because the answers are the same, so are the graph and its id, and rows already in the tracker are adopted.

Unfinished runs are in `<state directory>/planning-runs/`. A finished plan removes its run. The
first prompt of a session can also be finished from a new session. These rules keep an old
answer out of a new plan:

| Changed | What happens |
|---|---|
| Prompt, directory, host, engine or model, skill, configuration | Another run, so nothing is reused |
| The last 1,500 characters of the conversation before the prompt, or the session once there is one | Another run. The unanswered prompt itself in the transcript does not count |
| A prompt template, in a new release | The question no longer matches, so it is asked again |
| The code that reads an answer | The answer is kept as the model wrote it and is read again |
| A day has passed since the last answer | The run is removed |
| Two resumes in a row ended without a new answer | The run is removed, in case a stored answer is what stops it |

The log cannot stop a plan. If it is damaged, locked by another process or cannot be written, the planner asks the model
directly and the plan goes on without it. A plan that `claude.budgetMs` cut short is delivered as before and keeps its
run, so sending the prompt again completes it.

Lookups, the knowledge base and Jev checks are not stored. They run again.

### The hosted planner

`services/ultrathink` plans through the same code, with these differences:

| | Hooks and omp | Hosted planner |
|---|---|---|
| Where the answers are | `<state directory>/planning-runs/`, shared | `jobs/<sessionId>.answers/`, one directory for each session |
| Who can reuse them | A new session too, for its first prompt | Only the same session with the same request, for the principal that began it or an owner |
| When they go | A finished plan, or a day | The job ends or is cancelled, or the retention period of the job ends |
| An answer with secret-shaped text in it | Stored | Not stored. A resumed plan asks for it again |

A plan whose service stopped has the status `held`. Send the same request with the same `sessionId` to resume it.

## How it is built

`run-log.ts` writes and checks the file. `run-journal.ts` says what the entries mean: it folds them through
the kernel phase machine, and refuses an event the kernel refuses before anything is written.
`kernel/graph-run.machine.ts` holds the XState actors: one for the graph, one for each node with work to do,
and an invoked promise actor for that work. An actor records a transition in the action that makes it, so
when the write fails the actor has not moved. Actor snapshots are not stored. The log is enough to build the
actors again.
