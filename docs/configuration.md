# Configuration

ultrathink reads JSON config files, a small per-host control file written by the `/ultrathink-*` commands and `bin/ultrathink`, and some environment variables. All of them are optional. With no config at all, ultrathink plans every non-trivial prompt with each host's own engine (see [Host defaults](#host-defaults)) and contacts nothing except the engine: it creates no Linear or Notion rows, requests no Agent Substrate brief, reads no local knowledge base, asks no Jev decision, stores no lessons, contacts no Hindsight or RAGFlow server, and never pushes, opens a pull request or merges.

Terms used on this page:

- **Host**: the coding agent ultrathink runs inside: Claude Code, Grok Build, Hermes Agent, Muse Code, Omp, Prime Agent or Cursor.
- **Engine**: the model that writes the plan. On Omp with `think.engine: "auto"` it is the session's own live model, called inside Omp. Everywhere else, and on Omp with a named engine, it is Claude, Grok or Muse on its CLI route (Grok also over HTTP).
- **Graph of Thought**: the 6 to 8 reasoning nodes the engine builds for each prompt. Each node is filled with numbered rationale steps.
- **HITL** (human in the loop): the clarifying questions the plan asks before work starts.
- **Tracker**: Notion and/or Linear, where the plan becomes rows and issues.
- **Ship**: the optional flow that opens a pull request, has Greptile review it and can merge it. See [Ship](ship.md).
- **State directory**: the per-host directory where ultrathink keeps its control file and session records. See [State directories](#state-directories).
- **Hindsight**: an optional memory server that stores confirmed lessons. Off until you opt in.
- **RAGFlow**: an optional document search that can add excerpts to a plan. Off until you opt in.
- **Teachable Moments**: optional lessons captured from a session and recalled into a later plan. Off until you opt in. State lives under the host state directory's `teach/`, never under `<cwd>/.planning`.

Contents:

- [Config files](#config-files)
- [Key reference](#key-reference)
- [Full example](#full-example)
- [Environment variables](#environment-variables)
- [State directories](#state-directories)
- [Control state versus config](#control-state-versus-config)

## Config files

Every host reads the same three files. They are merged in this order, and a later file wins:

| Order | File | Notes |
|---|---|---|
| 1 | `~/.config/ultrathink/config.json` | Host-neutral user config. Uses `$XDG_CONFIG_HOME/ultrathink/config.json` when `XDG_CONFIG_HOME` is set. `bin/ultrathink-mcp notion init --write-config` writes here. |
| 2 | `~/.claude/ultrathink.json` | Claude user config. Uses `$CLAUDE_CONFIG_DIR/ultrathink.json` when `CLAUDE_CONFIG_DIR` is set. Read on every host, not only Claude Code. |
| 3 | `<project>/.claude/ultrathink.json` | Project config, read from the working directory of the session. |

How the merge works (`src/config.ts`):

- Merging is per key inside each section. A project file that sets only `{"hitl": {"maxQuestions": 2}}` changes that one key and keeps everything else.
- A missing file, a file that is not valid JSON, or a file whose top level is not an object is skipped.
- Unknown sections and keys are ignored.
- A value with the wrong type or outside its allowed range is ignored, and the value from the earlier file (or the default) stays.
- Some string keys only accept a non-empty value, so an empty string in a later file does not clear a value an earlier file set: `notion.dataSourceUrl`, `linear.team`, `grok.baseUrl`, `grok.model`, `grok.bin`, `claude.bin`, `decisions.model`, `hindsight.url`, `hindsight.bank`, `ragflow.url`, and the URL key `substrate.url`. To stop row creation, use `/ultrathink-track off` (see [Turning tracking off](tracking.md#turning-tracking-off)). To turn the Agent Substrate brief off, set `SUBSTRATE_DISABLED=1`.
- The URL key `substrate.url` must be an `http://` or `https://` URL. Trailing slashes are removed.
- The project file cannot set `claude.bin`, `claude.auth`, `claude.fallbackToGrok`, `claude.settingSources`, `grok.bin`, `grok.home`, `grok.baseUrl`, `substrate.url`, `muse.bin`, `notion.dataSourceUrl`, `linear.team` or any `plane` key. Together they choose which program runs, which credential the `claude` child uses, whether a failed Claude call sends your prompt text to xAI, where your Grok login is read from, which URLs receive your prompts, your Grok token and your Agent Substrate token, and where your tracker writes go. A cloned repository must not choose these, so only the two user files set them and a project value is ignored. `grok.baseUrl` must be an `http://` or `https://` URL.
- The project file may set `models.hosts.<host>.model` only. Its `models.hosts.<host>.provider` and `models.providerDefaults` are ignored, so a cloned repository cannot choose the provider a host plans with or the provider defaults.
- Millisecond budgets are capped at 2147483647 ms, the timer maximum. A larger value is set to the cap, not rejected, and `0` still means no timer. The capped keys are `claude.callTimeoutMs`, `claude.budgetMs`, `grok.callTimeoutMs`, `muse.callTimeoutMs` and `track.budgetMs`.
- `pstack` is user-only. The merge ignores a project file's whole `pstack` section, so `pstack.enabled: true` there does not turn the Cursor bridge on. The Cursor hook never reads the project file. See [`pstack`](#pstack-cursor-bridge).
- The project file can only make Jev decisions more restrictive: there, `decisions.zdr` can only turn zero data retention on (a `false` is ignored), and `decisions.points` can only drop points (it is intersected with the list from the earlier files, or the default). `decisions.enabled` is ignored in every file: Jev is always on, and only `ULTRATHINK_DECISIONS=0` turns it off. The gating thresholds (`shipVetoAtOrBelow`, `shipApproveAt`, `groundedAt`, `blockingAt`, `teachableAutoAt` and `skillworthyAt`) can only move toward stricter there: a looser project value is ignored. The other `decisions` keys (`model`, `timeoutMs`, `planSkipBelow` and `teachableBelow`) merge as usual, and the two user files merge every key as usual. See [`decisions`](#decisions-jev-decisions-openrouter-decisions-api).
- The project file can only tighten Hindsight, RAGFlow and Teachable Moments. For `hindsight`, only `enabled: false` counts; `url`, `bank` and the timeouts are ignored, so a repository cannot point memory traffic at its own host. For `ragflow`, only `enabled: false` and `ground: false` count; `url`, `datasetIds` and the other keys are ignored. For `teach`, `enabled`, `recall` and `autoPromote` can only turn off, and `capture` can only go down (`auto` to `observe` to `explicit`); the other `teach` keys are ignored. The two user files merge every key as usual. See [`hindsight`](#hindsight-memory-server), [`ragflow`](#ragflow-document-search) and [`teach`](#teach-teachable-moments).
- The project file cannot set `state.retentionDays`: the whole `state` section is ignored there, because a repository must not be able to delete your session history. See [`state`](#state-session-retention).
- The project file can only tighten `ship` (disable `enabled`, `autoMerge` or `deleteBranch`; raise `minScore`), `track` (disable) and `hitl` (enable HITL; turn the knowledge base off). `ship.greptileOrganization` is filled from it only where no earlier file sets it. `notion.dataSourceUrl`, `linear.team` and `plane` are read from your own files only. The other `ship`, `think` and `hitl` keys are ignored there. Timers (`claude.callTimeoutMs`, `claude.budgetMs`, `grok.callTimeoutMs`, `muse.callTimeoutMs`) can only be shortened; a `0` keeps your value.

`bin/ultrathink status`, run from the project directory, prints the merged result for the parts most people change. See [Commands](commands.md#binultrathink) for its output.

## Key reference

Types: "integer" means a whole JSON number; "number" allows fractions. Ranges are inclusive.

### `uplift`: prompt uplift

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | Plan prompts. When `false`, only prompts that start with `uplift:` are planned. `/ultrathink-off` and `/ultrathink-on` override this per host. |
| `skipTrivial` | boolean | `true` | Skip trivial acknowledgements such as `ok` or `lgtm`. |
| `maxChars` | integer, >= 0 | `0` | Longest prompt sent to planning, in characters. `0` means no limit: a prompt of any length is sent. A longer prompt runs unplanned: no provider call is made for it, and the notice names the limit. `uplift:` does not lift the limit. User files only; a project file's value is ignored. |
| `echo` | boolean | `true` | Accepted but not read. The one-line summary after each plan is controlled by `claude.echo`. |

### `think`: Graph of Thought

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | Build the Graph of Thought. `bin/ultrathink think on\|off` overrides this per host. |
| `minNodes` | integer, >= 1 | `6` | Fewest graph nodes. Clamped to `maxNodes`. |
| `maxNodes` | integer, >= `minNodes` | `8` | Most graph nodes. Values above 8 are capped at 8. |
| `engine` | `"auto"`, `"claude"`, `"grok"` or `"muse"` | `"auto"` | Engine for the uplift, the graph, the per-node fills, the HITL questions and the ship judge. `"auto"` uses each host's own engine (see the matrix below). A named engine plans on every host. `bin/ultrathink grok engine auto\|claude\|grok\|muse` overrides this per host. |
| `fillRetries` | integer, >= 1 | `2` | Extra attempts for a node fill that is not a real fill (a refusal, error text, truncated markup, fewer than 5 or more than 8 steps), so such a fill is tried `1 + fillRetries` times (3 by default). A provider failure that the completer already retried (3 attempts with `Retry-After`) is not retried again here: the repair pass gives that node one more go after the other fills. A fill counts only when it has a closed rationale of 5 to 8 numbered steps and a closed conclusion; a provider error, a refusal, error text, truncated markup or a reply cut off at the token limit is a failed attempt. Waits between attempts use jittered backoff from 500 ms, capped at 8 s, and honour `Retry-After`. Any other value keeps the default. |
| `repair` | boolean | `true` | After the first pass, run one repair pass: each node that still failed gets one more attempt, in dependency order, and the nodes downstream of a node it repaired are filled again with the repaired conclusion. A node that still fails keeps boilerplate and is reported as degraded (`fill:<id>`). `false` skips the pass. |
| `reasoningCeiling` | `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` or `"inherit"` | `"inherit"` | Highest provider reasoning effort a native Omp planning call uses. The default, `"inherit"`, leaves the session's own level alone, so the chain of thought gets the depth the session chose. Set a level (for example `"low"`) to cap every planning call on purpose: a lower session level is always kept. User files only: a project file's `think` section is ignored. Named CLI engines keep their own effort settings. |

Each node gets 5 to 8 numbered rationale steps. That range is fixed in code, not configurable. Each step becomes one sub-issue when tracking is on. A step list longer than 8 is not accepted as a fill; the tracker rows clamp to 8 steps. These keys change defaults and behaviour, not guarantees: whatever `fillRetries` and `repair` say, a fill that cannot be completed does not stop the planner. The node is marked degraded, and a `## Planning degraded` notice names it (see [Degradation ladder](architecture.md#degradation-ladder) and [Troubleshooting: Planning degraded](troubleshooting.md#planning-degraded)). On Omp the completion gate is advisory-only: a degraded plan is delivered partial as an aside (or inline when ready) and the session starts work at once; on the other hosts the plan is delivered partial the same way. Retries use the same model, route and effort and add no deadline; `claude.callTimeoutMs` and `claude.budgetMs` are unlimited by default, so a retry is never cut short, and `grok.callTimeoutMs` and `muse.callTimeoutMs` keep `0` (no timer).

### `hitl`: clarifying questions

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | Generate clarifying questions. `bin/ultrathink hitl on\|off` overrides this per host. |
| `maxQuestions` | integer, 1 to 4 | `4` | Most questions per prompt. |
| `knowledgeBase` | boolean | `false` | Opt-in. Before the clarifying questions, read the repository's local knowledge base and let the clarifier settle questions it answers instead of asking them. Needs HITL on and a synced local KB directory (run `bin/ultrathink-kb sync`). No credential is involved and nothing is fetched while planning. |
| `knowledgeDir` | string | `<project>/.ultrathink/kb` | Where the local knowledge base lives. User files only; a project file cannot set it. The `ULTRATHINK_KB_DIR` environment variable overrides it. A relative path resolves against the project directory. |

How the knowledge-base read works when `knowledgeBase` is `true` (see [Use the local knowledge base](how-to/use-local-knowledge-base.md) for a walk-through):

- While the prompt is uplifted, ultrathink lists the markdown documents in the local KB directory (`ULTRATHINK_KB_DIR`, else `knowledgeDir`, else `<project>/.ultrathink/kb`) and reads `index.md`. Links that point outside the directory are never followed. When the directory is missing or holds no documents, the lookup reports `none` and names `bin/ultrathink-kb sync` as the fix; there is no remote fallback.
- After the Graph of Thought, it picks up to 3 documents from the routing table in `index.md` that match the request and reads them. At most 24,000 characters go to the clarifier, marked as untrusted evidence, not instructions. The digest names the repository and commit the copy was built from (`kb-state.json`) and is marked stale when the working tree has moved past that commit.
- Any failure (nothing synced, no matching documents, a file that cannot be read) fails open: you get exactly the questions you would get with the key off.
- Nothing is sent anywhere for the lookup: the documents are read from the local directory. The documents read go to the planning engine inside the clarify call.
- Questions the knowledge base settled are not asked, but a settled claim is kept settled only when a check verifies it: Jev checks it and supports it, or the check fails open. With Jev off, with no key, or when the cited document has no section in the digest, the claim is asked as an ordinary question, and it is dropped when no open slot is left. The kept ones appear in their own `### Settled from the local knowledge base` subsection of the Clarifications (HITL) block as `(local knowledge base: <document>)`, marked as untrusted evidence the agent checks against the repository (asking you when the repository disagrees), not as your decisions, and in the spec's `CLARIFICATIONS` block as `<ANSWER source="knowledge" evidence="…">`. They are not carried to the next prompt. A claim that cites a document that was not read, or is otherwise invalid, is asked as an ordinary question. Product decisions are still asked.
- Each lookup is shown in the summary (`Knowledge · 3 docs · 1 settled`, `Knowledge · none`, `Knowledge · off (hitl.knowledgeBase is false)` or `Knowledge · error`), in the session record's `knowledge` field, in a `## Local knowledge base` section of the plan context when documents were used, in the `ULTRATHINK_DEBUG=1` log as `local knowledge base: …`, and as a `kb` segment in the Omp status bar. `bin/ultrathink status` shows the `Knowledge base:` line with the local directory. See [Troubleshooting](troubleshooting.md#local-knowledge-base) when it does not read what you expect.

### `claude`: the Claude engine

The Claude engine runs the `claude` CLI headless. It uses your Claude plan login (Pro, Max, Team or Enterprise) by default; see `claude.auth` below.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `bin` | string | `"claude"` | The `claude` binary. |
| `auth` | `"plan"` or `"api-key"` | `"plan"` | Which credential the `claude` child uses. `plan` removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` and `CLAUDE_CODE_USE_FOUNDRY` from the child's environment, so your plan login (or `CLAUDE_CODE_OAUTH_TOKEN`) authenticates. `api-key` passes the environment through unchanged. User files only; a project file cannot set it. |
| `fallbackToGrok` | boolean | `false` | When a `claude` call fails for a reason that can clear on another vendor (authentication, billing, plan limit, rate limit, overload, model unavailable, CLI missing, network error), plan that call with the Grok route instead. Your prompt text then goes to xAI, so it is an explicit opt-in. User files only; a project file cannot set it. See [failover](#claude-and-grok-failover). |
| `model` | string | `"claude-haiku-5-5"` | Model alias or name for the planning calls. `""` uses the CLI's default model. `claude-haiku-5-5` needs Claude Code 2.1.293 or newer. |
| `thinking` | boolean | `false` | Allow extended thinking in the planning calls. Slower. When `false`, the child calls run with `MAX_THINKING_TOKENS=0`. |
| `settingSources` | string | `""` | Passed as `--setting-sources` to the planning calls. `""` loads none, which is fastest and keeps other hooks out of the child calls. |
| `callTimeoutMs` | number, >= 0 | `0` | Timeout for one call. `0` (the default) means no timer: a call runs until it answers or the flight is cancelled. A positive value bounds each Claude CLI call and each native Omp call; a timed-out native call fails its attempt and the flight goes on. A project file can only shorten it. |
| `budgetMs` | number, >= 0 | `0` | Budget for the whole planning pass. `0` (the default) means run until the host's hook timeout. A positive value bounds the pass: an Omp flight is bounded by it too, and delivers the plan built so far. A project file can only shorten it. |
| `concurrency` | number, > 0 | `5` | Node fills that run in parallel within one dependency level. Rounded down, at least 1. At least the per-node branch fan-out (5) so one tree never queues behind itself. |
| `echo` | boolean | `true` | Show a one-line summary to the user after each plan. |

`claude.auth: "plan"` is the default because the `claude` CLI ranks credentials as: cloud provider, then `ANTHROPIC_AUTH_TOKEN`, then `ANTHROPIC_API_KEY` (always used in `-p` mode), then `apiKeyHelper`, then `CLAUDE_CODE_OAUTH_TOKEN`, then your `/login` subscription. An exported `ANTHROPIC_API_KEY` therefore always wins over your plan login in `claude -p`; when that key has no credit, every call fails with `Credit balance is too low`. With `auth: "plan"` the key never reaches the child, so the call runs on your plan and counts against its usage limits (the 5-hour session and weekly limits). Max and Team monthly API credits do not cover plan-login `claude -p`. For a headless machine, run `claude setup-token` and export `CLAUDE_CODE_OAUTH_TOKEN`; the plan mode keeps it. This applies to every `claude` CLI call: the planner, the Teachable Moments lesson distiller and the ship judge. Other tools on the machine, including an interactive `claude`, still use `ANTHROPIC_API_KEY` if it is exported. Set `auth: "api-key"` only if you really bill planning to an API key.

The plan is the plan holder's own. Anthropic does not permit routing other people's requests through plan credentials, so do not use this for a shared or multi-user setup. `claude.fallbackToLogin`, from an earlier unreleased build, was removed and replaced by `claude.auth`; an old key in a config file is ignored.

#### Claude and Grok failover

With `claude.fallbackToGrok: true`, a failed Claude call is retried on the Grok route (`grok.model`, then any `grok.fallbackModels` you set) when the Grok route is usable: a signed-in, unexpired `grok login` session for `http` and `cli`. Failures that fail over: authentication, billing, plan limit, rate limit, overload, model unavailable, CLI missing and network error. Timeouts, aborts and other errors do not. Within one failover chain, that is one planning run in one process, a failed candidate is skipped for a cooldown so the later stage calls of that run do not retry it: authentication 10 minutes, billing 60 minutes, plan limit 15 minutes, rate limit 60 seconds, overload 30 seconds, model unavailable 60 minutes, CLI missing 60 minutes, network error 30 seconds. The cooldown is not kept across prompts: each new hook process tries the configured model once, and a refused model costs one quick failed request before the fallback answers. The hosted service keeps its chain for the life of the process. A successful failover is not an error: the summary shows `Failover · claude:claude-haiku-5-5 → grok:grok-build-0.1 (plan-limit)` and the session record stores it as `engineFailover`, on the hosted service as well as locally. When every candidate fails, the summary reports `Engine error · ...` as before.

The ship judge follows the session's own provider: an xai session judges on the Grok route, then Claude as the last resort, and other sessions use the host's default auxiliary route. The `judgedBy` field in ship output names the provider that answered.

Memory-bank calls (the Teachable Moments distiller behind `teach observe`) do not follow these keys. Their chain is pinned in code and is not configurable: `claude-haiku-5-5` first, then `grok-build-0.1` only when `claude.fallbackToGrok` is on, `grok.enabled` is on and the Grok lane (see `grok.home`) is signed in. `claude.model`, `grok.model`, `grok.fallbackModels`, `models.hosts.<host>.model` and `think.engine` apply to planning and the other helpers, not to memory-bank calls. Hindsight itself needs no inference: it runs in chunks mode.

### `grok`: the Grok engine

Used when the engine resolves to Grok: on Grok Build by default, or anywhere with `think.engine` set to `"grok"` (or `bin/ultrathink grok engine grok` on that host). See [Choose an engine](how-to/choose-engine.md).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | When `false`, the Claude engine is used even if `think.engine` is `"grok"`. The plan's model line then reads `claude:<model> [configured fallback · grok unavailable]`. |
| `transport` | `"http"` or `"cli"` | `"http"` | `http`: POST `{baseUrl}/responses` with your `grok login` token. `cli`: run the `grok` binary. |
| `baseUrl` | string | `"https://cli-chat-proxy.grok.com/v1"` | Base URL for the `http` transport. Trailing slashes are removed. |
| `model` | string | `"grok-build-0.1"` | Model for `http` and `cli`. A model the login cannot use (HTTP 429 with a limit of 0, HTTP 403 "requires a Grok subscription", or the CLI's "unknown model id") is skipped and the route continues with `fallbackModels`, if you set any. |
| `fallbackModels` | array of strings | `[]` | Models tried, in order, after `model` for `http` and `cli`. Empty by default, so a refused `grok.model` fails instead of silently moving to a pricier model; set it yourself to opt in, for example `["grok-4.7"]`. Entries are trimmed and deduplicated, at most 8. A project file may set it, like `grok.model`. |
| `reasoningEffort` | `"low"`, `"medium"`, `"high"` or `"xhigh"` | `"xhigh"` | Reasoning effort for `http` and `cli`. Sent only to `grok-4.5`, `grok-4.6` and `grok-4.7` (`grok-4.5` treats `xhigh` as `high`). Other models, including `grok-build-0.1`, get no effort, and their labels carry no `@effort`. |
| `bin` | string | `"grok"` | The `grok` binary. |
| `home` | string | `""` | Grok home directory, used to find the Grok login session, and the dedicated Grok Build login lane. `""` means `$GROK_HOME`, else `~/.grok`. Set it to an absolute directory that holds a login of the xAI account entitled to Grok Build; `ultrathink grok login` creates that login and `--write-config` stores the path here. The CLI transport runs `grok` with `GROK_HOME` set to it. User files only; a project file cannot set it. |
| `callTimeoutMs` | number, >= 0 | `0` | Timeout for one call. `0` means no timer; the host's hook timeout is the limit. |
| `fallbackToClaude` | boolean | `false` | When the Grok login is missing or expired (`http` and `cli` transports), plan with Claude instead; the plan's model line then reads `claude:<model> [configured fallback · grok unavailable]`. When `false`, the prompt is not planned and the hook reports ``Prompt Uplift skipped · Grok login required (run `grok login`)``. This applies on Grok Build under `auto` too. |

The `http` and `cli` transports need `grok login`.

Use a dedicated `grok.home` when the xAI account that holds Grok Build is not the account your default `grok` CLI login uses. xAI rotates the refresh token every time it refreshes and retires the old one, so two applications must never share one login: `ultrathink grok login` signs the lane in with its own device login and never reads or writes `~/.grok`. `ultrathink grok check` runs a one-word probe through the configured route and says whether the login is entitled to the model. See [Commands](commands.md#binultrathink).

### `muse`: the Muse engine

The Muse engine runs the `muse` CLI headless (`muse exec --json`). It uses your existing Muse login. Each call is one agent turn with the shell, file writes and web tools disabled. Used when the engine resolves to Muse: on Muse Code by default, or anywhere with `think.engine` set to `"muse"` (or `bin/ultrathink grok engine muse` on that host). See [Choose an engine](how-to/choose-engine.md).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `bin` | string | `"muse"` | The `muse` binary. |
| `model` | string | `"muse-spark-1.3-contributor"` | Model id passed as `--model`. `""` omits the flag and the CLI's session default answers. |
| `reasoningEffort` | `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` or `"ultra"` | `"high"` | Reasoning effort passed as `--reasoning-effort`. |
| `callTimeoutMs` | integer, >= 0 | `0` | Timeout for one call. `0` means no timer. |

### Host defaults

With `think.engine` set to `"auto"` (the default), each host plans with its own engine:

| Host | Engine | Model |
|---|---|---|
| Claude Code | Claude | `claude.model` (`"claude-haiku-5-5"`) |
| Hermes Agent | Chosen by the session model's family | The Claude, Grok or Muse route, picked from the model id Hermes sends; Claude when the family is unknown. The route then uses its own model key. |
| Omp | Native | The session's own live model, called inside Omp through Omp's own provider and login. See [`models`](#models-planning-model-selection). |
| Grok Build | Grok | `grok.model` (`"grok-build-0.1"`, then `grok.fallbackModels` when you set it) |
| Muse Code | Muse | `muse.model` (`"muse-spark-1.3-contributor"`) |

On Omp, `auto` plans natively. ultrathink copies the session's live model once per prompt and runs the uplift, the graph, every node fill and the clarifying questions on that copy, through Omp's own provider and login. Nothing is read from Omp's saved session history, and the model is not mapped to a Claude, Grok or Muse family. When no model can be used, the prompt goes through unplanned and the reason is shown (see [the four states](how-to/choose-engine.md#planning-model-states)). A named engine (`think.engine`, or `bin/ultrathink grok engine …` for Omp) opts Omp out of native planning and uses that engine's CLI route. Omp's auxiliary helpers, the ship done check and the Teachable Moments distiller, are never native: they use the Claude CLI route under `auto`, or the named engine.

Native Omp planning also snapshots the session's thinking level once per flight and uses it for every planning stage. `off` uses Omp's reasoning-disable option. By default each planning call sends the session's own level: `minimal` through `max` are sent as the session chose them, and `inherit`, an unset level (Auto) or an older host without the capability sends no reasoning option, so the provider's own default applies. The plan writes its chain of thought into the output, so its depth follows the reasoning the session chose; `think.reasoningCeiling` caps it on purpose when you set a level. The CLI-route effort settings do not control native planning. Changing the session level invalidates a reused flight at the next planning observation.

Native Omp planning has no outer flight timer by default (`maxRunMs` is 0), and the planning budget (`claude.budgetMs`) is unlimited by default: a flight runs until its plan is built or it is cancelled, so no default timer cuts a long plan short. Set `claude.budgetMs` to bound a flight; it then delivers the plan built so far. The 25-second handoff is delivery-only: an uplift that is final by then is returned inline, and the whole plan follows as one aside; a slower plan becomes a pending note plus one eventual aside. Nothing is cancelled, lowered in effort or rerouted. Each native call is unbounded by default; set `claude.callTimeoutMs` above zero to bound it: a call that outlasts it fails its attempt, and the flight goes on. An explicit positive `maxRunMs` adds an outer timer that ends the flight with a terminal no-plan note. The shared budget keeps its plan-built-so-far semantics, and the independent service and hook limits on the other hosts are unchanged.

Hermes sends its session's model id, and ultrathink picks the Claude, Grok or Muse route from its family. An unknown model (Kimi included, until it gets an engine) plans with Claude. The id itself is never sent as the wire model.

Claude replaces a selected Grok route only through the two explicit, labeled user switches: `grok.fallbackToClaude: true` (HTTP/CLI login missing or expired) and `grok.enabled: false` (documented ‘forces Claude even when Grok is selected’). Without them, a missing or expired Grok login skips planning with the unchanged `GROK_LOGIN_REQUIRED` notice. Naming `think.engine: "claude"` is a deliberate engine choice, not a replacement.

The notice reads ``Prompt Uplift skipped · Grok login required (run `grok login`)``. Set `think.engine` to a named engine to plan with one engine on every host. Teachable Moments are stored per host (see [`teach`](#teach-teachable-moments)), so every host keeps its own lessons whichever engine it plans with.

### Route defaults

The CLI routes take their built-in model from one version-controlled map, `ROUTE_DEFAULT_MODELS` in `src/route-defaults.ts`. It has one entry per route, and each entry can be changed on its own without touching the resolution logic:

| Route | Built-in model | Key that replaces it |
|---|---|---|
| `claude` | `claude-haiku-5-5` | `claude.model` |
| `grok` | `grok-build-0.1` | `grok.model` |
| `muse` | `muse-spark-1.3-contributor` | `muse.model` |

- Unset in every config file, a route uses its map entry. The record says `default`, source `route-default`, and the label reads, for example, `claude:claude-haiku-5-5 [route default]`.
- Set in any config file, the value is an override (`override`, source `engine-model`), even when it equals the built-in model.
- `""` for `claude.model` or `muse.model` omits `--model`, so the CLI's own default model answers: `claude:CLI default (model unobserved)`. A blank `grok.model` is ignored, as before.
- Nonblank legacy model values retain leading or trailing control characters for `selector-invalid` rejection before auth or execution; trimming cannot turn an invalid selector into a valid target. Whitespace-only values keep the clearing and lower-pin rules above.
  Omp's private flight identity uses that same normalization. Plain surrounding spaces and whitespace-only absence remain equivalent.

The map is keyed by route, not by provider. Native Omp planning never reads it: its defaults come from Omp (see below).

### `models`: planning model selection

Per-host model choices and per-provider defaults. The user layers may set all of them. The project file may set `models.hosts.<host>.model` only.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `models.hosts.<host>.model` | string | unset | The model to plan with on that host. `<host>` is `claude-code`, `grok-build`, `hermes`, `muse` or `omp`; other keys are ignored. On Omp under `auto` it is a selector that Omp resolves, such as a model id, `provider/id` or a role; a selector that does not resolve leaves the prompt unplanned and is never replaced by another model. On the CLI routes it is the wire model sent instead of the engine's own model key. |
| `models.hosts.<host>.provider` | string | unset | On Omp under `auto`: the exact provider id the model must come from. Without a `model`, a usable live model from that provider is kept; otherwise that provider's default is used. On the CLI routes no provider can be bound, so a provider here leaves the prompt unplanned (`transport-incompatible`). User layers only; the project file cannot set it. |
| `models.providerDefaults.<provider>` | string | none | Omp only: the model to plan with for that exact provider id when the session's own model cannot be used. Without an entry, the default of Omp's installed catalog for that provider is used. User layers only; the project file cannot set it. |

How these keys merge:

- A blank value (`""` or only whitespace) in a later file clears the earlier one. A cleared host model or provider restores the default resolution; a cleared `providerDefaults` entry restores the catalog default.
- An absent, `null` or wrong-type value keeps the earlier value. Surrounding whitespace is trimmed.
- A value that contains a control character is kept as written and reported as `selector-invalid` when the prompt is planned; it is never sent anywhere.
- Only own keys and own host `provider`/`model` fields merge: `__proto__`, `constructor` and `prototype` are skipped, inherited selectors and getters are ignored, and an absent or inherited field keeps its lower-layer pin.
- The keys select models Omp already has. They cannot define an endpoint, a header or a credential.

On Omp under `auto`, the planning model is chosen in this order, and the first match wins:

1. A non-empty `models.hosts.omp.model`, resolved by Omp (and required to come from `models.hosts.omp.provider` when that is set): `override`.
2. The session's live model, when Omp can use it for a plain text completion: `detected`.
3. The default for the live model's provider (or for `models.hosts.omp.provider`): `models.providerDefaults[<provider>]`, else Omp's installed catalog default for that provider. The model must come from exactly that provider, and a catalog default must be exactly that id. This is `default`, or `override` when a provider constraint made ultrathink pick it.
4. Otherwise `unresolved`, with the reason.

A failed `models.hosts.omp.model` or `providerDefaults` entry never falls through to the next tier. The catalog default is the per-provider default of the `@oh-my-pi/pi-catalog` package bundled with your Omp, so it changes when you update Omp. It is not a lookup of the provider's newest model. The states, sources and reasons are in [Choose the planning engine](how-to/choose-engine.md#planning-model-states).

Example: on Omp, always plan with a model from one provider. The session's own model is used when it comes from that provider and Omp can use it; otherwise the provider's configured default is used.

```json
{
  "models": {
    "hosts": { "omp": { "provider": "<provider id>", "model": "" } },
    "providerDefaults": { "<provider id>": "<model id or role>" }
  }
}
```

### `notion`: Notion tracking

| Key | Type | Default | Meaning |
|---|---|---|---|
| `dataSourceUrl` | string | `""` | The `collection://<data source id>` data source of the tracking database. `""` means Notion tracking is not configured and Notion is never contacted. See [Set up Notion](how-to/set-up-notion.md). |

### `linear`: Linear tracking

| Key | Type | Default | Meaning |
|---|---|---|---|
| `team` | string | `""` | The Linear team that issues and sub-issues are created in. `""` means Linear tracking is not configured and Linear is never contacted. See [Set up Linear](how-to/set-up-linear.md). |

### `plane`: Plane issues and boards

User files only. See [Set up Plane](how-to/set-up-plane.md).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `workspace` | string | `""` | The Plane workspace slug. With a stored key it turns on the `ultrathink-plane` tools and the tracking of plans in Plane. `""` means Plane is not configured and never contacted. |
| `baseUrl` | string | `"https://api.plane.so"` | Origin of the Plane API, which receives your API key. Set it for a self-hosted instance. `https`, or `http` for localhost and a tailnet. |
| `appUrl` | string | `""` | Origin of the web app, for links. `""` uses `https://app.plane.so` for Plane Cloud and `baseUrl` otherwise. |
| `projects` | object | `{}` | `owner/repo` to a project identifier, a project id or another `owner/repo`. A repository without an entry gets its own project. |
| `inboxProject` | string | `"ultrathink inbox"` | Name of the project for work outside a repository. |
| `requestsPerMinute` | integer, 1 to 6000 | `55` | Requests a minute this machine allows itself per key. Plane Cloud allows 60. |
| `timeoutMs` | integer, 1000 to 120000 | `20000` | Timeout of one request. |

### `track`: row creation by the planner

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | The planner creates the Linear and Notion rows before the agent sees the prompt. When `false`, the planner creates none and the `ultrathink-kickoff` skill creates them instead. On Hermes the planner never creates rows, whatever this says; kickoff creates them all. `/ultrathink-track off\|on` overrides this per host. Has no effect when neither tracker is configured. |
| `budgetMs` | number, >= 0 | `600000` | Time limit for the planner's whole row-creation run, including credential lookup. The default is 10 minutes. `0` means no limit: no timer is created and the run waits for every row. Rows not created in time are left for kickoff. Each tracker call is retried up to 3 times regardless. |
| `concurrency` | number, >= 1 | `6` | Row-creation calls that run in parallel. Rounded down. |

### `ship`: PR, review and merge

Ship is opt-in. With the defaults, no skill run ever pushes a branch, opens a pull request or merges. See [Ship](ship.md) for the flow and [Ship with Greptile](how-to/ship-with-greptile.md) for setup.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `false` | Tell the agent to run `ultrathink-ship` after a matching skill run: the plan gets a Ship section and the end-of-run nudge fires. `bin/ultrathink-ship` still works when you run it by hand with this off. |
| `autoMerge` | boolean | `false` | Allow `bin/ultrathink-ship merge`. When `false`, `merge` refuses (`autoMerge disabled`) and `run` stops once the PR is ready, with `next: "autoMerge disabled: merge manually"`. When `true` and `judge` is `"gate"`, the done assessment also requires an engine judge. |
| `judge` | `"gate"` or `"advisory"` | `"gate"` | What the LLM done judge decides. `"gate"`: the judge must say done with a confidence of at least 0.7 before `pr` opens a PR. `"advisory"`: only the deterministic rules gate `done`; the judge's verdict is recorded in the assessment and shown in the PR body, and a failed or missing judge never blocks. Either way the merge gate below is unchanged. See [Done assessment](ship.md#done-assessment). |
| `skills` | array of non-empty strings | `["gsd-"]` | Skill name prefixes that trigger ship. `[]` matches every skill run, and every planned prompt gets the ship instruction. |
| `minScore` | number, 1 to 5 | `5` | Lowest Greptile confidence score that may merge. 5 is Greptile's maximum ("5/5"). |
| `requireNoComments` | boolean | `true` | Refuse to merge while the head review has open comments. |
| `maxRounds` | number, >= 1 | `5` | Completed Greptile reviews below `minScore` or with open threads before the ship is blocked. Failed and timed-out reviews don't count (see `reviewRetries`). Rounded down. |
| `mergeMethod` | `"squash"`, `"merge"` or `"rebase"` | `"squash"` | Merge method. When the repository does not allow it, the first allowed method is used and the output says so. |
| `deleteBranch` | boolean | `false` | After the merge, delete the remote branch with an explicit refspec, check out and fast-forward the base branch, then delete the local branch with `git branch -d`. The local branch is force-deleted (`-D`) only when its tip is exactly the merged head. When `false`, the remote branch is kept and the base branch is not checked out; a verified merge still deletes the local feature branch (`-D`) when its tip is exactly the merged head and no worktree holding it is dirty (a clean one is detached first). |
| `greptileOrganization` | string | `""` | Greptile organization id or handle, passed as `organization` on every Greptile MCP call. `""` lets Greptile pick, which works for accounts in one organization. An account in several organizations needs it: without it, the review is `blocked` with a reason that names this key and the candidates. |
| `owners` | array of non-empty strings | `[]` | Names allowed to make an owner decision: `resolve --owner` and `--owner-override` refuse any other name, and write nothing. User files only; a project file's value is ignored. `[]` means no owner decision is accepted. |
| `reviewTimeoutMs` | number, >= 1 | `1200000` | How long a review of one head commit may stay pending before it counts as timed out (20 minutes). A timed-out review is re-triggered like a failed one (see `reviewRetries`). Rounded down. |
| `reviewRetries` | integer, >= 0 | `3` | A failed Greptile review (Greptile FAILED/ERROR/SKIPPED, no score, CLI failure) or one pending past `reviewTimeoutMs` is re-triggered on the next `review` call, up to this many times per head commit; then the ship blocks with a PR comment. These never count toward `maxRounds`. `0` blocks on the first failure. Rounded down. |
| `pollMs` | number, >= 1 | `20000` | First interval between review and merge status checks. It grows by 1.5 times per check, up to 60 seconds. Rounded down. |
| `waitMs` | number, >= 1 | `100000` | Longest one `review` or `merge` call blocks before it returns `pending` or `waiting: true` (100 seconds). `run` merges within what is left of its own `waitMs` after the review. Rounded down. |
| `mergeTimeoutMs` | integer, >= 1 (ms) | `3600000` | After the head's review passed, `merge` keeps retrying (pending CI, mergeability not computed, unreadable PR state or threads, transient GitHub errors) within each call up to `waitMs`, returning `waiting: true` and `next: "run merge again: …"` when the call's time runs out; the agent runs `merge` again. Past `mergeTimeoutMs` (60 minutes) on one head commit, or on a terminal GitHub refusal (missing permission, requested changes, a closed PR; a branch-protection hold such as a missing approval is retried until the bound instead), the ship blocks and the PR comment lists the attempt history. Conflicts, failing CI, a moved head or a review below 5/5 go back to the agent (`next`), never merge. Rounded down. |

`ULTRATHINK_SHIP=0` turns the ship instruction and nudge off for one process whatever `ship.enabled` says.

The merge gate never weakens, and `judge: "advisory"` does not change it: a completed Greptile review of the exact PR head with a score of at least `minScore` (default 5, Greptile's maximum) and no open threads, an open mergeable PR, and CI neither pending nor failing. A PR merged outside the flow without such a review is reported blocked, never recorded as a ship merge; agents must never merge any other way (no `gh pr merge`, no web UI). Every review result and merge outcome is recorded in `ship.attempts` in the session record (newest 50), shown by `bin/ultrathink-ship status`.

### `substrate`: Agent Substrate brief

Agent Substrate is an optional service that tells the planner what other agents already did in the repository. ultrathink asks it for a brief before it builds the Graph of Thought, and adds the answer to the plan under `## Agent Substrate brief`. Once the plan and its session record are written, ultrathink tells the substrate the plan exists: one `note` event carrying the Graph ID, which the substrate adopts as its correlation key, so work other agents do under that Graph ID joins the same trail. The event holds no text of your prompt, the spec or the plan (see [Privacy](privacy.md)). Nothing is requested unless a URL is set.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `url` | http(s) URL | `""` | Base URL of your Agent Substrate server. User files only: a project file's value is ignored, so a cloned repository cannot redirect the bearer token. ultrathink sends `POST <url>/brief` with the repository (`owner/repo`), the branch and the host name, and, after planning, `POST <url>/events` with the Graph ID, the session id, the host name, the repository, the branch and the node count. When a bearer token is sent the URL must be `https://`, or `http://` only to localhost, a `*.ts.net` name or 100.64.0.0/10, with no user name, password, query or fragment; otherwise nothing is sent and the brief reads `url refused`, and a redirect is never followed (`redirect refused`). `""` means the service is never contacted. `SUBSTRATE_URL` wins over this key, and `SUBSTRATE_DISABLED=1` turns both off. Ignored when `backend` is `gateway`. |
| `backend` | `"direct"` or `"gateway"` | `"direct"` | `"direct"` is the client above. `"gateway"` calls the desk gateway (see [`gateway`](#gateway-desk-gateway)). User files only. `ULTRATHINK_SUBSTRATE_BACKEND` overrides it. `ULTRATHINK_GATEWAY=0` forces `"direct"`. |

Each request times out after 1.5 seconds (`SUBSTRATE_TIMEOUT_MS` changes that). A missing, slow or failing server never blocks a prompt: the plan is built without the brief, and a refused or lost event is dropped. The event goes out after planning, so a server that accepts the connection and never answers adds up to one timeout before the plan is returned. `bin/ultrathink status` shows the `Substrate:` line with the URL in use and where it came from.

### `pstack`: Cursor bridge

Opt-in instructions that tell Cursor, on a `/gsd-*` prompt, to read the matching pstack skills alongside that GSD step. Off until you set `enabled`. The planning engine never sees this section. The hook writes nothing and sends nothing off the machine. Walk-through: [Run pstack skills beside GSD in Cursor](how-to/use-pstack-with-cursor.md).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `false` | Turn the bridge on. Only a user file counts: the same key in `<project>/.claude/ultrathink.json` is ignored. `ULTRATHINK_PSTACK=0` forces it off for one process. |
| `cursorDir` | absolute path | unset | Cursor directory whose plugin cache and `hooks.json` the hook and doctor use. Unset means `$ULTRATHINK_PSTACK_CURSOR_DIR`, else `~/.cursor`. A relative path is ignored. User file only. |
| `mapping` | object | the built-in mapping | Per-stage skill names. Stages are `discuss`, `plan`, `execute` and `review`. A listed stage replaces that stage's default list; unknown stage names and non-strings are dropped. Defaults: `discuss` → `how`; `plan` → `architect`, `arena`; `execute` → `tdd`; `review` → `interrogate`, `no-comments`. `/gsd-autonomous` uses every stage. User file only. |
| `contextCapChars` | integer, >= 1 | `2000` | Longest instruction block, in characters. The hook drops skills from the right until the block fits, and injects nothing when even one skill cannot fit. `0`, a negative number or a non-integer is ignored. User file only. |

The hook does not merge config layers. It reads the first file that exists and is JSON: `$ULTRATHINK_CONFIG_DIR/config.json` when that variable is set, otherwise `${XDG_CONFIG_HOME:-~/.config}/ultrathink/config.json` and then `${CLAUDE_CONFIG_DIR:-~/.claude}/ultrathink.json`. Put `pstack` in whichever of those the hook actually reads (the first one that parses). `ultrathink doctor` names that file as the deciding source.

### `decisions`: Jev decisions (OpenRouter Decisions API)

Decisions are always on. With a Jev key, ultrathink asks Jev, a decision model from TypeSafe, one yes/no question at each active decision point, over OpenRouter's Decisions API (`https://openrouter.ai/api/alpha/decisions`, marked alpha by OpenRouter). Jev answers with a probability P, and the thresholds below turn P into an action. Jev is asked only after every deterministic rule has run and left the action open, and it never merges, never demotes a blocking question and never overrides a rule gap. Any failure fails open: the point behaves exactly as it does with Decisions off. See [Use Jev decisions](how-to/use-jev-decisions.md) for a walk-through and [What leaves your machine](privacy.md#jev-decisions-openrouter) for what is sent.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | Always on; the value in files is ignored, in every layer. Kept for compatibility. `ULTRATHINK_DECISIONS=0` in the environment is the only way to turn every point off. |
| `provider` | removed | — | Not read. A file that still sets it gets one `ultrathink doctor` warning per layer, and the key is ignored. Decisions run only on OpenRouter. |
| `model` | non-empty string, `typesafe/jev*` only | `"~typesafe/jev-latest"` | Decisions model id or alias. Only Jev's family is accepted (`~typesafe/jev-latest`, `typesafe/jev-1.13`, `typesafe/jev-1.13-20260917`); any other id, in any layer including the project file, is ignored: that layer leaves the value from the earlier layers in place (so an invalid project value keeps a user's pinned Jev version), and only when no layer holds a valid Jev id does the default alias apply. No request ever carries another model. The alias follows the latest Jev; set `"typesafe/jev-1.13"` to pin the version the default thresholds were probed on. Every decision records the resolved model, for example `typesafe/jev-1.13-20260917`. |
| `points` | array of `"plan"`, `"ship"`, `"knowledge"`, `"blocking"`, `"teachable"`, `"skillworthy"` | `["plan", "ship", "knowledge", "blocking", "teachable", "skillworthy"]` | Which decision points ask Jev. Unknown names and repeats are dropped; `[]` means none. The project file can only remove points: its list is intersected with the one from the earlier files. |
| `timeoutMs` | number, > 0 and <= 30000 | `3000` | Total budget for one decision in milliseconds, the retry included. |
| `zdr` | boolean | `true` | Send `provider: {"zdr": true, "data_collection": "deny"}` with every OpenRouter request, so OpenRouter routes only to zero-data-retention endpoints and denies data collection. `false` sends no provider preferences. In the project file only `true` counts. |
| `planSkipBelow` | number, 0 to 1 | `0.2` | Plan gate: a message is not planned when P(`plan_worthy`) is below this. |
| `shipVetoAtOrBelow` | number, 0 to 1 | `0.2` | Ship veto: in gate mode, an LLM "done" becomes not done when P(`complete`) is at or below this and the patch Jev saw was not truncated. In advisory mode nothing is blocked: a P(`complete`) at or below this on an untruncated patch is recorded as `advise-veto`, whatever the judge said. |
| `shipApproveAt` | number, 0 to 1 | `0.7` | Ship verdict when there is no usable LLM verdict (gate mode with `ship.autoMerge` off): done when P(`complete`) is at or above this, not done below it. With `ship.autoMerge` on, Jev never stands in for the LLM judge. |
| `groundedAt` | number, 0 to 1 | `0.8` | Knowledge check: a question the local knowledge base settled stays settled when P(`supported`) is at or above this; below it, the question is asked after the clarifier's own questions while fewer than `hitl.maxQuestions` are open, and dropped when no slot is left. A settled answer whose cited document has no section in the digest is not checked and is asked as an ordinary question. With no check running (Jev off, no key, or the knowledge point not listed) a settled answer is asked too. A check that fails open (an HTTP error, timeout or invalid answer) keeps it settled. |
| `blockingAt` | number, 0 to 1 | `0.5` | Blocking check: a non-blocking question becomes blocking when P(`risky`) is at or above this. A blocking question is never made non-blocking. |
| `teachableBelow` | number, 0 to 1 | `0.3` | Teachable lesson: a candidate is dropped before it is stored when P(`teachable`) is below this. P equal to this keeps it. |
| `teachableAutoAt` | number, 0 to 1 | `0.8` | Auto capture confirms a candidate only when P(`teachable`) is at or above this, and only when the candidate's own confidence is also at least 0.8. Below this, the candidate stays for a human to confirm. Jev never confirms a lesson the confidence bar would have held. |
| `skillworthyAt` | number, 0 to 1 | `0.5` | `promote --due` and automatic promotion skip a lesson when P(`skillworthy`) is below this. An explicit `teach promote <id>` does not ask this point. |

How Decisions work:

- `ULTRATHINK_DECISIONS=0` in the environment turns every point off for that process, whatever the config says: no request, no record, no plan-skip notice and no `Decisions ·` segment. `bin/ultrathink status` then shows `Decisions: off (ULTRATHINK_DECISIONS=0)`. It is the only off switch.
- The project file can drop points, set `zdr` to `true`, and change `model`, `timeoutMs` and the thresholds, but it cannot add points or turn `zdr` off. Points need a key to send anything, and keys live only in your credential store and environment, so a repository you open sends nothing unless you stored or set a key.
- The key comes from the credential store (`bin/ultrathink-mcp auth set-key openrouter --stdin`), else from `ULTRATHINK_OPENROUTER_KEY`. The stored key wins. The generic `OPENROUTER_API_KEY` is no longer read. Without a key, no point sends a request, and `bin/ultrathink status` says so.
- The OpenRouter key is for Jev only: one client, Jev's model family only, no fallback to another model, provider or key. Every model CLI ultrathink starts runs without `ULTRATHINK_OPENROUTER_KEY` and `OPENROUTER_API_KEY` in its environment.
- A persisted health breaker stops requests while the OpenRouter account or key is the problem. HTTP 402 (insufficient credits) or 401/403 (key rejected) opens it; a timeout, 429 or 5xx does not. While it is open no request is sent and every point uses its existing default (the plan gate plans every prompt). It retries after 5 minutes, doubling to a cap of 6 hours; only the claimed probe, or an explicit `bin/ultrathink decisions check` or `probe`, closes it. It shows once per cause as a warning in the planning summary (not while `ULTRATHINK_DECISIONS=0`), and in `bin/ultrathink status` and `bin/ultrathink doctor`, naming OpenRouter and its fix. State: `<state dir>/decisions-health-openrouter.json` (the old `decisions-health.json` is no longer read). Usage ledger for reconciling with the OpenRouter dashboard, one line per real HTTP request (retries, `check` and `probe` included): `<state dir>/decisions-usage.jsonl`, summarised by `bin/ultrathink decisions usage`. See [Use Jev decisions](how-to/use-jev-decisions.md#when-jev-is-unavailable).
- There is no config key for the endpoint. Any other key under `decisions` (a `url` or `endpoint`, for example) is ignored, so a project file cannot send your key anywhere else. Only `ULTRATHINK_DECISIONS_URL` in the environment changes the endpoint, and only to an `https://openrouter.ai/…` URL or a loopback URL (see [Environment variables](#environment-variables)). A request never follows an HTTP redirect.
- `teachable` asks "Is this candidate a reusable lesson that a future agent on this repository would otherwise have to rediscover?" It runs when `observe` distills candidates and Decisions are on. Below `teachableBelow` the candidate is not stored. In `auto` capture, confirmation also needs P at or above `teachableAutoAt`. `skillworthy` asks "Does this lesson describe a repeatable procedure or rule worth a standing skill?" `promote --due` and automatic promotion leave a moment out when P is below `skillworthyAt`. Any failure of either point behaves as with that point off: the candidate is kept, and auto confirmation follows the confidence bar alone.
- The other four points: `plan` can skip planning for a message the rules would plan; `ship` can veto an LLM "done", or decide when there is no usable LLM verdict and `ship.autoMerge` is off; `knowledge` can take back a question the knowledge base settled, which is then asked if a question slot is free; `blocking` can make a non-blocking question blocking. A skill invocation (every `/gsd-*` run included) and a message that starts with `uplift:` make no `plan` decision, but their clarifying questions can still get `knowledge` and `blocking` decisions, and each ship `assess` whose rule checks pass makes one `ship` decision, GSD runs included. A message the deterministic rules skip makes none.
- The six questions, as sent (`type: "noul"`): `plan` asks whether `message`, read with `recent_conversation`, starts new multi-step engineering work; `ship` asks whether `patch` fully delivers `request` and every item in `acceptance_criteria`; `knowledge` asks whether `answer` is a correct answer to `question` according to `document`; `blocking` asks whether a wrong `default` for `question` while doing `task` would cause damage that is hard to undo; `teachable` and `skillworthy` are the two sentences above.
- One decision makes at most one retry, only for a network error or HTTP 408, 429, 500, 502, 503, 524 or 529, and only when at least 500 ms of `timeoutMs` remain. It honours `Retry-After` when that fits the budget.
- A request whose estimated size is over 28 000 tokens is not sent; it fails locally as `too-large`.
- Each decision is recorded without any of the state it was asked about: point, resolved model, probability, threshold, action, latency, attempts, cost and error kind. You see it in the summary (`Decisions · plan 0.97`, with `claude.echo` on), the plan-skip notice, the session record's `decisions` field, the ship assessment's `decision`, the pull request's `- Jev:` line and, with `ULTRATHINK_DEBUG=1`, one stderr line per decision. `bin/ultrathink status` shows the `Decisions:` line.

The default thresholds were set from probes on `typesafe/jev-1.13-20260917`. Tune them on your own cases with `bin/ultrathink decisions probe` (see [Commands](commands.md#binultrathink-decisions)).

### `gateway`: desk gateway

Used only when `hindsight.backend`, `ragflow.backend` or `substrate.backend` is `"gateway"`. A project file cannot set this section. The seat token is not a config key.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `url` | string | `""` | Gateway origin. User files only. Empty falls back to `DESK_GATEWAY_URL`. Same URL rules as `hindsight.url`. The client posts to `<url>/mcp/<seat>`. |
| `seat` | string | `"lead"` | Seat path segment. Must match `^[a-z][a-z0-9-]{0,31}$`. `DESK_GATEWAY_SEAT` overrides it when that value matches. |
| `timeoutMs` | integer, 1 to 120000 | `8000` | Budget for one tool call. `DESK_GATEWAY_TIMEOUT_MS` overrides it when it is in range. |

The token comes from the credential store, provider `desk-gateway` (an `api_key`, or an OAuth `accessToken`), else `DESK_GATEWAY_TOKEN`. It is sent only as `Authorization: Bearer` on that one request, and never printed. `ULTRATHINK_GATEWAY=0` forces every integration back to `"direct"`.

`bin/ultrathink status` then prints `Hindsight: gateway · ready · <origin> · seat <seat> · token from <store|DESK_GATEWAY_TOKEN>`, or `gateway · unready` with the reason (no URL, bad URL, no token). RAGFlow and Substrate use the same shape. `bin/ultrathink hindsight check` and `bin/ultrathink ragflow check` probe the gateway; `not_configured`, `unknown_tool`, an `error`/`reason` pair and a timeout are one-line degraded or unready results.

### `hindsight`: Hindsight memory server

Hindsight is opt-in storage for confirmed Teachable Moments. With the defaults, nothing is contacted. See [Connect Hindsight](how-to/connect-hindsight.md) (`docs/how-to/connect-hindsight.md`).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `false` | Opt-in. When `false`, no request is made. Only a user file can set it to `true`: in the project file only `false` counts. `ULTRATHINK_HINDSIGHT=0` (the exact string) turns it off whatever this says, and is checked before `enabled`. |
| `url` | string | `""` | Base URL of the Hindsight API. User files only. Empty falls back to `HINDSIGHT_API_URL`. An empty string does not clear a URL an earlier file set. A value is kept as written; a bad one is reported on the status line, not silently dropped. |
| `bank` | string | `"ultrathink"` | Bank that holds ultrathink's records. User files only. Must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; anything else is ignored and the earlier value stays. |
| `timeoutMs` | integer, 1 to 120000 | `5000` | Budget in milliseconds for health, bank, document and recall requests. |
| `retainTimeoutMs` | integer, 1 to 120000 | `15000` | Budget in milliseconds for one retain. |
| `backend` | `"direct"` or `"gateway"` | `"direct"` | `"direct"` uses the Hindsight API and its key. `"gateway"` uses the desk gateway and does not read a Hindsight key. User files only. `ULTRATHINK_HINDSIGHT_BACKEND` overrides it. `ULTRATHINK_GATEWAY=0` forces `"direct"`. |

The key is not a config key. It comes from the credential store, provider `hindsight` (`bin/ultrathink-mcp auth set-key hindsight --stdin`), else `HINDSIGHT_API_KEY`, else `HINDSIGHT_API_TOKEN`. The stored key wins. `hindsight` is an API-key provider, not an MCP server: `serve`, `check` and `auth login` refuse it and name `auth set-key hindsight --stdin`.

A URL is accepted only as `https`, or as `http` on `localhost`, `127.0.0.1`, `[::1]`, a name ending in `.ts.net`, or an address in `100.64.0.0/10`. A user name, password, query or fragment is refused. The status line shows the origin only, never a path and never the key. The key is sent only on `/v1/**`, and only to a URL that passed that check. A request never follows a redirect.

The client keeps the bank in `chunks` extraction mode (`retain_extraction_mode: chunks`). That stores lesson text as written and does not call a server-side LLM. Do not switch the bank to another mode, and do not enable verbatim or reflect: a server with no LLM cannot retain in those modes, and the client sets `chunks` itself on `ensureBank`.

`bin/ultrathink status` prints a line that starts with `Hindsight: `:

- `Hindsight: off (ULTRATHINK_HINDSIGHT=0)`
- `Hindsight: off (opt-in: set hindsight.enabled)`
- `Hindsight: on · no URL (set hindsight.url or HINDSIGHT_API_URL)`
- `Hindsight: on · bad URL (<reason>)`
- `Hindsight: on · no key (run bin/ultrathink-mcp auth set-key hindsight --stdin, or set HINDSIGHT_API_KEY)`
- `Hindsight: on · <origin> · bank <bank> · key from <store|HINDSIGHT_API_KEY|HINDSIGHT_API_TOKEN>`

The no-key line names `HINDSIGHT_API_KEY`. `HINDSIGHT_API_TOKEN` is also accepted, after the stored key and `HINDSIGHT_API_KEY`, and the ready line then says `key from HINDSIGHT_API_TOKEN`.

### `ragflow`: RAGFlow document search

RAGFlow is opt-in. With the defaults, nothing is contacted. When `ground` is on and the service is ready, excerpts from the configured datasets are added to the plan as untrusted evidence, bounded by `groundChars`, fail-open, and recorded on the session. The section starts with `## Documents (RAGFlow)`. See [Connect RAGFlow](how-to/connect-ragflow.md) (`docs/how-to/connect-ragflow.md`).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `false` | Opt-in. When `false`, no request is made. Only a user file can set it to `true`: in the project file only `false` counts. `ULTRATHINK_RAGFLOW=0` (after trim) turns it off whatever this says, and is checked before `enabled`. |
| `url` | string | `""` | Base URL of the RAGFlow origin. User files only. Empty falls back to `RAGFLOW_URL`. An empty string does not clear a URL an earlier file set. A bad URL is kept as written and reported, not silently dropped. |
| `datasetIds` | array of non-empty strings, at most 20 | `[]` | Datasets to search. User files only. Empty means every dataset the key can see. Every element must be a non-empty string, or the whole array is ignored. Duplicates are dropped. |
| `topK` | integer, 1 to 20 | `5` | Chunks returned per search (`page_size`). |
| `similarityThreshold` | number, 0 to 1 | `0.2` | RAGFlow `similarity_threshold`. |
| `timeoutMs` | integer, 1 to 120000 | `8000` | Budget in milliseconds for one request. |
| `ground` | boolean | `false` | Add retrieved excerpts to the planner's context. A project file can only turn this off. Off means no request, even when `enabled` is true. |
| `groundChars` | integer, 500 to 8000 | `3000` | Cap on the characters of excerpts added to the planner's context. |
| `backend` | `"direct"` or `"gateway"` | `"direct"` | `"direct"` uses the RAGFlow API and its key. `"gateway"` uses the desk gateway and does not read a RAGFlow key. User files only. `ULTRATHINK_RAGFLOW_BACKEND` overrides it. `ULTRATHINK_GATEWAY=0` forces `"direct"`. |

The key is not a config key. It comes from the credential store, provider `ragflow` (`bin/ultrathink-mcp auth set-key ragflow --stdin`), else `RAGFLOW_API_KEY`. The stored key wins. `ragflow` is an API-key provider, not an MCP server: `serve`, `check` and `auth login` refuse it and name `auth set-key ragflow --stdin`.

The URL rules are the same as [`hindsight`](#hindsight-memory-server): `https`, or `http` only for loopback, `*.ts.net` and `100.64.0.0/10`, with no user name, password, query or fragment. The status line shows the origin only.

Health is a one-row dataset listing, `GET /api/v1/datasets?page=1&page_size=1`. Never request `/system/healthz`, `/v1/system/healthz` or `/api/v1/system/healthz`: on a deployment whose object storage is down, that route can block the API worker. `bin/ultrathink ragflow check` uses the datasets probe. The CLI ignores `ragflow.ground`, so the connection can be proven before grounding is turned on.

`bin/ultrathink status` prints a line that starts with `RAGFlow: `:

- `RAGFlow: off (ULTRATHINK_RAGFLOW=0)`
- `RAGFlow: off (opt-in: set ragflow.enabled)`
- `RAGFlow: on · no URL (set ragflow.url or RAGFLOW_URL)`
- `RAGFlow: on · bad URL (<reason>)`
- `RAGFlow: on · no key (run bin/ultrathink-mcp auth set-key ragflow --stdin, or set RAGFLOW_API_KEY)`
- `RAGFlow: on · <origin> · key from <store|RAGFLOW_API_KEY> · grounding on|off · <n> dataset(s) pinned` when `datasetIds` is non-empty, or `· all datasets` when it is empty

### `teach`: Teachable Moments

Teachable Moments are on by default: finished turns are distilled into lessons and recurring lessons become skills without a human step. With `enabled: false`, nothing is stored and nothing is recalled. See [Use Teachable Moments](how-to/use-teachable-moments.md) (`docs/how-to/use-teachable-moments.md`) and, on Hermes, [Teachable Moments on Hermes](how-to/teachable-moments-on-hermes.md) (`docs/how-to/teachable-moments-on-hermes.md`).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | Master switch. Only a user file can set it to `true`: in the project file only `false` counts. `ULTRATHINK_TEACH=0` (the exact string) turns it off for the process when this is `true`. |
| `capture` | `"explicit"`, `"observe"` or `"auto"` | `"auto"` | `explicit`: only `teach capture` (CLI, agent tool or slash command) creates moments. `observe`: hosts also hand finished turns to a detached `teach observe`, which stores local candidates. `auto`: a candidate whose confidence is at least 0.8 is confirmed and retained without a human step, unless Jev holds it (see `teachableAutoAt`). A project file can only lower the mode (`auto` to `observe` to `explicit`). |
| `recall` | boolean | `true` | Inject recalled lessons and skills into plans. Does nothing while `enabled` is false. A project file can only turn it off. The lessons section starts with `## Lessons from earlier work` and is framed as untrusted evidence; the skills section starts with `## Relevant skills`. |
| `recallLimit` | integer, 1 to 10 | `5` | Lessons per plan. |
| `recallChars` | integer, 500 to 8000 | `3000` | Cap on the characters of the lessons section. |
| `promoteAfter` | integer, 2 to 20 | `3` | Occurrences before a confirmed moment is offered as a skill. A confirmed `playbook` is offered without waiting for this count. |
| `autoPromote` | boolean | `true` | Install a due moment for the host that captured it, without a human step. User files only; a project file can only turn it off. Hermes, Muse and unknown hosts still only get a draft. Off is report-only: `teach promote --due` lists them. |
| `observeMinToolCalls` | integer, 0 to 50 | `4` | `observe` skips a turn with fewer tool calls than this. |
| `timeoutMs` | integer, 500 to 30000 | `2500` | Budget in milliseconds for the recall inside the planner. |

`ULTRATHINK_TEACH=0` is checked after `enabled`. While `enabled` is false the status line says `Teach: off (opt-in: set teach.enabled)` even if the variable is set. When `enabled` is true and the variable is `0`, the line is `Teach: off (ULTRATHINK_TEACH=0)`.

Lessons are written under the host state directory, `<stateDir>/teach/`: one JSON file per moment in `moments/`, pending Hindsight writes in `outbox/`, observe digests in `inbox/`, 50 `teach observe` runs in `runs/` (the newest; runs skipped before the distiller was asked go first once the log is full) (one small JSON file per run with `at`, `sessionId`, `outcome`, `captured`, `skipped` and `detail`, never lesson text), and skill drafts in `skill-drafts/<name>/SKILL.md`. `ULTRATHINK_STATE_DIR` is honored only when it is an absolute path inside your home directory (not home itself) and outside `.planning`; otherwise the host default is used. Nothing is written into `<cwd>/.planning` or a repository working tree. A Hindsight failure queues an outbox entry (backoff 1 minute, doubling, capped at 6 hours) and does not block the caller. Every `teach observe` run drains due outbox entries (at most 20, within 30 s), and `teach sync` forces it.

Before anything is stored or sent, text is redacted. `Bearer` followed by a short English word is left alone (`the Bearer key`, `Bearer token rotation`). `Bearer` followed by a token is replaced with `[redacted]` when the token is at least 16 characters, or at least 6 characters and contains a digit. Trailing dots stay. See [Troubleshooting](troubleshooting.md#redaction).

`bin/ultrathink status` prints a line that starts with `Teach: `:

- `Teach: off (opt-in: set teach.enabled)`
- `Teach: off (ULTRATHINK_TEACH=0)`
- `Teach: on · capture <explicit|observe|auto> · recall on|off · <n> confirmed, <m> candidate · Hindsight <ready|off|no URL|bad URL|no key> · outbox <k>[ · observe failing ×<n> since <time> UTC (<reason>)]`

The confirmed/candidate counts and the outbox count are included when the status command knows the state directory, which `bin/ultrathink status` does. `Hindsight` here is the readiness word, not the `Hindsight:` line. The `observe failing` part appears while the newest `teach observe` runs in `teach/runs/` failed (the distiller could not answer, no engine, or the store refused the lesson) and ends with the first run that was answered; runs skipped before the distiller was asked do not count either way. `×50+` means every kept run failed.

### `state`: session retention

| Key | Type | Default | Meaning |
|---|---|---|---|
| `retentionDays` | integer, 0 to 3650 | `0` | Days to keep session records (`sessions/<id>.json` and its `.xml`). `0` keeps everything forever, and it stays the default: retention is off unless you set it. Above `0`, the scheduled prune removes sessions whose newest file is older than this. User files only: a project file cannot set it. |

#### Session retention

By default nothing is ever deleted: every session record stays in the state directory until you remove it. Those records hold your prompt and the plan, so you may want to trim them. Two ways:

- **On request.** `bin/ultrathink prune --older-than 30` removes sessions older than 30 days (`30d` also works). Add `--dry-run` to list candidates without changing them; a real run rechecks freshness and protection and skips records being written, since state can change after the preview. Without `--older-than` the command uses `state.retentionDays`; if neither gives a cutoff above 0 it exits 2 and deletes nothing. `--older-than` must be a whole number from 1 to 3650: a smaller cutoff is refused, so a typo cannot empty the directory. Exit codes: 0 done, 1 a file could not be removed (the file name and error code are printed, never content), 2 usage error or refused cutoff.
- **On a schedule, if you opt in.** With `state.retentionDays` above 0 in a user file, planning runs the same prune, best effort, at most once a day (it records the time in `<stateDir>/.last-prune`), looking at no more than 500 directory entries per run and removing at most 50 sessions per run; a larger backlog clears over later days. A failure never blocks a prompt. With the key unset nothing prunes by itself.

What a prune never removes:

- A session whose ship has a pull request that is neither merged nor blocked.
- The session `last.json` names and the sessions the plan carriers (`last-plan.<sessionId>.json`, one per session, and the single `last-plan.json` of earlier builds) point to.
- Symlinks or Teachable Moments lessons under `teach/`. Session deletion only selects `sessions/<id>.json` and `sessions/<id>.xml`; narrowly recognized write/lock leftovers have the separate orphan rules below.

A prune also removes regular `*.tmp` and `*.lock` files older than one hour in `sessions/` or directly in the state directory. Lock deletion shares the writer's mutation guard and rechecks age before removal; a busy guard is skipped, and an active strict `last.json` lock whose PID is alive is never an orphan. Prepared `*.lock.guard.<pid>.<32-hex-nonce>.tmp` directories are removed only when their named PID is dead and they are empty or contain exactly their own empty owner marker; live owners and unrelated contents are preserved. Dry runs take no mutation guard and change nothing.

`prune` works on the current host's state directory. To prune another host's, set `ULTRATHINK_HOST=<host>`, for example `ULTRATHINK_HOST=omp bin/ultrathink prune --older-than 30 --dry-run`. The output lists session ids, sizes and ages, never prompt text.

### `ui`: display

| Key | Type | Default | Meaning |
|---|---|---|---|
| `reducedMotion` | boolean | `false` | Turns off the spinner, flash and pop of the live bar. The final state draws the same. User files only: a project file cannot set it. |

## Full example

All keys are optional; write only the ones you change. This file shows every key. The values are the defaults, with these exceptions:

- `notion.dataSourceUrl` and `linear.team` hold placeholders. Replace them with your own values, or leave them `""` to keep tracking unconfigured.
- `substrate.url` is `""`, which is the default and means off. Set it only if you run that service.
- `ship.enabled`, `ship.autoMerge`, `ship.deleteBranch`, `hitl.knowledgeBase`, `hindsight.enabled`, `ragflow.enabled` and `ragflow.ground` are `false`, the opt-in defaults. `hindsight.url` and `ragflow.url` are `""`, which means those services are not contacted. `teach.enabled` and `teach.autoPromote` are `true` and `teach.capture` is `"auto"`: lessons and skills are created without a human step. `decisions.enabled` is `true`: Jev is always on, and the value is ignored.

```json
{
  "uplift": { "enabled": true, "skipTrivial": true, "echo": true, "maxChars": 0 },
  "think": { "enabled": true, "minNodes": 5, "maxNodes": 8, "engine": "auto", "fillRetries": 2, "repair": true },
  "hitl": { "enabled": true, "maxQuestions": 4, "knowledgeBase": false },
  "claude": {
    "bin": "claude",
    "auth": "plan",
    "fallbackToGrok": false,
    "model": "claude-haiku-5-5",
    "thinking": false,
    "settingSources": "",
    "callTimeoutMs": 300000,
    "budgetMs": 900000,
    "concurrency": 5,
    "echo": true
  },
  "grok": {
    "enabled": true,
    "transport": "http",
    "baseUrl": "https://cli-chat-proxy.grok.com/v1",
    "model": "grok-build-0.1",
    "fallbackModels": [],
    "reasoningEffort": "xhigh",
    "bin": "grok",
    "home": "",
    "callTimeoutMs": 0,
    "fallbackToClaude": false
  },
  "muse": {
    "bin": "muse",
    "model": "muse-spark-1.3-contributor",
    "reasoningEffort": "high",
    "callTimeoutMs": 0
  },
  "models": { "hosts": {}, "providerDefaults": {} },
  "notion": { "dataSourceUrl": "collection://<data source id>" },
  "linear": { "team": "<your Linear team>" },
  "track": { "enabled": true, "budgetMs": 600000, "concurrency": 6 },
  "ship": {
    "enabled": false,
    "autoMerge": false,
    "judge": "gate",
    "skills": ["gsd-"],
    "minScore": 5,
    "requireNoComments": true,
    "maxRounds": 5,
    "mergeMethod": "squash",
    "deleteBranch": false,
    "greptileOrganization": "",
    "reviewTimeoutMs": 1200000,
    "reviewRetries": 3,
    "pollMs": 20000,
    "waitMs": 100000,
    "mergeTimeoutMs": 3600000
  },
  "substrate": { "url": "" },
  "pstack": { "enabled": false, "contextCapChars": 2000 },
  "decisions": {
    "enabled": true,
    "model": "~typesafe/jev-latest",
    "points": ["plan", "ship", "knowledge", "blocking", "teachable", "skillworthy"],
    "timeoutMs": 3000,
    "zdr": true,
    "planSkipBelow": 0.2,
    "shipVetoAtOrBelow": 0.2,
    "shipApproveAt": 0.7,
    "groundedAt": 0.8,
    "blockingAt": 0.5,
    "teachableBelow": 0.3,
    "teachableAutoAt": 0.8,
    "skillworthyAt": 0.5
  },
  "hindsight": {
    "enabled": false,
    "url": "",
    "bank": "ultrathink",
    "timeoutMs": 5000,
    "retainTimeoutMs": 15000
  },
  "ragflow": {
    "enabled": false,
    "url": "",
    "datasetIds": [],
    "topK": 5,
    "similarityThreshold": 0.2,
    "timeoutMs": 8000,
    "ground": false,
    "groundChars": 3000
  },
  "teach": {
    "enabled": true,
    "capture": "auto",
    "recall": true,
    "recallLimit": 5,
    "recallChars": 3000,
    "promoteAfter": 3,
    "autoPromote": true,
    "observeMinToolCalls": 4,
    "timeoutMs": 2500
  },
  "state": {
    "retentionDays": 0
  }
}
```

Optional integrations, one small file each:

Turn ship on, with merging and branch cleanup (all three are off by default):

```json
{ "ship": { "enabled": true, "autoMerge": true, "deleteBranch": true, "greptileOrganization": "<your Greptile organization>" } }
```

Ask an Agent Substrate server for a brief before each plan:

```json
{ "substrate": { "url": "https://<your substrate host>" } }
```

Read the repository's local knowledge base before the clarifying questions. Sync it first with `bin/ultrathink-kb sync`:

```json
{ "hitl": { "knowledgeBase": true } }
```

Ask Jev at the six decision points. No config is needed: Jev is always on, so storing a key is enough. Store an OpenRouter key with `bin/ultrathink-mcp auth set-key openrouter --stdin` (or set `ULTRATHINK_OPENROUTER_KEY`). `"model": "typesafe/jev-1.13"` pins the version the default thresholds were probed on:

```json
{ "decisions": { "model": "typesafe/jev-1.13" } }
```

Store confirmed lessons in Hindsight. Put `url` and `bank` in a user file; the project file cannot set them. Store the key with `bin/ultrathink-mcp auth set-key hindsight --stdin` (or set `HINDSIGHT_API_KEY`). Do not put a production URL in a repository file. See [Connect Hindsight](how-to/connect-hindsight.md) (`docs/how-to/connect-hindsight.md`):

```json
{ "hindsight": { "enabled": true, "url": "https://<your hindsight host>", "bank": "ultrathink" }, "teach": { "enabled": true } }
```

Ground plans with RAGFlow excerpts. `ground` sends the prompt to RAGFlow, so only a user file can turn it on. Store the key with `bin/ultrathink-mcp auth set-key ragflow --stdin` (or set `RAGFLOW_API_KEY`). See [Connect RAGFlow](how-to/connect-ragflow.md) (`docs/how-to/connect-ragflow.md`):

```json
{ "ragflow": { "enabled": true, "url": "https://<your ragflow host>", "ground": true } }
```

## Environment variables

Every variable ultrathink reads, grouped by who sets it. Variables that expect `1` or `0` compare the exact string: `ULTRATHINK_SHIP=false` does nothing.

The complete reference, one table per scope with each variable's kind, default and whether it is a secret, is [environment.md](environment.md). It is generated from the registry in `src/env-registry.ts`. [`.env.example`](../.env.example) lists every variable with a placeholder value. `ultrathink doctor` checks the registered variables and lists every invalid value, wrong kill-switch value and alias conflict at once, as `env.<NAME>` findings, without printing a value. The checks only report: an invalid value is still ignored, or falls back to its default, exactly as before.

### Variables you may set

| Variable | Effect |
|---|---|
| `ULTRATHINK_UPLIFT=0` | Do not plan any prompt in this process. The `uplift:` prefix does not override it. Useful for automation and `claude -p` runs. |
| `ULTRATHINK_TRACK=0` | The planner creates no rows in this process. The `ultrathink-kickoff` skill still creates them through `track complete`. To stop all rows, use `/ultrathink-track off`. |
| `ULTRATHINK_SHIP=0` | No ship instruction in the plan and no ship nudge at the end of a run, even with `ship.enabled: true`. `bin/ultrathink-ship` still works when you run it yourself. |
| `ULTRATHINK_KB_DIR` | The local knowledge-base directory for this process. Wins over `hitl.knowledgeDir`; a relative path resolves against the project directory. |
| `ULTRATHINK_PSTACK=0` | The Cursor pstack hook injects nothing for this process, even with `pstack.enabled: true`. The exact string `0`. |
| `ULTRATHINK_PSTACK_CURSOR_DIR` | Absolute Cursor directory for the hook and for `ultrathink doctor`'s pstack section. Wins over `pstack.cursorDir`. |
| `ULTRATHINK_CONFIG_DIR` | When set, the Cursor hook reads only `<this directory>/config.json` for `pstack` and does not look at the usual user files. |
| `ULTRATHINK_DECISIONS=0` | No Jev decision at any point in this process, whatever the config says: no request to either rail, no decision record, no plan-skip notice and no `Decisions ·` summary segment. It is the only off switch: `bin/ultrathink status` shows `Decisions: off (ULTRATHINK_DECISIONS=0)`, and `bin/ultrathink decisions check` and `decisions probe` print `Decisions check: off (ULTRATHINK_DECISIONS=0)` or `Decisions probe: off (ULTRATHINK_DECISIONS=0)` and exit 1 without a request. |
| `ULTRATHINK_HOST` | Which host's state directory to use: `claude-code`, `grok-build`, `hermes`, `muse` or `omp`. Any other value is ignored. Without it the host is detected from its environment, and Claude Code is the fallback. Set it for `bin/ultrathink` to change another host's control state, for example `ULTRATHINK_HOST=omp bin/ultrathink off`. The Grok hook file, the Muse hook wrappers, the Hermes plugin and the Omp extension set it for their own processes. |
| `ULTRATHINK_STATE_DIR` | Use this directory instead of the host's state directory. It is honored only when it is an absolute path inside your home directory and not the home directory itself. A relative path, a path outside home, home itself, or a path inside a `.planning` directory is ignored, and the host default is used. Teachable Moments state is `<this directory>/teach/`, never `<cwd>/.planning`. The Hermes plugin sets it for its own control commands. The hosted service and the stdio connector read it with their own rules. |
| `ULTRATHINK_HINDSIGHT=0` | No Hindsight request in this process, even with `hindsight.enabled: true`. The exact string `0`. `bin/ultrathink status` shows `Hindsight: off (ULTRATHINK_HINDSIGHT=0)`, and `bin/ultrathink hindsight check` exits 1 without a request. |
| `ULTRATHINK_RAGFLOW=0` | No RAGFlow request in this process, even with `ragflow.enabled: true`. Whitespace around `0` is trimmed. `bin/ultrathink status` shows `RAGFlow: off (ULTRATHINK_RAGFLOW=0)`, and `bin/ultrathink ragflow` exits 1 without a request. |
| `ULTRATHINK_TEACH=0` | Teachable Moments off for this process when `teach.enabled` is true: no capture, no recall, no promote. The exact string `0`. While `teach.enabled` is false the status line still says `Teach: off (opt-in: set teach.enabled)`. When enabled, it says `Teach: off (ULTRATHINK_TEACH=0)`. Mutating `teach` subcommands exit 1. |
| `HINDSIGHT_API_URL` | Hindsight base URL, used only when `hindsight.url` is empty. Same URL rules as `hindsight.url`. |
| `HINDSIGHT_API_KEY` | Hindsight API key, used when no `hindsight` key is stored. The stored key wins. The status line names this variable when the key is missing. |
| `HINDSIGHT_API_TOKEN` | Hindsight API key, used only when no `hindsight` key is stored and `HINDSIGHT_API_KEY` is empty. The ready status line then says `key from HINDSIGHT_API_TOKEN`. |
| `RAGFLOW_URL` | RAGFlow base URL, used only when `ragflow.url` is empty. Same URL rules as `ragflow.url`. |
| `RAGFLOW_API_KEY` | RAGFlow API key, used when no `ragflow` key is stored. The stored key wins. The status line names this variable when the key is missing. |
| `ULTRATHINK_MCP_STORE` | Path of the credential store. Default `~/.config/ultrathink/mcp-credentials.json` (under `$XDG_CONFIG_HOME` when set). |
| `ULTRATHINK_OAUTH_REDIRECT` | OAuth callback URL for `bin/ultrathink-mcp auth login`. Must be https, or http on `127.0.0.1`, `localhost` or `[::1]`. The `--redirect` flag wins over it. |
| `ULTRATHINK_OAUTH_TAILSCALE=1` | Same as `auth login --tailscale`: on a remote (SSH) session, receive the OAuth callback through `tailscale serve`. Without it, ultrathink never runs `tailscale`. Only the exact value `1` opts in. See [Commands](commands.md#binultrathink-mcp). |
| `ULTRATHINK_DEBUG=1` | The prompt hook (`hooks/uplift.ts`, used by Claude Code, Grok Build and Muse) writes `[ultrathink]` log lines to stderr. With Decisions on, every process that asks Jev (the prompt hook, the Hermes and Omp engine, `bin/ultrathink-ship`) also writes one `[ultrathink] decisions …` line per decision: the point, P or the error kind, the model, latency, attempts and cost. Never the message, the state or the key. |
| `ULTRATHINK_MCP_DEBUG=1` | `bin/ultrathink-mcp serve` writes relay log lines to stderr. |
| `ULTRATHINK_GATEWAY=0` | Force Hindsight, RAGFlow and the substrate brief back to their direct clients, even when a backend is `gateway`. |
| `DESK_GATEWAY_URL` | Desk gateway origin. Wins over `gateway.url`. |
| `DESK_GATEWAY_SEAT` | Seat path segment. Wins over `gateway.seat` when it matches `^[a-z][a-z0-9-]{0,31}$`. |
| `DESK_GATEWAY_TOKEN` | Seat bearer token, used when the credential store has no `desk-gateway` credential. Never printed. |
| `DESK_GATEWAY_TIMEOUT_MS` | Timeout for one gateway tool call, in milliseconds. An integer from 1 to 120000; otherwise `gateway.timeoutMs` is used. |
| `ULTRATHINK_HINDSIGHT_BACKEND` | `direct` or `gateway`. Wins over `hindsight.backend` unless `ULTRATHINK_GATEWAY=0`. |
| `ULTRATHINK_RAGFLOW_BACKEND` | `direct` or `gateway`. Wins over `ragflow.backend` unless `ULTRATHINK_GATEWAY=0`. |
| `ULTRATHINK_SUBSTRATE_BACKEND` | `direct` or `gateway`. Wins over `substrate.backend` unless `ULTRATHINK_GATEWAY=0`. |
| `SUBSTRATE_URL` | Agent Substrate base URL. Wins over `substrate.url`. |
| `SUBSTRATE_TOKEN` | Sent as `Authorization: Bearer <token>` on Agent Substrate requests. |
| `SUBSTRATE_TIMEOUT_MS` | Timeout for one Agent Substrate request, in milliseconds. A positive number; default `1500`. |
| `SUBSTRATE_DISABLED=1` | Never contact Agent Substrate, even when `SUBSTRATE_URL` or `substrate.url` is set. |
| `GSD_TOOLS` | Path of `gsd-tools.cjs`, which the ship assessment runs to read a GSD roadmap. See [GSD tools lookup](#gsd-tools-lookup). |
| `BUN` | Path of the `bun` binary. See [Finding Bun](#finding-bun). |
| `ULTRATHINK_OPENROUTER_KEY` | OpenRouter API key for Jev decisions, used only when no `openrouter` key is stored with `bin/ultrathink-mcp auth set-key openrouter --stdin`. The stored key wins. Empty or whitespace-only counts as unset. `bin/ultrathink status` shows `key from ULTRATHINK_OPENROUTER_KEY` when it is the one in use, never the key. The generic `OPENROUTER_API_KEY` is no longer read: other tools pick that name up on their own, so exporting it lets them spend the key. Remove the export; `bin/ultrathink doctor` warns while it is set. Model CLIs ultrathink starts never inherit either variable. |
| `ULTRATHINK_DECISIONS_URL` | Replaces the Decisions endpoint (`https://openrouter.ai/api/alpha/decisions`), for a local proxy or a test server. It is accepted only as an `https://` URL on `openrouter.ai`, or an `http://` or `https://` URL on `localhost`, `127.0.0.1` or `[::1]`, and never with a user name or password in it; any other value is ignored and the default endpoint is used. Only its origin and path are used and printed: a query or fragment is dropped. Environment only: there is no config key for it, so a project file cannot redirect your OpenRouter key. When it is in effect, the `Decisions:` status line (when Decisions are on with a key) and the `decisions check` line end with ` · url <origin and path>`; when it is set but ignored, they end with ` · ULTRATHINK_DECISIONS_URL ignored (must be https://openrouter.ai/… or a loopback URL)`. |

About the Hermes hook cap: Hermes abandons a plugin hook that runs longer than its `plugins.hook_callback_timeout` (30 seconds unless you change it). A plan needs at least 90 seconds, so the cap must be at least 105 seconds; 600 is recommended. It is a global Hermes setting that affects every plugin, and nothing in ultrathink changes it. Set it yourself:

```sh
hermes config set plugins.hook_callback_timeout 600
```

The plugin asks Hermes for the cap it enforces. When that Hermes does not report it, the plugin reads `plugins.hook_callback_timeout` from the active Hermes profile's `config.yaml`, else assumes 30 seconds, and logs one warning naming the command above. That file is `$HERMES_HOME/config.yaml` (`~/.hermes/config.yaml` when `HERMES_HOME` is unset), or `<Hermes home>/profiles/<name>/config.yaml` when `active_profile` names a profile other than `default` or `HERMES_HOME` points at a profile directory.

#### GSD tools lookup

GSD (Get Shit Done) is a planning workflow that keeps a roadmap in `.planning/ROADMAP.md`. When a repository has one, `bin/ultrathink-ship assess` runs `gsd-tools.cjs` with `node` to read it, so Node.js must be on `PATH`. It looks for `gsd-tools.cjs` in this order, and the first match wins:

1. `$GSD_TOOLS`, when set.
2. `<repo>/gsd-core/bin/gsd-tools.cjs`, then `gsd-core/bin/gsd-tools.cjs` under `<repo>/.claude` and `<repo>/.codex`, then the legacy `<repo>/.claude/get-shit-done/bin/gsd-tools.cjs`.
3. `$CLAUDE_CONFIG_DIR/gsd-core/bin/gsd-tools.cjs`, when `CLAUDE_CONFIG_DIR` is set.
4. `gsd-core/bin/gsd-tools.cjs` under `~/.claude`, `~/.agents`, `$HERMES_HOME` (else `~/.hermes`), `$CODEX_HOME` (else `~/.codex`), `$GEMINI_CONFIG_DIR` (else `~/.gemini`), `~/.cursor` and `$XDG_CONFIG_HOME/opencode` (else `~/.config/opencode`), in that order.
5. The legacy `~/.claude/get-shit-done/bin/gsd-tools.cjs`.

A copy in the repository that git tracks is skipped, so code committed to a repository is never run. An untracked local install in the same place is still used.

When a roadmap exists and none of these is found, the assessment reports the gap `GSD roadmap found but gsd-tools.cjs was not found; set GSD_TOOLS or rerun assess with --ignore-gsd`. When the tools are found but `node` is not on `PATH`, it reports `GSD roadmap found but node is not on PATH, so gsd-tools.cjs could not run; install Node.js or rerun assess with --ignore-gsd`.

#### Finding Bun

The launcher `bin/run-bun` looks for `bun` in this order: `$BUN`, `PATH`, `$BUN_INSTALL/bin/bun`, `~/.bun/bin/bun`, `/usr/local/bin/bun`, `/opt/homebrew/bin/bun`, then `~/.local/share/*/bun/bin/bun`. It adds the directory it found to `PATH` for everything Bun starts, and starts Bun with `--no-env-file`, so Bun 1.3.3 and later load no `.env*` files from the working directory (your repository) into ultrathink; Bun 1.2.x ignores the flag and still loads them. When there is no Bun, it prints `ultrathink: bun not found. Install Bun 1.2 or later (https://bun.sh) or set BUN=/path/to/bun`; the hooks then exit 0 so the prompt still goes through, and the three CLIs exit 127. The Hermes plugin runs `$BUN` directly when it is set, else `bin/run-bun`, both from the ultrathink clone, so a repository's `.env*` files never reach it.

### Alias names and per-surface tokens

Three settings can be given under more than one name. When both names are set, the canonical name wins, and `ultrathink doctor` warns when the two disagree (it never changes which one is read).

| Setting | Order, first non-empty value wins | Notes |
|---|---|---|
| Hindsight URL | `hindsight.url` in a config file, then `HINDSIGHT_API_URL`, then `HINDSIGHT_URL` | `HINDSIGHT_URL` is read only when `HINDSIGHT_API_URL` is empty or blank. A blank value counts as unset. The URL rules of `hindsight.url` apply to whichever name supplies it. |
| Swarm root | `ULTRATHINK_SWARM_ROOT`, then `SWARM_ROOT` | `SWARM_ROOT` is read only when `ULTRATHINK_SWARM_ROOT` is empty or blank. The value must be an absolute path to an agent-swarm checkout that contains `hooks/autonomous_run.py`. `scripts/cursor-plugin.ts` reads `SWARM_ROOT` too, for its install step. |
| Agent Substrate bearer token | `SUBSTRATE_TOKEN`, then the first line of the file named by `SUBSTRATE_TOKEN_FILE`, then the first line of `<SUBSTRATE_TOKENS_DIR>/<surface>` | A direct token beats the file, and the file beats the per-surface directory. `SUBSTRATE_TOKENS_DIR` defaults to `/etc/substrate/tokens`. The surface is the host name: `claude-code`, `grok-build`, `hermes`, `muse`, `omp` and `cursor` are surfaces themselves, `prime-agent` uses `pi`, and any other host uses `claude-code`. A surface name must match `[a-z0-9][a-z0-9-]{0,63}`. A file that is missing, empty, larger than 4096 bytes or unreadable gives no token, and the request is sent without an `Authorization` header. |

### Internal variables

ultrathink sets these itself. Do not set them.

| Variable | Purpose |
|---|---|
| `ULTRATHINK_CHILD` | Set to `1` on the headless `claude` calls the engine makes, so the hooks do not plan or track them. A process that has it set to `1` is never planned. |
| `ULTRATHINK_PROGRESS_FD` | File descriptor (3 or higher) that `hooks/engine.ts` writes planning progress to, one JSON line per event, when its caller sets it. Omp no longer uses it: the Omp extension plans in-process and reads progress directly. |
| `ULTRATHINK_BUN_REQUIRED` | Set to `1` by `bin/ultrathink`, `bin/ultrathink-mcp` and `bin/ultrathink-ship` so `bin/run-bun` exits 127 when Bun is missing. `bin/run-bun` removes it before starting Bun. |
| `MAX_THINKING_TOKENS` | Set to `0` on the headless `claude` calls when `claude.thinking` is `false`. |
| `GROK_SUBAGENTS`, `GROK_MEMORY`, `GROK_WEB_FETCH` | Set to `0` on the `grok` process the `cli` transport starts. `GROK_HOME` is set there too when `grok.home` is not empty. |

### Variables ultrathink reads from your system or host

| Variable | Used for |
|---|---|
| `HOME` | Default locations of the config files, the credential store and the host directories. |
| `XDG_CONFIG_HOME` | User config, credential store, the Muse state directory and Muse's `settings.json` for `mcp-register`. |
| `CLAUDE_CONFIG_DIR` | Claude user config, the Claude Code state directory, the `CLAUDE.md` that `scripts/setup.ts` edits, and the Claude config file `mcp-register` backs up. |
| `GROK_HOME` | Grok home: the `grok login` lookup when `grok.home` is empty, the Grok Build state directory when `GROK_PLUGIN_DATA` is unset, and where `scripts/setup.ts` installs the Grok rule and hook file. |
| `GROK_PLUGIN_DATA` | Grok Build state directory. |
| `HERMES_HOME` | Hermes state directory, Hermes' `config.yaml`, and the plugin path `scripts/setup.ts` prints. |
| `PI_CODING_AGENT_DIR` | Omp state directory and Omp's `mcp.json` for `mcp-register`. |
| `GROK_PLUGIN_ROOT`, `GROK_HOOK_EVENT`, `GROK_SESSION_ID` | Any of them set means the process runs under Grok Build. |
| `MUSE_TOOL_USE_ID`, `MUSE_PLUGIN_ID` | Either set means the process runs under Muse Code, so `bin/ultrathink` run from Muse's shell tool changes the Muse state. |
| `CLAUDE_PLUGIN_ROOT` | Set by the host for plugin hooks and commands. `hooks/hooks.json` and the command files in `commands/` use it to find the checkout. |
| `TERMINAL_CWD` | Hermes only: the working directory for planning when Hermes passes none, for every turn except local CLI (local CLI turns use the process directory first and this only as a fallback). |
| `HERMES_SESSION_USER_NAME`, `HERMES_SESSION_KEY` | Hermes gateway session values (read through Hermes' session context, not the process environment): the sender name whose `[Name] ` tag is stripped from shared-session messages, and the chat that `/ultrathink-quick` sends its message to. |
| `SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY` | Any of them set marks a remote session, so `auth login` prints port-forwarding hints (and uses the Tailscale route when you opted in). |
| `USER`, `LOGNAME` | The user name in the printed `ssh -L` command. |
| `PATH`, `BUN_INSTALL` | Finding `bun`, and finding the `claude`, `grok` and `hermes` CLIs for `mcp-register`. |
| `CODEX_HOME`, `GEMINI_CONFIG_DIR` | Two of the [GSD tools](#gsd-tools-lookup) locations. |

## State directories

Each host keeps its own state. Planning never writes `.planning/` into the working directory.

| Host | State directory |
|---|---|
| Claude Code | `~/.claude/ultrathink` (`$CLAUDE_CONFIG_DIR/ultrathink` when set) |
| Grok Build | `$GROK_PLUGIN_DATA/ultrathink` when set, else `~/.grok/plugin-data/ultrathink` (`$GROK_HOME/plugin-data/ultrathink` when `GROK_HOME` is set) |
| Hermes Agent | `~/.hermes/ultrathink` (`$HERMES_HOME/ultrathink` when set) |
| Muse Code | `~/.config/muse/ultrathink` (`$XDG_CONFIG_HOME/muse/ultrathink` when set) |
| Omp | `~/.omp/agent/ultrathink` (`$PI_CODING_AGENT_DIR/ultrathink` when set) |
| Cursor | `~/.cursor/ultrathink` |

Empty or whitespace-only values count as unset. `ULTRATHINK_STATE_DIR` replaces the directory for every host only when it is an absolute path inside your home directory and not the home directory itself. A relative path, a path outside home, home itself, or a path inside `.planning` is ignored, and the host default is used.

What a state directory holds:

| Path | Contents |
|---|---|
| `control.json` | The per-host control state, described in the next section. |
| `sessions/<session-id>.json` | The session record: the spec, the graph, the clarifications, the tracking plan, the created row links, the ship progress and, with Decisions on, the Jev decision records (`decisions`, and the ship assessment's `decision`). The kickoff, sync and ship skills take this file as `stateFile`. |
| `sessions/<session-id>.xml` | The full uplifted spec. |
| `last.json` | A copy of the latest session record. `bin/ultrathink last` reads it. |
| `last-plan.<sessionId>.json` | The plan carrier for hosts that do not read hook output directly, such as Grok Build. One file per session, read and cleared only by that session. Carriers untouched for 24 hours, and the single `last-plan.json` of earlier builds, are swept by the next planned prompt (at most 200 entries per sweep). |
| `failover-cooldowns.json` | Which engine candidates are cooling after a failover-worthy failure: each candidate's id and access route (a hash of the transport, endpoint, binary and login home, so the same model name on another route is not cooled), failure class and expiry time. It keeps a fresh hook process from walking a candidate that another process just found exhausted. Merged under a file lock, written atomically and fail-open: an unreadable or unwritable file is read as empty. No prompt text is stored. |
| `control.json.corrupt-<epochMs>` | A `control.json` that did not parse, set aside instead of overwritten (see [Control state versus config](#control-state-versus-config)). |
| `.last-prune` | Empty marker written by the scheduled prune; its modification time is when the prune last ran. Only exists when `state.retentionDays` is set. |
| `teach/moments/<id>.json` | One Teachable Moments file. Written only when `teach.enabled` is on. |
| `teach/outbox/<id>.json` | A pending Hindsight retain, delete or tag update. |
| `teach/inbox/<id>.json` | A finished-turn digest waiting for `teach observe`. `teach observe --file` deletes the file afterwards, and only when the path resolved to a file under this directory. A refused path is left alone. |
| `teach/skill-drafts/<name>/SKILL.md` | A rendered skill draft. Hermes installs from here through `skill_manage`; ultrathink never writes `~/.hermes/skills`. |

**Lock waits.** State writes hold `<file>.lock`, and how long a writer waits for a held lock depends on the process it runs in. A hook entrypoint (`hooks/uplift.ts`, `hooks/engine.ts`, `hooks/answers.ts`, `hooks/stop.ts`, including the planner's plan save and tracker checkpoints) waits up to 15 s and then runs unlocked with one logged line, so a stuck lock cannot block a prompt for good. A command-line writer never writes unlocked: the `/ultrathink-*` toggles and `bin/ultrathink` commands that write `control.json`, `grok-bot answers` and `refs`, and `track complete` wait up to 30 s and then fail with a lock error, and `bin/ultrathink-mcp session mark` waits up to 120 s. The Omp extension runs inside the TUI and blocks it while it waits, so it keeps a 2 s wait; its unlocked fallback is not reported in the TUI. These waits are fixed in code (`HOOK_LOCK`, `CLI_LOCK` and `OMP_LOCK` in `src/claude/state.ts`), not configuration keys. A lock whose holder process has died is taken over at once; a live holder's lock is never taken.

## Control state versus config

There are two layers:

- **Config files** are shared by every host and are edited by hand (or by `notion init --write-config`).
- **Control state** is `control.json` in one host's state directory. The `/ultrathink-*` commands in an agent and `bin/ultrathink` on the command line write it. It only affects that host.

A value in the control state beats the config value until you change it again:

| Command | Control field | Overrides |
|---|---|---|
| `/ultrathink-off`, `/ultrathink-on`, `bin/ultrathink off`, `bin/ultrathink on` | `enabled` | `uplift.enabled` |
| `/ultrathink-skip` (Omp, and Claude Code via `${CLAUDE_SESSION_ID}`), `bin/ultrathink skip --session <id>`, `ctl skip --session <id>` (grok-bot) | per-session flag `sessions/<id>.skip` | Skips the next prompt of that session once, then clears itself. Not a `control.json` field. A skip with no session id is refused and arms nothing. |
| `/ultrathink-track off`, `/ultrathink-track on`, `bin/ultrathink track off`, `bin/ultrathink track on` | `trackEnabled` | `track.enabled`. `off` also stops the kickoff skill and `track complete` from creating rows. |
| `bin/ultrathink think on`, `bin/ultrathink think off` | `thinkEnabled` | `think.enabled` |
| `bin/ultrathink hitl on`, `bin/ultrathink hitl off` | `hitlEnabled` | `hitl.enabled` |
| `bin/ultrathink grok engine auto`, `… engine claude`, `… engine grok`, `… engine muse` | `engine` | `think.engine` (`auto` follows the config) |

`ULTRATHINK_TRACK=0` beats both the control state and the config, for the planner's own row creation. `ULTRATHINK_UPLIFT=0` and `ULTRATHINK_SHIP=0` likewise beat both for planning and ship.

`bin/ultrathink` picks the state directory from `ULTRATHINK_HOST`, else from the detected host: Grok Build when `GROK_PLUGIN_ROOT`, `GROK_HOOK_EVENT` or `GROK_SESSION_ID` is set, Muse when `MUSE_TOOL_USE_ID` or `MUSE_PLUGIN_ID` is set, and Claude Code otherwise. Run from a plain shell, it changes the Claude Code state. See [Commands](commands.md) for every command and how each host shows the reply.

A `control.json` that does not parse is set aside as `control.json.corrupt-<epochMs>`: the prompt in flight runs with no toggles, a debug line (`ULTRATHINK_DEBUG=1`) names the file, and you re-apply any toggle you had set (`/ultrathink-off`, `think`, `hitl`, `track`, `engine`). The next toggle write stores only the toggle it was asked for, never an empty file produced by a failed read. A `control.json` that cannot be read at all (permissions, I/O) is read as no toggles for the prompt in flight and left in place; a toggle write refuses to build on it, prints one line (`ultrathink: control.json could not be read ...`), exits non-zero on the command line and writes nothing, so your other toggles are kept. A toggle write that cannot get the file's lock within 30 seconds fails the same way (`control.json is locked by another process`).

Session and control files are written under a file lock whose holder is checked for liveness (a live holder's lock is never taken, whatever its age). How long a writer waits depends on where it runs: a hook (`hooks/answers.ts`, `hooks/stop.ts`, the planner's plan save) waits up to 15 s, then writes unlocked and logs one line; a command-line writer (`bin/ultrathink` toggles, `ultrathink-mcp session mark`, `grok-bot answers` and `refs`, `track complete`) waits up to 30 s and then fails with a one-line error rather than write unlocked; the Omp extension waits 2 s, because it runs inside the TUI and must not freeze it.
