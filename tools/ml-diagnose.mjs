#!/usr/bin/env node
/**
 * Diagnose the detector as a learning problem rather than as a product.
 *
 *   npm run ml-diagnose
 *
 * Answers three questions in order, because they change what is worth doing:
 *
 *  1. How good is the ranking, read over the whole ranking rather than its top
 *     six? Average precision, against each channel's own base rate. A model
 *     that cannot beat its base rate by much is not a tuning problem.
 *
 *  2. Is it data-limited or feature-limited? The learning curve. If held-out
 *     AP is flat in the number of training rows, more chat will not help and
 *     the features are the ceiling.
 *
 *  3. How much of the feature vector is real? `X_d` is defined as
 *     `X_w4 - X_w30` and both are already present, so 13 of the 45 columns are
 *     exact linear combinations of others. A linear model cannot use them.
 *     Dropping them should cost nothing, and if it does not, that is 13
 *     columns of noise the fit was spending capacity on.
 */

import { readFileSync, existsSync } from 'node:fs';
import { makeLogreg, FEATURE_SETS, MODEL_FEATURES } from '../src/model.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';
import { averagePrecision, rocAuc } from '../src/mlmetrics.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DATASET = flag('dataset', 'data/dataset.jsonl');

if (!existsSync(DATASET)) { console.error(`${DATASET} not found.`); process.exit(1); }

const rows = readFileSync(DATASET, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const { usable, channels } = labelChannels(rows, { clipDir: 'data/clips', videos: loadVideos() });

console.log(`${rows.length.toLocaleString()} windows, ${channels.length} channels\n`);

/** Held-out ranking quality for one feature set, leave-one-channel-out. */
function foldScores(features, { trainFraction = 1, seed = 1 } = {}) {
  const per = [];
  for (const ch of channels) {
    const g = usable[ch];
    let train = channels.filter(c => c !== ch).flatMap(c => usable[c].rows);
    if (trainFraction < 1) {
      // Deterministic thinning, keeping the class balance: take a stride
      // through positives and negatives separately so a small fraction does
      // not accidentally drop every positive.
      const pos = train.filter(r => r.y === 1), neg = train.filter(r => r.y !== 1);
      const take = (xs) => {
        const k = Math.max(1, Math.floor(xs.length * trainFraction));
        const stride = xs.length / k, out = [];
        for (let i = 0; i < k; i++) out.push(xs[Math.floor(i * stride)]);
        return out;
      };
      train = [...take(pos), ...take(neg)];
    }
    if (train.length < 100 || !train.some(r => r.y === 1)) continue;

    const scorer = makeLogreg(train, { features });
    const scored = g.rows
      .map(r => ({ score: scorer(r), y: r.y }))
      .filter(s => Number.isFinite(s.score));
    if (!scored.length) continue;

    const pos = scored.reduce((s, r) => s + r.y, 0);
    if (!pos) continue;
    per.push({
      channel: ch,
      ap: averagePrecision(scored),
      auc: rocAuc(scored),
      baseRate: pos / scored.length,
      n: scored.length,
      trainRows: train.length,
    });
  }
  const mean = (k) => per.length ? per.reduce((s, r) => s + r[k], 0) / per.length : 0;
  return {
    per, ap: mean('ap'), auc: mean('auc'), baseRate: mean('baseRate'),
    trainRows: per.length ? Math.round(mean('trainRows')) : 0,
  };
}

// ---- 1. where the current model actually stands -----------------------------

const base = foldScores(FEATURE_SETS.rateAndConvergence());
console.log('shipped feature set (rate + convergence), held out by channel\n');
console.log(`  average precision   ${base.ap.toFixed(4)}`);
console.log(`  base rate           ${base.baseRate.toFixed(4)}   (a random scorer scores this)`);
console.log(`  lift                ${(base.ap / base.baseRate).toFixed(2)}x`);
console.log(`  roc auc             ${base.auc.toFixed(4)}   (0.5 is chance)`);

console.log('\nper channel, worst first');
console.log('channel                   AP    base    lift     AUC   windows');
console.log('----------------------------------------------------------------');
for (const r of [...base.per].sort((a, b) => a.ap / a.baseRate - b.ap / b.baseRate)) {
  console.log(`${r.channel.padEnd(20)} ${r.ap.toFixed(4)}  ${r.baseRate.toFixed(4)}  ` +
    `${(r.ap / r.baseRate).toFixed(2)}x  ${r.auc.toFixed(4)}  ${String(r.n).padStart(7)}`);
}

// ---- 2. data-limited or feature-limited? -----------------------------------

console.log('\n\nlearning curve: held-out AP against training rows');
console.log('flat means more chat will not help; the features are the ceiling\n');
console.log('fraction   train rows        AP      lift     AUC');
console.log('------------------------------------------------');
for (const f of [0.1, 0.25, 0.5, 1]) {
  const r = foldScores(FEATURE_SETS.rateAndConvergence(), { trainFraction: f });
  console.log(`${String(f).padEnd(10)} ${String(r.trainRows).padStart(10)}  ` +
    `${r.ap.toFixed(4)}  ${(r.ap / r.baseRate).toFixed(2)}x  ${r.auc.toFixed(4)}`);
}

// ---- 3. how much of the feature vector is real? ----------------------------

const noDelta = MODEL_FEATURES.filter(n => !n.endsWith('_d'));
const deltaOnly = MODEL_FEATURES.filter(n => n.endsWith('_d'));
console.log('\n\nfeature-set ablations on the same folds\n');
console.log('set                                  cols        AP     lift     AUC');
console.log('---------------------------------------------------------------------');
const sets = [
  ['all 45', MODEL_FEATURES],
  ['all minus the _d columns', noDelta],
  ['only the _d columns', deltaOnly],
  ['rate + convergence (shipped)', FEATURE_SETS.rateAndConvergence()],
  ['rate only', FEATURE_SETS.rate()],
  ['shares only (no volume)', FEATURE_SETS.shares()],
];
for (const [name, fs] of sets) {
  const r = foldScores(fs);
  console.log(`${name.padEnd(34)} ${String(fs.length).padStart(4)}   ` +
    `${r.ap.toFixed(4)}  ${(r.ap / r.baseRate).toFixed(2)}x  ${r.auc.toFixed(4)}`);
}
