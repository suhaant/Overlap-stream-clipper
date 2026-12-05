#!/usr/bin/env node
/**
 * Does recall fall as a moment gets stronger?
 *
 *   npm run recall-by-strength
 *   npm run recall-by-strength -- --per-hour 6 --strong 3
 *
 * A live run on ludwig caught 8 of 34 clip-press events overall but 0 of the 4
 * that four or more people pressed independently. If that holds, the scorer is
 * keyed on something other than how big a moment is, which would be the
 * opposite of what the product needs -- the moments worth posting are exactly
 * the ones the crowd agreed on. 34 events on one channel cannot settle it, so
 * this asks the same question of all 24 channels in the dataset.
 *
 * Three things make the answer readable:
 *
 *  1. It scores against `allEvents`, every clustered press event in range, not
 *     the top-6/hour subset the headline metric uses. That subset is *chosen*
 *     by press count, so it compresses the very axis being tested.
 *
 *  2. Raw recall per bucket is not comparable across buckets. The detector has
 *     a fixed budget of 6 fires an hour, and single-press events outnumber the
 *     rest, so a scorer that fired uniformly at random would still show
 *     different recall in each bucket. The number to read is lift over the
 *     random control: recall(model) / recall(random), measured in the same
 *     bucket, same folds, same budget. Flat lift means no preference either
 *     way. Lift falling as presses rise is the bad finding.
 *
 *  3. The trend is tested per channel and paired, not pooled. Pooling lets the
 *     one busiest channel decide the sign.
 */

import { readFileSync, existsSync } from 'node:fs';
import { peakPick, hitMask } from '../src/eval.mjs';
import { makeLogreg, FEATURE_SETS } from '../src/model.mjs';
import { makeRandom } from '../src/baselines.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const DATASET = flag('dataset', 'data/dataset.jsonl');
const CLIP_DIR = flag('clips', 'data/clips');
const PER_HOUR = Number(flag('per-hour', 6));
/** Press count at or above which a moment counts as one the crowd agreed on. */
const STRONG = Number(flag('strong', 3));
const RANDOM_SEEDS = Number(flag('seeds', 20));

/** Exact, non-overlapping buckets. Nested ">= n" buckets cannot be compared. */
const BUCKETS = [
  { label: '1 press',    min: 1, max: 1 },
  { label: '2 presses',  min: 2, max: 2 },
  { label: '3-4',        min: 3, max: 4 },
  { label: '5+',         min: 5, max: Infinity },
];

if (!existsSync(DATASET)) {
  console.error(`${DATASET} not found. Run: npm run build-dataset`);
  process.exit(1);
}

const rows = readFileSync(DATASET, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const { usable, channels } = labelChannels(rows, { clipDir: CLIP_DIR, videos: loadVideos() });

/** Recall per bucket for one scorer on one channel, against every press event. */
function bucketRecall(g, scoreFn) {
  const scored = g.rows.map(r => ({ t: r.t, score: scoreFn(r) }))
    .filter(s => Number.isFinite(s.score));
  if (!scored.length) return null;
  const k = Math.max(1, Math.round(PER_HOUR * (g.hours || 1)));
  const mask = hitMask(peakPick(scored), g.allEvents, { k });
  return BUCKETS.map(b => {
    let hits = 0, n = 0;
    for (let i = 0; i < g.allEvents.length; i++) {
      const p = g.allEvents[i].presses ?? 1;
      if (p < b.min || p > b.max) continue;
      n++; if (mask[i]) hits++;
    }
    return { hits, n };
  });
}

const wilson = (k, n, z = 1.96) => {
  if (!n) return [0, 0];
  const p = k / n, d = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / d;
  const h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
};

/** Two-sided paired t-test on the per-channel differences. */
function pairedT(diffs) {
  const n = diffs.length;
  if (n < 2) return { n, mean: 0, t: 0, p: 1 };
  const mean = diffs.reduce((a, b) => a + b, 0) / n;
  const varr = diffs.reduce((s, d) => s + (d - mean) ** 2, 0) / (n - 1);
  const se = Math.sqrt(varr / n);
  const t = se > 0 ? mean / se : 0;
  // Normal approximation to the two-sided p-value; n is ~24 here.
  const p = 2 * (1 - 0.5 * (1 + erf(Math.abs(t) / Math.SQRT2)));
  return { n, mean, t, p };
}
function erf(x) {
  const s = Math.sign(x); x = Math.abs(x);
  const a = [0.254829592, -0.284496736, 1.421413741, -1.453152027, 1.061405429];
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - ((((a[4] * t + a[3]) * t + a[2]) * t + a[1]) * t + a[0]) * t * Math.exp(-x * x);
  return s * y;
}

// ---- the model, leave-one-channel-out --------------------------------------

const perChannel = [];
for (const ch of channels) {
  const g = usable[ch];
  if (!g.allEvents?.length) continue;
  const train = channels.filter(c => c !== ch).flatMap(c => usable[c].rows);
  if (train.length < 100 || !train.some(r => r.y === 1)) continue;

  const scorer = makeLogreg(train, { features: FEATURE_SETS.rateAndConvergence() });
  const model = bucketRecall(g, scorer);
  if (!model) continue;

  // The control: same folds, same budget, same buckets, no information.
  const rand = BUCKETS.map(() => ({ hits: 0, n: 0 }));
  for (let seed = 1; seed <= RANDOM_SEEDS; seed++) {
    const r = bucketRecall(g, makeRandom(seed));
    if (!r) continue;
    r.forEach((b, i) => { rand[i].hits += b.hits; rand[i].n += b.n; });
  }
  perChannel.push({ channel: ch, hours: g.hours, events: g.allEvents.length, model, rand });
}

if (!perChannel.length) { console.error('nothing to measure.'); process.exit(1); }

console.log(`${perChannel.length} channels, ` +
  `${perChannel.reduce((s, c) => s + c.events, 0).toLocaleString()} press events, ` +
  `budget ${PER_HOUR} fires/hour\n`);

const pool = (key) => BUCKETS.map((b, i) => {
  const hits = perChannel.reduce((s, c) => s + c[key][i].hits, 0);
  const n = perChannel.reduce((s, c) => s + c[key][i].n, 0);
  return { ...b, hits, n, recall: n ? hits / n : 0 };
});
const m = pool('model'), r = pool('rand');

console.log('recall against every press event, pooled over channels');
console.log('lift is recall(model) / recall(random) in the same bucket\n');
console.log('bucket        events   model recall          95% CI    random   lift');
console.log('--------------------------------------------------------------------');
for (let i = 0; i < BUCKETS.length; i++) {
  const [lo, hi] = wilson(m[i].hits, m[i].n);
  const rr = r[i].n ? r[i].hits / r[i].n : 0;
  const lift = rr > 0 ? m[i].recall / rr : NaN;
  console.log(
    `${m[i].label.padEnd(12)} ${String(m[i].n).padStart(6)}   ` +
    `${m[i].recall.toFixed(3)} (${String(m[i].hits).padStart(3)})  ` +
    `[${lo.toFixed(3)}, ${hi.toFixed(3)}]   ` +
    `${rr.toFixed(3)}   ${Number.isFinite(lift) ? lift.toFixed(2) + 'x' : '   --'}`);
}

// ---- is the trend real? ----------------------------------------------------

const split = (c, key) => {
  let wH = 0, wN = 0, sH = 0, sN = 0;
  BUCKETS.forEach((b, i) => {
    const strong = b.min >= STRONG;
    if (strong) { sH += c[key][i].hits; sN += c[key][i].n; }
    else { wH += c[key][i].hits; wN += c[key][i].n; }
  });
  return { weak: wN ? wH / wN : null, strong: sN ? sH / sN : null, wN, sN };
};

const paired = perChannel
  .map(c => ({ channel: c.channel, m: split(c, 'model'), r: split(c, 'rand') }))
  .filter(x => x.m.weak !== null && x.m.strong !== null && x.m.sN >= 3);

const diffs = paired.map(x => x.m.strong - x.m.weak);
const t = pairedT(diffs);
const worse = diffs.filter(d => d < 0).length;

console.log(`\nper channel: recall on >=${STRONG}-press moments minus recall on 1-2 press moments`);
console.log(`(channels with at least 3 strong moments: ${paired.length})\n`);
console.log(`  mean difference   ${t.mean >= 0 ? '+' : ''}${t.mean.toFixed(3)}`);
console.log(`  t                 ${t.t.toFixed(2)}`);
console.log(`  p (two-sided)     ${t.p < 0.001 ? '<0.001' : t.p.toFixed(3)}`);
console.log(`  worse on strong   ${worse} of ${paired.length} channels`);

// The same difference for the control, so we know how much of it is the budget
// rather than the scorer.
const rDiffs = paired.map(x => x.r.strong - x.r.weak);
const rt = pairedT(rDiffs);
console.log(`  random control    ${rt.mean >= 0 ? '+' : ''}${rt.mean.toFixed(3)} ` +
  `(so the budget alone accounts for ${rt.mean >= 0 ? '+' : ''}${rt.mean.toFixed(3)})`);

/**
 * The same comparison pooled over events rather than averaged over channels.
 *
 * Both are reported because they can disagree, and here they do. The
 * per-channel mean gives a channel with three strong moments the same vote as
 * one with seventy, and a recall estimated from three events is worth very
 * little. The pooled figure has the opposite flaw -- the busiest channel can
 * decide it -- so neither is "the" answer. When they disagree, the honest
 * reading is that the effect is not resolved by this much data.
 */
const poolWeak = BUCKETS.reduce((a, b, i) =>
  b.min >= STRONG ? a : { hits: a.hits + m[i].hits, n: a.n + m[i].n }, { hits: 0, n: 0 });
const poolStrong = BUCKETS.reduce((a, b, i) =>
  b.min >= STRONG ? { hits: a.hits + m[i].hits, n: a.n + m[i].n } : a, { hits: 0, n: 0 });
const pw = poolWeak.n ? poolWeak.hits / poolWeak.n : 0;
const ps = poolStrong.n ? poolStrong.hits / poolStrong.n : 0;
console.log(`\npooled over events instead of averaged over channels`);
console.log(`  1-2 presses       ${pw.toFixed(3)}  (${poolWeak.hits}/${poolWeak.n})`);
console.log(`  >=${STRONG} presses       ${ps.toFixed(3)}  (${poolStrong.hits}/${poolStrong.n})`);
console.log(`  difference        ${ps - pw >= 0 ? '+' : ''}${(ps - pw).toFixed(3)}`);
const agree = Math.sign(ps - pw) === Math.sign(t.mean);
console.log(`  ${agree ? 'agrees with' : 'DISAGREES with'} the per-channel mean` +
  `${agree ? '' : ', so the sign is not established'}`);

const verdict = t.p >= 0.05
  ? `no significant difference (p = ${t.p < 0.001 ? '<0.001' : t.p.toFixed(3)}); ` +
    `the live 0-for-4 is consistent with chance on 4 events`
  : t.mean < 0
    ? 'recall IS lower on moments the crowd agreed on -- the live run was not a fluke'
    : 'recall is HIGHER on moments the crowd agreed on, which is the right direction';
console.log(`\n-> ${verdict}`);

console.log('\nper channel, worst first');
console.log('channel                  strong   weak     diff   n strong');
console.log('------------------------------------------------------------');
for (const x of [...paired].sort((a, b) => (a.m.strong - a.m.weak) - (b.m.strong - b.m.weak))) {
  const d = x.m.strong - x.m.weak;
  console.log(`${x.channel.padEnd(22)} ${x.m.strong.toFixed(3)}  ${x.m.weak.toFixed(3)}  ` +
    `${d >= 0 ? '+' : ''}${d.toFixed(3)}   ${String(x.m.sN).padStart(4)}`);
}
