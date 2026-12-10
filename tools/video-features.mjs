#!/usr/bin/env node
/**
 * Give labelled rows eyes: how much the picture was moving.
 *
 *   node tools/video-features.mjs --in data/dataset-recent.jsonl
 *
 * src/veto.mjs already measures scene score, but only as a yes/no on a
 * finished clip -- is this a still picture. The same number read over time is
 * a feature: a moment usually looks like something changing, and the detector
 * has never been allowed to see that.
 *
 * The frame fleet has been writing a 640x360 JPEG every 5 seconds for days,
 * so unlike audio this needs no download. It does have a deadline: frames
 * prune at retainDays 7, so each day of this only exists for a week.
 *
 * One ffmpeg pass per channel-day over the JPEGs in order. Scene score
 * compares each decoded frame with the one before it; where the fleet missed
 * frames the previous frame is further back than 5 seconds, so the gap is
 * carried alongside and a window with a big gap can be told apart from a
 * window that was genuinely still.
 *
 * Windows match the chat side: `v30` reads the same 30 seconds before the
 * instant that `w30_*` does.
 */
import { readFileSync, writeFileSync, createReadStream, createWriteStream, readdirSync, unlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseFrameTime } from '../src/frames.mjs';

const run = promisify(execFile);
const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const FRAME_DIR = flag('frames', 'data/frames');
const IN = flag('in', 'data/dataset-recent.jsonl');
const OUT = flag('out', 'data/dataset-video.jsonl');
const WINDOW_SEC = Number(flag('window', 30));
const BASELINE_SEC = Number(flag('baseline', 600));
const SCORE = /lavfi\.scene_score=([\d.]+)/;

// Frames first, rows second. The dataset is past the length of a single
// JavaScript string, so it is streamed line by line rather than read whole,
// and nothing here needs more than one row in memory at a time.

/** Scene score per frame of one channel-day, in file order. */
async function scoreDay(dir, files) {
  // A concat list rather than a glob: the fleet's filenames sort correctly
  // but ffmpeg's image2 demuxer would also try to infer a numbering pattern
  // from them, and these are timestamps, not a sequence.
  const list = files.map(f => `file '${join(process.cwd(), dir, f)}'`).join('\n');
  const listPath = join(process.env.TMPDIR ?? '/tmp', `frames-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(listPath, `${list}\n`);
  try {
    const { stdout } = await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'concat', '-safe', '0', '-i', listPath,
      '-vf', "select='gte(scene,0)',metadata=print:key=lavfi.scene_score:file=-",
      '-an', '-f', 'null', '-',
    ], { maxBuffer: 1 << 28 });
    const out = [];
    for (const line of stdout.split('\n')) {
      const m = SCORE.exec(line);
      if (m) out.push(Number(m[1]));
    }
    return out;
  } finally { try { unlinkSync(listPath); } catch { /* already gone */ } }
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

const scored = new Map();
for (const ch of readdirSync(FRAME_DIR)) {
  const stamped = [];
  for (const day of readdirSync(join(FRAME_DIR, ch))) {
    const dir = join(FRAME_DIR, ch, day);
    let files;
    try { files = readdirSync(dir).filter(f => f.endsWith('.jpg')).sort(); } catch { continue; }
    if (files.length < 3) continue;
    const scores = await scoreDay(dir, files);
    // The first frame has nothing before it, so ffmpeg emits one score fewer.
    const offset = files.length - scores.length;
    for (let i = 0; i < scores.length; i++) {
      const t = parseFrameTime(day, files[i + offset]);
      const prev = parseFrameTime(day, files[i + offset - 1]);
      if (t === null) continue;
      stamped.push({ t, score: scores[i], gapSec: prev === null ? null : (t - prev) / 1000 });
    }
  }
  if (!stamped.length) continue;
  stamped.sort((a, b) => a.t - b.t);
  scored.set(ch, stamped);
  console.log(`${ch.padEnd(16)} ${stamped.length.toLocaleString()} scored frames`);
}

const lowerIn = (arr, ms) => { let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m].t < ms) lo = m + 1; else hi = m; } return lo; };

let covered = 0, total = 0, pos = 0, posCovered = 0;
const out = createWriteStream(OUT);
const write = (s) => new Promise(r => out.write(s) ? r() : out.once('drain', r));
const rl = createInterface({ input: createReadStream(IN), crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const r = JSON.parse(line);
  total++;
  if (r.label === 1) pos++;
  const stamped = scored.get(r.ch);
  if (stamped) {
    const hi = lowerIn(stamped, r.t);
    const win = stamped.slice(lowerIn(stamped, r.t - WINDOW_SEC * 1000), hi);
    if (win.length >= 3) {
      const base = stamped.slice(lowerIn(stamped, r.t - BASELINE_SEC * 1000), hi);
      const bm = mean(base.map(f => f.score));
      const wm = mean(win.map(f => f.score));
      if (bm !== null && wm !== null) {
        let mx = 0;
        for (const f of win) if (f.score > mx) mx = f.score;
        r.v30_sceneMean = Number(wm.toFixed(5));
        r.v30_sceneMax = Number(mx.toFixed(5));
        r.v30_sceneDelta = Number((wm - bm).toFixed(5));
        r.v30_sceneRatio = Number((bm > 0 ? wm / bm : 1).toFixed(4));
        r.v30_frames = win.length;
        covered++;
        if (r.label === 1) posCovered++;
      }
    }
  }
  await write(`${JSON.stringify(r)}\n`);
}
out.end();

console.log(`\n${covered.toLocaleString()} rows given video of ${total.toLocaleString()}`);
console.log(`${posCovered.toLocaleString()} of ${pos.toLocaleString()} positives covered`);
console.log(`-> ${OUT}`);
