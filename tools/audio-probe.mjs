#!/usr/bin/env node
/**
 * Does audio see the moments chat misses?
 *
 *   npm run audio-probe -- --per-channel 12
 *
 * Chat-only recall is capped by the signal: two thirds of clipped moments
 * score below their channel's 90th percentile on chat, including moments ten
 * people clipped (see docs/FINDINGS.md). The proposed second signal is audio
 * energy — the streamer reacting rather than the crowd reacting.
 *
 * Before building a feature, measure whether the separation exists at all.
 * This samples real clip-press moments and matched control windows from the
 * same VOD and compares loudness at each.
 *
 * The feature is RELATIVE, for the same reason the chat features are: absolute
 * loudness is a property of someone's microphone and compressor, not of their
 * stream. What should travel is the rise over that stream's own recent floor.
 *
 * Audio comes from the VOD, not from the live buffer, because the benchmark's
 * labelled moments are historical and the buffer keeps 15 minutes. Two
 * consequences worth knowing: VODs expire, so this only works on recent ones,
 * and Twitch mutes VOD audio over copyrighted music — 11% of segments on the
 * first VOD checked — so some moments cannot be measured at all. Those are
 * counted and reported rather than quietly dropped.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadVideos } from '../src/clipstore.mjs';
import { locateClip, clusterPresses } from '../src/align.mjs';
import { ffmpegBin } from '../src/ffmpeg.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const PER_CHANNEL = Number(flag('per-channel', 10));
const MIN_PRESSES = Number(flag('min-presses', 2));
const PEAK_HALF = Number(flag('peak', 5));
const PRE_SEC = 30 + PEAK_HALF, POST_SEC = PEAK_HALF;
const BASE_FROM = PRE_SEC, BASE_TO = PEAK_HALF + 5;   // floor: before the peak window
const PEAK_FROM = PEAK_HALF, PEAK_TO = PEAK_HALF;
/**
 * `--peak` widens the window searched for the loudness peak. Alignment between
 * a clip's vod_offset and the actual moment is good but not exact, and a peak
 * window narrower than the alignment error would hide a real effect by looking
 * in the wrong place. Widening it also lets any ordinary window find a louder
 * maximum, so it costs separation if the effect is real -- it is the
 * conservative direction for a negative result, not a way to manufacture one.
 */

const sh = (cmd, a, opts = {}) => execFileSync(cmd, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...opts });

/** Media-playlist URL and segment list for one VOD, fetched once. */
const playlists = new Map();
function playlistFor(videoId) {
  if (playlists.has(videoId)) return playlists.get(videoId);
  let out = null;
  try {
    const url = sh('yt-dlp', ['-q', '--no-warnings', '-g', '-f', 'Audio_Only',
      `https://www.twitch.tv/videos/${videoId}`]).trim().split('\n')[0];
    if (!url) throw new Error('no url');
    const base = url.slice(0, url.lastIndexOf('/'));
    const text = sh('curl', ['-sL', '--max-time', '30', url]);
    // Segment i covers [i*dur, (i+1)*dur). Names are not always `i.mp4`:
    // Twitch renames a segment `i-muted.mp4` where it muted the audio.
    const names = text.split('\n').filter(l => l && !l.startsWith('#'));
    const durs = [...text.matchAll(/#EXTINF:([\d.]+)/g)].map(m => Number(m[1]));
    out = { base, names, durs, muted: names.filter(n => n.includes('muted')).length };
  } catch { out = null; }
  playlists.set(videoId, out);
  return out;
}

/** Index of the segment containing `sec`, using the real cumulative durations. */
function segmentAt(pl, sec) {
  let acc = 0;
  for (let i = 0; i < pl.durs.length; i++) {
    acc += pl.durs[i];
    if (sec < acc) return i;
  }
  return -1;
}

/** Momentary loudness series (LUFS, ~100ms apart) for a window of the VOD. */
function loudnessAt(pl, centreSec, dir) {
  const from = Math.max(0, centreSec - PRE_SEC), to = centreSec + POST_SEC;
  const lo = segmentAt(pl, from), hi = segmentAt(pl, to);
  if (lo < 0 || hi < 0) return null;
  const idx = [];
  for (let i = lo; i <= hi; i++) idx.push(i);
  if (idx.some(i => pl.names[i]?.includes('muted'))) return { muted: true };

  const joined = join(dir, 'j.mp4');
  writeFileSync(joined, Buffer.alloc(0));
  try {
    appendFileSync(joined, sh('curl', ['-sL', '--max-time', '30', `${pl.base}/init-0.mp4`],
      { encoding: 'buffer' }));
    for (const i of idx) {
      appendFileSync(joined, sh('curl', ['-sL', '--max-time', '30', `${pl.base}/${pl.names[i]}`],
        { encoding: 'buffer' }));
    }
    const out = execFileSync(ffmpegBin(), ['-v', 'error', '-i', joined, '-ac', '1', '-ar', '16000',
      '-af', 'ebur128=metadata=1,ametadata=print:key=lavfi.r128.M:file=-', '-f', 'null', '-'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const vals = [...out.matchAll(/lavfi\.r128\.M=(-?[\d.]+)/g)].map(m => Number(m[1]))
      .filter(v => v > -120);   // -120 and below is digital silence, not a level
    if (vals.length < 50) return null;
    // Where in the fetched audio the moment sits: segments start before `from`.
    const segStart = pl.durs.slice(0, lo).reduce((a, b) => a + b, 0);
    return { vals, offsetSec: centreSec - segStart, spanSec: pl.durs.slice(lo, hi + 1).reduce((a, b) => a + b, 0) };
  } catch { return null; }
}

/** peak near the moment, minus the floor before it. */
function rise(m) {
  const per = m.vals.length / m.spanSec;
  const at = (s) => Math.round(s * per);
  const slice = (a, b) => m.vals.slice(Math.max(0, at(a)), Math.max(1, at(b)));
  const peak = slice(m.offsetSec - PEAK_FROM, m.offsetSec + PEAK_TO);
  const base = slice(m.offsetSec - BASE_FROM, m.offsetSec - BASE_TO);
  if (peak.length < 5 || base.length < 5) return null;
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
  return { peak: Math.max(...peak), base: median(base), rise: Math.max(...peak) - median(base) };
}

// data/videos.json is keyed by video id, not an array.
const byId = new Map(Object.entries(loadVideos()));
const { readdirSync } = await import('node:fs');
const channels = readdirSync('data/clips').filter(f => f.endsWith('.jsonl')).map(f => f.replace('.jsonl', ''));

const dir = mkdtempSync(join(tmpdir(), 'audioprobe-'));
const moments = [], controls = [];
let muted = 0, failed = 0, noVod = 0;

for (const ch of channels) {
  const clips = readFileSync(`data/clips/${ch}.jsonl`, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  // Group by VOD so each playlist is fetched once, and prefer the newest VOD:
  // older ones are likelier to have expired.
  const byVod = new Map();
  for (const c of clips) {
    if (c.vodOffset === null || !c.videoId || !byId.has(c.videoId)) continue;
    if (!byVod.has(c.videoId)) byVod.set(c.videoId, []);
    byVod.get(c.videoId).push(c);
  }
  if (!byVod.size) { noVod++; continue; }
  const [videoId, vodClips] = [...byVod.entries()].sort((a, b) => b[1].length - a[1].length)[0];

  const v = byId.get(videoId);
  const located = vodClips.map(c => locateClip(c, { createdAt: v.createdAt ?? v.created_at })).filter(Boolean);
  const events = clusterPresses(located).filter(e => (e.presses ?? 1) >= MIN_PRESSES);
  if (!events.length) continue;

  const pl = playlistFor(videoId);
  if (!pl) { failed++; continue; }
  const totalSec = pl.durs.reduce((a, b) => a + b, 0);
  const vodStart = new Date(v.createdAt ?? v.created_at).getTime();
  const offsetOf = (e) => (e.atMs - vodStart) / 1000;

  const picked = events.sort((a, b) => (b.presses ?? 1) - (a.presses ?? 1)).slice(0, PER_CHANNEL);
  process.stdout.write(`${ch}(${pl.muted ? `${pl.muted}muted ` : ''}${picked.length}) `);

  for (const e of picked) {
    const sec = offsetOf(e);
    if (sec < 60 || sec > totalSec - 30) continue;
    const m = loudnessAt(pl, sec, dir);
    if (!m) { failed++; continue; }
    if (m.muted) { muted++; continue; }
    const r = rise(m);
    if (r) moments.push({ ch, presses: e.presses ?? 1, views: e.totalViews ?? 0, ...r });
  }
  // Controls: same VOD, at least 90s from any event, same count.
  let tries = 0;
  const want = picked.length;
  let got = 0;
  while (got < want && tries < want * 6) {
    tries++;
    const sec = 60 + Math.random() * (totalSec - 120);
    if (events.some(e => Math.abs(offsetOf(e) - sec) < 90)) continue;
    const m = loudnessAt(pl, sec, dir);
    if (!m || m.muted) { if (m?.muted) muted++; continue; }
    const r = rise(m);
    if (r) { controls.push({ ch, ...r }); got++; }
  }
}
rmSync(dir, { recursive: true, force: true });

const stats = (xs, k) => {
  const v = xs.map(x => x[k]).sort((a, b) => a - b);
  const q = (f) => v[Math.min(v.length - 1, Math.floor(v.length * f))];
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  return { n: v.length, mean, p25: q(0.25), p50: q(0.5), p75: q(0.75), p90: q(0.9) };
};

console.log(`\n\n${moments.length} clipped moments and ${controls.length} control windows measured`);
console.log(`${muted} skipped as muted by Twitch, ${failed} failed to fetch, ${noVod} channels had no usable VOD\n`);
if (!moments.length || !controls.length) { console.log('not enough data to compare'); process.exit(0); }

console.log('                      n     mean      p25      p50      p75      p90');
for (const [name, set] of [['clipped moments', moments], ['control windows', controls]]) {
  const s = stats(set, 'rise');
  console.log(`${name.padEnd(18)} ${String(s.n).padStart(5)} ` +
    [s.mean, s.p25, s.p50, s.p75, s.p90].map(x => x.toFixed(2).padStart(8)).join(''));
}
const ms = stats(moments, 'rise'), cs = stats(controls, 'rise');
const pooledSd = Math.sqrt(
  (moments.reduce((a, x) => a + (x.rise - ms.mean) ** 2, 0) +
   controls.reduce((a, x) => a + (x.rise - cs.mean) ** 2, 0)) / (moments.length + controls.length - 2));
console.log(`\nloudness rise over the window's own floor, in LU`);
console.log(`difference of means ${(ms.mean - cs.mean).toFixed(2)} LU, Cohen's d ${((ms.mean - cs.mean) / pooledSd).toFixed(3)}`);

// What a detector on this alone could do: threshold at the control p90.
const thr = cs.p90;
const caught = moments.filter(m => m.rise >= thr).length;
console.log(`\nat a threshold that fires on 10% of ordinary windows (${thr.toFixed(2)} LU),`);
console.log(`audio alone would catch ${caught}/${moments.length} = ${(100 * caught / moments.length).toFixed(1)}% of clipped moments`);
