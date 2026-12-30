---
name: ultrathink-duet
description: Plan a request with ultrathink on the user's own server from Claude Duet or another cloud session that has no prompt hook and reaches the server through a connector that runs commands. Use for /ultrathink-duet or /ultrathink followed by a request in such a session, to check, resume or cancel a run, or to pass on the user's answers. Do not use in Claude Code, Omp, Muse or another host where the ultrathink hook already plans the prompt.
---

# ultrathink-duet

You are in a cloud session. The code and the model login are on the user's server, and you run commands there through their server connector. `bin/ultrathink-duet` in the ultrathink checkout on that server does the planning. It keeps the state, so a run outlives your session: all you need is its id.

Below, `UT` is `<ultrathink checkout>/bin/ultrathink-duet`. If you do not know where the checkout is, look for a folder named `ultrathink` or `claude-ultrathink` beside the user's projects, or ask. Do not clone another copy.

## Plan a request

1. Write the user's request word for word to a new file on the server with the connector's file tool, outside the project folder, for example `/tmp/ut-request-<random>.txt`. Do not put the request on a command line.
2. Start the run in the background:

   ```sh
   UT start --project <project folder> --request-file <file> --detach
   ```

   Add `--host muse` or `--host claude-code` when the user says whose model should plan. The one JSON line that comes back holds `runId`. Tell the user the id at once. `"existing": true` means that this request is already being planned here: use that run.
3. Delete the request file. The run keeps its own copy, with secrets masked.
4. Check with `UT status <runId>` every minute or so. A plan takes from a few minutes to half an hour. Do not wait inside one connector command, because connectors cut long commands off.
5. When `status` is `planned`, read the plan with `UT result <runId>` and follow it.

## What a status means

| `status` | What to do |
|---|---|
| `queued`, `running` | Wait. `modelCalls` and `lastCall` show that it moves. |
| `held` | Run `UT resume <runId> --detach`. Nothing is lost, and stored answers are not paid for again. If it is held again for the same `reason`, tell the user the reason instead of trying a third time. |
| `planned` | Read the result. Ask the user the `questions` it lists. |
| `skipped`, `failed` | Tell the user the `reason`. Starting the request again makes a new run. |
| `cancelled` | Over. |

In a new session, `UT list --open --project <project folder>` finds the runs that are still open.

## Questions

Ask the open `questions` in the chat, the ones with `blocking: true` first. Give each option, and name the default. Then record what the user said, in a file as in step 1:

```sh
UT answers <runId> --file <answers.json>
```

The file holds `{"answers": {"q1": "<answer>"}}`. Read `UT result <runId>` again: the answers are at its end. Never record an answer that the user did not give. A default that nobody confirmed stays a default, and you say so.

## Rules

- If `start` refuses because the checkout is not on main or has uncommitted changes, tell the user which. Add `--allow-off-main` only when they say so. Do not switch the branch, and do not commit, stash or discard the changes: another agent may be working on them.
- Pass on every entry of `warnings`.
- `UT cancel <runId>` is final. Run it only when the user asks.
- The plan makes no Linear, Notion or Plane rows, and it changes nothing in the project.
- Times are in UTC. Give the user their own time zone.
