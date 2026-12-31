# Plan from Claude Duet

Claude Duet runs in the cloud. It has no prompt hook, so nothing plans a request by itself there. It can run commands on your server through a connector, and `bin/ultrathink-duet` is made for that: your server does the planning, with the model login it already has, and Duet starts a run, reads it and picks it up again by its id.

`<clone>` is the directory you cloned ultrathink into. The server needs Bun and git, nothing else: no `node_modules` and no root.

## Set it up

1. Have a connector in Duet that runs commands on the server as your own user.
2. Keep `<clone>` on `main`, without local edits. A start from any other branch, or from a checkout whose tracked files were changed, is refused, because another agent's half-finished work would otherwise do your planning. `--allow-off-main` overrides both for one run. Untracked files do not count.
3. Sign in to the model CLI once on the server (`claude` or `muse`), as for the prompt hook.
4. Save the skill [`skills/ultrathink-duet/SKILL.md`](../../skills/ultrathink-duet/SKILL.md) to your Claude account, so that Duet knows how to use the command.
5. Optional: let your user's services run while you are logged out, with `loginctl enable-linger`. Check it with `loginctl show-user "$USER" --property=Linger`. Without it, systemd stops your background plans when your last login ends. They are then held, not lost.

## Run a plan

```sh
<clone>/bin/ultrathink-duet start --project ~/src/shop --request-file /tmp/request.txt --detach
<clone>/bin/ultrathink-duet status duet-mjr8x2k0-1a2b3c4d
<clone>/bin/ultrathink-duet result duet-mjr8x2k0-1a2b3c4d
```

| Command | What it does |
|---|---|
| `start` | Creates a run and works it. The first line of output holds the run id, and it is printed before any model call. The same request on the same project returns the run that is still open. |
| `status` | State, answered and running model calls, open questions, and the next command. |
| `result` | The plan as text, followed by the answers you gave. With `--json`, one object that also has the paths of the spec and the session record. |
| `answers` | Records your replies to the clarifying questions: `{"answers": {"q1": "..."}}`. |
| `resume` | Goes on with a held run. |
| `cancel` | Stops the worker and its model calls, by force if they have not ended after five seconds. A cancelled run cannot be resumed. If the answer says `"stopped": false`, run it again. |
| `list` | Runs on this machine, newest first. `--open` leaves out the finished ones, and `--project` keeps one project's. |

All of them print JSON, one object per line, except `result` without `--json`. Exit codes: 0 done, 1 refused or failed, 2 wrong usage, 3 no plan yet. `status` exits 0 whatever state it reports, so read its `status` field.

`--host` picks whose model route plans, as if that host's hook had fired: `--host claude-code` for the Claude CLI, `--host muse` for Muse. The engine, thinking and question settings saved for that host apply. Its planning switch does not: a run is started on purpose, so it plans even after `/ultrathink-off`, and its `warnings` say so. `ULTRATHINK_UPLIFT=0` still stops it. Omp cannot be named, because its planner uses the model of a live Omp session.

## What a crash costs

Each model answer is written to disk before the planner sees it. `run.json` names the process that works the run. When that process is gone, the run reads as `held`, and `resume` goes through the same plan again: stored answers are replayed, and only the calls that were in flight are made again.

| State | Meaning |
|---|---|
| `queued` | A background worker is about to start. After a minute without one, the run is held. |
| `running` | A live process works on it. |
| `held` | No worker, no plan yet. The `reason` says why: a kill, a missing login, a model that stopped answering, a background worker that could not start. |
| `planned` | The plan is ready. |
| `skipped` | ultrathink does not plan such a request, for example `raw: ...` or a plain `yes`. |
| `failed` | The model answered, but its answers make no plan. |
| `cancelled` | Stopped by you. |

An uplift reply the planner cannot use is asked for once more. A second one holds the run, and no unusable reply is stored, so `resume` asks afresh.

A model that stops answering holds the run too. The planner can do without a single lost call, but after three in a row, or without the uplift, it stops asking and waits for `resume`.

A resume asks some questions again when what the planner reads has changed since: the ultrathink version, the planning settings, the skill the request names, or the local knowledge base. `status` shows the ultrathink commit that last worked the run.

## Background runs

`--detach` hands the run to your user's systemd manager. It is the same as:

```sh
systemd-run --user --collect --unit=ut-<runId> <clone>/bin/ultrathink-duet resume <runId>
```

The unit is not a child of the connector, so a connector restart leaves it alone. Look at one with `systemctl --user status ut-<runId>`.

A unit's environment is readable with `systemctl show`, so secrets are never passed to it. Settings such as `CLAUDE_CONFIG_DIR` and the non-secret variables in [Environment](../environment.md) are. The answer names the secret variables it left out. A login that exists only as a variable, such as `MUSE_OAUTH_TOKEN`, is therefore not seen: sign in with the CLI instead.

Without a user systemd manager, the worker is a plain detached process. It outlives the shell that started it, but a service that kills its whole process group on restart takes it along. The answer says when this route was taken.

## Files

A run lives in `~/.local/state/ultrathink-duet/runs/<runId>/` (`$XDG_STATE_HOME` applies, and `$ULTRATHINK_STATE_DIR/runs/` when that is set), readable by your user only. It holds the request, the project folder and commit, the host, the events, the model answers and the plan. Secrets in the request are masked before it is stored or sent to the model, and the events hold no prompt or answer text.

Finished runs are not removed on their own. Delete a run's folder when you no longer need it.

A run creates no Linear or Notion rows and changes nothing in the project.
