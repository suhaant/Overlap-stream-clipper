#!/bin/bash
# Keep the chat recorder alive.
#
#   nohup bash tools/supervise-recorder.sh >/dev/null 2>&1 &
#
# The recorder has died three times, each time taking unrecoverable data with
# it: Twitch removed the VOD-comments endpoint, so chat for an aired stream
# cannot be fetched later. Every hour this is down is an hour that can never
# be collected. The last two deaths were the terminal tab closing, not a crash.
#
# So: detach from the terminal (nohup), and restart on any exit. The restart
# delay is short because the cost of being down is high and the cost of a
# reconnect is nothing.
#
# This does NOT survive a reboot or the lid closing. For that, a launchd agent
# is the right answer.
cd "$(dirname "$0")/.." || exit 1
PIDFILE="data/recorder.pid"
LOG="data/recorder.log"

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "already supervised under pid $(cat "$PIDFILE")"
  exit 0
fi
echo $$ > "$PIDFILE"
trap 'rm -f "$PIDFILE"' EXIT

while true; do
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] starting recorder" >> "$LOG"
  node tools/record-all.mjs >> "$LOG" 2>&1
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] recorder exited ($?), restarting in 10s" >> "$LOG"
  sleep 10
done
