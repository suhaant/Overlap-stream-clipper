#!/usr/bin/env node
/**
 * Model class and feature set, crossed, on the same leave-one-channel-out folds.
 *
 *   npm run ml-compare
 *
 * Two hypotheses, tested together because they interact:
 *
 *  1. **The model class is the ceiling.** The signal is a product -- high
 *     agreement at high volume is a moment, the same agreement at low volume
 *     is one person pasting -- and logistic regression cannot represent a
 *     product. Trees can.
 *
 *  2. **The features are the ceiling.** Every existing feature compares a 4s
 *     window against a 30s one, so nothing knows where this instant sits in
 *     the channel's own recent distribution. src/context.mjs adds that.
 *
 * Reported on average precision over the whole ranking, and on
 * precision@6/hour, which is the product's number. The two can disagree: a
 * change can reorder the middle of the ranking, which AP sees and the top-six
 * metric does not. Both are printed so a win is not claimed from whichever one
 * happened to move.
 */

import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { makeLogreg, FEATURE_SETS, MODEL_FEATURES, flatten } from '../src/model.mjs';
import { makeGbdt, featureImportance } from '../src/gbdt.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';
import { withContext, CONTEXT_FEATURES } from '../src/context.mjs';
import { averagePrecision, rocAuc } from '../src/mlmetrics.mjs';
import { peakPick, precisionAtK } from '../src/eval.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DATASET = flag('dataset', 'data/dataset.jsonl');
const PER_HOUR = Number(flag('per-hour', 6));
const OUT = flag('out', 'data/ml-compare.json');

if (!existsSync(DATASET)) { console.error(`${DATASET} not found.`); process.exit(1); }

const rows = readFileSync(DATASET, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const { usable, channels } = labelChannels(rows, { clipDir: 'data/clips', videos: loadVideos() });

/**
 * Context features are added per channel, in time order.
 *
 * Per channel because the trailing distribution is the channel's own -- mixing
 * two streamers' histories would be the audience-size leak that the ratio
 * features exist to avoid, reintroduced by the back door.
 */
/**
 * Context first, then flatten, so every model reads the SAME namespace.
 *
 * This order matters and getting it wrong is silent. MODEL_FEATURES are
 * derived names that do not exist on a raw dataset row, so a model that reads
 * features off the row directly sees 45 undefined columns and fits nothing --
 * it reports an AP equal to the base rate and an AUC of exactly 0.5. Both
 * models here are handed flattened rows and `derive: r => r`, which is the
 * only way the comparison is about the model class rather than about which
 * model happened to re-derive its own inputs.
 */
console.log('building context features...');
for (const ch of channels) {
  usable[ch].rows = flatten(withContext(usable[ch].rows));
}
console.log(`done; +${CONTEXT_FEATURES.length} context columns, ` +
  `${MODEL_FEATURES.length} derived columns, one namespace\n`);

// Nothing below should ever see a missing feature again; prove it once here.
{
  const probe = usable[channels[0]].rows[0];
  const all = [...MODEL_FEATURES, ...CONTEXT_FEATURES];
  const missing = all.filter(k => probe[k] === undefined);
  if (missing.length) {
    console.error(`${missing.length} features missing from the rows: ${missing.slice(0, 5)}`);
    process.exit(1);
  }
  console.log(`verified: all ${all.length} features present on the rows\n`);
}

/** Subsample negatives harder for the tree, which is the slower fit. */
const thinNegatives = (rows, maxNeg) => {
  const pos = rows.filter(r => r.y === 1), neg = rows.filter(r => r.y !== 1);
  if (neg.length <= maxNeg) return [...pos, ...neg];
  const stride = neg.length / maxNeg, kept = [];
  for (let i = 0; i < maxNeg; i++) kept.push(neg[Math.floor(i * stride)]);
  return [...pos, ...kept];
};

function run(label, features, makeScorer, { maxNeg = null } = {}) {
  const per = [];
  for (const ch of channels) {
    const g = usable[ch];
    let train = channels.filter(c => c !== ch).flatMap(c => usable[c].rows);
    if (maxNeg) train = thinNegatives(train, maxNeg);
    if (train.length < 100 || !train.some(r => r.y === 1)) continue;

    const scorer = makeScorer(train, features);
    const scored = g.rows.map(r => ({ t: r.t, score: scorer(r), y: r.y }))
      .filter(s => Number.isFinite(s.score));
    const pos = scored.reduce((s, r) => s + r.y, 0);
    if (!pos || !g.events.length) continue;

    const k = Math.max(1, Math.round(PER_HOUR * (g.hours || 1)));
    const p6 = precisionAtK(peakPick(scored), g.events, { k });

    per.push({
      channel: ch,
      ap: averagePrecision(scored),
      auc: rocAuc(scored),
      baseRate: pos / scored.length,
      precision6: p6.precision,
      recall6: p6.recall,
      // Recorded so the mean can be weighted by evidence. Averaging one vote
      // per channel gives a channel with 12 positive windows the same say as
      // one with 213, and the small ones have the wildest AP -- which inflates
      // the headline by about 0.035 here.
      n: scored.length,
      positives: pos,
      scorer,
    });
  }
  const mean = (key) => per.length ? per.reduce((s, r) => s + r[key], 0) / per.length : 0;
  const totalPos = per.reduce((s, r) => s + r.positives, 0);
  const weighted = (key) => totalPos
    ? per.reduce((s, r) => s + r[key] * r.positives, 0) / totalPos : 0;
  const out = {
    label, cols: features.length, channels: per.length,
    ap: mean('ap'), auc: mean('auc'), baseRate: mean('baseRate'),
    apByPositives: weighted('ap'), aucByPositives: weighted('auc'),
    lift: mean('baseRate') ? mean('ap') / mean('baseRate') : 0,
    precision6: mean('precision6'), recall6: mean('recall6'),
    per: per.map(({ scorer, ...r }) => r),
    lastScorer: per.length ? per[per.length - 1].scorer : null,
  };
  console.log(`${label.padEnd(30)} ${String(out.cols).padStart(4)}  ` +
    `${out.ap.toFixed(4)}  ${out.apByPositives.toFixed(4)}  ${out.auc.toFixed(4)}  ` +
    `${out.precision6.toFixed(4)}  ${out.recall6.toFixed(4)}`);
  return out;
}

const SHIPPED = FEATURE_SETS.rateAndConvergence();
const ALL = MODEL_FEATURES;
const WITH_CTX = [...MODEL_FEATURES, ...CONTEXT_FEATURES];
const CTX_ONLY = CONTEXT_FEATURES;

const LIN = (t, f) => makeLogreg(t, { features: f, derive: (r) => r });
const TREE = (t, f) => makeGbdt(t, { features: f, trees: 120, depth: 4, learningRate: 0.1 });

console.log('held out by channel; AP reads the whole ranking, P@6 reads the top six\n');
console.log('model / features               cols      AP   AP(wt)     AUC      P@6     R@6');
console.log('   AP(wt) weights each channel by its positive count, not one vote each\n');

const results = {};
results.logregShipped = run('logreg, shipped 15', SHIPPED, LIN);
results.logregAll     = run('logreg, all 45', ALL, LIN);
results.logregCtx     = run('logreg, 45 + context', WITH_CTX, LIN);
results.gbdtShipped   = run('tree, shipped 15', SHIPPED, TREE, { maxNeg: 20_000 });
results.gbdtAll       = run('tree, all 45', ALL, TREE, { maxNeg: 20_000 });
results.gbdtCtx       = run('tree, 45 + context', WITH_CTX, TREE, { maxNeg: 20_000 });
results.gbdtCtxOnly   = run('tree, context only', CTX_ONLY, TREE, { maxNeg: 20_000 });

// ---- paired per channel, so a win is not one channel's -------------------

function paired(a, b) {
  const byCh = new Map(b.per.map(r => [r.channel, r]));
  const diffs = [];
  for (const r of a.per) {
    const o = byCh.get(r.channel);
    if (o) diffs.push({ channel: r.channel, d: r.ap - o.ap });
  }
  const n = diffs.length;
  if (n < 2) return null;
  const mean = diffs.reduce((s, x) => s + x.d, 0) / n;
  const varr = diffs.reduce((s, x) => s + (x.d - mean) ** 2, 0) / (n - 1);
  const se = Math.sqrt(varr / n);
  const better = diffs.filter(x => x.d > 0).length;
  return { n, mean, t: se > 0 ? mean / se : 0, better, diffs };
}

console.log('\n\npaired over channels, difference in average precision\n');
const comparisons = [
  ['tree vs logreg, same shipped features', results.gbdtShipped, results.logregShipped],
  ['tree vs logreg, all 45', results.gbdtAll, results.logregAll],
  ['context features: tree, 45+ctx vs 45', results.gbdtCtx, results.gbdtAll],
  ['context features: logreg, 45+ctx vs 45', results.logregCtx, results.logregAll],
  ['best tree vs shipped model', results.gbdtCtx, results.logregShipped],
];
for (const [name, a, b] of comparisons) {
  const p = paired(a, b);
  if (!p) { console.log(`${name.padEnd(42)} (not comparable)`); continue; }
  console.log(`${name.padEnd(42)} ${p.mean >= 0 ? '+' : ''}${p.mean.toFixed(4)}  ` +
    `t = ${p.t.toFixed(2)}  ${p.better}/${p.n} channels better`);
}

// ---- what the best model is actually using -------------------------------

const best = results.gbdtCtx.lastScorer;
if (best?.model) {
  console.log('\n\nwhat the tree splits on (last fold), top 20\n');
  for (const f of featureImportance(best.model).slice(0, 20)) {
    console.log(`  ${f.name.padEnd(30)} ${String(f.splits).padStart(5)} splits`);
  }
  const ctxShare = featureImportance(best.model)
    .filter(f => CONTEXT_FEATURES.includes(f.name))
    .reduce((s, f) => s + f.splits, 0);
  const total = featureImportance(best.model).reduce((s, f) => s + f.splits, 0);
  console.log(`\n  context features take ${(ctxShare / total * 100).toFixed(1)}% of all splits ` +
    `(${CONTEXT_FEATURES.length} of ${WITH_CTX.length} columns = ` +
    `${(CONTEXT_FEATURES.length / WITH_CTX.length * 100).toFixed(1)}%)`);
}

console.log('\n\nper channel, best tree against the shipped model (AP)\n');
console.log('channel                 shipped      tree     change');
console.log('-----------------------------------------------------');
const shippedBy = new Map(results.logregShipped.per.map(r => [r.channel, r]));
for (const r of [...results.gbdtCtx.per].sort((a, b) =>
  (b.ap - (shippedBy.get(b.channel)?.ap ?? 0)) - (a.ap - (shippedBy.get(a.channel)?.ap ?? 0)))) {
  const s = shippedBy.get(r.channel);
  if (!s) continue;
  const d = r.ap - s.ap;
  console.log(`${r.channel.padEnd(20)} ${s.ap.toFixed(4)}  ${r.ap.toFixed(4)}  ` +
    `${d >= 0 ? '+' : ''}${d.toFixed(4)}`);
}

const clean = Object.fromEntries(Object.entries(results)
  .map(([k, v]) => [k, { ...v, lastScorer: undefined }]));
writeFileSync(OUT, JSON.stringify(clean, null, 2));
console.log(`\n-> ${OUT}`);
