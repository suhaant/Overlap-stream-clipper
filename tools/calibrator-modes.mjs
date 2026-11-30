#!/usr/bin/env node
/**
 * What should the live calibrator hold steady?
 *
 *   npm run calibrator-modes
 *   npm run calibrator-modes -- --sweep
 *
 * Written to answer a specific accusation against the shipped design. The
 * self-calibrator holds a FIRE RATE over a rolling hour, so the reasoning went,
 * it must spend a busy hour's budget in a dead one, and that is why a quiet
 * 90 minutes of hasanabi produced six fires and no hits.
 *
 * The accusation is wrong, and it took this tool to find out. Holding the rate
 * tracks hourly moment supply BETTER than holding a threshold does, because
 * the rate is solved against the previous hour and the resulting lag leans into
 * hours that are improving. See docs/FINDINGS.md.
 *
 * Four designs, same scorer, same data, held out by channel:
 *
 *   fixed6       one global threshold, calibrated to 6/hour on the train folds.
 *                What shipped before self-calibration.
 *   rateHold     the shipped design: re-solve the threshold once a minute so the
 *                rolling hour would have fired at the channel's own supply.
 *   growing      the same, against all history rather than a rolling hour, so a
 *                single hour cannot move the operating point much.
 *   fixedSupply  solve ONE threshold over the whole span to hit supply, then
 *                never move it. The oracle version of `growing`.
 *
 * `--sweep` instead varies the target as a multiple of supply, which is the
 * knob that turned out to matter.
 */

import { readFileSync, existsSync } from 'node:fs';
import { OnlineDetector, replayRow, calibrateThreshold, advanceScored } from '../src/online.mjs';
import { makeLogreg, FEATURE_SETS } from '../src/model.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';
import { precisionAtK } from '../src/eval.mjs';

const args = process.argv.slice(2);
const SWEEP = args.includes('--sweep');
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DATASET = flag('dataset', 'data/dataset.jsonl');

if (!existsSync(DATASET)) {
  console.error(`${DATASET} not found. Run: npm run build-dataset`);
  process.exit(1);
}

const HOUR = 3_600_000;
/** An hour needs this many scored windows before its counts mean anything. */
const MIN_ROWS_PER_HOUR = 300;

const rows = readFileSync(DATASET, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const { usable, channels } = labelChannels(rows, { clipDir: 'data/clips', videos: loadVideos() });

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx, b = ys[i] - my;
    sxy += a * b; sxx += a * a; syy += b * b;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}

/**
 * Score each channel once, with the model and threshold fitted on the others.
 *
 * The sweep below varies only the target, and the state machine needs nothing
 * from a row but its time and score, so refitting per setting would make the
 * tool cost more than training the model it is probing.
 */
const prepped = [];
for (const ch of channels) {
  const others = channels.filter(c => c !== ch);
  const train = others.flatMap(c => usable[c].rows);
  if (train.length < 100 || !train.some(r => r.y === 1)) continue;

  const scorer = makeLogreg(train, { features: FEATURE_SETS.rateAndConvergence() });
  const { threshold } = calibrateThreshold(
    Object.fromEntries(others.map(c => [c, usable[c]])), scorer, { firesPerHour: 6 });

  const g = usable[ch];
  if (!(g.hours > 0) || !g.allEvents.length) continue;
  const series = g.rows.map(r => ({ t: r.t, s: scorer(r) })).filter(x => Number.isFinite(x.s));
  if (series.length < 50) continue;

  // `allEvents` rather than `events`: the question here is how the detector
  // spends its fires against every moment the crowd marked, not against the
  // benchmark's top-6-per-hour subset.
  const supply = g.allEvents.length / g.hours;
  const t0 = series[0].t;
  const nHours = Math.floor((series[series.length - 1].t - t0) / HOUR) + 1;
  const scored = new Array(nHours).fill(0);
  const moments = new Array(nHours).fill(0);
  for (const x of series) scored[Math.floor((x.t - t0) / HOUR)]++;
  for (const e of g.allEvents) {
    const b = Math.floor((e.atMs - t0) / HOUR);
    if (b >= 0 && b < nHours) moments[b]++;
  }
  const hoursToUse = [...scored.keys()].filter(b => scored[b] > MIN_ROWS_PER_HOUR);

  prepped.push({ ch, g, scorer, threshold, series, supply, t0, moments, hoursToUse });
}

console.log(`${prepped.length} channels, ${prepped.reduce((s, p) => s + p.hoursToUse.length, 0)} ` +
  `measurable channel-hours, held out by channel\n`);

/** Replay one channel and return the fires plus where they landed by hour. */
function run(p, det) {
  const fires = [];
  for (const r of p.g.rows) {
    const f = replayRow(det, r);
    if (f) fires.push({ t: f.t, score: f.score });
  }
  const perHour = new Array(p.moments.length).fill(0);
  for (const f of fires) {
    const b = Math.floor((f.t - p.t0) / HOUR);
    if (b >= 0 && b < perHour.length) perHour[b]++;
  }
  return { fires, perHour };
}

/** One threshold over a whole score series that hits `perHour`. */
function solveOver(series, perHour, iterations = 30) {
  const span = (series[series.length - 1].t - series[0].t) / HOUR;
  if (!(span > 0)) return 1;
  const rate = (thr) => {
    const det = new OnlineDetector(null, thr);
    let f = 0;
    for (const { t, s } of series) if (advanceScored(det, t, s)) f++;
    return f / span;
  };
  let lo = 0, hi = 1;
  for (let i = 0; i < iterations; i++) {
    const mid = (lo + hi) / 2;
    if (rate(mid) > perHour) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

if (SWEEP) {
  console.log('The target is a precision/recall dial. Multiples of each channel\'s own supply:\n');
  console.log('target          fires/h    hits   precision   recall');
  for (const mult of [0.5, 1, 1.5, 2, 3, 4]) {
    let fires = 0, hits = 0, hours = 0, moments = 0;
    for (const p of prepped) {
      const det = new OnlineDetector(p.scorer, p.threshold,
        { autoCalibrate: { firesPerHour: p.supply * mult } });
      const { fires: got } = run(p, det);
      hits += precisionAtK(got, p.g.allEvents, { k: got.length }).hits;
      fires += got.length; hours += p.g.hours; moments += p.g.allEvents.length;
    }
    console.log(`${`${mult}x supply`.padEnd(14)} ${(fires / hours).toFixed(1).padStart(7)}   ` +
      `${String(hits).padStart(5)}   ${(hits / fires).toFixed(3).padStart(9)}   ${(hits / moments).toFixed(3).padStart(6)}`);
  }
  console.log('\nNo cliff. Precision falls smoothly, so the target is a straight trade against');
  console.log('how many clips a person is willing to review per streaming hour.');
  process.exit(0);
}

const MODES = {
  fixed6: (p) => new OnlineDetector(p.scorer, p.threshold),
  rateHold: (p) => new OnlineDetector(p.scorer, p.threshold,
    { autoCalibrate: { firesPerHour: p.supply } }),
  growing: (p) => new OnlineDetector(p.scorer, p.threshold,
    { autoCalibrate: { firesPerHour: p.supply, windowMs: Infinity } }),
  fixedSupply: (p) => new OnlineDetector(p.scorer, solveOver(p.series, p.supply)),
};

const results = {};
for (const [mode, make] of Object.entries(MODES)) {
  let fires = 0, hits = 0, hours = 0, moments = 0;
  let quietFires = 0, quietMoments = 0, quietHours = 0;
  let busyFires = 0, busyMoments = 0, busyHours = 0;
  const withinR = [];
  const rates = [];
  const perChannel = [];

  for (const p of prepped) {
    const { fires: got, perHour } = run(p, make(p));
    const hit = precisionAtK(got, p.g.allEvents, { k: got.length }).hits;
    fires += got.length; hits += hit; hours += p.g.hours; moments += p.g.allEvents.length;
    rates.push(got.length / p.g.hours);
    perChannel.push({ ch: p.ch, supply: p.supply, rate: got.length / p.g.hours });

    const f = p.hoursToUse.map(b => perHour[b]);
    const m = p.hoursToUse.map(b => p.moments[b]);
    const r = pearson(f, m);
    if (r !== null) withinR.push(r);

    // Thirds of this channel's own hours by how many moments actually happened.
    // The hasanabi case is the bottom third: a dead stretch of a busy channel.
    const ranked = [...p.hoursToUse].sort((a, b) => p.moments[a] - p.moments[b]);
    const third = Math.max(1, Math.floor(ranked.length / 3));
    for (const b of ranked.slice(0, third)) { quietFires += perHour[b]; quietMoments += p.moments[b]; quietHours++; }
    for (const b of ranked.slice(-third)) { busyFires += perHour[b]; busyMoments += p.moments[b]; busyHours++; }
  }

  results[mode] = {
    precision: hits / Math.max(1, fires), recall: hits / Math.max(1, moments),
    rate: fires / hours,
    trackingError: perChannel.reduce((s, c) => s + Math.abs(c.rate - c.supply) / c.supply, 0) / perChannel.length,
    withinR: withinR.reduce((a, b) => a + b, 0) / withinR.length,
    quiet: quietFires / quietHours, busy: busyFires / busyHours,
    quietMoments: quietMoments / quietHours, busyMoments: busyMoments / busyHours,
    perChannel,
  };
}

console.log('mode           fires/h   precision   recall   hits its own target   hour corr');
for (const [mode, r] of Object.entries(results)) {
  console.log(`${mode.padEnd(14)} ${r.rate.toFixed(1).padStart(7)}   ${r.precision.toFixed(3).padStart(9)}   ` +
    `${r.recall.toFixed(3).padStart(6)}   ${`${(100 * (1 - r.trackingError)).toFixed(0)}%`.padStart(19)}   ` +
    `${r.withinR.toFixed(3).padStart(9)}`);
}

const any = Object.values(results)[0];
console.log(`\nSpending across a channel's own hours. Real supply is ${any.quietMoments.toFixed(1)}/hour in`);
console.log(`the quietest third of hours and ${any.busyMoments.toFixed(1)}/hour in the busiest, a ratio of ` +
  `${(any.busyMoments / any.quietMoments).toFixed(2)}.`);
console.log('A design that tracked supply perfectly would match that ratio.\n');
console.log('mode           quiet h fires/h   busy h fires/h   ratio');
for (const [mode, r] of Object.entries(results)) {
  console.log(`${mode.padEnd(14)} ${r.quiet.toFixed(1).padStart(15)}   ${r.busy.toFixed(1).padStart(14)}   ` +
    `${(r.busy / r.quiet).toFixed(2).padStart(5)}`);
}

console.log('\nper channel, fires/hour against its own supply:');
console.log('channel              supply   ' + Object.keys(MODES).map(m => m.padStart(11)).join(''));
for (let i = 0; i < any.perChannel.length; i++) {
  const row = Object.values(results).map(r => r.perChannel[i].rate.toFixed(1).padStart(11)).join('');
  console.log(`${any.perChannel[i].ch.padEnd(20)} ${any.perChannel[i].supply.toFixed(1).padStart(6)}   ${row}`);
}
