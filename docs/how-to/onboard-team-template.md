# Onboard a team: Notion tracker template and Linear conventions

This guide turns one working `bun scripts/onboard.ts` run into a repeatable
per-organization setup: an exportable Notion tracker template plus the Linear
team and label conventions every project in the org follows. Run the
one-machine chain first:

```sh
bun scripts/onboard.ts --yes --notion-parent <page>
```

`--yes` never prompts: providers without credentials are skipped and reported,
so the chain ends green-or-missing even on a bare checkout. Each credential
(Greptile, Linear, Notion) is optional and degrades with the manual command to
finish it later. See the chain's own verify output for what is still missing.

## Feature selection

The features step (between setup and auth) records the run's choices in the
user config (`~/.config/ultrathink/config.json`, mode `0600`, other keys
preserved) so later runs and verify read the same selection:

```sh
bun scripts/onboard.ts --yes --skip-tracking --reviewer none --mcp-mode local --agents none
```

- `--skip-tracking` (alias `--no-tracking`) writes `track.enabled: false`.
  Notion/Linear auth and tracker init are then skipped as off-by-selection
  and count as satisfied, so an all-skip run can still end green.
- `--reviewer <greptile|coderabbit|claude|none>` writes `ship.reviewer`
  (default `greptile`). CodeRabbit is judged by its own native verdict -
  open findings fail, with no converted score. `none` also skips Greptile
  auth. Invalid values are rejected before the chain starts.
- `--mcp-mode <remote|local>` writes `mcp.mode` (default `remote`).
- `--agents <comma list|all|none>` writes the selected `agents` list
  (default `all`: every agent whose config root is detected). The agents
  step runs runtime-install for each selected detected agent and reports
  the rest skipped. Unknown agent ids are rejected.

Verify echoes the recorded selection as `config:track.enabled`,
`config:ship.reviewer`, and the Linear team key prefix
(`config:linear.teamKeyPrefix`, display only - it never gates the run).

## 1. Notion tracker template

`onboard` (or `ultrathink-mcp notion init --parent <page> --write-config`)
creates the **Agent Task Graph** database the tracker writes to. Make it an org
template once, then duplicate it per project:

1. Run `notion init` under a scratch page owned by the org's Notion account.
   Keep the default title `Agent Task Graph` (or pass `--notion-title` to
   `onboard`), so every copy carries the same schema.
2. Check the created database has the columns the tracker needs
   (see [Set up Notion](set-up-notion.md#2-create-the-tracking-database)):
   **required** - title `Item`, select `Level` with `Task`, `Issue`,
   `Sub-Issue`, text `Graph ID`; **recommended** - the PR/status columns
   (`PR URL`, `PR #`, `PR State`, `Checks`, `Reviewers`, `Completed`) and a
   `Status` select with `Planning`, `Implementing`, `Done`, `Failed`,
   `Blocked`, `Merged`; **hierarchy** - a two-way self-relation `Parent Item`
   (synced as `Sub-Items`), without which rows stay flat.
3. In Notion, open the database as a full page and use **New → New template**
   (or duplicate the database) so each project starts from this schema.
   A copy keeps the columns and the self-relation; it gets its own data
   source.
4. Per project, point ultrathink at that copy's data source. To find it, ask an
   agent to fetch the database with the Notion MCP `notion-fetch` tool - the
   reply names it as `collection://…` - then set it in that project's config:

   ```json
   { "notion": { "dataSourceUrl": "collection://<per-project data source id>" } }
   ```

   A project's `.claude/ultrathink.json` may set this: the data source decides
   where that project's rows go. Never copy one project's data source into
   another - rows from both projects would land in the same database.

## 2. Linear team and label conventions

ultrathink creates its rows in exactly one Linear team per user config:

```json
{ "linear": { "team": "<your Linear team>" } }
```

Only the user config (`~/.config/ultrathink/config.json`) may set it; a
repository file cannot, because the team decides where issues are created.
The credential must belong to the Linear workspace that has this team, and the
value is passed unchanged as the `team` argument of every `save_issue` call -
use the team name exactly as Linear shows it, or its ID.

What the rows look like (so the org's triage rules can match them):

- One issue per plan node, titled `[<node id>] <node title>`, blocked by the
  issues of the nodes it depends on; one sub-issue per rationale step.
- Every description ends with the footer
  `ultrathink graph <graph id> · node <node id>` (plus step for sub-issues).
  Filter or search by `Graph ID` / the footer to find every row of one plan.

ultrathink sets no labels itself, so define the org's once and document them
where the team triages. A convention that works well:

- Label every tracked issue `agent-tracked` (created by automation, safe for
  the sync skill to move through workflow states).
- Label plan Tasks `agent-plan` when the org wants plan-level rollups
  separated from node work.
- Keep a Linear view filtered on `agent-tracked` for the team's board, so
  agent rows never mix with hand-filed work unless someone removes the label.

## 3. Verify per project

From each project directory, after its own `notion.dataSourceUrl` is set:

```sh
bun scripts/onboard.ts --yes --skip-setup --skip-auth --skip-notion-init
```

This runs only the verify step: green means install, setup, credentials,
checks and config are all in place; each `missing` line names the piece and
the command that fixes it. New hires run the full chain once
(`bun scripts/onboard.ts`), then this verify per project they join.
