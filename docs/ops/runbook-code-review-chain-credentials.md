# Runbook: code review chain credentials (Muse > Claude > Qwen > DeepSeek > OpenRouter)

The CI review driver (`src/ship/muse-ci.ts` via `src/ship/review-hierarchy.ts`) runs a five-bot replacement chain. Each leg runs only when every earlier leg failed or was credential-skipped. Muse stays primary; Claude (Anthropic API) and DeepSeek (DeepSeek API) are additive fallbacks ahead of Qwen and OpenRouter.

## Chain at a glance

| Order | Leg | Transport | Default model | Model override variable | Credential secret | Signal source |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Muse | `muse exec` CLI | `muse-ember-1.1` (pinned) |: | `MUSE_OAUTH_TOKEN` + `MUSE_AUTH_JSON` | `muse-ember` |
| 2 | Claude | Anthropic Messages API (`api.anthropic.com`) | `claude-haiku-5-5` | `ULTRATHINK_CLAUDE_REVIEW_MODEL` | `ANTHROPIC_API_KEY` | `claude-api` |
| 3 | DeepSeek | DeepSeek API (`api.deepseek.com`, text diff only) | `deepseek-v4-flash-vision-exp` | `ULTRATHINK_DEEPSEEK_REVIEW_MODEL` | `DEEPSEEK_API_KEY` | `deepseek-api` |
| 4 | Qwen | `qwen` CLI | `qwen4-max` | `ULTRATHINK_QWEN_REVIEW_MODEL` | `QWEN_AUTH_JSON` (legacy `QWEN_API_KEY`/`OPENAI_API_KEY`) | `qwen-code` |
| 5 | OpenRouter | `omp -p` CLI | `meta/muse-ember-1.1:free` | `ULTRATHINK_REVIEW_MODEL` / `ULTRATHINK_OPENROUTER_MODEL` | `OPENROUTER_API_KEY` | `omp-openrouter` |

Semantics:

- **Replacement, not a vote.** Any failure of the active leg (quota exhaustion, HTTP 401/403/404/429/5xx, timeout, unparseable reply, score/findings mismatch) falls through to the next leg. The winning leg's model id and signal source stamp the review result.
- **Credential-absent legs are skipped, never spawned.** A blank or missing key is reported as `skipped (no <KEY> ...)` in the final error when every leg fails.
- **`ai-security` stage chain is opt-in.** The required AI chained-exploit security stage (`src/ship/ai-security.ts`) runs on Muse only by default, so the PR diff and deterministic findings never reach the other providers. Setting `MUSE_SECURITY_AI_HIERARCHY=on` (the reference `.github/workflows/muse-review.yml` sets it) opts that stage into this hierarchy: an exhausted Muse then no longer fails it (its detail names the leg/model, e.g. `via claude-api claude-haiku-5-5`), and the Claude/DeepSeek keys cover both the review and the `ai-security` stage. `ULTRATHINK_REVIEW_HIERARCHY=off` pins Muse for both. The stage keeps its own sticky leg, and its timeout bounds the whole chain rather than each leg.
- **Fail closed.** When no leg can run or every leg fails, the review result is `failed` with `score: null` and an error naming each leg's redacted reason. A score is never fabricated.
- **Model ids are configurable and validated.** Defaults live in `src/review/api-providers.ts` (`CLAUDE_REVIEW_API_DEFAULT_MODEL`, `DEEPSEEK_REVIEW_API_DEFAULT_MODEL`). An invalid id fails the leg naming the variable; the driver never substitutes a different model.
- **Secrets are redacted.** API keys never reach argv, logs, comments, artifacts or thrown errors (`redactSecrets`).
- **Each leg holds only its own key.** `defaultRun` removes the model credentials (`ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `QWEN_API_KEY`, `OPENAI_API_KEY`, `MUSE_OAUTH_TOKEN`) from every child's inherited environment, so an agent reading the PR diff gets a key only when its own leg passes it (Qwen and omp pass OpenRouter's). Claude and DeepSeek call their APIs in the driver process.

## Exact keys the workflows read

`.github/workflows/muse-review.yml`, step `Run Muse review + fix loop`:

| Kind | Key | Read by | Default when unset |
| --- | --- | --- | --- |
| Secret | `ANTHROPIC_API_KEY` | Claude review leg | leg skipped |
| Secret | `DEEPSEEK_API_KEY` | DeepSeek review leg | leg skipped |
| Variable | `ULTRATHINK_CLAUDE_REVIEW_MODEL` | Claude leg model | `claude-haiku-5-5` |
| Variable | `ULTRATHINK_DEEPSEEK_REVIEW_MODEL` | DeepSeek leg model | `deepseek-v4-flash-vision-exp` |
| Variable | `ULTRATHINK_QWEN_REVIEW_MODEL` | Qwen leg model; set to `qwen3.8-flash` to use the Flash model on a Qwen Chat plan | `qwen4-max` |
| Existing secrets | `MUSE_OAUTH_TOKEN`, `MUSE_AUTH_JSON`, `MUSE_BOT_APP_ID`, `MUSE_BOT_PRIVATE_KEY`, `MUSE_PANEL_SECRET`, `QWEN_AUTH_JSON`, `OPENROUTER_API_KEY` | Muse / Qwen / OpenRouter legs and verdict identity | existing behavior |
| Existing variable | `ULTRATHINK_OPENROUTER_MODEL` | OpenRouter model | `meta/muse-ember-1.1:free` |

The org Code Actions composite (`swcstudiospace/.github`, `actions/provider-select`) uses the same provider names and reads `ANTHROPIC_API_KEY` / `DEEPSEEK_API_KEY` plus optional probe inputs (`CLAUDE_MODEL`, `DEEPSEEK_MODEL`, `CLAUDE_HTTP_STATUS`, `DEEPSEEK_HTTP_STATUS`, `CLAUDE_PROBE_OUTPUT_FILE`, `DEEPSEEK_PROBE_OUTPUT_FILE`). The composite keeps its own default order (`muse,claude,deepseek,qwen,openrouter`) and advances only on a `usage-exhausted` classification, so a failing Qwen login would stop it rather than fall through; nothing in the estate's gate path calls it. The CI driver is the gate: its order is Muse > Claude > Qwen > DeepSeek > OpenRouter and it falls through on any failure.

## Setup gates: when to put credentials into GitHub

### Gate 1: wiring merged (no new secrets required)

Merge the wiring PRs in this order:

1. `swcstudiospace/ultrathink`: five-bot hierarchy + Claude/DeepSeek API legs.
2. `swcstudiospace/.github` (Code Actions): provider-select five-provider hierarchy + template/workflow secret passthrough + `REVIEWER_REF` bump to the merged ultrathink commit.

Local gates must be green first (`bun run check`, `bun run lint`, targeted tests, provider-select unit tests). Nothing in Gate 1 needs the new credentials: absent keys simply skip the Claude and DeepSeek legs.

### Gate 2: owner adds the credentials (this is when to add them to GitHub)

After Gate 1 is merged and before you rely on the chain to pass the `Ultrathink Muse Review` check, add the two new secrets and two variables under **Settings → Secrets and variables → Actions** (org level, visibility all: the same scope as the existing `MUSE_*` / `OPENROUTER_API_KEY` secrets), or repo level for `swcstudiospace/ultrathink` only. Credentials are entered by a human; never paste values into chat, PRs, commits or logs.

```sh
# Read each key from a file via stdin so the value never lands in shell history/argv.
gh secret set ANTHROPIC_API_KEY --org swcstudiospace --visibility all < /path/to/anthropic-api.key
gh secret set DEEPSEEK_API_KEY  --org swcstudiospace --visibility all < /path/to/deepseek-api.key

# Model-id variables (optional; these are the defaults).
gh variable set ULTRATHINK_CLAUDE_REVIEW_MODEL   --org swcstudiospace --visibility all --body "claude-haiku-5-5"
gh variable set ULTRATHINK_DEEPSEEK_REVIEW_MODEL --org swcstudiospace --visibility all --body "deepseek-v4-flash-vision-exp"
gh variable set ULTRATHINK_QWEN_REVIEW_MODEL     --org swcstudiospace --visibility all --body "qwen4-max"   # or "qwen3.8-flash"
```

Repo-scoped alternative: replace `--org swcstudiospace --visibility all` with `--repo swcstudiospace/ultrathink`.

Verify names only (never values):

```sh
gh secret list --org swcstudiospace
gh variable list --org swcstudiospace
```

Your Anthropic key must have access to `claude-haiku-5-5`; your DeepSeek key must have access to `deepseek-v4-flash-vision-exp`. If the provider returns 404/400 for the model, the leg fails with `model_not_found` naming the model and the variable to change: no other model is substituted.

### Gate 3: dry run before depending on it

Dispatch the review workflow against a known-safe PR and inspect the run:

```sh
gh workflow run muse-review.yml --repo swcstudiospace/ultrathink -f pr_number=<PR_NUMBER>
gh run list --repo swcstudiospace/ultrathink --workflow muse-review.yml --limit 3
gh run view <RUN_ID> --repo swcstudiospace/ultrathink --log
```

Confirm:

- The log names the provider/model that served the review (Muse first; when Muse reports quota exhaustion such as HTTP 429 `Subscription quota exhausted`, the Claude leg runs next and the verdict reflects `claude-api`).
- When `ANTHROPIC_API_KEY` is added and `DEEPSEEK_API_KEY` is not (or vice versa), the configured leg serves and the unconfigured leg is skipped without failing the chain.
- With `MUSE_SECURITY_AI_HIERARCHY=on`, the `ai-security` stage line shows `ran` with the same `via <signalSource> <model>` stamp (or a failure naming each leg), so an exhausted Muse no longer caps the driver score at 4/5. Without it, the stage stays on Muse.
- No key value appears in logs, comments or artifacts.
- With all five legs uncredentialed or failing, the result is a failed review (no score, no merge).

The review check name stays `Ultrathink Muse Review`; branch protection on `main` already requires it alongside `Check and test (Bun 1.2.x)` and `Check and test (Bun latest)`. No branch-protection change is needed for these additive legs.

### Gate 4: rely on the chain for merges

Only after Gate 3 passes, let PRs merge on the `Ultrathink Muse Review` verdict plus all required checks green. A failed/uncredentialed review never approves a merge.

### Gate 5: rotation and Muse lapse

- **Rotation:** set the new value with the same `gh secret set` command; the next workflow run reads it. Revoke the old key at the provider. Model changes are a variable update with no code commit.
- **Muse lapse:** automatic. When `muse exec` reports quota exhaustion (observed: HTTP 429 `Subscription quota exhausted. Your usage window resets at ...`), the driver falls through to Claude, then Qwen, then DeepSeek, then OpenRouter; the winning leg's stamp is recorded on the verdict.
- **Full chain failure:** the review fails closed (no score, no merge). The failure message enumerates each leg's redacted error so an `auth_failed` or `model_not_found` leg is distinguishable from a quota-exhausted leg. Fix the configuration-class failure (`ANTHROPIC_API_KEY`/`DEEPSEEK_API_KEY` or the model variable) and re-run; do not waive the gate.

### Refreshing the Qwen credentials (`QWEN_AUTH_JSON`)

The Qwen leg runs on a Qwen Chat subscription login, not an API key. `QWEN_AUTH_JSON` is a snapshot of that login (`{"settings": ..., "credentials": ...}`), and the subscription's access and refresh tokens rotate: the snapshot goes stale whenever the login it was copied from refreshes, including from ordinary local use of the `qwen` CLI. A stale snapshot shows up as a Qwen failure that ends immediately (`duration_ms: 0`, `num_turns: 0`, `is_error: true`); the failure message now leads with the CLI's own error. To refresh, on a host where `qwen` is logged in, run `qwen` once so the login is current, then upload only what the runner needs (nothing from `settings.json` such as hooks or env):

```sh
python3 -c "import json,os; print(json.dumps({'settings': {}, 'credentials': json.load(open(os.path.expanduser('~/.qwen/subscription_credentials.json')))}))" \
  | gh secret set QWEN_AUTH_JSON --org swcstudiospace --visibility all
```

**Measured 2026-12-20: the refresh token is single-use.** After one refresh, by the `qwen` CLI anywhere, the previous refresh token returns `session_changed`. The access token lives 15 minutes, so every run that starts from the snapshot refreshes it and consumes that chain. Within one run the CLI writes the rotated credentials back under `~/.qwen`, so later rounds of the same run keep working. The next run starts from the same (now dead) snapshot and fails, and so does any other machine holding that session. **Reusing a consumed refresh token revokes the whole session** (observed once on 2026-12-20): every token of that login then returns `session_changed`, and the `qwen` CLI deletes its `subscription_credentials.json`. A stale snapshot is therefore not merely useless; the run that tries it can kill the live login it was copied from, and recovery is an interactive `qwen` login in a browser. In practice one upload serves one CI run, and a CI-only login does not change that. Until the rotated credentials are written back to the secret, treat Qwen in CI as best-effort and keep Claude and DeepSeek credentialed behind it.

The command prints nothing; never paste the bundle into a PR, issue or chat.

## Troubleshooting matrix

| Symptom in review error | Meaning | Action |
| --- | --- | --- |
| `claude: skipped (no ANTHROPIC_API_KEY ...)` | Secret not visible to the workflow | Add the secret at org or repo scope (Gate 2) |
| `deepseek: skipped (no DEEPSEEK_API_KEY ...)` | Secret not visible to the workflow | Add the secret at org or repo scope (Gate 2) |
| `HTTP 401 (auth_failed)` / `HTTP 403 (auth_failed)` | Key rejected | Rotate/replace the named secret |
| `HTTP 404 (model_not_found) ... check ULTRATHINK_*_REVIEW_MODEL=...` | Model id unavailable to the key | Update the variable to an available model id |
| `HTTP 429 (rate_limited_or_quota_exhausted)` | Provider quota/rate limit (normal Muse lapse) | Chain advances to the next leg; no action unless every leg is exhausted |
| `HTTP 5xx (transient)` | Provider outage | Re-run; chain advances if another leg is credentialed |
| `returned no completion text` | Empty or malformed provider reply | Leg fails and chain advances; inspect the provider status |
| `qwen review failed: ...` | The Qwen CLI itself reported an error (the message leads) | Stale `QWEN_AUTH_JSON` is the usual cause: refresh it (see above) |
