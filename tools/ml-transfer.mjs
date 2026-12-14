#!/usr/bin/env node
/**
 * Is chat-only detection information-limited, or transfer-limited?
 *
 *   npm run ml-transfer
 *
 * Everything else in this project reports leave-one-channel-out: fit on other
 * streamers, score a streamer never seen. That is the right headline, because
 * it is what shipping to a new channel means. But it conflates two very
 * different failures, and they have opposite fixes:
 *
 *   **Information-limited.** Chat in a 30-second window simply does not say
 *   whether a moment happened. Nothing about the model or the training set
 *   helps; the next gain has to come from a different signal.
 *
 *   **Transfer-limited.** Chat does say, but it says it differently on each
 *   channel, and a model fitted on seventeen other streamers brings the wrong
 *   decision boundary. The fix is then adaptation -- the live detector already
 *   watches one channel for hours and could fit to it.
 *
 * The experiment holds the TEST ROWS FIXED and varies only what the model was
 * allowed to train on:
 *
 *   other channels only          = the shipped setting
 *   other channels + this one's own other time blocks
 *   this channel's own blocks only
 *
 * If seeing the channel helps a lot, the problem is transfer and the fix is
 * on-channel adaptation. If it barely helps, the features are out of road.
 *
 * LEAKAGE. Rows are one per second from 30-second windows, so adjacent rows
 * share most of their chat and a random row split would put the same moment in
 * train and test. The within-channel split is therefore by time block --
 * alternating ten-minute blocks -- which keeps a moment whole on one side.
 * Blocks are long enough that a 30s window straddles a boundary only at the
 * edges, and those rows are dropped.
 */

import { existsSync } from 'node:fs';
import { readJsonl } from '../src/jsonl.mjs';
import { makeLogreg, MODEL_FEATURES, flatten } from '../src/model.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';
import { withContext, CONTEXT_FEATURES } from '../src/context.mjs';
import { averagePrecision, rocAuc } from '../src/mlmetrics.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DATASET = flag('dataset', 'data/dataset.jsonl');
const BLOCK_MS = Number(flag('block-min', 10)) * 60_000;
/** Rows within this of a block boundary are dropped: their window straddles it. */
const EDGE_MS = 30_000;

if (!existsSync(DATASET)) { console.error(`${DATASET} not found.`); process.exit(1); }

const rows = await readJsonl(DATASET);
const { usable, channels } = labelChannels(rows, { clipDir: 'data/clips', videos: loadVideos() });

for (const ch of channels) usable[ch].rows = flatten(withContext(usable[ch].rows));

const FEATURES = [...MODEL_FEATURES, ...CONTEXT_FEATURES];
const LIN = (train, features) => makeLogreg(train, { features, derive: (r) => r });

/** Alternating time blocks, with the straddling edges dropped. */
function split(chRows) {
  // A loop: one busy channel is >100k rows, enough to overflow a spread.
  let t0 = Infinity;
  for (const r of chRows) if (r.t < t0) t0 = r.t;
  const train = [], test = [];
  for (const r of chRows) {
    const into = r.t - t0;
    const block = Math.floor(into / BLOCK_MS);
    const posInBlock = into - block * BLOCK_MS;
    if (posInBlock < EDGE_MS) continue;              // straddles the boundary
    (block % 2 === 0 ? train : test).push(r);
  }
  return { train, test };
}

const parts = {};
for (const ch of channels) parts[ch] = split(usable[ch].rows);

const score = (scorer, test) => {
  const scored = test.map(r => ({ score: scorer(r), y: r.y })).filter(s => Number.isFinite(s.score));
  const pos = scored.reduce((s, r) => s + r.y, 0);
  if (!pos) return null;
  return { ap: averagePrecision(scored), auc: rocAuc(scored), baseRate: pos / scored.length, pos };
};

console.log(`${channels.length} channels, ${BLOCK_MS / 60_000}-minute alternating blocks\n`);
console.log('same test rows throughout; only the training set changes\n');
console.log('channel              base   others   +own     own    own-others    pos');
console.log('----------------------------------------------------------------------');

const acc = { others: [], both: [], own: [], base: [] };
for (const ch of channels) {
  const { train: ownTrain, test } = parts[ch];
  if (test.length < 200 || ownTrain.length < 200) continue;
  const others = channels.filter(c => c !== ch).flatMap(c => parts[c].train);
  if (!others.some(r => r.y === 1) || !ownTrain.some(r => r.y === 1)) continue;

  const a = score(LIN(others, FEATURES), test);
  const b = score(LIN([...others, ...ownTrain], FEATURES), test);
  const c = score(LIN(ownTrain, FEATURES), test);
  if (!a || !b || !c) continue;

  acc.others.push(a.ap); acc.both.push(b.ap); acc.own.push(c.ap); acc.base.push(a.baseRate);
  console.log(`${ch.padEnd(18)} ${a.baseRate.toFixed(4)}  ${a.ap.toFixed(4)}  ${b.ap.toFixed(4)}  ` +
    `${c.ap.toFixed(4)}  ${(c.ap - a.ap >= 0 ? '+' : '') + (c.ap - a.ap).toFixed(4)}  ` +
    `${String(a.pos).padStart(6)}`);
}

const mean = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
const pairedT = (xs) => {
  const n = xs.length, m = mean(xs);
  if (n < 2) return { t: 0, mean: m, n };
  const v = xs.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1);
  const se = Math.sqrt(v / n);
  return { t: se > 0 ? m / se : 0, mean: m, n };
};

console.log('\nmean over channels\n');
console.log(`  base rate                       ${mean(acc.base).toFixed(4)}`);
console.log(`  trained on other channels       ${mean(acc.others).toFixed(4)}   ` +
  `(${(mean(acc.others) / mean(acc.base)).toFixed(2)}x base)`);
console.log(`  plus this channel's own blocks  ${mean(acc.both).toFixed(4)}   ` +
  `(${(mean(acc.both) / mean(acc.base)).toFixed(2)}x base)`);
console.log(`  this channel's own blocks only  ${mean(acc.own).toFixed(4)}   ` +
  `(${(mean(acc.own) / mean(acc.base)).toFixed(2)}x base)`);

const dOwn = acc.own.map((v, i) => v - acc.others[i]);
const dBoth = acc.both.map((v, i) => v - acc.others[i]);
const tOwn = pairedT(dOwn), tBoth = pairedT(dBoth);
console.log(`\n  own-only minus others-only      ${tOwn.mean >= 0 ? '+' : ''}${tOwn.mean.toFixed(4)}  ` +
  `t = ${tOwn.t.toFixed(2)}  ${dOwn.filter(d => d > 0).length}/${tOwn.n} channels better`);
console.log(`  both minus others-only          ${tBoth.mean >= 0 ? '+' : ''}${tBoth.mean.toFixed(4)}  ` +
  `t = ${tBoth.t.toFixed(2)}  ${dBoth.filter(d => d > 0).length}/${tBoth.n} channels better`);

console.log(`\n-> ${Math.abs(tOwn.mean) < 0.01 && Math.abs(tOwn.t) < 2
  ? 'knowing the channel does not help: this is information-limited, not transfer-limited.\n' +
    '   more chat features and more channels will not move it; a second signal would.'
  : tOwn.mean > 0
    ? 'knowing the channel helps: transfer-limited, so on-channel adaptation is the lever.'
    : 'training on the channel alone is worse -- too few moments per channel to fit on.'}`);
