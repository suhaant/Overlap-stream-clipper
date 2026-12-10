#!/usr/bin/env node
/**
 * How much better can this get? Three ceilings, measured not argued.
 *
 *   node tools/headroom.mjs
 *   node tools/headroom.mjs --per-hour 6
 *
 * "Make it better" needs a number for better, and precision is bounded by 1,
 * so the interesting question is not the distance to 1 but the distance to
 * what is actually reachable. Three bounds, each strictly tighter than the
 * last:
 *
 *   BUDGET   a perfect scorer that knows the labels, allowed the same number
 *            of fires. Caps precision at events/fires and recall at
 *            fires/events. Nothing about features or models can beat it.
 *   ORACLE   the shipped model fitted on the very channel it is scored on,
 *            with no holdout at all. Pure cheating, and therefore an upper
 *            bound on what these 15 features can express about this target.
 *            The gap from here to honest is what better transfer would buy.
 *   HONEST   leave-one-channel-out, which is what the product gets.
 *
 * The gap between ORACLE and BUDGET is the part no amount of modelling
 * reaches. It is the part that needs a signal chat does not contain.
 */
import { readFileSync, existsSync } from 'node:fs';
import { evaluate, bootstrapCI } from '../src/eval.mjs';
import { makeLogreg, FEATURE_SETS } from '../src/model.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const DATASET = flag('dataset', 'data/dataset.jsonl');
const PER_HOUR = Number(flag('per-hour', 6));
const TOP_PER_HOUR = Number(flag('top-per-hour', 6));
const TOLERANCE = Number(flag('tolerance', 3));

if (!existsSync(DATASET)) { console.error(`${DATASET} not found`); process.exit(1); }
const rows = readFileSync(DATASET, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const { usable, channels } = labelChannels(rows, {
  clipDir: 'data/clips', videos: loadVideos(),
  topPerHour: TOP_PER_HOUR, minPresses: 0, toleranceSec: TOLERANCE,
});
const features = FEATURE_SETS.rateAndConvergence();
console.log(`${rows.length.toLocaleString()} windows, ${channels.length} channels, ${features.length} features, ${PER_HOUR} fires/hour\n`);

/** `fit` chooses the training rows for a given test channel. */
function arm(fit) {
  const per = [];
  for (const ch of channels) {
    const train = fit(ch);
    if (train.length < 100 || !train.some(r => r.y === 1)) continue;
    per.push(...evaluate({ [ch]: usable[ch] }, makeLogreg(train, { features }), { perHour: PER_HOUR }).perChannel);
  }
  const mean = (k) => per.reduce((s, r) => s + r[k], 0) / per.length;
  return { per, precision: mean('precision'), recall: mean('recall') };
}

const honest = arm(ch => channels.filter(c => c !== ch).flatMap(c => usable[c].rows));
const oracle = arm(ch => usable[ch].rows);

/**
 * The budget bound: a scorer that already knows every answer, given the same
 * number of fires per hour. It takes the real events first, and once it runs
 * out of them every remaining fire is necessarily wrong.
 */
const budget = (() => {
  const per = [];
  for (const ch of channels) {
    const g = usable[ch];
    if (!g.events.length || !g.hours) continue;
    const fires = PER_HOUR * g.hours;
    const hits = Math.min(fires, g.events.length);
    per.push({ precision: hits / fires, recall: hits / g.events.length, ch });
  }
  const mean = (k) => per.reduce((s, r) => s + r[k], 0) / per.length;
  return { per, precision: mean('precision'), recall: mean('recall') };
})();

const ci = (a, k) => { const { lo, hi } = bootstrapCI(a.per, { key: k }); return `[${lo.toFixed(2)}, ${hi.toFixed(2)}]`; };
const pad = (s, n) => String(s).padEnd(n);
console.log(`${pad('bound', 34)} ${pad('precision', 24)} recall`);
for (const [name, a] of [['honest (leave-one-channel-out)', honest], ['oracle (fitted on its own channel)', oracle], ['budget (perfect scorer, same fires)', budget]]) {
  console.log(`${pad(name, 34)} ${pad(`${a.precision.toFixed(3)} ${ci(a, 'precision')}`, 24)} ${a.recall.toFixed(3)} ${ci(a, 'recall')}`);
}

console.log('\nheadroom, as a multiple of what the product gets today:');
for (const k of ['precision', 'recall']) {
  console.log(`  ${pad(k, 10)} honest ${honest[k].toFixed(3)}` +
    `  ->  oracle ${(oracle[k] / honest[k]).toFixed(2)}x` +
    `  ->  budget ${(budget[k] / honest[k]).toFixed(2)}x` +
    `  ->  perfect 1.000 = ${(1 / honest[k]).toFixed(2)}x`);
}

/** How much of the target is a single person saving a link. */
const presses = channels.flatMap(c => usable[c].allEvents ?? []).map(e => e.presses ?? 1);
if (presses.length) {
  const one = presses.filter(p => p === 1).length;
  console.log(`\nlabel quality: ${one.toLocaleString()} of ${presses.length.toLocaleString()} clustered events are a single press (${(100 * one / presses.length).toFixed(0)}%)`);
}
