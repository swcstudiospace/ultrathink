#!/bin/bash
# trex-spool-watch.sh — SPE-51268 TREX spool create-watch.
#
# Watches /tmp for create / moved_to events whose name matches
# trex-spool-* and appends a JSONL record for each event to the
# watch's state log, with a creating-process snapshot where the
# creator is attributable (a live process whose cmdline references
# the spool path, captured inside a +/-2s attribution window).
# Each event also schedules +10s and +60s follow-up snapshots for
# the same spool. Full process snapshots are capped at 3 bursts
# per day; beyond the cap the event line is recorded without the
# full snapshot (snapshot_capped: true).
set -u

WATCH_DIR="${TREX_SPOOL_WATCH_DIR:-/tmp}"
STATE_DIR="${TREX_SPOOL_WATCH_STATE:-/var/lib/trex-spool-watch}"
LOG_FILE="${TREX_SPOOL_WATCH_LOG:-$STATE_DIR/events.jsonl}"
SNAPSHOT_DAILY_CAP="${TREX_SPOOL_WATCH_SNAPSHOT_CAP:-3}"
ATTRIBUTION_WINDOW_S=2

mkdir -p "$STATE_DIR"
touch "$LOG_FILE"

# snapshot_json <spool-path>
# Prints a JSON array of {pid, ppid, comm, cmdline} for every live
# process whose cmdline references the spool path. One ps pass,
# filtered and encoded in a single jq pass so the snapshot stays
# inside the attribution window even on a busy host.
snapshot_json() {
  local spool="$1"
  ps -eo pid=,ppid=,comm=,args= --no-headers 2>/dev/null |
    grep -F -- "$spool" |
    jq -Rn '[inputs
      | capture("^ *(?<pid>[0-9]+) +(?<ppid>[0-9]+) +(?<comm>[^ ]+) +(?<cmdline>.*)$")
      | select(.comm != "grep")
      | {pid: (.pid | tonumber), ppid: (.ppid | tonumber),
         comm: .comm, cmdline: .cmdline}]'
}

# emit_record <type> <event> <spool-path> <delay_s> <with_snapshot:0|1>
emit_record() {
  local type="$1" event="$2" spool="$3" delay_s="$4" with_snapshot="$5"
  local ts snap capped
  ts="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  if [ "$with_snapshot" = "1" ]; then
    snap="$(snapshot_json "$spool")"
    capped="false"
  else
    snap="null"
    capped="true"
  fi
  jq -cn --arg ts "$ts" --arg type "$type" --arg event "$event" \
    --arg spool "$spool" --argjson delay_s "$delay_s" \
    --argjson window_s "$ATTRIBUTION_WINDOW_S" \
    --argjson snapshot "$snap" --argjson capped "$capped" \
    '{timestamp: $ts, type: $type, event: $event, spool_path: $spool,
      delay_s: $delay_s, attribution_window_s: $window_s,
      snapshot: $snapshot, snapshot_capped: $capped}' >> "$LOG_FILE"
}

# burst_allowed — returns 0 (and consumes one burst) when today's
# full-snapshot burst count is under the daily cap.
burst_allowed() {
  local day f n
  day="$(date -u +%F)"
  f="$STATE_DIR/bursts-$day.count"
  n="$(cat "$f" 2>/dev/null || printf '0')"
  case "$n" in ''|*[!0-9]*) n=0 ;; esac
  if [ "$n" -lt "$SNAPSHOT_DAILY_CAP" ]; then
    printf '%s' "$((n + 1))" > "$f"
    return 0
  fi
  return 1
}

# schedule_followups <spool-path> <with_snapshot:0|1>
schedule_followups() {
  local spool="$1" with_snapshot="$2"
  ( sleep 10; emit_record followup snapshot "$spool" 10 "$with_snapshot" ) &
  ( sleep 60; emit_record followup snapshot "$spool" 60 "$with_snapshot" ) &
}

main() {
  local events name spool with_snapshot
  inotifywait -m -q --format '%e %f' -e create -e moved_to "$WATCH_DIR" |
    while read -r events name; do
      case "$name" in
        trex-spool-*) ;;
        *) continue ;;
      esac
      spool="$WATCH_DIR/$name"
      if burst_allowed; then with_snapshot=1; else with_snapshot=0; fi
      emit_record event "$events" "$spool" 0 "$with_snapshot"
      schedule_followups "$spool" "$with_snapshot"
    done
}

main "$@"
