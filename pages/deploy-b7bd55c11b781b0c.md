<!-- openwiki:v1 {"module":"deploy","sourcesHash":"728eb322c287e2b4d921f6b0f5872a4dd40c70fc8f01349d864b242608d5a647","sourceSha":"b364e108426f89cf3bcb09d88921cf45699f07f4","sources":["deploy/drift-check.sh","deploy/ultrathink-backup.sh","deploy/ultrathink-cert-renew.sh","deploy/ultrathink-dr-lib.sh","deploy/ultrathink-pki.sh","deploy/ultrathink-release.sh","deploy/ultrathink-restore.sh","deploy/ultrathink-review-drill.sh","deploy/ultrathink-snapshot.sh"]} -->
# deploy

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module contains the deployment, disaster-recovery, TLS, backup, snapshot, restore, and release scripts for the ultrathink services.

## Interface

- `deploy/drift-check.sh` is invoked as `drift-check.sh --unit-dir <​dir> --install-dir <​dir> --report <​file> [--remediation-plan] [--live <​url>]`; it emits per-unit status lines and a summary to stderr, an optional remediation plan to stdout, and writes the JSON report to the `--report` path.
- `deploy/ultrathink-backup.sh` exposes `run`, `backup`, `prune`, and `verify <​archive>`; `run` sequences backup, state pruning, and database pruning in separate subshells.
- `deploy/ultrathink-snapshot.sh` exposes `tick` and `status`; `tick` creates one ring snapshot and `status` prints the newest snapshot, its age, ring count, free bytes, and last off-host epoch.
- `deploy/ultrathink-restore.sh` exposes `restore`, `promote`, and `drill`, with `restore` accepting `--at`, `--snapshot`, or `--archive`, plus `--identity`, `--db-only`, `--no-start`, and `--scratch`; `promote` requires `--origin-fenced`, and `drill` takes no further arguments.
- `deploy/ultrathink-release.sh` exposes `release <​git-ref>`, `rollback`, and `status`; when executed it dispatches on `$1`, and when sourced it only defines functions.
- `deploy/ultrathink-pki.sh` exposes `init-root`, `init-intermediate`, `sign-intermediate`, `issue`, and `renew-if-due`.
- `deploy/ultrathink-cert-renew.sh` takes no subcommand; it iterates the leaves `app`, `edge`, and `ops`, calling `renew-if-due` once per leaf.
- `deploy/ultrathink-review-drill.sh` takes no subcommand and prints one `review-drill: PASS`, `FAIL`, or `SKIPPED` line per leg.
- `deploy/ultrathink-dr-lib.sh` is sourced by `deploy/ultrathink-backup.sh`, `deploy/ultrathink-snapshot.sh`, and `deploy/ultrathink-restore.sh` and provides `dr_setting`, `dr_bun`, `dr_age`, `dr_rsync`, `dr_now_ms`, `dr_timing`, `dr_free_bytes`, and `dr_snapshot_cli`.

## Contracts

- `deploy/drift-check.sh` exits 2 on usage, missing directories, missing hash tools, unreadable units, or a missing `policy/check.sh` for `--live`, and writes no report in those paths; it exits 1 when any unit is `drift` or `missing` or the live check fails, and 0 only when every unit is `ok` and the live check, if requested, passed.
- `deploy/drift-check.sh` writes the report through a `mktemp` file in the report directory and moves it into place with `mv -f`; it never writes to `--install-dir`, and `--remediation-plan` only prints `install -m 0644` lines for units whose status is `drift`, followed by `systemctl daemon-reload`.
- `deploy/ultrathink-backup.sh` refuses a non-positive-integer `ULTRATHINK_BACKUP_KEEP` and a non-integer `ULTRATHINK_RETENTION_DAYS`, requires the database file to exist before `do_backup`, and verifies each plaintext archive with `do_verify` before encrypting or moving it into the backup directory; when `ULTRATHINK_BACKUP_RSYNC_TARGET` is set without a recipient, it returns 1 after keeping the local archive.
- `deploy/ultrathink-restore.sh` accepts at most one of `--at`, `--snapshot`, or `--archive`, validates `--at` against its UTC regex and range checks, refuses `promote` without `--origin-fenced` with exit 2, and refuses `restore` while `ultrathink-web` is active in the non-scratch path.
- `deploy/ultrathink-release.sh` validates `ULTRATHINK_KEEP_RELEASES` as a positive integer before dispatch, requires root for `release` and `rollback`, takes an exclusive `flock` on the release lock, and removes the newly built release directory when tests, the security gate, or the smoke test fail before the symlink switch.
- `deploy/ultrathink-pki.sh` validates leaf names, SPIFFE IDs, `--hours` in 1–24, `--ip`, and `--group` before issuing, and refuses to overwrite an existing root or intermediate key unless `--force` is passed.
- `deploy/ultrathink-dr-lib.sh` distinguishes failures by exit code in its helpers: `dr_config_error` exits 2, `die` exits 1, `dr_bun copy` returns 1 when the destination already exists, and `dr_age` exits 2 before writing when the recipient, identity, or `age` binary is missing.

## Connections

- `deploy/drift-check.sh` depends on `sha256sum` or `shasum -a 256` and, for `--live`, on `../policy/check.sh` relative to its own directory.
- `deploy/ultrathink-backup.sh`, `deploy/ultrathink-snapshot.sh`, and `deploy/ultrathink-restore.sh` all obtain settings, SQLite access, age encryption, rsync, timing, and snapshot-policy calls through `deploy/ultrathink-dr-lib.sh`.
- `deploy/ultrathink-dr-lib.sh` invokes Bun with an inline `bun:sqlite` program and reaches into `services/ultrathink/store/retention.ts`, `services/ultrathink/store/store.ts`, and `services/ultrathink/store/snapshots-cli.ts` under the repository root derived from its own location.
- `deploy/ultrathink-backup.sh` and `deploy/ultrathink-restore.sh` invoke `services/ultrathink/obs/audit-cli.ts` through Bun to verify the audit chain.
- `deploy/ultrathink-cert-renew.sh` calls the PKI script at `ULTRATHINK_PKI` or `ultrathink-pki.sh` beside itself, and calls `systemctl restart ultrathink-web` for the `app` leaf and `nginx -t` plus `systemctl reload nginx` for the `edge` leaf.
- `deploy/ultrathink-release.sh` uses `git archive`, `systemctl`, `curl`, `flock`, `setpriv`, and the pinned Bun at `$ROOT/bin/bun`, and runs `scripts/security-gate.ts` and `services/ultrathink/server.ts` from the archived release.
- `deploy/ultrathink-snapshot.sh` uses `rsync` directly for the tree layer and `flock` on the tick lock, while `deploy/ultrathink-review-drill.sh` runs `services/review-app/server.ts --check-config` through Bun and probes `127.0.0.1:8796`.

## Review notes

- Check that any new exit path in `deploy/drift-check.sh` preserves the split between exit 2 with no report and exit 1 with a written report, and that the remediation plan still excludes `missing` units.
- Check that changes to `deploy/ultrathink-backup.sh` keep verification before the archive is moved into place and keep the sealed-audit copy order ahead of `audit.jsonl`.
- Check that changes to `deploy/ultrathink-restore.sh` keep timers restarted on failure through the `EXIT` trap, keep `--db-only` from moving `oauth.json`, `audit.jsonl`, and the data directories, and keep placement rollback restoring every name recorded in `MOVED_OUT`.
- Check that changes to `deploy/ultrathink-release.sh` keep the ancestry, test, security, and smoke gates before `point_symlink` switches `current`, and keep the rollback path restoring the prior `previous` target.
- Check that changes to `deploy/ultrathink-pki.sh` keep key and certificate writes inside scratch directories under the leaf until the chain verifies, and check that `deploy/ultrathink-cert-renew.sh` still calls the PKI once per leaf and retries pending reloads via the marker files.
- Check that changes to `deploy/ultrathink-dr-lib.sh` keep `dr_setting` reading the environment file without sourcing it, and keep `dr_age` and `dr_bun copy` refusing to overwrite existing outputs.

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
