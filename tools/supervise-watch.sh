#!/bin/bash
# Keep the clipper running, and only on channels that are actually streaming.
#
#   nohup bash tools/supervise-watch.sh >/dev/null 2>&1 &
#
# A sibling of supervise-video.sh and supervise-recorder.sh, and deliberately
# not a shared script with either. The chat recorder is the process that must
# not stop; putting new code in its supervision path would trade its
# reliability for tidiness.
#
# Why this one is not just a restart loop: watch.mjs takes a fixed channel list
# and exits when its timer runs out, so a loop that restarts it with the same
# arguments spends the night on channels that went to bed. Each cycle picks the
# channels that are live right now instead. When none are, it waits rather than
# starting a run with nothing to watch -- an idle wait costs nothing, and a run
# against a dark channel costs a cycle and fills the log with failures.
#
# This does NOT survive a reboot or the lid closing. For that, a launchd agent
# is the right answer, and is in the backlog for all three processes.
cd "$(dirname "$0")/.." || exit 1

PIDFILE="data/watch.pid"
LOG="data/watch.log"
RUN_FOR="${RUN_FOR:-3600}"     # seconds per cycle, then re-pick channels
MAX_CHANNELS="${MAX_CHANNELS:-2}"
IDLE_SLEEP="${IDLE_SLEEP:-300}"

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "already supervised under pid $(cat "$PIDFILE")"
  exit 0
fi
echo $$ > "$PIDFILE"
trap 'rm -f "$PIDFILE"' EXIT

while true; do
  if CHANNELS=$(node tools/live-channels.mjs --max "$MAX_CHANNELS" 2>>"$LOG"); then
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] clipping $CHANNELS for ${RUN_FOR}s" >> "$LOG"
    node watch.mjs "$CHANNELS" "$RUN_FOR" --model >> "$LOG" 2>&1
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] cycle ended ($?)" >> "$LOG"
    sleep 10
  else
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] nothing live, waiting ${IDLE_SLEEP}s" >> "$LOG"
    sleep "$IDLE_SLEEP"
  fi
done
