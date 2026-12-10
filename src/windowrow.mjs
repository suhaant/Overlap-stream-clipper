/**
 * The one place a feature row is built.
 *
 * The benchmark and the live detector must produce byte-identical rows for the
 * same chat, or the number on the slide is not the number the product gets.
 * That failure is silent and it is the easiest one in this project to make:
 * change a window scale offline, forget it online, and the model is scoring
 * inputs it was never fit on while every test still passes.
 *
 * So the scales, the rounding and the "enough chat to bother" rule live here,
 * and both tools/build-dataset.mjs and src/score.mjs call this.
 */

import { windowFeatures } from './features.mjs';

/** Multi-scale: the model needs the shape over time, not one instant. */
export const SCALES = [4000, 10000, 30000];

/** The shortest window is the one that has to carry a reaction. */
export const MIN_MESSAGES = 5;

/**
 * Rounded on write so the dataset is diffable and the live path matches it.
 *
 * `toFixed` is slow -- about 250ns, and this runs 54 times per row -- but it
 * is the rounding the stored datasets and every trained model were written
 * with, so it stays. The integer short-circuit is exact rather than close:
 * `Number((5).toFixed(4))` is 5, and counts like `messages` and `chatters`
 * are a third of every row.
 */
const round = (v) => (Number.isInteger(v) ? v : Number(v.toFixed(4)));

/**
 * First index with t >= cutoff, over messages sorted by t.
 *
 * Binary search rather than filter: at one row per second over a 30s window
 * this runs a hundred thousand times per channel offline and once per second
 * per channel live.
 */
export function lowerBound(messages, cutoff) {
  let lo = 0, hi = messages.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (messages[mid].t < cutoff) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * Tail scales, in ms: how long after `t` a caller may agree to wait.
 *
 * Empty by default, and that default is the thing to keep: a row with no
 * tails is causal, and the whole benchmark rests on that.
 */
export const TAILS = [30000, 60000];

/**
 * Build the feature row for the instant `t`.
 *
 * Returns null when the shortest window is too thin to mean anything, which
 * the caller should treat as "no opinion" rather than as a zero score: a
 * silent chat is not evidence against a moment, it is absence of evidence.
 *
 * **Causal unless you ask for tails.** With `tails` empty -- the default --
 * every slice ends at `t` and nothing after it is read. Passing a tail reads
 * chat from AFTER the instant being scored, which is legitimate only for a
 * detector that actually waits that long before deciding. `watch.mjs` waits
 * `settleMs` and no longer, so a model fitted with a 30s tail is honest only
 * if settleMs is raised to match. Mismatching the two trains on information
 * production does not have, which is the silent failure this file exists to
 * prevent.
 *
 * The tail window is half-open on the left, `(t, t+T]`, so the instant itself
 * is never counted twice.
 */
export function buildRow(messages, t, { ch = null, scales = SCALES, tails = [], minMessages = MIN_MESSAGES } = {}) {
  const row = ch === null ? { t } : { ch, t };
  let enough = false;

  for (const scale of scales) {
    const lo = lowerBound(messages, t - scale);
    const hi = lowerBound(messages, t);
    // Indices, not a slice: copying the window allocated a fresh array per
    // scale per row, which at three scales and a row a second is three
    // throwaway arrays a second per channel and far more than that offline.
    if (scale === scales[0] && hi - lo >= minMessages) enough = true;
    const f = windowFeatures(messages, { windowMs: scale, lo, hi });
    const tag = `w${scale / 1000}`;
    // `for..in` rather than Object.entries: the latter allocates an array of
    // eighteen two-element arrays per scale per row, all of it garbage.
    for (const k in f) row[`${tag}_${k}`] = round(f[k]);
  }

  Object.assign(row, tailColumns(messages, t, tails));

  return enough ? row : null;
}

/**
 * The `t<T>_*` columns for one instant: chat over `(t, t+T]`.
 *
 * Separate and exported so a row already on disk can be given a tail without
 * rebuilding its backward windows, and without a second copy of this slice
 * arithmetic existing to drift from this one.
 */
export function tailColumns(messages, t, tails = []) {
  const cols = {};
  for (const tail of tails) {
    // lowerBound gives the first index with t >= cutoff, so starting at
    // `t + 1` excludes a message landing exactly on the instant, which the
    // backward windows already own.
    const lo = lowerBound(messages, t + 1);
    const hi = lowerBound(messages, t + tail + 1);
    const f = windowFeatures(messages, { windowMs: tail, lo, hi });
    const tag = `t${tail / 1000}`;
    for (const k in f) cols[`${tag}_${k}`] = round(f[k]);
  }
  return cols;
}
