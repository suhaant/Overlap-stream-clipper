#!/usr/bin/env node
/**
 * Does a second modality add anything chat does not already have?
 *
 *   node tools/modality-experiment.mjs --dataset data/dataset-video.jsonl --modality video
 *   node tools/modality-experiment.mjs --dataset data/dataset-audio.jsonl --modality audio
 *
 * Everything measured so far says chat is a weak signal read nearly as well
 * as it can be read: ten times the data is worth +0.0008 AP, a tree is worse
 * than the linear model, 31 context features are worth +0.0019, a 30-second
 * tail is worth nothing, and perfect per-channel fitting is worth 1.3x. All
 * of those rearrange the same information. This is the first test of a
 * genuinely different one.
 *
 * The comparison rules are the ones the tail experiment used, for the same
 * reasons:
 *
 *   1. ONE ROW SET. Only rows the modality actually covers, for every arm
 *      including the chat-only baseline. A baseline scored on rows the other
 *      arms never saw is not a baseline.
 *   2. SAME FOLDS, leave-one-channel-out.
 *   3. A MODALITY-ALONE ARM. If chat+X beats chat, that could be X or it
 *      could be four more parameters. X alone says which.
 *
 * AP and AUC are reported next to precision@K because precision@K reads only
 * the top of each hour and is blind to the rest of the ranking.
 */
import { createReadStream, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { evaluate, bootstrapCI } from '../src/eval.mjs';
import { makeLogreg, FEATURE_SETS, modelFeatures } from '../src/model.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const DATASET = flag('dataset', 'data/dataset-video.jsonl');
const MODALITY = flag('modality', 'video');
const PER_HOUR = Number(flag('per-hour', 6));
const TOP_PER_HOUR = Number(flag('top-per-hour', 6));
const OUT = flag('out', `data/modality-${MODALITY}.json`);
const PROBE = MODALITY === 'audio' ? 'a30_rmsDelta' : 'v30_sceneMean';

const rows = [];
const rl = createInterface({ input: createReadStream(DATASET), crlfDelay: Infinity });
let seen = 0;
for await (const line of rl) {
  if (!line.trim()) continue;
  seen++;
  const r = JSON.parse(line);
  if (r[PROBE] !== undefined) rows.push(r);
}
console.log(`${seen.toLocaleString()} rows in the file, ${rows.length.toLocaleString()} with ${MODALITY}`);

const { usable, channels } = labelChannels(rows, {
  clipDir: 'data/clips', videos: loadVideos(), topPerHour: TOP_PER_HOUR, minPresses: 0, toleranceSec: 3,
});
const positives = channels.reduce((s, c) => s + usable[c].rows.filter(r => r.y === 1).length, 0);
console.log(`${channels.length} channels with events in range, ${positives.toLocaleString()} positive windows, ${PER_HOUR} fires/hour\n`);

/** Average precision over one channel's ranking. */
function averagePrecision(scored) {
  const order = [...scored].sort((a, b) => b.score - a.score);
  let hits = 0, sum = 0;
  for (let i = 0; i < order.length; i++) {
    if (order[i].y === 1) { hits++; sum += hits / (i + 1); }
  }
  return hits ? sum / hits : 0;
}

/** Rank AUC, with negatives thinned so this stays linear enough to run. */
function auc(scored) {
  const pos = scored.filter(s => s.y === 1).map(s => s.score);
  const negAll = scored.filter(s => s.y !== 1).map(s => s.score);
  if (!pos.length || !negAll.length) return 0.5;
  const step = Math.max(1, Math.floor(negAll.length / 3000));
  const neg = negAll.filter((_, i) => i % step === 0);
  let s = 0;
  for (const a of pos) for (const b of neg) s += a > b ? 1 : (a === b ? 0.5 : 0);
  return s / (pos.length * neg.length);
}

function run(features) {
  const per = [];
  for (const ch of channels) {
    const train = channels.filter(c => c !== ch).flatMap(c => usable[c].rows);
    if (train.length < 100 || !train.some(r => r.y === 1)) continue;
    const scorer = makeLogreg(train, { features });
    const one = evaluate({ [ch]: usable[ch] }, scorer, { perHour: PER_HOUR }).perChannel[0];
    if (!one) continue;
    const scored = usable[ch].rows.map(r => ({ y: r.y, score: scorer(r) })).filter(s => Number.isFinite(s.score));
    per.push({ ...one, ap: averagePrecision(scored), auc: auc(scored) });
  }
  const mean = (k) => per.reduce((s, r) => s + r[k], 0) / per.length;
  return { per, precision: mean('precision'), recall: mean('recall'), ap: mean('ap'), auc: mean('auc') };
}

const cap = MODALITY[0].toUpperCase() + MODALITY.slice(1);
const ARMS = {
  'chat only (shipped 15)': FEATURE_SETS.rateAndConvergence(),
  [`chat + ${MODALITY}`]: FEATURE_SETS[`rateAndConvergence${cap}`](),
  [`${MODALITY} only (4)`]: FEATURE_SETS[`${MODALITY}Only`](),
};

const results = {};
for (const [name, features] of Object.entries(ARMS)) {
  process.stderr.write(`fitting ${name} (${features.length} features) ...\n`);
  results[name] = run(features);
}

const pad = (s, n) => String(s).padEnd(n);
console.log(`\n${pad('arm', 24)} ${pad('feats', 6)} ${pad('AP', 8)} ${pad('AUC', 8)} ${pad('precision@6', 13)} recall`);
for (const [name, a] of Object.entries(results)) {
  console.log(`${pad(name, 24)} ${pad(ARMS[name].length, 6)} ${pad(a.ap.toFixed(4), 8)} ${pad(a.auc.toFixed(4), 8)} ${pad(a.precision.toFixed(4), 13)} ${a.recall.toFixed(4)}`);
}

const base = results['chat only (shipped 15)'];
console.log('\npaired against chat only, channel by channel:');
for (const name of Object.keys(ARMS).slice(1)) {
  for (const k of ['ap', 'auc', 'precision', 'recall']) {
    const d = results[name].per.map((r, i) => r[k] - base.per[i][k]);
    const m = d.reduce((a, b) => a + b, 0) / d.length;
    const { lo, hi } = bootstrapCI(d.map(v => ({ d: v })), { key: 'd' });
    const up = d.filter(x => x > 1e-9).length, down = d.filter(x => x < -1e-9).length;
    console.log(`  ${pad(name, 20)} ${pad(k, 10)} ${m >= 0 ? '+' : ''}${m.toFixed(4)} [${lo.toFixed(4)}, ${hi.toFixed(4)}]  ${up} up / ${down} down of ${d.length}  ${lo > 0 ? 'BETTER' : hi < 0 ? 'WORSE' : 'not distinguishable'}`);
  }
}

writeFileSync(OUT, JSON.stringify({ modality: MODALITY, rows: rows.length, positives, channels: channels.length,
  arms: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { ap: v.ap, auc: v.auc, precision: v.precision, recall: v.recall, per: v.per }])) }, null, 2));
console.log(`\n-> ${OUT}`);
