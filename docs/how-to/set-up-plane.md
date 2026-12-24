# Set up Plane

This guide connects ultrathink to [Plane](https://plane.so): one Plane project per git repository, with issues and sub-issues on the project's board. ultrathink ships its own MCP server for it, `<clone>/bin/ultrathink-plane`, which talks to Plane's REST API with an API key. It needs nothing beyond the API keys that Plane's free cloud plan offers, and it also works with a self-hosted Plane. `<clone>` is the directory you cloned ultrathink into.

You need Bun on `PATH` and a Plane workspace in which your account may create projects.

## 1. Create an API key and store it

1. In Plane, open **Profile settings → Personal access tokens** and add a token. Give it a name and, if you like, an expiry date. Copy the key; Plane shows it once.
2. Store it yourself, in a terminal. `--stdin` reads the key from standard input: paste it, press Enter, then Ctrl-D.

   ```sh
   <clone>/bin/ultrathink-mcp auth set-key plane --stdin
   ```

   The command prints `plane: api key stored (<n> chars)`. The key goes to the local credential store with file mode `0600`. It never appears on a command line, in a log or in an error message. Do not paste it into a chat with an agent.

`PLANE_API_KEY` in the environment works too and is used only when no key is stored.

A key acts as you: it can do whatever your account can do in every workspace you belong to. To revoke it, delete the token in Plane, then run `<clone>/bin/ultrathink-mcp auth logout plane`.

## 2. Name the workspace

The workspace slug is the first part of the path when you use Plane: `https://app.plane.so/<workspace>/`. Set it in your own config file, `~/.config/ultrathink/config.json`:

```json
{ "plane": { "workspace": "<your workspace slug>" } }
```

A repository's `.claude/ultrathink.json` cannot set any `plane` key: they decide where your issues are written and which server receives your key.

Self-hosted: set `plane.baseUrl` to the origin of your instance, for example `https://plane.example.com`. Plain `http` is accepted only for localhost and a tailnet.

## 3. Check it

```sh
<clone>/bin/ultrathink-plane check
```

It makes one read and prints `plane: OK <n> projects (key from store)` with the projects your key can see, or `plane: FAIL <reason>`.

## 4. Give the tools to your agents

```sh
bun scripts/mcp-register.ts --providers plane --dry-run
bun scripts/mcp-register.ts --providers plane
```

This adds a server named `ultrathink-plane` to each host's user config, with the same flags, backups and ownership rules as the other entries ([Register the MCP gateway](register-mcp-gateway.md)). It is added only when you name it; a run without `--providers` leaves it out. The server reads your config and the credential store on every call, so a new key or workspace needs no restart.

| Tool | What it does |
|---|---|
| `plane_list_projects` | Lists the projects your key can see. |
| `plane_ensure_project` | Returns the project of a repository and creates it the first time. |
| `plane_upsert_issue` | Creates an issue, or updates the one with the same key. |
| `plane_upsert_sub_issue` | The same, under a parent issue. |
| `plane_set_state` | Moves an issue to a column, forward or back. |
| `plane_list_issues` | Lists issues by column, parent or key prefix. |
| `plane_board` | Shows the board: issues by column, with sub-issue progress. |
| `plane_sync_plan` | Writes a whole breakdown of issues and sub-issues. |
| `plane_sync_gsd_milestone` | Reads one milestone from `.planning/` and writes it: phases are issues, plans and requirements are sub-issues. `dryRun` shows the result without contacting Plane. It reads only the repository the server runs in. |

## 5. Track every plan automatically

Nothing more to do: with `plane.workspace` set and a key stored, ultrathink writes each plan to the repository's project as it does for Linear and Notion, alone or beside them. Every graph node is an issue and every reasoning step a sub-issue under it. On Claude Code the rows then move with the agent's `TodoWrite` list: In progress when a step starts, Done when it is finished, and the issue itself when its last step is done. On other hosts the agent is asked to move them with `plane_set_state`. `/ultrathink-track off` stops this and keeps the tools. See [Tracking](../tracking.md).

## 6. See the board

Every link the tools print for a project opens its work items. Choose the **Board** layout there once per project: Plane remembers the layout for each person, so ultrathink cannot choose it for you. The columns are the project's states, and issues move between them as their state changes.

## How projects and issues are matched

- **One project per repository.** The repository is the `owner/repo` of its `origin` remote, so every clone and worktree shares one project. The project is marked with the external id `repo:<owner>/<repo>` and found by it again, also from another machine. Work outside a repository goes to one inbox project (`plane.inboxProject`).
- **A project you made yourself is never taken over.** If its name or identifier is in the way, the new project gets the next free one. To use an existing project, map it:

  ```json
  {
    "plane": {
      "workspace": "acme",
      "projects": {
        "acme/website": "WEB",
        "acme/old-name": "acme/new-name"
      }
    }
  }
  ```

  A value is a project identifier, a project id, or another `owner/repo` that this one is an alias of. Use an alias after renaming a repository, otherwise the new name gets its own project.
- **Every row has a key**, stored as its external id. Running a sync again finds the same rows, updates those whose source text changed and creates only what is missing. A title or description that somebody edited in Plane stays until its source changes.
- **Columns are chosen by state group**, not by name: `backlog`, `unstarted` (To do), `started` (In progress), `completed` (Done), `cancelled`. Rename columns freely. With two columns in a group the first is used. A sync moves an issue forward only.
- **Archived rows keep their key.** ultrathink reports an archived issue or project and creates no second one.
- **Secrets are masked** in titles and descriptions before they are sent.

## Limits

Plane Cloud allows 60 requests a minute per key. ultrathink allows itself 55 (`plane.requestsPerMinute`), shared by every ultrathink process on the machine, and waits when Plane asks it to. A new issue costs one request, so a breakdown of 100 rows takes about two minutes. The sync tools return after `maxSeconds` (45 by default) with status `partial`; call them again with the same arguments and they continue.

## Turn it off

- For one process: `ULTRATHINK_PLANE=0`.
- For good: remove `plane.workspace` from your config, and `bun scripts/mcp-register.ts --providers plane --remove`.

Nothing in Plane is deleted by any of these.
