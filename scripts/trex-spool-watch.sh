#!/bin/bash
# trex-spool-watch.sh — SPE-51268 TREX spool create-watch.
#
# Watches /tmp for create / moved_to events whose name matches
# trex-spool-* and appends a JSONL record for each event to the
# watch's state log, with a creating-process snapshot where the
# creator is attributable (a live process whose cmdline references
# the spool path, captured inside a +/-2s attribution window;
# attribution is a cmdline-reference heuristic, recorded as such).
# Each event also schedules +10s and +60s follow-up snapshots for
# the same spool, detached (setsid) so a watcher restart does not
# drop them. Full process snapshots are capped at 3 bursts per
# day; beyond the cap the event line is recorded without the full
# snapshot (snapshot_capped: true).
set -u
set -o pipefail
umask 077

WATCH_DIR="${TREX_SPOOL_WATCH_DIR:-/tmp}"
STATE_DIR="${TREX_SPOOL_WATCH_STATE:-/var/lib/trex-spool-watch}"
LOG_FILE="${TREX_SPOOL_WATCH_LOG:-$STATE_DIR/events.jsonl}"
SNAPSHOT_DAILY_CAP="${TREX_SPOOL_WATCH_SNAPSHOT_CAP:-3}"
ATTRIBUTION_WINDOW_S=2
export WATCH_DIR STATE_DIR LOG_FILE SNAPSHOT_DAILY_CAP ATTRIBUTION_WINDOW_S

case "$SNAPSHOT_DAILY_CAP" in
  ''|*[!0-9]*) SNAPSHOT_DAILY_CAP=3 ;;
esac

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true
touch "$LOG_FILE"
chmod 600 "$LOG_FILE" 2>/dev/null || true

# snapshot_json <spool-path>
# Prints a JSON array of {pid, ppid, comm, cmdline} for every live
# process whose cmdline references the spool path. The ps listing
# is captured BEFORE any filter process exists, so the watcher's
# own pipeline can never self-match; one grep + one jq pass keep
# the snapshot inside the attribution window on a busy host.
snapshot_json() {
  local spool="$1" psout
  psout="$(ps -eo pid=,ppid=,comm=,args= --no-headers 2>/dev/null)"
  printf '%s\n' "$psout" | grep -F -- "$spool" | jq -Rn '[inputs
      | capture("^ *(?<pid>[0-9]+) +(?<ppid>[0-9]+) +(?<comm>[^ ]+) +(?<cmdline>.*)$")
      | select(.cmdline | contains("emit_record followup") | not)
      | {pid: (.pid | tonumber), ppid: (.ppid | tonumber),
         comm: .comm, cmdline: .cmdline}]'
}
export -f snapshot_json

# emit_record <type> <event> <spool-path> <delay_s> <with_snapshot:0|1>
# The JSONL line is built first, then appended under an flock so
# concurrent follow-ups can never interleave a record. A failed
# snapshot degrades to an empty array — the event line itself is
# never lost.
emit_record() {
  local type="$1" event="$2" spool="$3" delay_s="$4" with_snapshot="$5"
  local ts snap capped line
  ts="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  if [ "$with_snapshot" = "1" ]; then
    snap="$(snapshot_json "$spool")" || snap=""
    case "$snap" in '['*']') ;; *) snap="[]" ;; esac
    capped="false"
  else
    snap="null"
    capped="true"
  fi
  line="$(jq -cn --arg ts "$ts" --arg type "$type" --arg event "$event" \
    --arg spool "$spool" --argjson delay_s "$delay_s" \
    --argjson window_s "$ATTRIBUTION_WINDOW_S" \
    --argjson snapshot "$snap" --argjson capped "$capped" \
    '{timestamp: $ts, type: $type, event: $event, spool_path: $spool,
      delay_s: $delay_s, attribution_window_s: $window_s,
      attribution: "cmdline-reference",
      snapshot: $snapshot, snapshot_capped: $capped}')" || return 1
  ( flock -x 9; printf '%s\n' "$line" >> "$LOG_FILE" ) 9>"$STATE_DIR/log.lock"
}
export -f emit_record

# burst_allowed — returns 0 (and consumes one burst) when today's
# full-snapshot burst count is under the daily cap. The counter's
# read-modify-write runs under an flock.
burst_allowed() {
  local day f n rc
  day="$(date -u +%F)"
  f="$STATE_DIR/bursts-$day.count"
  (
    flock -x 9
    n="$(cat "$f" 2>/dev/null || printf '0')"
    case "$n" in ''|*[!0-9]*) n=0 ;; esac
    if [ "$n" -lt "$SNAPSHOT_DAILY_CAP" ]; then
      printf '%s' "$((n + 1))" > "$f"
      exit 0
    fi
    exit 1
  ) 9>"$STATE_DIR/burst.lock"
  rc=$?
  return $rc
}

# schedule_followups <spool-path> <with_snapshot:0|1>
# Follow-ups run in detached (setsid) shells with the emit
# functions exported, so a watcher restart (Restart=always) does
# not drop a pending +10s/+60s snapshot. The unit sets
# KillMode=process for the same reason.
schedule_followups() {
  local spool="$1" with_snapshot="$2" delay
  for delay in 10 60; do
    setsid bash -c 'sleep "$1"; emit_record followup snapshot "$2" "$1" "$3"' \
      _ "$delay" "$spool" "$with_snapshot" >/dev/null 2>&1 &
  done
}

# is_duplicate <spool-path> — a repeat event for the same spool
# inside the attribution window is the same creation seen twice;
# suppress it (and its follow-ups).
is_duplicate() {
  local spool="$1" f last_spool last_ts now
  f="$STATE_DIR/last-event"
  now="$(date +%s)"
  last_spool=""; last_ts=0
  if [ -r "$f" ]; then
    IFS='|' read -r last_spool last_ts < "$f" || true
  fi
  if [ "$spool" = "$last_spool" ] && [ $((now - last_ts)) -lt "$ATTRIBUTION_WINDOW_S" ]; then
    return 0
  fi
  printf '%s|%s' "$spool" "$now" > "$f"
  return 1
}

main() {
  local events name spool with_snapshot fmt
  # Tab-separated format: a spool name containing spaces survives
  # intact (names are machine-generated; a name containing a
  # newline remains a known residual).
  fmt=$(printf '%%e\t%%f')
  inotifywait -m -q --format "$fmt" -e create -e moved_to "$WATCH_DIR" |
    while IFS="$(printf '\t')" read -r events name; do
      case "$name" in
        trex-spool-*) ;;
        *) continue ;;
      esac
      spool="$WATCH_DIR/$name"
      is_duplicate "$spool" && continue
      if burst_allowed; then with_snapshot=1; else with_snapshot=0; fi
      emit_record event "$events" "$spool" 0 "$with_snapshot"
      schedule_followups "$spool" "$with_snapshot"
    done
}

main "$@"
