#!/usr/bin/env node
/**
 * Is waiting worth it?
 *
 *   node tools/tail-experiment.mjs
 *   node tools/tail-experiment.mjs --dataset data/dataset-tail.jsonl --per-hour 6
 *
 * The shipped detector fires 8 seconds after a peak, so every feature it has
 * describes chat before the moment. Every chat method in the literature
 * peak-picks over a finished video and has hindsight for free. This fits the
 * same model on the same folds with 30 and 60 seconds of it, and reports what
 * the wait buys.
 *
 * Three rules keep the comparison honest:
 *
 *   1. One row set. Rows past the end of recorded chat have no tail, so they
 *      are dropped from EVERY arm, including the baseline. Otherwise the
 *      baseline is scored on rows the tail arms never saw.
 *   2. Same folds. Leave-one-channel-out over the same channel list.
 *   3. A tail-only arm. If the shipped features plus a tail beats the shipped
 *      features, that could be the tail or it could be five more parameters.
 *      Tail-only says which.
 *
 * Bootstrap intervals over channels, because with 20-odd channels a mean
 * difference of 0.01 is noise and the repo has been burned by reading one.
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { evaluate, bootstrapCI } from '../src/eval.mjs';
import { makeLogreg, FEATURE_SETS, TAIL_SCALES } from '../src/model.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const DATASET = flag('dataset', 'data/dataset-tail.jsonl');
const CLIP_DIR = flag('clips', 'data/clips');
const PER_HOUR = Number(flag('per-hour', 6));
const TOP_PER_HOUR = Number(flag('top-per-hour', 6));
const MIN_PRESSES = Number(flag('min-presses', 0));
const TOLERANCE = Number(flag('tolerance', 3));
const OUT = flag('out', 'data/tail-experiment.json');

if (!existsSync(DATASET)) {
  console.error(`${DATASET} not found. Run: node tools/tail-features.mjs`);
  process.exit(1);
}

const all = readFileSync(DATASET, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const probe = `t${Math.max(...TAIL_SCALES)}_msgRate`;
const rows = all.filter(r => r[probe] !== undefined);
console.log(`${all.length.toLocaleString()} windows, ${rows.length.toLocaleString()} with a full tail (${all.length - rows.length} dropped from every arm)`);

const { usable, channels } = labelChannels(rows, {
  clipDir: CLIP_DIR, videos: loadVideos(),
  topPerHour: TOP_PER_HOUR, minPresses: MIN_PRESSES, toleranceSec: TOLERANCE,
});
console.log(`${channels.length} channels with events in range, scored at ${PER_HOUR}/hour\n`);

/** Leave-one-channel-out, identical to tools/evaluate.mjs. */
function run(features) {
  const perChannel = [];
  for (const ch of channels) {
    const train = channels.filter(c => c !== ch).flatMap(c => usable[c].rows);
    if (train.length < 100 || !train.some(r => r.y === 1)) continue;
    const scorer = makeLogreg(train, { features });
    perChannel.push(...evaluate({ [ch]: usable[ch] }, scorer, { perHour: PER_HOUR }).perChannel);
  }
  const mean = (k) => perChannel.reduce((s, r) => s + r[k], 0) / perChannel.length;
  return {
    perChannel, n: perChannel.length,
    precision: mean('precision'), recall: mean('recall'), weightedRecall: mean('weightedRecall'),
  };
}

const ARMS = {
  'baseline (shipped 15)': FEATURE_SETS.rateAndConvergence(),
  '+ 30s tail': FEATURE_SETS.rateAndConvergenceTail30(),
  '+ 60s tail': FEATURE_SETS.rateAndConvergenceTail60(),
  'tail only (5)': FEATURE_SETS.tailOnly30(),
};

const results = {};
for (const [name, features] of Object.entries(ARMS)) {
  process.stderr.write(`fitting ${name} (${features.length} features) ...\n`);
  results[name] = run(features);
}

const ci = (arm, k) => bootstrapCI(arm.perChannel, { key: k });
const pad = (s, n) => String(s).padEnd(n);
console.log(`\n${pad('arm', 24)} ${pad('feats', 6)} ${pad('precision', 22)} ${pad('recall', 22)} wRecall`);
for (const [name, arm] of Object.entries(results)) {
  const { lo: pLo, hi: pHi } = ci(arm, 'precision');
  const { lo: rLo, hi: rHi } = ci(arm, 'recall');
  console.log(`${pad(name, 24)} ${pad(ARMS[name].length, 6)} ` +
    `${pad(`${arm.precision.toFixed(3)} [${pLo.toFixed(2)}, ${pHi.toFixed(2)}]`, 22)} ` +
    `${pad(`${arm.recall.toFixed(3)} [${rLo.toFixed(2)}, ${rHi.toFixed(2)}]`, 22)} ` +
    `${arm.weightedRecall.toFixed(3)}`);
}

/**
 * Paired by channel, which is the comparison that matters.
 *
 * The arms are fitted on the same folds and scored on the same channels, so
 * the difference per channel has far less variance than the difference of the
 * means. A mean that moves while most channels move the other way is a mean
 * being dragged by one outlier, and this prints that case rather than hiding it.
 */
const base = results['baseline (shipped 15)'];
console.log('\npaired against the baseline, channel by channel:');
for (const name of ['+ 30s tail', '+ 60s tail', 'tail only (5)']) {
  const arm = results[name];
  for (const k of ['precision', 'recall']) {
    const d = arm.perChannel.map((r, i) => r[k] - base.perChannel[i][k]);
    const mean = d.reduce((a, b) => a + b, 0) / d.length;
    const { lo, hi } = bootstrapCI(d.map(v => ({ d: v })), { key: 'd' });
    const up = d.filter(x => x > 1e-9).length, down = d.filter(x => x < -1e-9).length;
    const verdict = lo > 0 ? 'BETTER' : hi < 0 ? 'WORSE' : 'not distinguishable';
    console.log(`  ${pad(name, 16)} ${pad(k, 10)} ${mean >= 0 ? '+' : ''}${mean.toFixed(3)} ` +
      `[${lo.toFixed(3)}, ${hi.toFixed(3)}]  ${up} up / ${down} down of ${d.length}  ${verdict}`);
  }
}

writeFileSync(OUT, JSON.stringify({
  perHour: PER_HOUR, rows: rows.length, channels: channels.length,
  arms: Object.fromEntries(Object.entries(results).map(([k, v]) =>
    [k, { precision: v.precision, recall: v.recall, weightedRecall: v.weightedRecall, perChannel: v.perChannel }])),
}, null, 2));
console.log(`\nwritten to ${OUT}`);
