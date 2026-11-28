#!/usr/bin/env node
/**
 * Is recall limited by the fire budget, or by the signal?
 *
 *   npm run recall-diagnosis
 *
 * The detector catches about a quarter of the moments viewers clip. Two very
 * different things could cause that, and they call for opposite work:
 *
 *   BUDGET   the scorer ranks real moments highly but the threshold only lets
 *            a few through. Fixed by firing more often. A dial.
 *   SIGNAL   real moments do not score highly in the first place, so firing
 *            more only adds noise. Fixed by better features. Months.
 *
 * Every rate the benchmark has swept so far went DOWNWARD from 6/hour, which
 * cannot distinguish these, because lowering a budget hurts recall under
 * either diagnosis. This sweeps upward and reports where recall stops paying
 * for the fires it costs.
 *
 * Then the direct version of the same question: for every real moment, what
 * is the best score anywhere near it, and where does that sit in the
 * channel's own score distribution? A moment at the 99.9th percentile is
 * being seen and gated out. One at the 40th is invisible to the scorer.
 *
 * Honest about cost: this fits one model per held-out channel, then sweeps
 * thresholds over cached scores, so the fits dominate and the sweep is free.
 */
import { readFileSync } from 'node:fs';
import { labelChannels } from '../src/labelled.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { makeLogreg, FEATURE_SETS } from '../src/model.mjs';
import { OnlineDetector, advanceScored } from '../src/online.mjs';
import { matchEvent } from '../src/align.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const TOP_PER_HOUR = Number(flag('top-per-hour', 0));   // 0 = every real press event
const TOLERANCE_SEC = Number(flag('tolerance', 3));
const RATES = [2, 4, 6, 9, 12, 18, 24, 36, 48];

const rows = readFileSync('data/dataset.jsonl', 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const { byChannel } = labelChannels(rows, {
  clipDir: 'data/clips', videos: loadVideos(), topPerHour: TOP_PER_HOUR, toleranceSec: TOLERANCE_SEC,
});
const channels = Object.keys(byChannel).filter(c => byChannel[c].rows.length >= 500 && byChannel[c].events.length >= 5);
const features = FEATURE_SETS.rateAndConvergence();

console.log(`${channels.length} channels, leave-one-out, labels = ${TOP_PER_HOUR > 0 ? `top ${TOP_PER_HOUR}/hour` : 'every press event'}\n`);

/** Per channel: its scored series, its events, its hours. Fitted held-out. */
const folds = [];
for (const ch of channels) {
  const train = channels.filter(c => c !== ch).flatMap(c => byChannel[c].rows);
  if (train.length < 100 || !train.some(r => r.y === 1)) continue;
  const score = makeLogreg(train, { features });
  const g = byChannel[ch];
  const series = g.rows.map(r => ({ t: r.t, s: score(r) })).filter(x => Number.isFinite(x.s));
  if (!series.length) continue;
  folds.push({ ch, series, events: g.events, hours: g.hours, sorted: series.map(x => x.s).sort((a, b) => a - b) });
  process.stdout.write('.');
}
console.log(`\n${folds.length} folds fitted\n`);

/** Threshold that yields `target` fires/hour on this fold. */
function solve(fold, target) {
  const fires = (thr) => {
    const d = new OnlineDetector(null, thr);
    let n = 0;
    for (const { t, s } of fold.series) if (advanceScored(d, t, s)) n++;
    return n / fold.hours;
  };
  let lo = 0, hi = 1;
  for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2; if (fires(m) > target) lo = m; else hi = m; }
  return (lo + hi) / 2;
}

console.log('rate/h'.padStart(7) + 'precision'.padStart(11) + 'recall'.padStart(9) +
  'caught'.padStart(9) + 'fires'.padStart(8) + '  recall gained per extra fire');
let prev = null;
for (const target of RATES) {
  let hits = 0, fires = 0, events = 0;
  for (const fold of folds) {
    const thr = solve(fold, target);
    const det = new OnlineDetector(null, thr);
    const caught = new Set();
    for (const { t, s } of fold.series) {
      const f = advanceScored(det, t, s);
      if (!f) continue;
      fires++;
      const e = matchEvent(f.t, fold.events, { toleranceSec: TOLERANCE_SEC });
      if (e) { hits++; caught.add(e); }
    }
    events += fold.events.length;
    fold._caught = caught.size;
  }
  const caughtTotal = folds.reduce((s, f) => s + f._caught, 0);
  const recall = caughtTotal / events;
  const marginal = prev ? ((recall - prev.recall) / Math.max(fires - prev.fires, 1) * 1000).toFixed(2) : '   -';
  console.log(String(target).padStart(7) + (hits / Math.max(fires, 1)).toFixed(3).padStart(11) +
    recall.toFixed(3).padStart(9) + String(caughtTotal).padStart(9) + String(fires).padStart(8) +
    `   ${marginal} per 1000`);
  prev = { recall, fires };
}

// ---- the direct question -----------------------------------------------
console.log('\nwhere real moments sit in each channel\'s own score distribution');
console.log('(a moment the scorer RANKS highly is gated out; a low-ranked one is invisible)\n');
const pct = (sorted, v) => {
  let lo = 0, hi = sorted.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < v) lo = m + 1; else hi = m; }
  return lo / sorted.length;
};
/**
 * Split by press count, because the two readings are opposite.
 *
 * A single person clipping idly is barely a moment, and chat-only detection
 * missing it costs nothing. If the misses are all one-press clips the signal
 * is fine and the label set is noisy. If moments twenty people clipped are
 * also invisible, the signal genuinely is not there.
 */
const TIERS = [
  { name: '10+ presses', min: 10 },
  { name: '5-9 presses', min: 5 },
  { name: '2-4 presses', min: 2 },
  { name: '1 press', min: 1 },
];
const BANDS = ['99.5-100', '99-99.5', '95-99', '90-95', '50-90', 'below 50'];
const bandOf = (p) => p >= 99.5 ? BANDS[0] : p >= 99 ? BANDS[1] : p >= 95 ? BANDS[2]
  : p >= 90 ? BANDS[3] : p >= 50 ? BANDS[4] : BANDS[5];

const tierStats = TIERS.map(t => ({ ...t, n: 0, unscored: 0, bands: Object.fromEntries(BANDS.map(b => [b, 0])) }));
const tierFor = (presses) => tierStats.find(t => presses >= t.min) ?? tierStats[tierStats.length - 1];

for (const fold of folds) {
  for (const e of fold.events) {
    const tier = tierFor(e.presses ?? 1);
    let best = -Infinity;
    for (const { t, s } of fold.series) {
      if (Math.abs(t - e.atMs) <= TOLERANCE_SEC * 1000 && s > best) best = s;
    }
    if (best === -Infinity) { tier.unscored++; continue; }
    tier.n++;
    tier.bands[bandOf(pct(fold.sorted, best) * 100)]++;
  }
}

console.log('tier'.padEnd(13) + 'n'.padStart(5) + BANDS.map(b => b.padStart(10)).join('') + 'unscored'.padStart(10));
for (const t of tierStats) {
  if (!t.n && !t.unscored) continue;
  console.log(t.name.padEnd(13) + String(t.n).padStart(5) +
    BANDS.map(b => `${(100 * t.bands[b] / Math.max(t.n, 1)).toFixed(1)}%`.padStart(10)).join('') +
    String(t.unscored).padStart(10));
}
const strong = tierStats.filter(t => t.min >= 5);
const sN = strong.reduce((s, t) => s + t.n, 0);
const sTop = strong.reduce((s, t) => s + t.bands['99.5-100'] + t.bands['99-99.5'] + t.bands['95-99'], 0);
const weak = tierStats.find(t => t.min === 1);
console.log(`\nmoments 5+ people clipped: ${sTop} of ${sN} (${(100 * sTop / Math.max(sN, 1)).toFixed(1)}%) score in their channel's top 5%`);
console.log(`moments 1 person clipped:  ${(100 * (weak.bands['99.5-100'] + weak.bands['99-99.5'] + weak.bands['95-99']) / Math.max(weak.n, 1)).toFixed(1)}% do`);
