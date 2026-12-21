#!/usr/bin/env node
/**
 * Drop captured frames that no label makes useful.
 *
 *   npm run prune-frames                      what WOULD go (dry run)
 *   npm run prune-frames -- --yes             delete
 *   npm run prune-frames -- --negatives 0.05 --before 10 --after 5 --lag 0
 *
 * Dry run by default, spelled --yes like `npm run post`: frames are perishable
 * and cannot be re-captured, so the destructive path must be typed on purpose.
 *
 * Only channels that survive labelChannels (>=1 qualified event in range) are
 * touched, and only frames no newer than that channel's last dataset row: a frame past
 * that point has no label yet, which is not the same as having a negative one.
 * Pass the same --lag you join with; it is unmeasured (see measure-lag).
 */
import { existsSync } from 'node:fs';
import { readJsonl } from '../src/jsonl.mjs';
import { labelChannels } from '../src/labelled.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { listFrames, planPrune, applyPrune } from '../src/frameprune.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };
const DATASET = flag('dataset', 'data/dataset.jsonl');
const DIR = flag('dir', 'data/frames');

if (!existsSync(DATASET)) { console.error(`${DATASET} not found. Run: npm run build-dataset`); process.exit(1); }
const rows = await readJsonl(DATASET);
const { usable, channels } = labelChannels(rows, { clipDir: flag('clips', 'data/clips'), videos: loadVideos() });

const positives = channels.flatMap(c => usable[c].rows.filter(r => r.y === 1).map(r => ({ ch: r.ch, t: r.t })));
// A loop, not Math.max(...rows.map(...)): 665k timestamps as call arguments
// throws RangeError, and this runs over every row, not one channel's.
// Per channel: the global last row belongs to the channel recorded latest, and
// another channel's later frames have no label rather than a negative one.
const labelledThrough = new Map();
for (const r of rows) if (r.t > (labelledThrough.get(r.ch) ?? -Infinity)) labelledThrough.set(r.ch, r.t);
const frames = listFrames(DIR).filter(f => usable[f.ch]);

const { drop, stats } = planPrune(frames, positives, {
  beforeMs: Number(flag('before', 10)) * 1000, afterMs: Number(flag('after', 5)) * 1000,
  lagMs: Number(flag('lag', 0)) * 1000, negativeRate: Number(flag('negatives', 0.05)),
  labelledThrough,
});
const kb = drop.length * 12;
console.log(`${frames.length} frames on ${channels.length} labelled channels, ${positives.length} positives`);
console.log(`keep: ${stats.positive} near a moment, ${stats.negative} sampled negatives, ${stats.unlabelled} too new to label`);
console.log(`drop: ${stats.dropped} (~${(kb / 1024).toFixed(0)} MB)`);
if (!args.includes('--yes')) { console.log('dry run; add --yes to delete'); process.exit(0); }
const r = applyPrune(drop);
console.log(`removed ${r.removed}${r.failed ? `, ${r.failed} FAILED` : ''}`);
