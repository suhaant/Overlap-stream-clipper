#!/usr/bin/env node
/**
 * Give labelled rows an ear: loudness features from the VOD's own audio.
 *
 *   node tools/audio-features.mjs --audio <dir> --in data/dataset-recent.jsonl
 *
 * The detector has only ever read chat. src/audio.mjs can measure how a
 * moment sounded and watch.mjs records it live, but no labelled row has ever
 * carried it, so the model has never been able to use it. This is the join
 * that makes that possible: a downloaded Audio_Only VOD, one ffmpeg pass over
 * the whole thing, and then every row of that broadcast gets the same
 * loudness features the live path computes.
 *
 * One pass per VOD, not one per row. Measuring a 30-second window around each
 * of twenty thousand rows would be twenty thousand ffmpeg spawns; measuring
 * the whole file once at half-second resolution costs a single pass and makes
 * every row a slice of an array.
 *
 * Windows match the chat side on purpose. `a30` reads the same 30 seconds
 * before the instant that `w30_*` reads, so the two modalities describe the
 * same moment and a model can compare them. The baseline is the preceding ten
 * minutes, which is what LoudnessBaseline uses live.
 *
 * Rows outside a broadcast whose audio is present are written through
 * untouched, without audio columns, exactly as the tail features are: a row
 * with no measurement must not look like a row measured as silent.
 */
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { measureLevels, loudnessFeatures, SILENCE_DB, AUDIO } from '../src/audio.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const AUDIO_DIR = flag('audio', '/private/tmp/claude-501/s/127023554144/scratchpad/vodaudio');
const IN = flag('in', 'data/dataset-recent.jsonl');
const OUT = flag('out', 'data/dataset-audio.jsonl');
const CLIP_DIR = flag('clips', 'data/clips');
const WINDOW_SEC = Number(flag('window', 30));
const BASELINE_SEC = Number(flag('baseline', 600));

/** Which channel each VOD belongs to, from the clips that cite it. */
function channelByVideo() {
  const m = new Map();
  for (const f of readdirSync(CLIP_DIR).filter(f => f.endsWith('.jsonl'))) {
    const ch = f.replace('.jsonl', '');
    for (const line of readFileSync(join(CLIP_DIR, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const c = JSON.parse(line); if (c.videoId) m.set(String(c.videoId), ch); } catch { /* torn line */ }
    }
  }
  return m;
}

const videos = JSON.parse(readFileSync('data/videos.json', 'utf8'));
const vodById = new Map((Array.isArray(videos) ? videos : Object.values(videos).flat())
  .map(v => [String(v.id), v]));
const chByVod = channelByVideo();

const files = readdirSync(AUDIO_DIR).filter(f => /^\d+\.(mp4|m4a|aac|mp3)$/.test(f));
if (!files.length) { console.error(`no finished audio in ${AUDIO_DIR}`); process.exit(1); }

const rows = readFileSync(IN, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const byChannel = new Map();
for (const r of rows) {
  if (!byChannel.has(r.ch)) byChannel.set(r.ch, []);
  byChannel.get(r.ch).push(r);
}
console.log(`${rows.length.toLocaleString()} rows, ${files.length} VOD audio files\n`);

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = s.length >> 1;
  return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
};

let covered = 0;
for (const f of files) {
  const id = f.split('.')[0];
  const vod = vodById.get(id);
  const ch = chByVod.get(id);
  if (!vod || !ch) { console.log(`${id}: no VOD metadata or channel, skipped`); continue; }
  const startMs = Date.parse(vod.createdAt ?? vod.created_at);
  const mine = (byChannel.get(ch) ?? []).filter(r => r.t >= startMs && r.t <= startMs + vod.durationSec * 1000);
  if (!mine.length) { console.log(`${ch} ${id}: no rows inside this broadcast, skipped`); continue; }

  process.stdout.write(`${ch} ${id}: measuring ${(vod.durationSec / 3600).toFixed(1)}h for ${mine.length.toLocaleString()} rows ... `);
  const t0 = Date.now();
  const levels = await measureLevels(join(AUDIO_DIR, f), {});
  console.log(`${levels.length.toLocaleString()} readings in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  if (!levels.length) continue;

  // Readings are evenly spaced, so an instant maps straight to an index
  // rather than needing a search per row.
  const perSec = 1 / AUDIO.chunkSec;
  const at = (sec) => Math.min(levels.length - 1, Math.max(0, Math.round(sec * perSec)));

  for (const r of mine) {
    const sec = (r.t - startMs) / 1000;
    const hi = at(sec);
    const lo = at(sec - WINDOW_SEC);
    if (hi - lo < 4) continue;

    const base = levels.slice(at(sec - BASELINE_SEC), hi);
    // Voiced readings only where there are enough of them, matching
    // LoudnessBaseline: a stream that was silent for most of the baseline
    // would otherwise set an absurdly low bar for "loud".
    const voiced = base.filter(l => l.db > SILENCE_DB).map(l => l.db);
    const baselineDb = median(voiced.length >= 10 ? voiced : base.map(l => l.db));
    if (!Number.isFinite(baselineDb)) continue;

    const f2 = loudnessFeatures(levels.slice(lo, hi), baselineDb);
    if (!f2.measured) continue;
    r.a30_rmsDelta = Number(f2.rmsDelta.toFixed(4));
    r.a30_onset = Number(f2.onset.toFixed(4));
    r.a30_loudShare = Number(f2.loudShare.toFixed(4));
    r.a30_quietShare = Number(f2.quietShare.toFixed(4));
    covered++;
  }
}

writeFileSync(OUT, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const pos = rows.filter(r => r.label === 1);
const posCovered = pos.filter(r => r.a30_rmsDelta !== undefined).length;
console.log(`\n${covered.toLocaleString()} rows given audio of ${rows.length.toLocaleString()}`);
console.log(`${posCovered.toLocaleString()} of ${pos.length.toLocaleString()} positives covered`);
console.log(`-> ${OUT}`);
