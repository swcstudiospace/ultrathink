<!-- openwiki:v1 {"module":"deploy","sourcesHash":"3b0fc43dcdc6f293cd87f2a7e282b6d4084ff8c1dc69c4abb03899bf8dcaba01","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["deploy/drift-check.sh","deploy/ultrathink-backup.sh","deploy/ultrathink-cert-renew.sh","deploy/ultrathink-dr-lib.sh","deploy/ultrathink-pki.sh","deploy/ultrathink-release.sh","deploy/ultrathink-restore.sh","deploy/ultrathink-review-drill.sh","deploy/ultrathink-snapshot.sh"]} -->
# deploy

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase contains the deploy, release, TLS, backup, snapshot, restore, and drift-checking shell tooling for the ultrathink services.

## Interface

- `deploy/drift-check.sh` takes `--unit-dir`, `--install-dir`, and `--report`, plus optional `--remediation-plan` and `--live <​url>`; it compares `ultrathink-*.service` and `ultrathink-*.timer` files by SHA-256 and writes a JSON report.
- `deploy/ultrathink-backup.sh` exposes `run`, `backup`, `verify <​archive>`, and `prune`; `run` invokes backup, state pruning, and database pruning as separate steps.
- `deploy/ultrathink-cert-renew.sh` takes no subcommand; it renews the `app`, `edge`, and `ops` leaves and reloads affected services.
- `deploy/ultrathink-dr-lib.sh` is sourced, not executed; it defines `dr_setting`, `dr_bun`, `dr_age`, `dr_rsync`, `dr_now_ms`, `dr_timing`, `dr_free_bytes`, `dr_snapshot_cli`, `dr_repo_root`, `file_value`, `say`, `warn`, and `die`.
- `deploy/ultrathink-pki.sh` exposes `init-root`, `init-intermediate`, `sign-intermediate`, `issue`, and `renew-if-due`.
- `deploy/ultrathink-release.sh` exposes `release <​git-ref>`, `rollback`, and `status`; when executed directly it dispatches on the first argument, while sourcing defines its functions without dispatching.
- `deploy/ultrathink-restore.sh` exposes `restore`, `promote`, and `drill`, with source selection via `--at`, `--snapshot`, or `--archive`.
- `deploy/ultrathink-review-drill.sh` takes no arguments and prints per-leg `PASS`, `FAIL`, or `SKIPPED` lines.
- `deploy/ultrathink-snapshot.sh` exposes `tick` and `status`.

## Contracts

- Exit behaviour differs by script: `deploy/drift-check.sh` exits 0 when all units match and any live check passes, 1 on drift, missing units, or live failure after writing the report, and 2 on usage or configuration errors without writing a report; `deploy/ultrathink-restore.sh` and `deploy/ultrathink-snapshot.sh` document 0/1/2 as success, failure, and usage or configuration; `deploy/ultrathink-release.sh` uses 2 from `usage()` and 1 from `die()`; `deploy/ultrathink-pki.sh` uses 1 from `die()` and 2 for empty or unknown commands.
- `deploy/drift-check.sh` writes the report via a temporary file in the report directory followed by `mv`; `--remediation-plan` only prints `install` commands for drifted units and `systemctl daemon-reload`, and does not print commands for missing units.
- `deploy/ultrathink-backup.sh` validates `KEEP` as an integer of at least 1 and `RETENTION_DAYS` as a non-negative integer; when run as root for modes other than `verify`, it re-executes as the service user; `verify` checks `SHA256SUMS`, SQLite integrity, `oauth.json` JSON validity when present, declared directories and files from `BACKUP_INFO`, and the audit chain when audit files are present.
- `deploy/ultrathink-pki.sh` validates leaf names, SPIFFE IDs, IP values, groups, and `--hours` in the range 1 to 24; `issue_leaf` builds key and certificate in a scratch directory, verifies the new certificate, and only then moves files into the leaf directory; overwrite of existing root or intermediate keys requires `--force`.
- `deploy/ultrathink-cert-renew.sh` calls the PKI script once per leaf, records failures per leaf, writes a `.reload-pending-<​name>` marker before reloading `app` or `edge`, and removes a marker only after the corresponding restart or reload succeeds.
- `deploy/ultrathink-release.sh` validates `KEEP` before dispatch, requires root for `release` and `rollback`, switches `current` and `previous` via a temporary symlink renamed over the target, runs tests, security audit, and smoke tests as the service user, and on production probe failure after a switch restores the previous symlink targets where they existed.
- `deploy/ultrathink-restore.sh` accepts at most one of `--at`, `--snapshot`, and `--archive`, validates `--at` fields including month lengths and leap years rather than normalising overflow, requires `--origin-fenced` for `promote` with exit 2 otherwise, and moves replaced state entries into a `.pre-restore-<​stamp>` directory; if placement fails, it removes placed entries and moves the originals back.
- `deploy/ultrathink-snapshot.sh` returns 0 without writing a snapshot when another tick holds the lock, applies a free-space guard before copying, checks the copied database before renaming it into the ring, and prunes only names returned as `delete ultrathink-...` by the snapshot policy.

## Connections

- `deploy/ultrathink-backup.sh`, `deploy/ultrathink-restore.sh`, and `deploy/ultrathink-snapshot.sh` source `deploy/ultrathink-dr-lib.sh` and obtain settings through `dr_setting`, which checks the environment, then the environment file, then a default.
- `deploy/ultrathink-dr-lib.sh` runs an embedded Bun program for SQLite `copy`, `check`, `quick`, `compat`, `json`, and `prune-db` actions, invokes `services/ultrathink/store/retention.ts`, `services/ultrathink/store/store.ts`, and `services/ultrathink/store/snapshots-cli.ts` under the repository root, and calls `age` and `rsync` for off-host copies.
- `deploy/drift-check.sh` optionally invokes `../policy/check.sh --live <​url>` relative to its own directory.
- `deploy/ultrathink-cert-renew.sh` invokes `ultrathink-pki.sh renew-if-due` and calls `systemctl` and `nginx`.
- `deploy/ultrathink-restore.sh` calls `services/ultrathink/obs/audit-cli.ts` through Bun, controls units through a configurable `systemctl` command, and probes a configurable URL with `curl`.
- `deploy/ultrathink-release.sh` uses `git`, `tar`, `curl`, `flock`, `systemctl`, `setpriv`, and the pinned Bun under the install root; its smoke paths run `services/ultrathink/server.ts` and `services/review-app/server.ts` from the release tree.
- `deploy/ultrathink-backup.sh` and `deploy/ultrathink-restore.sh` also invoke `services/ultrathink/obs/audit-cli.ts` for audit-chain verification.

## Review notes

- Check changes to exit codes, argument validation, and default values in every script together, because the same environment variable names and 0/1/2 conventions recur across files with script-specific differences.
- Check any change to file-name patterns (`ultrathink-*.service`, `ultrathink-*.timer`, `ultrathink-*.sqlite`, `audit-<​first>-<​last>.jsonl`, `last-plan.*.json`) against all scripts that enumerate, copy, prune, or restore those names.
- Check permission, ownership, and atomic-rename steps when touching staging directories, archives, TLS material, snapshot trees, or pre-restore directories.
- Check root and service-user transitions (`setpriv`, re-execution, `chown`) and every path that runs release or archive content as the service user.
- Verify that changes to `deploy/ultrathink-dr-lib.sh` still satisfy callers that source it, including its embedded Bun program's handling of failure via explicit exit codes.

<!-- openwiki:generated -->

## Files

- `deploy/drift-check.sh`
- `deploy/ultrathink-backup.sh`
- `deploy/ultrathink-cert-renew.sh`
- `deploy/ultrathink-dr-lib.sh`
- `deploy/ultrathink-pki.sh`
- `deploy/ultrathink-release.sh`
- `deploy/ultrathink-restore.sh`
- `deploy/ultrathink-review-drill.sh`
- `deploy/ultrathink-snapshot.sh`
