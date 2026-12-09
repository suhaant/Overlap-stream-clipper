#!/usr/bin/env node
/**
 * Which of the recorded channels are live, as a comma-separated list.
 *
 *   node tools/live-channels.mjs            at most 2, confirmed
 *   node tools/live-channels.mjs --max 3
 *   node tools/live-channels.mjs --no-confirm
 *
 * Asks the chat recorder, not Twitch: it is already watching every channel on
 * the list and writing what it sees, so liveness costs a file read instead of
 * an API call and a token. The same oracle the frame fleet uses, for the same
 * reason -- yt-dlp reports a throttled metadata request in the same words as a
 * dark channel, and a rate of chat tells the two apart.
 *
 * Then confirms each candidate by actually resolving its stream, because the
 * chat oracle has one known false positive and it is the expensive one here: a
 * big channel's chat stays hot for a while after the broadcast ends, and
 * handing that channel to the clipper spends a whole run on a stream that is
 * not there. Chat proposes, yt-dlp disposes -- the opposite of how the frame
 * fleet uses them, and right for the same reason. A run is worth more than a
 * probe, so here it is worth paying to be sure.
 *
 * Then ranks what is left by whether anyone clips that channel, because the
 * order used to be readdir order, which is alphabetical, and `blackufa` won
 * every contest it entered. Scoring the 20 recorded runs against the clip
 * button put a number on that: 11 of them ran on channels where nobody
 * pressed clip at all. Demand is measured once every six hours and cached, so
 * the five-minute poll costs nothing extra. See src/demand.mjs.
 *
 * Prints nothing and exits 1 when none are live, so a caller can test it.
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadEnv } from '../src/env.mjs';
import { chatLiveness, resolveManifest } from '../src/frames.mjs';
import { demandFromCache, measureDemand, rankChannels } from '../src/demand.mjs';
import { getStreamsByLogin } from '../src/twitch-endpoints.mjs';

loadEnv();

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const max = Number(flag('max', 2));
const chatDir = flag('chat-dir', 'data/chat');

const isLive = chatLiveness(chatDir);
let names = [];
try {
  names = readdirSync(chatDir).filter((d) => !d.startsWith('.'));
} catch {
  console.error(`no chat directory at ${chatDir}: is the recorder running?`);
  process.exit(1);
}

const confirm = !args.includes('--no-confirm');
const rank = !args.includes('--no-rank');
const cachePath = flag('demand-cache', 'data/demand.json');
let candidates = names.filter((ch) => isLive(ch) === true);

/**
 * Ranking is best-effort on purpose. No token, no network, a rate limit -- any
 * of those should cost the ordering, never the run. The clipper watching the
 * alphabetically-first live channel beats the clipper watching nothing.
 */
if (rank && candidates.length > 1) {
  try {
    let cache = {};
    try { cache = JSON.parse(readFileSync(cachePath, 'utf8')); } catch { /* first run */ }

    const updated = await measureDemand(candidates, {
      cache, onError: (m) => console.error(`demand: ${m}`),
    });
    if (updated !== cache) {
      try {
        mkdirSync(dirname(cachePath), { recursive: true });
        writeFileSync(cachePath, JSON.stringify(updated, null, 1));
      } catch (e) { console.error(`demand: could not write ${cachePath}: ${e.message}`); }
    }

    const viewers = new Map();
    try {
      for (const s of await getStreamsByLogin(candidates)) viewers.set(s.login, s.viewerCount);
    } catch (e) { console.error(`demand: no viewer counts (${String(e.message).slice(0, 60)})`); }

    const demand = demandFromCache(updated);
    candidates = rankChannels(candidates, { demand, viewers });
    const show = candidates.slice(0, 6).map((c) => {
      const d = demand.get(c);
      return `${c} ${d === undefined ? '?' : d.toFixed(2)}/h`;
    });
    console.error(`demand order: ${show.join(', ')}${candidates.length > 6 ? ', ...' : ''}`);
  } catch (e) {
    console.error(`demand: ranking skipped (${String(e.message).slice(0, 80)})`);
  }
}

const live = [];
for (const ch of candidates) {
  if (live.length >= max) break;
  if (!confirm) { live.push(ch); continue; }
  try {
    resolveManifest(ch);
    live.push(ch);
  } catch (e) {
    // Offline is the ordinary answer and not worth a line on stdout, which is
    // the channel list; anything else is worth seeing on stderr.
    if (!e.offline) console.error(`${ch}: ${String(e.message).slice(0, 100)}`);
  }
}

if (!live.length) process.exit(1);
console.log(live.join(','));
