#!/usr/bin/env node
/**
 * Capture low-rate video frames for the channels being recorded.
 *
 * Usage:
 *   node tools/record-video.mjs
 *   node tools/record-video.mjs --only hasanabi,ludwig --max 2
 *   node tools/record-video.mjs --every 10 --height 288 --retain-days 3
 *
 * WHY THIS EXISTS. Five experiments agreed that chat-only detection is
 * information-limited: more data, a tree model, ten-minute context and
 * on-channel adaptation are each worth under +0.003 average precision. A
 * second modality is the only untried lever, and testing it needs labelled
 * video.
 *
 * WHY NOW. Twitch deletes past broadcasts after 7 days, 14 for affiliates and
 * partners. 121 of the 125 VODs the labelled dataset references are from
 * November, so that footage cannot be fetched any more. Unlike chat, which was
 * recoverable because the recorder was running, video is only available while
 * the stream is live. Every day this does not run is a day of training data
 * that no later work can recover.
 *
 * This is a SEPARATE PROCESS from tools/record-all.mjs on purpose. The chat
 * recorder is the one thing that must not stop, and new code should not be
 * able to take it down.
 */

import { readFileSync, existsSync } from 'node:fs';
import { statfsSync } from 'node:fs';
import { loadEnv } from '../src/env.mjs';
import { demandFromCacheAnyAge } from '../src/demand.mjs';
import { FRAMES, FrameFleet, chatLiveness } from '../src/frames.mjs';

loadEnv();

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const CHANNELS = flag('channels', 'channels.json');
const DIR = flag('dir', 'data/frames');
const CHAT_DIR = flag('chat-dir', 'data/chat');
const only = flag('only');
const MAX = Number(flag('max', 8));
const EVERY = Number(flag('every', FRAMES.everySec));
const HEIGHT = Number(flag('height', FRAMES.height));
const RETAIN = Number(flag('retain-days', FRAMES.retainDays));
const HEARTBEAT_MS = Number(flag('heartbeat', 60_000));

function channelList() {
  if (only) return only.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!existsSync(CHANNELS)) {
    console.error(`${CHANNELS} not found. Run: node tools/discover-channels.mjs --game "Grand Theft Auto VI"`);
    process.exit(1);
  }
  const cfg = JSON.parse(readFileSync(CHANNELS, 'utf8'));
  return (cfg.channels ?? []).filter(c => c.record !== false).map(c => c.login);
}

const logins = channelList();
if (!logins.length) { console.error('no channels to sample'); process.exit(1); }

const freeGb = () => {
  try { const s = statfsSync('.'); return (s.bsize * s.bavail) / 1e9; } catch { return NaN; }
};

/**
 * One 360p frame is ~12 KB, so one channel-hour at one frame per 5 s is ~9 MB.
 * Printed up front because the whole design rests on that arithmetic, and if
 * the flags change it the operator should see the new number, not the old claim.
 */
const perChannelHourMb = (12 / 1024) * (3600 / EVERY);
console.log(
  `sampling up to ${MAX} of ${logins.length} channels into ${DIR}/\n` +
  `  1 frame / ${EVERY}s at ${HEIGHT}p, keeping ${RETAIN} days\n` +
  `  ~${perChannelHourMb.toFixed(0)} MB per channel-hour, ` +
  `~${(perChannelHourMb * MAX * 12 / 1000).toFixed(1)} GB/day at ${MAX} channels x 12h\n` +
  `  ${freeGb().toFixed(0)} GB free, stopping at ${(FRAMES.diskFloorBytes / 1e9).toFixed(0)} GB`,
);

/**
 * The chat recorder is the liveness oracle, because yt-dlp is not a reliable
 * one: it reports a throttled metadata request in the same words as a channel
 * that is not streaming. Reading the recorder's files costs two stat() calls
 * and tells the truth. If the recorder is not running, every answer is null
 * and the fleet falls back to trusting yt-dlp, which is where it started.
 */
const isLive = chatLiveness(CHAT_DIR);

// Where the clip button actually gets pressed, from the cache `live-channels`
// keeps. Read-only: a missing or unreadable file just means list order.
let priority = new Map();
try {
  priority = demandFromCacheAnyAge(JSON.parse(readFileSync(flag('demand-cache', 'data/demand.json'), 'utf8')));
} catch { /* no cache yet */ }

const fleet = new FrameFleet(logins, {
  dir: DIR, maxConcurrent: MAX, everySec: EVERY, height: HEIGHT, retainDays: RETAIN,
  isLive, priority,
});

fleet.onChannelStart = ({ channel }) => console.log(`[${channel}] sampling`);
const mins = (until) => Math.max(0, Math.round((until - Date.now()) / 60000));
fleet.onChannelSkip = ({ channel, reason, until }) => console.log(
  `[${channel}] not live, next try in ${mins(until)}m (${reason})`);
/**
 * yt-dlp said offline and the chat recorder disagrees. Worth its own line: it
 * is the case that was silently costing capture, and if it starts dominating
 * the log then yt-dlp, not the fleet, is what needs attention.
 */
// "busy", not "live": an offline Twitch chat room stays open and keeps
// talking, which is exactly the mistake this used to make.
//
// And no promise about when it is asked again, because this line cannot keep
// one. The short cooldown is a floor, not a schedule: a channel just probed is
// the most recently probed, so the fair ordering sends it to the back and its
// next turn depends on how many others are eligible. Measured at 25 channels:
// one contested probe in nine minutes, where "retrying in 1m" and then
// "next poll" had both claimed otherwise.
fleet.onChannelContested = ({ channel, attempt, of }) => console.log(
  `[${channel}] chat is busy but yt-dlp refuses (${attempt}/${of})`);
/**
 * A fault is not a quiet night and must not read like one.
 *
 * A broken yt-dlp, an auth problem or a dead network makes every channel fail
 * to resolve. Logged as "not live" that is indistinguishable from 4am, and the
 * capture would sit idle for a week behind a reassuring log -- the same shape
 * as the chat outage that printed "0/25 active" once a minute for seven hours.
 */
fleet.onChannelFault = ({ channel, reason }) => console.error(`[${channel}] CANNOT CAPTURE: ${reason}`);
fleet.onChannelEnd = ({ channel, offline, gaveUp, contested }) => console.log(
  contested
    ? `[${channel}] dropped out while chat is busy`
    : `[${channel}] stopped${offline ? ' (stream ended)' : ''}${gaveUp && !offline ? ` -- ${gaveUp}` : ''}`);
fleet.onRestart = ({ channel, attempt, expired }) => console.log(
  `[${channel}] restarted (attempt ${attempt}${expired ? ', expired token' : ''})`);
// Worth its own line: this is the capture noticing it had stopped capturing,
// which is the only warning the 2026-11-29 chat outage would have given.
fleet.onStall = ({ channel, sinceMs }) => console.log(
  `[${channel}] no frame for ${Math.round(sinceMs / 1000)}s, forcing a restart`);

fleet.start();

function heartbeat() {
  const t = fleet.totals();
  /**
   * When nothing is being captured, say for how long.
   *
   * "0/8 sampling" is a normal line at 4am and was also the line the chat
   * recorder printed once a minute for seven hours while every socket was
   * dead. The two are indistinguishable until the silence is quantified.
   */
  const silence = t.active || !t.newestFrameAt
    ? ''
    : `, nothing for ${Math.round((Date.now() - t.newestFrameAt) / 60_000)}m`;
  console.log(
    `[${new Date().toISOString()}] ${t.active}/${MAX} sampling, ` +
    // Summed over the channels sampling NOW (FrameFleet.totals), so it falls
    // when a channel stops. "frames in the last 2 days" read like a total on
    // disk and was not one.
    `${t.frames.toLocaleString()} frames from active channels, ` +
    `${freeGb().toFixed(0)} GB free` +
    (t.stalls ? `, ${t.stalls} stalls` : '') +
    (t.restarts ? `, ${t.restarts} restarts` : '') +
    silence,
  );
}

const beat = setInterval(heartbeat, HEARTBEAT_MS);

function shutdown() {
  clearInterval(beat);
  const { stopped } = fleet.stop();
  console.log(`\nstopped ${stopped} samplers`);
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
