#!/usr/bin/env node
/**
 * Does giving the detector memory over the PRECEDING windows improve detection?
 *
 *   node tools/sequence-experiment.mjs                       # data/dataset-recent.jsonl
 *   node tools/sequence-experiment.mjs --dataset <file> --max-rows 80000   # smoke test
 *
 * Every model in this repo scores one 1-second window in isolation. This
 * measures the cheap analogue of "add a sequence model over the same features":
 * hold the feature extractor fixed and let the scorer see the past.
 *
 * Three arms, one row set, re-fit inside every leave-one-channel-out fold:
 *
 *   base           the shipped rateAndConvergence features via makeLogreg.
 *   scoreHistory   two-stage stacker. Stage 1 = base. Stage 2 = logistic
 *                  regression over the stage-1 score at t and its own past
 *                  trajectory (lags 1/2/5/10/30/60s, current minus 30s mean,
 *                  max over 30s and 60s, time since it last exceeded its own
 *                  causal per-channel p90).
 *   featureHistory rateAndConvergence plus lagged copies of w4_msgRate,
 *                  w4_chatters, w4_topTokenShare, w4_crowdRepetition at
 *                  t-30s, t-60s and t-120s.
 *
 * What makes the comparison valid, and what would make it fake:
 *
 *   CAUSALITY. Only rows strictly before t (plus the row at t itself) are ever
 *   read. Nothing at t+k. The p90 threshold is a running histogram of the
 *   channel's own scores so far, not a whole-channel percentile, which would
 *   leak the future into the threshold.
 *
 *   NO LEAKAGE. Stage 1 is re-fit per fold. The held-out channel h is scored by
 *   a stage 1 fit on the other channels only. Stage 2 is trained on the
 *   TRAINING channels' stage-1 scores, and those are out-of-fold too: a
 *   training channel c is scored by a stage 1 fit on every channel except h
 *   AND c. (In-sample stage-1 scores would be systematically better than the
 *   ones stage 2 sees at test time, and stage 2 would learn to trust them.)
 *   One fit per unordered channel pair is cached and serves both folds.
 *
 *   LAG BY TIME. Rows are not contiguous (about 11% are not 1000ms apart and
 *   some gaps are hours wide). Every lag walks back by timestamp to the row
 *   nearest t-N, and if that row is more than min(3s, N/2) off the target the
 *   history is MISSING: a neutral value (the current value, i.e. "no change
 *   known") plus a 0/1 missing column. Window aggregates need >= 3 rows in
 *   the window, else missing.
 *
 * peakPick already applies a 45s refractory, which is temporal suppression of
 * its own. A sequence model may partly duplicate it; see the report.
 */
import { createReadStream, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { evaluate, bootstrapCI } from '../src/eval.mjs';
import { makeLogreg, FEATURE_SETS, modelFeatures } from '../src/model.mjs';
import { loadVideos } from '../src/clipstore.mjs';
import { labelChannels } from '../src/labelled.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const DATASET = flag('dataset', 'data/dataset-recent.jsonl');
const PER_HOUR = Number(flag('per-hour', 6));
const TOP_PER_HOUR = Number(flag('top-per-hour', 6));
const MAX_ROWS = Number(flag('max-rows', 0));
const MIN_EVENTS = Number(flag('min-events', 25));
const OUT = flag('out', 'data/sequence-experiment.json');

const BASE_NAMES = FEATURE_SETS.rateAndConvergence();
const NB = BASE_NAMES.length;
const HIST_SRC = ['w4_msgRate', 'w4_chatters', 'w4_topTokenShare', 'w4_crowdRepetition'];
const HIST_LAGS = [30, 60, 120];
const NH = HIST_SRC.length;
const NW = NB + NH;                       // stored floats per row: base feats + raw history sources

const SCORE_LAGS = [1, 2, 5, 10, 30, 60];
const tolFor = (sec) => Math.min(3000, sec * 500);   // min(3s, N/2)
const SINCE_CAP_SEC = 600;
const WARMUP_ROWS = 300;

// ---------------------------------------------------------------- load
const chT = {};      // ch -> number[] then Float64Array
const chW = {};      // ch -> number[] then Float32Array (n * NW)
const rows = [];
const rl = createInterface({ input: createReadStream(DATASET), crlfDelay: Infinity });
let seen = 0;
for await (const line of rl) {
  if (!line.trim()) continue;
  seen++;
  const r = JSON.parse(line);
  const mf = modelFeatures(r);
  const T = (chT[r.ch] ??= []);
  const W = (chW[r.ch] ??= []);
  for (let k = 0; k < NB; k++) W.push(mf[BASE_NAMES[k]]);
  for (let k = 0; k < NH; k++) W.push(r[HIST_SRC[k]] ?? 0);
  rows.push({ ch: r.ch, t: r.t, label: r.label, i: T.length });
  T.push(r.t);
  if (MAX_ROWS && seen >= MAX_ROWS) break;
}
for (const ch of Object.keys(chT)) { chT[ch] = Float64Array.from(chT[ch]); chW[ch] = Float32Array.from(chW[ch]); }
console.log(`${seen.toLocaleString()} rows read from ${DATASET}`);

// Rows are time-sorted within a channel (verified upstream); fail loudly if not.
for (const ch of Object.keys(chT)) {
  const t = chT[ch];
  for (let i = 1; i < t.length; i++) if (t[i] < t[i - 1]) throw new Error(`${ch}: rows out of time order at ${i}`);
}

const { usable, channels: rawChannels } = labelChannels(rows, {
  clipDir: 'data/clips', videos: loadVideos(), topPerHour: TOP_PER_HOUR, minPresses: 0, toleranceSec: 3,
});
const channels = [...rawChannels].sort();
const positives = channels.reduce((s, c) => s + usable[c].rows.filter(r => r.y === 1).length, 0);
const nRows = channels.reduce((s, c) => s + usable[c].rows.length, 0);
console.log(`${channels.length} channels with events, ${nRows.toLocaleString()} rows, ${positives.toLocaleString()} positive windows, ${PER_HOUR} fires/hour\n`);

// ---------------------------------------------------------------- history features
/** Nearest row strictly before i to `target` (index < i), or -1 if off by more than tol. */
function makeLagWalker(t, lagMs, tolMs) {
  let p = 0;
  return (i) => {
    const target = t[i] - lagMs;
    while (p < i && t[p] < target) p++;
    let best = -1, bestGap = Infinity;
    if (p - 1 >= 0 && p - 1 < i) { const g = Math.abs(t[p - 1] - target); if (g < bestGap) { bestGap = g; best = p - 1; } }
    if (p < i) { const g = Math.abs(t[p] - target); if (g < bestGap) { bestGap = g; best = p; } }
    return bestGap <= tolMs ? best : -1;
  };
}

// featureHistory extras: for each lag, NH lagged values then (after all lags) a missing flag per lag.
const FH_NAMES = [
  ...HIST_LAGS.flatMap(L => HIST_SRC.map(s => `${s}_lag${L}`)),
  ...HIST_LAGS.map(L => `missing_lag${L}`),
];
const NFH = FH_NAMES.length;
const chFH = {};
const fhMissing = HIST_LAGS.map(() => 0);
for (const ch of channels) {
  const t = chT[ch], W = chW[ch], n = t.length;
  const out = new Float32Array(n * NFH);
  HIST_LAGS.forEach((L, li) => {
    const walk = makeLagWalker(t, L * 1000, tolFor(L));
    for (let i = 0; i < n; i++) {
      const j = walk(i);
      for (let s = 0; s < NH; s++) {
        out[i * NFH + li * NH + s] = j >= 0 ? W[j * NW + NB + s] : W[i * NW + NB + s];   // neutral = current
      }
      out[i * NFH + HIST_LAGS.length * NH + li] = j >= 0 ? 0 : 1;
      if (j < 0) fhMissing[li]++;
    }
  });
  chFH[ch] = out;
}

const logit = (p) => { const q = Math.min(1 - 1e-6, Math.max(1e-6, p)); return Math.log(q / (1 - q)); };

const S2_NAMES = [
  's0', ...SCORE_LAGS.map(L => `s_lag${L}`), 's_dmean30', 's_max30', 's_max60', 's_since90',
  ...SCORE_LAGS.map(L => `miss_lag${L}`), 'miss_mean30', 'miss_max30', 'miss_max60', 'miss_since90',
];
const NS = S2_NAMES.length;
const HB = 400, HLO = -15, HW = 0.05;   // logit histogram for the causal running p90

/** Stage-2 feature table for one channel given its stage-1 scores. Past rows only. */
function stage2Table(ch, scores, missCount) {
  const t = chT[ch], n = t.length;
  const z = new Float64Array(n);
  for (let i = 0; i < n; i++) z[i] = logit(scores[i]);
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + z[i];

  const out = new Float32Array(n * NS);
  const walkers = SCORE_LAGS.map(L => makeLagWalker(t, L * 1000, tolFor(L)));
  let lo30 = 0, lo60 = 0;
  const hist = new Uint32Array(HB);
  let seenN = 0, thr = null, lastExceed = null;

  for (let i = 0; i < n; i++) {
    const o = i * NS;
    out[o] = z[i];
    SCORE_LAGS.forEach((L, li) => {
      const j = walkers[li](i);
      out[o + 1 + li] = j >= 0 ? z[j] : z[i];
      const miss = j >= 0 ? 0 : 1;
      out[o + 11 + li] = miss;
      if (miss) missCount[li]++;
    });
    // window aggregates over [t-W, t), excluding the current row
    while (lo30 < i && t[lo30] < t[i] - 30000) lo30++;
    while (lo60 < i && t[lo60] < t[i] - 60000) lo60++;
    const c30 = i - lo30, c60 = i - lo60;
    if (c30 >= 3) {
      out[o + 7] = z[i] - (pre[i] - pre[lo30]) / c30;
      let m = -Infinity; for (let j = lo30; j < i; j++) if (z[j] > m) m = z[j];
      out[o + 8] = m;
    } else { out[o + 7] = 0; out[o + 8] = z[i]; out[o + 17] = 1; out[o + 18] = 1; missCount[6]++; missCount[7]++; }
    if (c60 >= 3) {
      let m = -Infinity; for (let j = lo60; j < i; j++) if (z[j] > m) m = z[j];
      out[o + 9] = m;
    } else { out[o + 9] = z[i]; out[o + 19] = 1; missCount[8]++; }
    // causal running p90 of this channel's own scores so far (including the current one)
    const b = Math.min(HB - 1, Math.max(0, Math.floor((z[i] - HLO) / HW)));
    hist[b]++; seenN++;
    if (seenN >= WARMUP_ROWS && (thr === null || seenN % 50 === 0)) {
      let cum = 0, k = 0; const target = 0.9 * seenN;
      for (; k < HB; k++) { cum += hist[k]; if (cum >= target) break; }
      thr = HLO + (k + 1) * HW;
    }
    if (thr === null) { out[o + 10] = Math.log1p(SINCE_CAP_SEC); out[o + 20] = 1; missCount[9]++; }
    else {
      if (z[i] > thr) lastExceed = t[i];
      const sec = lastExceed === null ? SINCE_CAP_SEC : Math.min(SINCE_CAP_SEC, (t[i] - lastExceed) / 1000);
      out[o + 10] = Math.log1p(sec);
    }
  }
  return out;
}

// ---------------------------------------------------------------- metrics (as modality-experiment)
function averagePrecision(scored) {
  const order = [...scored].sort((a, b) => b.score - a.score);
  let hits = 0, sum = 0;
  for (let i = 0; i < order.length; i++) if (order[i].y === 1) { hits++; sum += hits / (i + 1); }
  return hits ? sum / hits : 0;
}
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

// ---------------------------------------------------------------- scorers
const baseVec = (r) => { const W = chW[r.ch], o = r.i * NW, v = {}; for (let k = 0; k < NB; k++) v[BASE_NAMES[k]] = W[o + k]; return v; };
const fhVec = (r) => { const v = baseVec(r), F = chFH[r.ch], o = r.i * NFH; for (let k = 0; k < NFH; k++) v[FH_NAMES[k]] = F[o + k]; return v; };
const FH_ALL = [...BASE_NAMES, ...FH_NAMES];

const trainRowsExcluding = (excl) => {
  const out = [];
  for (const c of channels) if (!excl.includes(c)) for (const r of usable[c].rows) out.push(r);
  return out;
};
const scoreChannel = (scorer, ch) => {
  const rs = usable[ch].rows, s = new Float64Array(rs.length);
  for (let i = 0; i < rs.length; i++) s[i] = scorer(rs[i]);
  return s;
};

const pairCache = new Map();   // "a|b" -> { [a]: scores, [b]: scores } from a stage 1 fit on everything except a and b
function pairScores(a, b) {
  const key = a < b ? `${a}|${b}` : `${b}|${a}`;
  let hit = pairCache.get(key);
  if (!hit) {
    const sc = makeLogreg(trainRowsExcluding([a, b]), { features: BASE_NAMES, derive: baseVec });
    hit = { [a]: scoreChannel(sc, a), [b]: scoreChannel(sc, b) };
    pairCache.set(key, hit);
  }
  return hit;
}

/** One held-out channel, one arm: precision/recall via the shared harness, plus AP and AUC. */
function measure(h, scores) {
  const one = evaluate({ [h]: usable[h] }, (r) => scores[r.i], { perHour: PER_HOUR }).perChannel[0];
  if (!one) return null;
  const scored = usable[h].rows.map((r, i) => ({ y: r.y, score: scores[i] })).filter(s => Number.isFinite(s.score));
  return { ...one, ap: averagePrecision(scored), auc: auc(scored) };
}

const ARM_NAMES = ['base', 'scoreHistory', 'featureHistory'];
const per = Object.fromEntries(ARM_NAMES.map(a => [a, []]));
const s2Missing = new Array(10).fill(0);
let s2MissingRows = 0;
const t0 = Date.now();

for (const [fi, h] of channels.entries()) {
  const train = trainRowsExcluding([h]);
  if (train.length < 100 || !train.some(r => r.y === 1)) continue;

  // base (also stage 1 for the held-out channel)
  const base = makeLogreg(train, { features: BASE_NAMES, derive: baseVec });
  const baseScores = scoreChannel(base, h);
  const mBase = measure(h, baseScores);
  if (!mBase) continue;
  per.base.push(mBase);

  // featureHistory
  const fh = makeLogreg(train, { features: FH_ALL, derive: fhVec });
  per.featureHistory.push(measure(h, scoreChannel(fh, h)));

  // scoreHistory: stage-2 tables, training channels from out-of-fold stage 1
  const tables = {};
  for (const c of channels) {
    if (c === h) continue;
    tables[c] = stage2Table(c, pairScores(h, c)[c], new Array(10).fill(0));
  }
  const miss = new Array(10).fill(0);
  tables[h] = stage2Table(h, baseScores, miss);
  for (let k = 0; k < 10; k++) s2Missing[k] += miss[k];
  s2MissingRows += usable[h].rows.length;
  const s2Vec = (r) => { const F = tables[r.ch], o = r.i * NS, v = {}; for (let k = 0; k < NS; k++) v[S2_NAMES[k]] = F[o + k]; return v; };
  const s2 = makeLogreg(train, { features: S2_NAMES, derive: s2Vec });
  per.scoreHistory.push(measure(h, scoreChannel(s2, h)));

  const a = (k) => per[k][per[k].length - 1];
  process.stderr.write(`[${fi + 1}/${channels.length}] ${h} events=${usable[h].events.length} ` +
    `AP base ${a('base').ap.toFixed(4)} score ${a('scoreHistory').ap.toFixed(4)} feat ${a('featureHistory').ap.toFixed(4)} ` +
    `(${((Date.now() - t0) / 60000).toFixed(1)} min)\n`);
}

// ---------------------------------------------------------------- report
const pad = (s, n) => String(s).padEnd(n);
const f4 = (x) => x.toFixed(4);
const METRICS = [['precision', 'precision@6/h'], ['weightedRecall', 'wRecall'], ['ap', 'AP'], ['auc', 'AUC']];

const byCh = (arm) => Object.fromEntries(per[arm].map(r => [r.channel, r]));
const baseBy = byCh('base');
const chans = per.base.map(r => r.channel);   // order: same for every arm
const rawN = (c) => usable[c].allEvents.length;       // all clip events in range
const thickRaw = chans.filter(c => rawN(c) >= MIN_EVENTS);
const thick = chans.filter(c => baseBy[c].events >= MIN_EVENTS);   // SCORED events: what precision@K is actually scored against (topPerHour quota applied)

console.log(`\nper channel (raw = all clip events in range, scored = events after the topPerHour quota, which is what P@K is scored against; precision@${PER_HOUR}/h on < ${MIN_EVENTS} events is noise)`);
console.log(`${pad('channel', 18)} ${pad('rows', 8)} ${pad('raw', 6)} ${pad('scored', 7)} ${pad('hits@k b/s/f', 14)} ${pad('P@6 base', 9)} ${pad('P@6 score', 10)} ${pad('P@6 feat', 9)} ${pad('AP base', 8)} ${pad('AP score', 9)} ${pad('AP feat', 8)}`);
for (const c of chans) {
  const b = baseBy[c], s = byCh('scoreHistory')[c], f = byCh('featureHistory')[c];
  console.log(`${pad(c, 18)} ${pad(usable[c].rows.length, 8)} ${pad(rawN(c), 6)} ${pad(b.events, 7)} ${pad(`${b.hits}/${s.hits}/${f.hits} of ${b.k}`, 14)} ${pad(f4(b.precision), 9)} ${pad(f4(s.precision), 10)} ${pad(f4(f.precision), 9)} ${pad(f4(b.ap), 8)} ${pad(f4(s.ap), 9)} ${pad(f4(f.ap), 8)}${b.events < MIN_EVENTS ? '  (thin: < ' + MIN_EVENTS + ' scored)' : ''}`);
}

const meanOf = (arm, set, k) => set.reduce((s, c) => s + byCh(arm)[c][k], 0) / (set.length || 1);
const summary = {};
for (const [label, set] of [['all channels', chans], [`channels with >= ${MIN_EVENTS} RAW events`, thickRaw], [`channels with >= ${MIN_EVENTS} SCORED events (the one to believe)`, thick]]) {
  const events = set.reduce((s, c) => s + baseBy[c].events, 0);
  console.log(`\n== ${label}: n=${set.length} channels, ${events} scored events ==`);
  console.log(`${pad('arm', 16)} ${METRICS.map(([, n]) => pad(n, 14)).join('')}`);
  summary[label] = { channels: set.length, events, arms: {}, paired: {} };
  for (const arm of ARM_NAMES) {
    console.log(`${pad(arm, 16)} ${METRICS.map(([k]) => pad(f4(meanOf(arm, set, k)), 14)).join('')}`);
    summary[label].arms[arm] = Object.fromEntries(METRICS.map(([k]) => [k, meanOf(arm, set, k)]));
  }
  console.log('paired by channel against base (bootstrap over channels, 95% CI):');
  for (const arm of ARM_NAMES.slice(1)) {
    for (const [k] of METRICS) {
      const d = set.map(c => byCh(arm)[c][k] - baseBy[c][k]);
      const m = d.reduce((a, b) => a + b, 0) / (d.length || 1);
      const { lo, hi } = bootstrapCI(d.map(v => ({ d: v })), { key: 'd' });
      const up = d.filter(x => x > 1e-9).length, down = d.filter(x => x < -1e-9).length;
      const verdict = !Number.isFinite(lo) ? 'n too small' : lo > 0 ? 'BETTER' : hi < 0 ? 'WORSE' : 'not distinguishable';
      console.log(`  ${pad(arm, 15)} ${pad(k, 15)} ${m >= 0 ? '+' : ''}${f4(m)} [${f4(lo)}, ${f4(hi)}]  ${up} up / ${down} down of ${d.length}  ${verdict}`);
      summary[label].paired[`${arm}.${k}`] = { mean: m, lo, hi, up, down, n: d.length, verdict };
    }
  }
}

const rate = (c, n) => (100 * c / Math.max(1, n)).toFixed(1) + '%';
console.log('\nhistory missing rates (rows whose history was absent or off by more than the tolerance):');
const fhRows = channels.reduce((s, c) => s + usable[c].rows.length, 0);
console.log('  featureHistory: ' + HIST_LAGS.map((L, i) => `t-${L}s ${rate(fhMissing[i], fhRows)}`).join(', '));
console.log('  scoreHistory (held-out channels): ' + ['1s', '2s', '5s', '10s', '30s', '60s', 'mean30', 'max30', 'max60', 'since90']
  .map((n, i) => `${n} ${rate(s2Missing[i], s2MissingRows)}`).join(', '));

writeFileSync(OUT, JSON.stringify({
  dataset: DATASET, rowsRead: seen, rows: nRows, positives, channels: channels.length, perHour: PER_HOUR, minEvents: MIN_EVENTS,
  missing: { featureHistory: Object.fromEntries(HIST_LAGS.map((L, i) => [`t-${L}s`, fhMissing[i] / fhRows])),
    scoreHistory: Object.fromEntries(S2_NAMES.slice(11).map((n, i) => [n, s2Missing[i] / Math.max(1, s2MissingRows)])) },
  summary,
  perChannel: Object.fromEntries(chans.map(c => [c, {
    rows: usable[c].rows.length, rawEvents: rawN(c), scoredEvents: baseBy[c].events, positives: usable[c].rows.filter(r => r.y === 1).length, thin: baseBy[c].events < MIN_EVENTS,
    arms: Object.fromEntries(ARM_NAMES.map(a => { const r = byCh(a)[c]; return [a, { k: r.k, hits: r.hits, precision: r.precision, weightedRecall: r.weightedRecall, recall: r.recall, ap: r.ap, auc: r.auc }]; })),
  }])),
}, null, 2));
console.log(`\n-> ${OUT}   (${((Date.now() - t0) / 60000).toFixed(1)} min in folds)`);
