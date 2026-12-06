# Runbook: KB sync daemon (`kb-daemon.service`)

Supervised unified-index builder (ADR-0025). One component owns freshness end
to end: a file-watcher kick, an interval timer, manual `kb sync`, and
reconcile-on-startup all enqueue the same single-flight build job. Concurrent
triggers coalesce; builders never overlap. A failed build never touches the
serving DB (last-known-good); staleness is disclosed, never silent.

## 1. Install / enable

```sh
# Dedicated user (no login, no home until the unit creates it).
sudo useradd --system --user-group --no-create-home \
  --home-dir /var/lib/ultrathink-kb --shell /usr/sbin/nologin ultrathink-kb

# Environment file: endpoint (required) + KB dir. Root-owned, owner-read-only;
# systemd (PID 1) reads it before dropping to the service user.
sudo install -m 0755 -d /etc/ultrathink
sudo tee /etc/ultrathink/kb.env >/dev/null <<'EOF'
ULTRATHINK_SUBSTRATE_EMBED_URL=https://mac-mini.local:8443/v1/embeddings
ULTRATHINK_SUBSTRATE_EMBED_MODEL=substrate-embed-1
ULTRATHINK_KB_DIR=/var/lib/ultrathink-kb
EOF
sudo chmod 0600 /etc/ultrathink/kb.env

# Install and start the unit.
sudo install -m 0644 deploy/kb-daemon.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now kb-daemon
systemctl status kb-daemon --no-pager
```

Verify: `ultrathink-kb daemon status [--json]` shows the lock holder, the last
run (SHA/model/counts/duration), consecutive-failure count, and parked state.

Useful controls (run as the `ultrathink-kb` user or with `--dir` pointing at
`ULTRATHINK_KB_DIR`):

```sh
ultrathink-kb daemon start [--interval-ms <ms>] [--once]  # default interval 15 min
ultrathink-kb daemon stop                                # SIGTERM; lock released, last-known-good kept
ultrathink-kb daemon status [--json]
```

## 2. Post-merge refresh procedure

Merges do not rebuild the index by themselves; freshness comes from two paths:

1. **Manual reconcile (immediate, preferred after a merge):**
   ```sh
   ultrathink-kb reconcile --dir /var/lib/ultrathink-kb
   # or, when the daemon is running, kick it instead of building inline:
   ultrathink-kb sync --daemon-notify --dir /var/lib/ultrathink-kb
   ```
   `--daemon-notify` touches `<dir>/.daemon.notify`; a running daemon picks it
   up on its next 15 s poll and funnels it into the single-flight job. If the
   daemon is parked (5 consecutive failures), the kick unparks it.
2. **Daemon interval (automatic):** every 15 min (`DAEMON_DEFAULT_INTERVAL_MS`)
   the daemon rebuilds when the watcher/notify/state says the tree moved.
   Concurrent triggers coalesce; a manual run colliding with a daemon build
   exits with `locked(holder, since)` instead of queueing; retry on the next
   tick rather than stacking builders.

Confirm freshness with `ultrathink-kb status [--json]` (`fresh`/`stale` plus
`kb-state.json` SHA/time) and the index sidecar `<dir>/index.db.state.json`.

## 3. Mac Mini endpoint config

The endpoint is a network dependency, not a bundled capability (ADR-0023):

- `ULTRATHINK_SUBSTRATE_EMBED_URL`: **required, fail-closed.** Unset, blank,
  or unparseable means embedding is unavailable; there is no default URL and a
  silent no-op is never returned. Keep it in `/etc/ultrathink/kb.env`, never on
  the command line or in logs.
- `ULTRATHINK_SUBSTRATE_EMBED_MODEL`: optional. Unset means the request omits
  `model` and the server default applies; the reply's model is recorded with
  the index state so a model change invalidates stale vectors instead of
  mixing vector spaces.
- Auth follows the Substrate convention: the caller's bearer credential as
  `Authorization: Bearer <token>` (same header scheme as the desk gateway, no
  new secret kind). Error messages are redacted and capped; never log the token.
- The unit keeps egress open on purpose: `PrivateNetwork=false`,
  `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`. Do not tighten either
  without moving the endpoint first.

## 4. Failure drill: endpoint down => stale-serve

Simulate (staging or maintenance window): point `kb.env` at an unroutable
address or stop the Mini, then kick:

```sh
sudo systemctl stop kb-daemon   # optional: test the manual path instead
ultrathink-kb sync --daemon-notify --dir /var/lib/ultrathink-kb
```

Expected behavior (acceptance: stale is served and disclosed, never silent):

1. The build fails with a typed error (config/auth/network/timeout/shape)
   naming the cause plus a resume path (e.g. "set
   `ULTRATHINK_SUBSTRATE_EMBED_URL` … then kick with `kb sync
   --daemon-notify`"). Embedder-down builds complete as **lexical-capable
   indexes labeled with the cause**; serving continues on last-known-good.
2. The serving DB and its sidecar are byte-identical; index time stops
   advancing, which is the visible staleness signal (`run-fail` event, `status`
   reports `stale` with SHA/time).
3. Consecutive failures back off (30 s doubling with jitter, 10 min ceiling).
   After 5 consecutive failures the daemon **parks with a reason** and
   schedules nothing further (never a hot-loop); a manual kick unparks it.
4. Recovery: restore the endpoint, kick once, confirm `run-done` with the new
   SHA/model/counts and `status` back to `fresh`.

## 5. Log and state locations

- **Service log:** `journalctl -u kb-daemon` (`SyslogIdentifier=kb-daemon`,
  structured events: `run-start`, `run-done` with SHA/model/counts/duration,
  `run-fail` with cause + resume path, `parked`, `skip-locked`). No secrets or
  file contents reach the log; build errors are token-free and capped to one
  line.
- **Supervision state:** `<dir>/.daemon.state.json` (failures, parked flag and
  reason, last/next run) and `<dir>/.daemon.lock` (`pid startedAt heartbeat`;
  a heartbeat older than 5 min is stale and reclaimed on start, logged).
- **Serving state:** `<dir>/kb-state.json` (the sync that produced the dir)
  and `<dir>/index.db.state.json` (unified-index provenance: SHA, model,
  built-at; `builtAt` past the stale horizon reads `stale`).
- **Sandbox audit:** `systemd-analyze security kb-daemon` (baseline mirrors
  `ultrathink-review-worker.service`).
