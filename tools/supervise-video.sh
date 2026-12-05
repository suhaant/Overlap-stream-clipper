#!/bin/bash
# Keep the frame capture alive.
#
#   nohup bash tools/supervise-video.sh >/dev/null 2>&1 &
#
# A sibling of supervise-recorder.sh, deliberately not a shared script with it:
# the chat recorder is the process that must not stop, and a refactor that put
# new code in its supervision path would be trading its reliability for tidiness.
#
# Same argument for existing at all, one modality over. Twitch deletes past
# broadcasts after 7 days, 14 for affiliates and partners, so a frame that was
# not captured while the stream was live cannot be captured later. The last two
# deaths of the chat recorder were a terminal tab closing, which is why this
# detaches with nohup rather than trusting a shell to stay open.
#
# This does NOT survive a reboot or the lid closing. For that, a launchd agent
# is the right answer, and is in the backlog for both processes.
cd "$(dirname "$0")/.." || exit 1
PIDFILE="data/video.pid"
LOG="data/video.log"

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "already supervised under pid $(cat "$PIDFILE")"
  exit 0
fi
echo $$ > "$PIDFILE"
trap 'rm -f "$PIDFILE"' EXIT

while true; do
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] starting frame capture" >> "$LOG"
  node tools/record-video.mjs "$@" >> "$LOG" 2>&1
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] frame capture exited ($?), restarting in 10s" >> "$LOG"
  sleep 10
done
