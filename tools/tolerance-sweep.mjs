#!/usr/bin/env node
/**
 * How much of the gap to published precision is measurement convention?
 *
 *   node tools/tolerance-sweep.mjs
 *
 * Lightor (arXiv 1910.12201) reports Precision@K of 0.70-0.90 on Dota 2 and
 * LoL from three chat features this detector already has. It counts a
 * predicted start as correct if it lands anywhere in [s-10, e] of a labelled
 * highlight -- a tolerance of ten seconds plus the whole length of the
 * moment. This repo has always scored at three seconds.
 *
 * That is not a like-for-like comparison, and before concluding anything
 * about the detector it is worth knowing how much of the difference is the
 * ruler. Same rows, same folds, same model; only toleranceSec moves.
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { evaluate, bootstrapCI } from '../src/eval.mjs';
import { makeLogreg, FEATURE_SETS } from '../src/model.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DATASET = flag('dataset', 'data/dataset-recent.jsonl');
const TOLERANCES = (flag('tolerances', '3,5,10,15,20,30')).split(',').map(Number);
const PER_HOUR = Number(flag('per-hour', 6));

const rows = [];
const rl = createInterface({ input: createReadStream(DATASET), crlfDelay: Infinity });
for await (const line of rl) { if (line.trim()) rows.push(JSON.parse(line)); }
console.log(`${rows.length.toLocaleString()} rows, ${PER_HOUR} fires/hour, chat-only shipped feature set\n`);

const videos = loadVideos();
const features = FEATURE_SETS.rateAndConvergence();

console.log('tol(s)  channels  positives  precision  recall   95% CI');
for (const toleranceSec of TOLERANCES) {
  const { usable, channels } = labelChannels(rows, {
    clipDir: 'data/clips', videos, topPerHour: PER_HOUR, minPresses: 0, toleranceSec,
  });
  const pos = channels.reduce((s, c) => s + usable[c].rows.filter(r => r.y === 1).length, 0);
  const per = [];
  for (const ch of channels) {
    const train = channels.filter(c => c !== ch).flatMap(c => usable[c].rows);
    if (train.length < 100 || !train.some(r => r.y === 1)) continue;
    const scorer = makeLogreg(train, { features });
    const one = evaluate({ [ch]: usable[ch] }, scorer, { perHour: PER_HOUR }).perChannel[0];
    if (one) per.push(one);
  }
  if (!per.length) { console.log(`${String(toleranceSec).padStart(5)}   no usable folds`); continue; }
  const mean = (k) => per.reduce((s, r) => s + r[k], 0) / per.length;
  const { lo, hi } = bootstrapCI(per, { key: 'precision' });
  console.log(`${String(toleranceSec).padStart(5)} ${String(per.length).padStart(9)} ${String(pos).padStart(10)} `
    + `${mean('precision').toFixed(4).padStart(10)} ${mean('recall').toFixed(4).padStart(8)}  [${lo.toFixed(4)}, ${hi.toFixed(4)}]`);
}
