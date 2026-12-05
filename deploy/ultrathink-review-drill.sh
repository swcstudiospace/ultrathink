#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 SWC Studio
#
# Monthly review-App kill-switch drill (Phase 175): proves the operator can stop the review App
# without touching production state. It never toggles the live mode, never restarts a unit, and
# never calls GitHub. Legs:
#   1. mode=off config parses (the off switch boots HTTP-only by construction);
#   2. the review unit is installed (systemctl can stop it) - SKIPPED when not deployed;
#   3. a running service answers /healthz and /metrics on loopback - SKIPPED when inactive;
#   4. the newest DR snapshot tree carries review/review.sqlite - SKIPPED before first snapshot.
# Started by ultrathink-review-drill.timer. Run by hand: systemctl start ultrathink-review-drill.service
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SELF_DIR/.." && pwd)"
BACKUP_DIR="${ULTRATHINK_BACKUP_DIR:-/var/backups/ultrathink}"

if [ -x /opt/ultrathink/bin/bun ]; then
	BUN=/opt/ultrathink/bin/bun
elif command -v bun >/dev/null 2>&1; then
	BUN="$(command -v bun)"
else
	printf 'review-drill: FAIL no bun binary found\n' >&2
	exit 1
fi

# Leg 1: the off switch. A throwaway state dir keeps the drill away from live state.
drill_state="$(mktemp -d)"
trap 'rm -rf -- "$drill_state"' EXIT
if (cd "$ROOT" && ULTRATHINK_REVIEW_MODE=off ULTRATHINK_REVIEW_STATE_DIR="$drill_state" \
	"$BUN" run services/review-app/server.ts --check-config >/dev/null); then
	printf 'review-drill: PASS mode=off config parses (kill switch boots HTTP-only)\n'
else
	printf 'review-drill: FAIL mode=off config does not parse\n' >&2
	exit 1
fi

# Leg 2+3: the unit stop switch and, when running, the loopback surface.
if systemctl cat ultrathink-review.service >/dev/null 2>&1; then
	printf 'review-drill: PASS ultrathink-review.service is installed (systemctl stop available)\n'
	if systemctl is-active --quiet ultrathink-review.service; then
		for path in /healthz /metrics; do
			code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:8796$path" || true)"
			if [ "$code" != "200" ]; then
				printf 'review-drill: FAIL %s returned %s on 127.0.0.1:8796\n' "$path" "$code" >&2
				exit 1
			fi
			printf 'review-drill: PASS %s is 200\n' "$path"
		done
	else
		printf 'review-drill: SKIPPED service is not active; start it once to drill the live surface\n'
	fi
else
	printf 'review-drill: SKIPPED ultrathink-review.service is not installed on this host\n'
fi

# Leg 4: the newest snapshot tree carries the review database (restore source for the state dir).
newest_review_db=""
for candidate in "$BACKUP_DIR"/ring/tree/*/review/review.sqlite; do
	if [ -f "$candidate" ]; then
		newest_review_db="$candidate"
	fi
done
if [ -n "$newest_review_db" ]; then
	printf 'review-drill: PASS snapshot tree carries %s\n' "$newest_review_db"
else
	printf 'review-drill: SKIPPED no snapshot tree with review/review.sqlite under %s yet\n' "$BACKUP_DIR"
fi

printf 'review-drill: done (live kill-switch timing is LP7, recorded by the operator)\n'
