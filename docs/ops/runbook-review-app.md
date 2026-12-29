# Runbook: Ultrathink review GitHub App (Phase 175)

Operator runbook for the review control plane. Live state lives in
`/var/lib/ultrathink-review` (mode `0700`, credential files `0600`);
code lives in `/opt/ultrathink/releases/<sha>-<utc>` with
`/opt/ultrathink/current` pointing at the active release
(`deploy/ultrathink-release.sh` manages the symlink).
The control plane listens on `127.0.0.1:8796` only; the public surface
is `deploy/nginx-review.swcstudio.space.conf`
(`https://review.swcstudio.space`).

Units:

| Unit | File | Role |
|---|---|---|
| `ultrathink-review.service` | `deploy/ultrathink-review.service` | Control plane (`services/review-app/server.ts`), user `ultrathink-gh` |
| `ultrathink-review-worker.service` | `deploy/ultrathink-review-worker.service` | Review worker (`services/review-app/review-worker.ts`), user `ultrathink-muse`, serves bundles on `/run/ultrathink-review/worker.sock` |
| `ultrathink-review-reconcile.service` + `.timer` | `deploy/ultrathink-review-reconcile.*` | Missed-delivery reconciler (oneshot, every 5 min), user `ultrathink-gh` |
| `ultrathink-review-drill.service` + `.timer` | `deploy/ultrathink-review-drill.*` | Monthly non-destructive kill-switch drill (15th, 05:23 UTC + 30 min jitter), user `ultrathink-gh` |

All units read `/etc/ultrathink/review.env` (`EnvironmentFile`; the
drill unit tolerates its absence with the `-` prefix). Keep each repo
unit file and its installed copy in sync, then
`systemctl daemon-reload` and restart.

## 1. Routes and environment

Closed route table (`services/review-app/server.ts`, `createReviewApp`):

| Method + path | Purpose |
|---|---|
| `GET /healthz` | Liveness: sqlite `quickCheck` + `ping`; JSON `{ status, mode, registered, deliveries, jobsQueued, installations }`; 503 when unhealthy |
| `GET /metrics` | JSON: store counts (`deliveries`, `jobsQueued`, `installations`) plus quality, weekly and calibration payloads from `review-metrics.jsonl` / `review-calibration.jsonl`; 500 `metrics_unreadable` when the files do not parse |
| `GET /metrics/weekly` | Same weekly payload as plain text (`formatMetrics`), for dashboards that scrape text |
| `GET /github/manifest/start` | Manifest-registration start (browser) |
| `GET /github/manifest/callback` | Manifest-conversion callback; writes `github-app.json` identity, `github-app.pem`, webhook-secret file into the state dir |
| `GET /github/setup` | Post-install setup page |
| `POST /github/webhook` | HMAC-verified deliveries only; max body 5 MiB (413 above); everything else is 404 |

Environment (`services/review-app/config.ts`, `loadReviewConfig`; errors
name the variable, never the value):

| Variable | Default | Notes |
|---|---|---|
| `ULTRATHINK_REVIEW_MODE` | `off` | Ladder `off \| shadow \| check \| fix \| merge` |
| `ULTRATHINK_REVIEW_PORT` | `8796` | Integer 1024-65535 |
| `ULTRATHINK_REVIEW_PUBLIC_ORIGIN` | `https://review.swcstudio.space` | Bare https origin (http allowed on loopback only) |
| `ULTRATHINK_REVIEW_STATE_DIR` | `/var/lib/ultrathink-review` | Also exported as `ULTRATHINK_REVIEW_STATE_DIR` on the units; DB at `$STATE_DIR/review.sqlite` unless overridden |
| `ULTRATHINK_REVIEW_DB_PATH` | `$STATE_DIR/review.sqlite` | Override for tests / smoke |
| `ULTRATHINK_REVIEW_MANIFEST_PATH` | `deploy/github-app-manifest.json` | Registration manifest |
| `ULTRATHINK_REVIEW_WORKER_SOCKET` | `/run/ultrathink-review/worker.sock` | Worker bundle socket (Phase 170 protocol) |
| `GITHUB_APP_OWNER` / `GITHUB_APP_OWNER_KIND` | `swcstudiospace` / `org` | `OWNER_KIND` is `org` or `user` |
| `GITHUB_APP_ID` / `GITHUB_APP_CLIENT_ID` / `GITHUB_APP_SLUG` | Stored `github-app.json` identity | Env wins; state-dir file counts when present |
| `GITHUB_APP_PRIVATE_KEY_PATH` | `$STATE_DIR/github-app.pem` | Env path wins; else state-dir file when it exists |
| `GITHUB_APP_WEBHOOK_SECRET_PATH` | `$STATE_DIR/github-app-webhook-secret` | Same resolution; empty file is a startup error |

Missing App credentials are not an error: the service boots
unregistered and only the manifest, setup and health routes answer
(`registered: false` in `/healthz`).

Loopback probes (drill legs 2-3 use these):

```sh
curl -s http://127.0.0.1:8796/healthz
curl -s http://127.0.0.1:8796/metrics
curl -s http://127.0.0.1:8796/metrics/weekly
journalctl -u ultrathink-review -n 50 --no-pager
```

## 2. Key and secret rotation (dual-key window)

Scope: App private key (`github-app.pem`) and webhook secret
(`github-app-webhook-secret`). Both live only in
`/var/lib/ultrathink-review` (0600) and the offline custody copy
(section 6). They are never logged, never serialized into a reply, and
never enter a snapshot (section 8). No secret values are recorded in
this runbook.

### App private key (dual-key window)

GitHub keeps old App keys valid until deleted, so rotation is
hitless when the new key is installed before the old one is removed:

1. Owner: App settings > Private keys > Generate a private key; download
   the new PEM (browser-only step).
2. Stage it next to the live key under a new name in the state dir,
   owner-only permissions:
   `install -m 0600 <new-key> /var/lib/ultrathink-review/github-app.<stamp>.pem`
   (keep `github-app.pem` untouched so the running broker keeps minting).
3. Point the new key at the service without touching the old one:
   set `GITHUB_APP_PRIVATE_KEY_PATH` to the staged file in
   `/etc/ultrathink/review.env`, then
   `systemctl daemon-reload && systemctl restart ultrathink-review`.
4. Verify: `/healthz` shows `registered: true`; watch one delivery
   mint and publish (`journalctl -u ultrathink-review`), or run the
   reconciler once (`systemctl start ultrathink-review-reconcile.service`)
   and confirm no `installation token mint failed` lines.
5. Promote: move the staged file over `github-app.pem`
   (or leave the env override and document it), restart once more,
   re-verify.
6. Only then: delete the old key in App settings. If step 4 fails,
   revert `GITHUB_APP_PRIVATE_KEY_PATH` to the old file and restart;
   the old key was never deleted, so rollback is one restart.
7. Update the offline custody copy (section 6) to the new key and
   destroy the superseded offline copy per the retention policy.

### Webhook secret (single value: swap, then restart)

HMAC has no dual-secret window in this service: the secret is read at
startup and compared in constant time per delivery. Rotate in a quiet
window:

1. Owner: App settings > Webhook secret: generate a new secret value.
2. Write it (no trailing newline matters; the loader trims) to a
   staged file, `install -m 0600`, and set
   `GITHUB_APP_WEBHOOK_SECRET_PATH` to it in `/etc/ultrathink/review.env`.
3. Save the same value in App settings, then restart the control plane
   immediately: `systemctl restart ultrathink-review`. Deliveries
   signed with the old secret between the settings save and the
   restart are rejected (401) and must be redelivered (section 4).
4. Verify: send or redeliver one `ping` event; expect 200 and a journal
   line, and no `webhook signature mismatch` lines. Promote the staged
   file over `github-app-webhook-secret` if a staged name was used.
5. Update the offline custody copy (section 6).

## 3. Installation suspend / reinstall

The App installation (org `swcstudiospace`, selected repositories) is
owner-managed in the GitHub UI; the service only records what the
reconciler last saw (`installations` table: `active | suspended |
deleted`). The worker holds no GitHub token, no database and no App
key, so suspending the installation stops GitHub traffic without
touching worker state.

Suspend (stops all deliveries; queue drains, nothing new arrives):

1. Owner: org Settings > GitHub Apps > Ultrathink > installation >
   Suspend (or Suspend on the installation page).
2. Confirm quiet: `/metrics` `jobsQueued` stops growing; reconciler
   logs show no new heads enqueued; nginx access log shows no
   `POST /github/webhook` from hook ranges.
3. Leave the units running (they idle) or stop them (section 7).

Resume / reinstall:

1. Owner: same page > Unsuspend, or install the App on the
   repositories again (re-approve only if permissions changed).
2. If the App was uninstalled and reinstalled, the installation id
   changes: the reconciler picks it up on its next 5-minute run
   (or `systemctl start ultrathink-review-reconcile.service` now) and
   enqueues heads the webhook queue never saw.
3. Redeliver anything missed while suspended (section 4).
4. Verify: `/healthz` `installations >= 1`, one fresh delivery returns
   200, and the dashboard counts move.

Permission increases always need owner re-approval; the App cannot
grant itself new scopes.

## 4. Redelivery procedure

GitHub does not durably retry failed deliveries; the reconciler (every
5 min) enqueues PR heads the webhook queue never saw, but it is a
backstop, not a substitute for redelivery.

Single delivery (signature fixed, brief outage, new secret cut over):

1. Owner: App settings (or repo Settings > Webhooks > Recent
   Deliveries for the installation) > find the failed delivery
   (non-2xx response or red `X`) > Redeliver.
2. Confirm: nginx access log shows the `POST /github/webhook` from a
   hook range; the app journal shows the delivery accepted; `/metrics`
   `deliveries` increments; a duplicate redelivery of an already-seen
   `X-GitHub-Delivery` id is deduped, not double-queued.

Bulk gap (outage longer than minutes, nginx down, bad secret window):

1. Do not redeliver one by one. Run the reconciler:
   `systemctl start ultrathink-review-reconcile.service`, then
   `journalctl -u ultrathink-review-reconcile -n 50 --no-pager`.
2. It lists open PRs per installed repository and enqueues heads the
   `deliveries` table never saw; dispatch then processes each head once.
3. Confirm the queue drains: `/metrics` `jobsQueued` returns to ~0 and
   check runs appear on the affected PRs.

Replay caveat: redelivery re-sends the original payload (original
head SHA). A PR whose head moved since is handled by the head-change
rule (new head disarms/supersedes the old job); the stale redelivery
does not merge or publish over the newer run.

## 5. Quota dashboards

Signals come from the service itself plus GitHub-side quota pages.
Quota exhaustion degrades closed: reviews end `action_required` /
`neutral`, never a synthetic score (LP8, section 9).

| Source | What to watch | How |
|---|---|---|
| `GET /metrics` (JSON) | `jobsQueued` growth, `deliveries` rate, `quality` / `calibration.eligibility`, `weekly` summary | Scrape or `curl -s 127.0.0.1:8796/metrics \| bun -e ...`; alert when `jobsQueued` grows across reconciler runs |
| `GET /metrics/weekly` (text) | Weekly formatted summary for status pages / chatops | `curl -s 127.0.0.1:8796/metrics/weekly` |
| `journalctl -u ultrathink-review-worker` | Muse subscription rest: auth failures, `dispatch.retryable` with 401/402/429 | Queue holds; do not restart the worker into a tighter loop |
| GitHub App settings > Insights / rate limit | Primary + secondary rate-limit consumption, 5xx bursts | Owner-visible; compare against `/metrics` delivery rate |
| nginx access/error log | `POST /github/webhook` rate vs `limit_req` 429s, non-hook-range 403s | Distinguishes GitHub-side quiet from edge-blocked traffic |
| `ultrathink-snapshot.sh status` | Newest snapshot age, ring count, free space, last off-host push | DR freshness for section 8 |

Under quota pressure: expect `runOnce` to report `requeued` with
`dispatch.retryable` events and no scores/artifacts (chaos-tested:
broker-down and GitHub-5xx legs requeue retryable, publish nothing,
write no review JSON). The queue drains after reset without operator
replay; confirm `jobsQueued` falls and new check runs publish.

A requeued ingestion or dispatch job is held (`review_jobs.held_until`)
for 1, 2, 4 and 8 minutes, or longer (up to an hour) when GitHub sends a
retry hint, before the next claim, and the fifth failed attempt ends `needs_human`.
A requeued merge job is not held: the next merge tick checks it again,
up to 240 attempts. Each of the three stages counts attempts separately.

A finished worker result is stored in `worker_results` until its job leaves
dispatch. A retried job, or one reclaimed after a kill, uses it and records
`dispatch.result_reused` instead of a second `model.invocation`. The worker is
asked again when its input changed (diff, files, checks, calibration ledger or
model), and after a fix call that failed.

KB write-backs and work orders that fail are tried every 15 minutes until
24 hours after the first attempt (`created_at` of the emission row). `updated_at`
is the latest claim or outcome, and a `pending` row is taken over 10 minutes
after it.

## 6. Alert table

| Alert / symptom | Likely cause | First check | Action |
|---|---|---|---|
| `/healthz` 503 or connection refused | Service down, sqlite `quickCheck` failing, bad env | `systemctl status ultrathink-review`; `journalctl -u ultrathink-review -n 50 --no-pager` | Fix env per error (names the variable), `daemon-reload`, restart; start-limit (5 in 60 s) means fix first, not restart-loop |
| `webhook signature mismatch` burst | Secret rotated on one side only, or forged traffic | Compare rotation step (section 2); nginx source IPs vs hook ranges | Finish the secret cutover and redeliver (section 4); forged traffic stays 401 by design |
| `installation token mint failed (401/403)` | Key rotated/deleted early, installation suspended, App id mismatch | `/healthz registered`, installation status page | Restore old key path (dual-key window, section 2) or unsuspend (section 3) |
| `dispatch.lease_lost` event | The head was superseded, or the lease was taken over, mid-review | The job's `job_events` | None for a superseded head; the newer job reviews it |
| `jobsQueued` grows, `published: 0, requeued: N` | Broker down / GitHub 5xx / quota rest | Worker journal; `dispatch.retryable` event details (status code in detail) | Wait out transient 5xx; quota rest degrades closed (section 5); do not force-publish |
| `sandbox-violation` / witness `could not run` / exit 137 | Bubblewrap denied, worker OOM (1 G cap) | `ultrathink-review-worker.service` journal; `systemd-cgtop` | Host/user-namespace or memory fix; witnesses stay unproven, never proven, by construction |
| nginx 429 on `/github/webhook` | `limit_req` 120r/m per peer bursting (bulk redelivery) | nginx error log | Pace redeliveries; prefer the reconciler for bulk gaps |
| nginx 403 on `/github/webhook` | Source outside hook ranges (`GET /meta .hooks`, refreshed 2026-12-05, quarterly refresh) | `gh api meta --jq '.hooks[]'` vs `allow` list | Refresh the allow list and `nginx -t && systemctl reload nginx`; HMAC remains the credential |
| Drill leg FAIL (`mode=off` parse / loopback 200 / snapshot leg) | Broken config, stopped unit, no snapshot yet | Drill journal: `journalctl -u ultrathink-review-drill -n 50 --no-pager` | Config error names the variable; snapshot SKIP before the first tick is normal |
| Snapshot `status` stale / off-host push exit 1 | Disk guard, missing recipient, rsync target down | `ultrathink-snapshot.sh status`; snapshot journal | Local snapshot is kept on push failure; fix recipient/target and let the next tick push |

## 7. PEM offline-backup custody

The PEM (`github-app.pem`) and the webhook secret file live in exactly
two places: the live state dir (`/var/lib/ultrathink-review`, 0600)
and the owner's offline custody copy. They never enter any other copy:

- Excluded from every snapshot: `deploy/ultrathink-snapshot.sh`
  `snapshot_tree()` rsyncs `tree/review/` with
  `--exclude review.sqlite* --exclude github-app.pem --exclude
  github-app-webhook-secret`, then copies only `review.sqlite`
  consistently; the main ring DB path is untouched.
- Excluded from off-host pushes by construction (the encrypted
  `.sqlite.age` carries no credential material) and from logs, replies
  and metrics (the secret value is never logged or serialized).
- Owner-blocker 5: after manifest conversion, copy the converted key
  into the offline age-encrypted backup promptly; a lost conversion
  response cannot be re-downloaded and means regenerating the key in
  App settings (which then follows the rotation procedure, section 2).
- Rotation and reinstall both end with "update the custody copy":
  the offline copy must match the live key/secret, and superseded keys
  are destroyed per the retention policy, not left in old backups.
- Restore never recreates credentials from a snapshot (there are none
  there): after a DR restore (section 8), the operator re-places the
  PEM and secret from custody before the service reports
  `registered: true`.

## 8. Kill switches (LP7: every switch executed once with timing)

Three independent stops, fastest first. All are safe to run in any
mode; none deletes state.

1. `mode=off` (config switch, boots HTTP-only by construction):
   set `ULTRATHINK_REVIEW_MODE=off` in `/etc/ultrathink/review.env`,
   `systemctl daemon-reload && systemctl restart ultrathink-review`.
   Off mode starts no broker, no timers and no GitHub calls (release
   smoke proves this per release: `review_smoke_test` boots
   `mode=off` unregistered against a throwaway state dir and probes
   `/healthz` + `/metrics` on loopback). The monthly drill proves the
   switch still parses without touching live mode (drill leg 1, throwaway
   state dir).
2. `systemctl stop` (unit switch):
   `systemctl stop ultrathink-review-worker ultrathink-review` stops
   dispatch and publishing; the reconciler timer keeps firing but its
   oneshot finds no consumer and exits. Restart with `start` (worker
   first so the bundle socket exists before dispatch claims work), or
   `restart` both. The drill proves the unit is installed and therefore
   stoppable (drill leg 2).
3. Installation suspend (GitHub-side switch, section 3): owner
   suspends the installation; deliveries stop at the source while units
   idle. Strongest isolation (survives a local misconfiguration), slowest
   to reverse (UI round-trip + redelivery/reconcile).

LP7 status: owner-executed, timing recorded by the owner. No live
kill-switch timing is claimed here; the automated drill explicitly
never toggles the live mode, never restarts a unit and never calls
GitHub (`deploy/ultrathink-review-drill.sh`: legs print
`PASS ... (kill switch boots HTTP-only)`, `PASS ... (systemctl stop
available)`, `PASS /healthz is 200`, `PASS snapshot tree carries ...`,
or `SKIPPED` with the reason; live timing stays an LP7 owner action).

## 9. `systemd-analyze security` exposure levels

Measured with `systemd-analyze security --offline=true <unit file>`
(Phase 175 worktree). Recorded here so drift is visible:

| Unit | Exposure | Note |
|---|---|---|
| `ultrathink-review.service` | **1.4 OK** | Strict baseline; `MemoryDenyWriteExecute` deliberately unset (Bun JavaScriptCore JIT) |
| `ultrathink-review-worker.service` | **2.0 OK** | Same baseline plus `RestrictNamespaces=user mnt pid net ipc uts` for bubblewrap witness execution |
| `ultrathink-review-reconcile.service` | **1.4 OK** | Same baseline as the control plane (oneshot, shares state dir + credentials) |
| `ultrathink-review-drill.service` | **1.4 OK** | Hardest sandbox (`ProtectHostname`, `RemoveIPC` on top of the baseline; `@resources` not excluded so Bun `setrlimit` survives) |

Re-audit with `systemd-analyze security ultrathink-review[-worker|-reconcile|-drill]`
after any unit change; `policy/units.rego` gates the unit file set
(review + worker + reconcile scoped, drill unit scoped).

## 10. DR restore of `/var/lib/ultrathink-review` from `tree/review/`

The review database rides the main snapshot ring: each tick stages the
file layer under `tree/ultrathink-<stamp>/`, with the review state at
`tree/ultrathink-<stamp>/review/` carrying `review.sqlite` (consistent
copy) plus non-secret state files. The PEM and webhook secret are never
in the tree (section 6); the drill proves the newest tree carries
`review/review.sqlite` (drill leg 4).

Restore (operator, services stopped):

```sh
systemctl stop ultrathink-review-worker ultrathink-review
# Newest tree with a review database:
ls -d /var/backups/ultrathink/ring/tree/*/review/review.sqlite | sort | tail -1
# Restore the database file (example target; adjust stamp):
cp -- <newest-tree>/review/review.sqlite /var/lib/ultrathink-review/review.sqlite
# Restore non-secret state files around it (never credentials):
rsync -a --exclude 'review.sqlite*' --exclude 'github-app.pem' \
  --exclude 'github-app-webhook-secret' \
  <newest-tree>/review/ /var/lib/ultrathink-review/
chown -R ultrathink-gh:ultrathink-gh /var/lib/ultrathink-review
chmod 0700 /var/lib/ultrathink-review
# Re-place credentials from offline custody (section 6), then:
systemctl start ultrathink-review-worker ultrathink-review
curl -s http://127.0.0.1:8796/healthz   # registered: true, counts sane
systemctl start ultrathink-review-reconcile.service  # backfill the gap
```

Verify: `/healthz` 200 with `registered: true`, `/metrics`
`deliveries`/`installations` match pre-loss expectations, and the
reconciler enqueues then drains the missed heads.

## 11. Live-proof status (LP7 / LP8 / LP10)

- LP7 (kill switches): owner-executed. Each switch in section 8 is run
  once by the owner with timing; timings are recorded by the owner,
  not claimed in this runbook. The monthly drill (`ultrathink-review-drill.timer`)
  keeps the switches proven-available between owner runs.
- LP8 (quota behavior): owner-executed. The owner drives reviews to
  subscription rest and observes degradation to `action_required` /
  `neutral` (never a synthetic score) and queue drain after reset. No
  SLO or latency number is claimed here.
- LP10 (second-party install): explicit remaining gap. No
  installability claim is made; BYO-credential transport is a future
  program. This runbook covers the owner-installed single installation
  only.
- No Greptile-parity claim is made anywhere in this runbook; promotion
  to required check stays exit-gated on LP6 + LP9 per the program plan.
