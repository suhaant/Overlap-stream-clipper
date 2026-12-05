#!/usr/bin/env node
/**
 * Predict HOW BIG a moment will be, not just whether one is happening.
 *
 *   npm run ml-regress
 *
 * The detector asks a binary question, so R^2 and MAPE do not apply to it --
 * they need a continuous target. There is a real continuous target here
 * though: how many people independently press the clip button. That is the
 * closest thing this project has to a measure of how good a moment was, and it
 * is the quantity a ranked review queue should be sorted by.
 *
 * Two framings, because they are different questions and only the second has
 * a well-posed R^2:
 *
 *  **Every window.** Predict the press count at every instant. 97% of the
 *  targets are zero, so the mean is near zero, the variance it is measured
 *  against is almost all zero-versus-nonzero, and MAPE is undefined wherever
 *  nobody pressed. Reported for honesty about the zero inflation, not as the
 *  headline.
 *
 *  **Given a moment, how big.** Restricted to windows that sit on a real press
 *  event. The target is then 1..n with a real spread, R^2 means what it
 *  usually means, and MAPE is defined on every row. This is the question worth
 *  answering: the queue is ranked, and ranking it by predicted press count is
 *  better than ranking it by a probability that a moment occurred.
 *
 * Held out by channel throughout. R^2 is computed against the held-out
 * channel's own mean, so a positive value means the model beats "assume this
 * streamer's average moment" -- not the easier bar of beating the pooled
 * average of the training channels.
 */

import { readFileSync, existsSync } from 'node:fs';
import { makeGbdt } from '../src/gbdt.mjs';
import { makeLogreg, MODEL_FEATURES, flatten } from '../src/model.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';
import { withContext, CONTEXT_FEATURES } from '../src/context.mjs';
import { DEFAULT_MATCH } from '../src/eval.mjs';
import { r2, mae, rmse, mape, smape, poissonDeviance } from '../src/mlmetrics.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DATASET = flag('dataset', 'data/dataset.jsonl');
/**
 * Training rows and trees per fit.
 *
 * Eighty fits happen here (four framings x twenty held-out channels), so these
 * two numbers decide whether the tool takes minutes or hours. 15k rows and 50
 * trees is where the held-out numbers stop moving; the classifier work in
 * tools/ml-compare.mjs showed the same thing from the other direction, with a
 * learning curve that is flat from a tenth of the data upward.
 */
const MAX_TRAIN = Number(flag('max-train', 15_000));
const TREES = Number(flag('trees', 50));

if (!existsSync(DATASET)) { console.error(`${DATASET} not found.`); process.exit(1); }

const rows = readFileSync(DATASET, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const { usable, channels } = labelChannels(rows, { clipDir: 'data/clips', videos: loadVideos() });

console.log('building context features...');
// Context first, then flatten: the tree reads features by name off the row,
// and MODEL_FEATURES are derived names no raw row carries. See
// src/model.mjs flatten().
for (const ch of channels) usable[ch].rows = flatten(withContext(usable[ch].rows));

/**
 * Attach the press count of the event this window sits on, or 0.
 *
 * Same acceptance window as the classifier's labels, so "a moment is here" and
 * "the moment here was this big" are the same instants. Where two events are
 * in range the nearer one wins, which matters only in dense stretches.
 */
const { maxLeadSec, graceSec } = DEFAULT_MATCH;
for (const ch of channels) {
  const g = usable[ch];
  for (const r of g.rows) {
    let best = null, bestGap = Infinity;
    for (const e of g.allEvents) {
      const lead = (e.atMs - r.t) / 1000;
      if (lead > maxLeadSec || lead < -graceSec) continue;
      if (Math.abs(lead) < bestGap) { bestGap = Math.abs(lead); best = e; }
    }
    r.presses = best ? (best.presses ?? 1) : 0;
  }
}

const FEATURES = [...MODEL_FEATURES, ...CONTEXT_FEATURES];
const totals = channels.reduce((s, ch) => {
  const onMoment = usable[ch].rows.filter(r => r.presses > 0).length;
  return { rows: s.rows + usable[ch].rows.length, onMoment: s.onMoment + onMoment };
}, { rows: 0, onMoment: 0 });
console.log(`${totals.rows.toLocaleString()} windows, ` +
  `${totals.onMoment.toLocaleString()} sit on a press event ` +
  `(${(totals.onMoment / totals.rows * 100).toFixed(1)}%)\n`);

/**
 * One held-out pass.
 *
 * @param restrict  when true, train and score only on windows that sit on a
 *                  real moment -- the "given a moment, how big" question
 */
function holdOut({ objective, restrict, label }) {
  const perChannel = [];
  for (const ch of channels) {
    const take = (rs) => restrict ? rs.filter(r => r.presses > 0) : rs;
    const test = take(usable[ch].rows);
    let train = channels.filter(c => c !== ch).flatMap(c => take(usable[c].rows));
    if (test.length < 20 || train.length < 100) continue;

    // Cap the training set the same way for every objective so the comparison
    // is about the loss, not the sample.
    if (train.length > MAX_TRAIN) {
      const stride = train.length / MAX_TRAIN, kept = [];
      for (let i = 0; i < MAX_TRAIN; i++) kept.push(train[Math.floor(i * stride)]);
      train = kept;
    }

    const scorer = makeGbdt(train, {
      features: FEATURES, objective, trees: TREES, depth: 4, learningRate: 0.1,
      target: (r) => r.presses,
    });
    const pairs = test.map(r => ({ actual: r.presses, pred: scorer(r) }));

    // The baseline a model has to beat: this channel's own mean is unknown at
    // prediction time, so the honest constant is the TRAINING mean.
    const trainMean = train.reduce((s, r) => s + r.presses, 0) / train.length;
    const flat = test.map(r => ({ actual: r.presses, pred: trainMean }));

    const m = mape(pairs);
    perChannel.push({
      channel: ch, n: test.length,
      r2: r2(pairs), mae: mae(pairs), rmse: rmse(pairs),
      mape: m.value, mapeN: m.n, smape: smape(pairs),
      dev: poissonDeviance(pairs),
      flatR2: r2(flat), flatMae: mae(flat), flatDev: poissonDeviance(flat),
      mean: test.reduce((s, r) => s + r.presses, 0) / test.length,
    });
  }
  const mean = (k) => {
    const v = perChannel.map(r => r[k]).filter(x => x !== null && Number.isFinite(x));
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  return { label, objective, restrict, perChannel, channels: perChannel.length,
    r2: mean('r2'), mae: mean('mae'), rmse: mean('rmse'), mape: mean('mape'),
    smape: mean('smape'), dev: mean('dev'),
    flatR2: mean('flatR2'), flatMae: mean('flatMae'), flatDev: mean('flatDev'),
    mean: mean('mean') };
}

const runs = [
  holdOut({ objective: 'poisson', restrict: false, label: 'every window, poisson' }),
  holdOut({ objective: 'squared', restrict: false, label: 'every window, squared' }),
  holdOut({ objective: 'poisson', restrict: true,  label: 'given a moment, poisson' }),
  holdOut({ objective: 'squared', restrict: true,  label: 'given a moment, squared' }),
];

const f = (v, d = 4) => v === null || !Number.isFinite(v) ? '    --' : v.toFixed(d);

console.log('press-count regression, held out by channel');
console.log('R2 is against the held-out channel\'s own mean; "flat" predicts the training mean\n');
console.log('target / loss                  chans      R2    flatR2       MAE   flatMAE      RMSE');
console.log('------------------------------------------------------------------------------------');
for (const r of runs) {
  console.log(`${r.label.padEnd(30)} ${String(r.channels).padStart(5)}  ` +
    `${f(r.r2)}  ${f(r.flatR2)}  ${f(r.mae)}  ${f(r.flatMae)}  ${f(r.rmse)}`);
}

console.log('\nthe metrics that were asked for, plus the ones that survive a zero target\n');
console.log('target / loss                   MAPE     sMAPE   poisDev  flatPoisDev   mean y');
console.log('-------------------------------------------------------------------------------');
for (const r of runs) {
  console.log(`${r.label.padEnd(30)} ${f(r.mape, 3)}  ${f(r.smape, 3)}  ` +
    `${f(r.dev, 3)}  ${f(r.flatDev, 3)}      ${f(r.mean, 2)}`);
}

const restricted = runs.find(r => r.restrict && r.objective === 'poisson');
console.log('\n\nper channel, "given a moment, how big" (poisson)\n');
console.log('channel                  n       R2     flatR2       MAE      MAPE   mean y');
console.log('---------------------------------------------------------------------------');
for (const r of [...restricted.perChannel].sort((a, b) => (b.r2 ?? -9) - (a.r2 ?? -9))) {
  console.log(`${r.channel.padEnd(18)} ${String(r.n).padStart(6)}  ${f(r.r2)}  ${f(r.flatR2)}  ` +
    `${f(r.mae)}  ${f(r.mape, 3)}  ${f(r.mean, 2)}`);
}

const better = restricted.perChannel.filter(r => (r.r2 ?? -9) > (r.flatR2 ?? -9)).length;
console.log(`\nbeats predicting the training mean on ${better} of ${restricted.channels} channels`);
console.log(`MAPE drops ${runs[0].mape === null ? 'every' : 'most'} zero-target rows; ` +
  `sMAPE and the Poisson deviance do not, which is why both are here.`);
