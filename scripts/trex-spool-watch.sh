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
# the same spool as independent systemd transient timer units
# (setsid subshell fallback when systemd-run is unavailable), so
# a watcher restart never drops them and a watcher stop never
# orphans the inotify pipeline. Full process snapshots are capped
# at 3 bursts per day; beyond the cap the event line is recorded
# without the full snapshot (snapshot_capped: true). Follow-up
# spawning is additionally budgeted per minute as a flood guard;
# the event line itself is always recorded.
set -u
set -o pipefail
umask 077

WATCH_DIR="${TREX_SPOOL_WATCH_DIR:-/tmp}"
STATE_DIR="${TREX_SPOOL_WATCH_STATE:-/var/lib/trex-spool-watch}"
LOG_FILE="${TREX_SPOOL_WATCH_LOG:-$STATE_DIR/events.jsonl}"
SNAPSHOT_DAILY_CAP="${TREX_SPOOL_WATCH_SNAPSHOT_CAP:-3}"
FOLLOWUP_MINUTE_CAP="${TREX_SPOOL_WATCH_FOLLOWUP_MINUTE_CAP:-30}"
ATTRIBUTION_WINDOW_S=2
SELF="$(readlink -f "$0")"
export WATCH_DIR STATE_DIR LOG_FILE SNAPSHOT_DAILY_CAP ATTRIBUTION_WINDOW_S

case "$SNAPSHOT_DAILY_CAP" in
  ''|*[!0-9]*) SNAPSHOT_DAILY_CAP=3 ;;
esac
case "$FOLLOWUP_MINUTE_CAP" in
  ''|*[!0-9]*) FOLLOWUP_MINUTE_CAP=30 ;;
esac

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true
touch "$LOG_FILE"
chmod 600 "$LOG_FILE" 2>/dev/null || true

# snapshot_json <spool-path>
# Prints a JSON array of {pid, ppid, comm, cmdline} for every live
# process whose cmdline references the spool path. The ps listing
# is captured BEFORE any filter process exists, so the watcher's
# own pipeline can never self-match; the watcher's follow-up
# invocations are excluded explicitly. One grep + one jq pass
# keep the snapshot inside the attribution window on a busy host.
snapshot_json() {
  local spool="$1" psout
  psout="$(ps -eo pid=,ppid=,comm=,args= --no-headers 2>/dev/null)"
  printf '%s\n' "$psout" | grep -F -- "$spool" | jq -Rn '[inputs
      | capture("^ *(?<pid>[0-9]+) +(?<ppid>[0-9]+) +(?<comm>[^ ]+) +(?<cmdline>.*)$")
      | select(.cmdline | contains("emit_record followup") | not)
      | select(.cmdline | contains("--followup") | not)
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

# consume_token <counter-file> <cap> — returns 0 (and consumes one
# token) when the counter is under its cap. The read-modify-write
# runs under an flock; the stored value is re-validated as numeric
# on every read, so file content is never trusted.
consume_token() {
  local f="$1" cap="$2" n
  (
    flock -x 9
    n="$(cat "$f" 2>/dev/null || printf '0')"
    case "$n" in ''|*[!0-9]*) n=0 ;; esac
    if [ "$n" -lt "$cap" ]; then
      printf '%s' "$((n + 1))" > "$f"
      exit 0
    fi
    exit 1
  ) 9>"$STATE_DIR/token.lock"
}

# burst_allowed — one full-snapshot burst token for today.
burst_allowed() {
  consume_token "$STATE_DIR/bursts-$(date -u +%F).count" "$SNAPSHOT_DAILY_CAP"
}

# followup_budget — one follow-up token for this minute (flood
# guard: bounds detached follow-up processes under a creation
# flood in the watched directory).
followup_budget() {
  consume_token "$STATE_DIR/followups-$(date -u +%Y%m%d%H%M).count" "$FOLLOWUP_MINUTE_CAP"
}

# schedule_followups <spool-path> <with_snapshot:0|1>
# Preferred: one systemd transient timer unit per follow-up —
# independent of the watcher's cgroup, so a watcher stop/restart
# neither drops a pending follow-up nor orphans the inotify
# pipeline, and systemd reaps each unit when it fires. Fallback
# (systemd-run unavailable or refused): a detached setsid shell
# running this script's --followup mode.
schedule_followups() {
  local spool="$1" with_snapshot="$2" delay unit
  for delay in 10 60; do
    unit="trex-spool-followup-$(date +%s%N)-$delay"
    if systemd-run --quiet --collect --on-active="${delay}s" --unit="$unit" \
        --setenv=TREX_SPOOL_WATCH_DIR="$WATCH_DIR" \
        --setenv=TREX_SPOOL_WATCH_STATE="$STATE_DIR" \
        --setenv=TREX_SPOOL_WATCH_LOG="$LOG_FILE" \
        --setenv=TREX_SPOOL_WATCH_SNAPSHOT_CAP="$SNAPSHOT_DAILY_CAP" \
        "$SELF" --followup "$spool" "$delay" "$with_snapshot" 2>/dev/null; then
      continue
    fi
    setsid bash -c 'sleep "$1"; "$2" --followup "$3" "$1" "$4"' \
      _ "$delay" "$SELF" "$spool" "$with_snapshot" >/dev/null 2>&1 &
  done
}

# is_duplicate <spool-path> — a repeat event for the same spool
# inside the attribution window is the same creation seen twice;
# suppress it (and its follow-ups). State is a ring of the last 8
# (sha256(spool), epoch) pairs: attacker-controlled names are
# only ever stored as hashes, and the epoch read back is
# re-validated as numeric before any arithmetic touches it.
is_duplicate() {
  local spool="$1" f key now k t
  f="$STATE_DIR/last-events"
  key="$(printf '%s' "$spool" | sha256sum | cut -d' ' -f1)"
  now="$(date +%s)"
  if [ -r "$f" ]; then
    while read -r k t; do
      case "$t" in ''|*[!0-9]*) continue ;; esac
      if [ "$k" = "$key" ] && [ $((now - t)) -lt "$ATTRIBUTION_WINDOW_S" ]; then
        return 0
      fi
    done < "$f"
  fi
  { printf '%s %s\n' "$key" "$now"; tail -n 7 "$f" 2>/dev/null; } > "$f.tmp"
  mv "$f.tmp" "$f"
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
      if followup_budget; then
        schedule_followups "$spool" "$with_snapshot"
      fi
    done
}

# --followup <spool-path> <delay_s> <with_snapshot:0|1> — invoked
# by the transient timer unit (or the setsid fallback) to emit
# one follow-up snapshot record, then exit.
if [ "${1:-}" = "--followup" ]; then
  emit_record followup snapshot "$2" "$3" "$4"
  exit 0
fi

main "$@"
